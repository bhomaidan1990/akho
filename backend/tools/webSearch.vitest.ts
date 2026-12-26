import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, test, vi } from "vitest";

import {
  ddgsChildEnv,
  fetchWebSearchResults,
  parseDdgsEngines,
  parseDdgsTextOutput,
  resolveWebSearchConfig,
  WebSearchAuditEntry,
} from "./webSearch";

const noFetch = vi.fn(async () => {
  throw new Error("fetch must not be called for DDGS");
}) as any;

function ddgsJson(rows: { title: string; href: string; body: string }[]) {
  return { stdout: JSON.stringify(rows), stderr: "" };
}

describe("web search config (opt-in, caps)", () => {
  test("defaults to Exa; DDGS only on explicit opt-in", () => {
    expect(resolveWebSearchConfig(5, { env: {} }).provider).toBe("exa");
    expect(
      resolveWebSearchConfig(5, {
        env: { CONTINUE_WEB_SEARCH_PROVIDER: "ddgs" },
      }).provider,
    ).toBe("ddgs");
    // Explicit params beat env.
    expect(
      resolveWebSearchConfig(5, {
        searchProvider: "exa",
        env: { CONTINUE_WEB_SEARCH_PROVIDER: "ddgs" },
      }).provider,
    ).toBe("exa");
  });

  test("unknown provider/engine/command fail closed, no silent fallback", () => {
    expect(() =>
      resolveWebSearchConfig(5, { searchProvider: "bing", env: {} }),
    ).toThrow(/Unknown web search provider/);
    expect(() => parseDdgsEngines("annasarchive")).toThrow(
      /Unknown DDGS engine/,
    );
    expect(() => parseDdgsEngines("all")).toThrow(/Unknown DDGS engine/);
    expect(() =>
      resolveWebSearchConfig(5, { command: "ddgs mcp", env: {} }),
    ).toThrow(/Invalid DDGS command/);
    expect(() =>
      resolveWebSearchConfig(5, { env: { CONTINUE_DDGS_COMMAND: "./ddgs" } }),
    ).toThrow(/absolute path/);
  });

  test("timeout and result caps are clamped", () => {
    const c = resolveWebSearchConfig(50, {
      timeoutMs: 999_999,
      env: {},
    });
    expect(c.maxResults).toBe(10);
    expect(c.timeoutMs).toBe(30_000);
    expect(resolveWebSearchConfig(0, { timeoutMs: 1, env: {} }).timeoutMs).toBe(
      1_000,
    );
  });

  test("engines dedupe, cap at 4, default duckduckgo+brave", () => {
    expect(parseDdgsEngines(undefined)).toEqual(["duckduckgo", "brave"]);
    for (const options of [
      { searchProvider: "ddgs", env: {} },
      { env: { CONTINUE_WEB_SEARCH_PROVIDER: "ddgs" } },
    ]) {
      expect(
        resolveWebSearchConfig(5, { preset: "ddgs", ...options }).engines,
      ).toEqual(["duckduckgo", "brave"]);
    }
    expect(
      resolveWebSearchConfig(5, {
        preset: "ddgs",
        env: { CONTINUE_DDGS_ENGINES: "brave" },
      }).engines,
    ).toEqual(["brave"]);
    expect(parseDdgsEngines("Brave, brave, mojeek")).toEqual([
      "brave",
      "mojeek",
    ]);
    expect(() =>
      parseDdgsEngines("brave,mojeek,yahoo,yandex,wikipedia"),
    ).toThrow(/at most 4/);
  });

  test("child env is an allowlist: secrets never reach ddgs", () => {
    const env = ddgsChildEnv({
      PATH: "/usr/bin",
      https_proxy: "http://proxy:3128",
      OPENAI_API_KEY: "sk-secret",
      CONTINUE_DDGS_COMMAND: "/opt/ddgs",
    });
    expect(env).toEqual({ PATH: "/usr/bin", https_proxy: "http://proxy:3128" });
  });
});

describe("DDGS adapter (text only, no books)", () => {
  test("spawns only the text subcommand, merges/dedupes/caps, audits without raw query", async () => {
    const calls: { command: string; args: string[] }[] = [];
    const audits: WebSearchAuditEntry[] = [];
    const runner = vi.fn(async (command: string, args: string[]) => {
      calls.push({ command, args });
      const engine = args[args.indexOf("-b") + 1];
      const json = ddgsJson([
        {
          title: `${engine} hit`,
          href: "https://example.com/shared",
          body: "shared",
        },
        {
          title: `${engine} only`,
          href: `https://example.com/${engine}`,
          body: "x".repeat(5_000),
        },
      ]);
      writeFileSync(args[args.indexOf("-o") + 1], json.stdout);
      return { stdout: "", stderr: "" };
    });
    const results = await fetchWebSearchResults(
      "secret query text",
      2,
      noFetch,
      {
        preset: "ddgs",
        env: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-secret" },
        runner: runner as any,
        auditSink: (e) => audits.push(e),
      },
    );

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.command).toBe("ddgs");
      expect(call.args[0]).toBe("text");
      expect(call.args).not.toContain("books");
      expect(call.args).not.toContain("mcp");
      const output = call.args[call.args.indexOf("-o") + 1];
      expect(output).toMatch(/results\.json$/);
      expect(output).not.toContain("secret query");
      expect(existsSync(dirname(output))).toBe(false);
    }
    // Deduped shared URL, capped at 2, snippet capped.
    expect(results).toHaveLength(2);
    expect(results[0].content).toContain("Source: DDGS (duckduckgo)");
    expect(results[1].content.length).toBeLessThan(2_200);
    expect(audits).toHaveLength(1);
    expect(audits[0].argSummary).toContain("provider=ddgs");
    expect(audits[0].argSummary).toContain(
      "engines=duckduckgo,brave,wikipedia",
    );
    expect(JSON.stringify(audits[0])).not.toContain("secret query");
    expect(audits[0].reason).toBe("web-search");
  });

  test("rejects a valid result file when stdout reports engine substitution", async () => {
    const fetchFn = vi.fn();
    await expect(
      fetchWebSearchResults("public query", 5, fetchFn, {
        preset: "ddgs-duckduckgo",
        env: { CONTINUE_DDGS_FALLBACK: "exa" },
        runner: async (_, args) => {
          writeFileSync(
            args[args.indexOf("-o") + 1],
            '[{"href":"https://example.com"}]',
          );
          return { stdout: "[warning] Using auto", stderr: "" };
        },
        auditSink: () => {},
      }),
    ).rejects.toThrow("unavailable");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("DuckDuckGo only requests one backend and unwraps safe redirect links", async () => {
    const url = "https://example.com/search?a=1&b=2";
    const runner = vi.fn(async (_command: string, args: string[]) => {
      expect(args[args.indexOf("-b") + 1]).toBe("duckduckgo");
      return ddgsJson(
        [url, encodeURIComponent(url), "javascript%3Avoid(0)"].map(
          (target) => ({
            title: "Result",
            href: `//duckduckgo.com/l/?uddg=${target}&rut=abcd`,
            body: "Example",
          }),
        ),
      );
    });
    const results = await fetchWebSearchResults("public query", 5, noFetch, {
      preset: "ddgs-duckduckgo",
      env: {},
      runner,
      auditSink: () => {},
    });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(results.map((item) => item.description)).toEqual([url]);
  });

  test.each([
    ["[not json", "", "unparseable"],
    ["TimeoutException: timed out", "", "timed out"],
    ["DDGSException: HTTP 429", "", "blocked"],
    ["[]", "CAPTCHA", "blocked"],
    [
      '[{"href":"https://example.com"}]',
      "backend is not set. Using 'auto'",
      "unavailable",
    ],
  ])(
    "does not treat %s / %s as an empty engine or a verified result",
    async (stdout, stderr, expected) => {
      const fetchFn = vi.fn();
      await expect(
        fetchWebSearchResults("public query", 5, fetchFn, {
          preset: "ddgs-duckduckgo",
          env: { CONTINUE_DDGS_FALLBACK: "exa" },
          runner: async () => ({ stdout, stderr }),
          auditSink: () => {},
        }),
      ).rejects.toThrow(expected);
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  test("partial engine failure returns results plus a warning item", async () => {
    const runner = vi.fn(async (_c: string, args: string[]) => {
      if (args.includes("brave")) {
        return { stdout: "DDGSException: rate limited", stderr: "" };
      }
      return ddgsJson([
        { title: "ok", href: "https://example.com/a", body: "b" },
      ]);
    });
    const results = await fetchWebSearchResults("q", 5, noFetch, {
      searchProvider: "ddgs",
      env: { CONTINUE_DDGS_FALLBACK: "exa" },
      runner: runner as any,
      auditSink: () => {},
    });
    expect(results[0].description).toBe("https://example.com/a");
    expect(results.at(-1)?.name).toBe("Web search warning");
    expect(results.at(-1)?.content).toContain("brave");
  });

  test("a malformed result and an empty engine never trigger fallback", async () => {
    const fetchFn = vi.fn();
    await expect(
      fetchWebSearchResults("private query", 5, fetchFn, {
        searchProvider: "ddgs",
        env: { CONTINUE_DDGS_FALLBACK: "exa" },
        runner: async (_, args) => ({
          stdout: args.includes("brave")
            ? "[]"
            : '[{"title":"No results found"}]',
          stderr: "",
        }),
        auditSink: () => {},
      }),
    ).rejects.toThrow("No valid web URLs");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test.each([
    "[]",
    "DDGSException: No results found",
    "DDGSException: DDGSException('No results found.')",
  ])(
    "empty DDGS response %s explains alternatives without sending to Exa",
    async (stdout) => {
      const fetchFn = vi.fn();
      await expect(
        fetchWebSearchResults("q", 5, fetchFn, {
          searchProvider: "ddgs",
          env: {},
          runner: async () => ({ stdout, stderr: "" }),
          auditSink: () => {},
        }),
      ).rejects.toThrow(/CAPTCHA.*default Exa provider/s);
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  test("missing ddgs CLI gives install hint, not bundled-Python promise", async () => {
    const runner = vi.fn(async () => {
      throw Object.assign(new Error("spawn ddgs ENOENT"), { code: "ENOENT" });
    });
    await expect(
      fetchWebSearchResults("q", 5, noFetch, {
        searchProvider: "ddgs",
        engines: ["brave"],
        env: {},
        runner: runner as any,
        auditSink: () => {},
      }),
    ).rejects.toThrow(/pip install -U ddgs/);
  });

  test("timeout kill is reported per engine", async () => {
    const runner = vi.fn(async () => {
      throw Object.assign(new Error("killed"), { killed: true });
    });
    await expect(
      fetchWebSearchResults("q", 5, noFetch, {
        searchProvider: "ddgs",
        engines: ["brave"],
        timeoutMs: 5_000,
        env: {},
        runner: runner as any,
        auditSink: () => {},
      }),
    ).rejects.toThrow(/timed out after 5000ms/);
  });

  test("parse rejects non-http hrefs and DDGSException stdout", () => {
    expect(
      parseDdgsTextOutput(
        JSON.stringify([
          { title: "x", href: "file:///etc/passwd", body: "" },
          { title: "y", href: "https://example.com", body: "b" },
        ]),
      ),
    ).toHaveLength(1);
    expect(() => parseDdgsTextOutput("DDGSException: nope")).toThrow(
      /DDGSException/,
    );
  });
});

describe("Exa stays available (default), hardened", () => {
  function exaFetch(status: number, body: string) {
    return vi.fn(async (_url: any, init: any) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return { ok: status < 400, status, text: async () => body };
    }) as any;
  }

  test("explicit fallback audits Exa before dispatch and identifies its results", async () => {
    const audits: WebSearchAuditEntry[] = [];
    const fetchFn = exaFetch(
      200,
      JSON.stringify({
        result: {
          content: [{ text: "Title: Example\nURL: https://example.com" }],
        },
      }),
    );
    const options = {
      env: {
        CONTINUE_WEB_SEARCH_PROVIDER: "ddgs",
        CONTINUE_DDGS_FALLBACK: "exa",
      },
      auditSink: (entry: WebSearchAuditEntry) => audits.push(entry),
      runner: async () => ({ stdout: "[]", stderr: "" }),
    };
    const items = await fetchWebSearchResults("q", 5, fetchFn, options);
    expect(audits.map((entry) => entry.argSummary.split(" ")[0])).toEqual([
      "provider=ddgs",
      "provider=exa",
    ]);
    expect(items[0].description).toBe("https://example.com");
    expect(items[0].content).toContain("Source: Exa");
    expect(items.at(-1)?.content).toContain("Exa fallback");
    await expect(
      fetchWebSearchResults("q", 5, fetchFn, {
        ...options,
        auditSink: (entry) => {
          if (entry.argSummary.includes("provider=exa"))
            throw new Error("audit unavailable");
        },
      }),
    ).rejects.toThrow("audit unavailable");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test("success: deduped and capped", async () => {
    const payload = JSON.stringify({
      result: {
        content: [
          {
            text: [
              "Title: A\nURL: https://example.com/a\nbody",
              "Title: A2\nURL: https://example.com/a\nbody",
              "Title: B\nURL: https://example.com/b\nbody",
            ].join("\n"),
          },
        ],
      },
    });
    const audits: WebSearchAuditEntry[] = [];
    const results = await fetchWebSearchResults(
      "q",
      1,
      exaFetch(200, `data: ${payload}`),
      { env: {}, auditSink: (e) => audits.push(e) },
    );
    expect(results).toHaveLength(1);
    expect(audits[0].argSummary).toContain("provider=exa");
  });

  test("403/429 are actionable, not silent empty results", async () => {
    await expect(
      fetchWebSearchResults("q", 5, exaFetch(403, "forbidden"), {
        env: {},
        auditSink: () => {},
      }),
    ).rejects.toThrow(/direct IPv4/);
    await expect(
      fetchWebSearchResults("q", 5, exaFetch(429, "slow down"), {
        env: {},
        auditSink: () => {},
      }),
    ).rejects.toThrow(/rate limit/);
  });

  test("audit failure blocks the search before dispatch (fail closed)", async () => {
    const fetchFn = vi.fn() as any;
    await expect(
      fetchWebSearchResults("q", 5, fetchFn, {
        env: {},
        auditSink: () => {
          throw new Error("log corrupt");
        },
      }),
    ).rejects.toThrow(/audit log unavailable/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("async audit failure blocks the search before dispatch", async () => {
    const fetchFn = vi.fn() as any;
    await expect(
      fetchWebSearchResults("q", 5, fetchFn, {
        env: {},
        auditSink: async () => {
          throw new Error("lock unavailable");
        },
      }),
    ).rejects.toThrow(/audit log unavailable/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
