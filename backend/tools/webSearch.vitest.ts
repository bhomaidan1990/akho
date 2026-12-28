import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, test, vi } from "vitest";

import {
  ddgsChildEnv,
  fetchWebSearchResults,
  getWebSearchStatus,
  validateWebSearchEngine,
  bingSafeSearchParam,
  parseBingHtml,
  parseDdgsEngines,
  parseDuckDuckGoLite,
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
    expect(audits).toHaveLength(2);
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
        searchProvider: "ddgs-duckduckgo",
        env: {},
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
          searchProvider: "ddgs-duckduckgo",
          env: {},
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
      ).rejects.toThrow(/CAPTCHA.*reorder engines/s);
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  test("missing ddgs CLI falls back to built-in DuckDuckGo, no install needed", async () => {
    const runner = vi.fn(async () => {
      throw Object.assign(new Error("spawn ddgs ENOENT"), { code: "ENOENT" });
    });
    const fetchFn = vi.fn(async (url: any) => {
      expect(String(url)).toContain("lite.duckduckgo.com");
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fhit&amp;rut=x" class='result-link'>Built-in hit</a>` +
          `<td class='result-snippet'>Snippet text</td>`,
      };
    }) as any;
    const results = await fetchWebSearchResults("q", 5, fetchFn, {
      searchProvider: "ddgs",
      engines: ["brave"],
      env: {},
      runner: runner as any,
      auditSink: () => {},
    });
    expect(results[0].description).toBe("https://example.com/hit");
    expect(results[0].content).toContain("built-in");
  });

  test("built-in parsers tolerate attribute order, quote styles and malformed markup", () => {
    const ddg = parseDuckDuckGoLite(
      `<a class="extra result-link" href='//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x'>First <b>hit</b></a>` +
        `<td data-x="1" class='result-snippet extra'>Snippet &amp; more</td>` +
        `<a href=https://example.com/b class=result-link>Second hit` +
        `<td class="result-snippet">Second snippet</td>` +
        `<a class='result-link' href="//duckduckgo.com/l/?uddg=%E0%A4%A">Bad redirect</a>` +
        `<a class='result-link' href="javascript:alert(1)">Bad scheme</a>`,
      5,
    );
    expect(ddg.map((i) => i.description)).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
    expect(ddg[0].content).toContain("First hit");
    expect(ddg[0].content).toContain("Snippet & more");

    const target = Buffer.from("https://example.com/bing-hit", "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const bing = parseBingHtml(
      `<li data-id="1" class='b_algo extra'><h2><a target="_blank" href='https://www.bing.com/ck/a?u=a1${target}&amp;p=x'>Bing <b>hit</b></a></h2><p class="b_lineclamp2">Bing snippet</p></li>` +
        `<li class="b_algo"><h2><a href="not a url">Bad</a></h2><p>no</p></li>`,
      5,
    );
    expect(bing).toHaveLength(1);
    expect(bing[0].description).toBe("https://example.com/bing-hit");
    expect(bing[0].content).toContain("Bing snippet");
  });

  test("built-in fallback continues to Bing when DuckDuckGo markup yields nothing", async () => {
    const runner = vi.fn(async () => {
      throw Object.assign(new Error("spawn ddgs ENOENT"), { code: "ENOENT" });
    });
    const fetchFn = vi.fn(async (url: any) => ({
      ok: true,
      status: 200,
      text: async () =>
        String(url).includes("duckduckgo")
          ? "<html><body>blocked</body></html>"
          : `<li class="b_algo"><h2><a href="https://example.com/from-bing">From Bing</a></h2><p>snippet</p></li>`,
    })) as any;
    const results = await fetchWebSearchResults("q", 5, fetchFn, {
      searchProvider: "ddgs",
      engines: ["brave"],
      env: {},
      runner: runner as any,
      auditSink: () => {},
    });
    expect(results.at(-1)?.description).toBe("https://example.com/from-bing");
  });

  test.each(["empty", "error"] as const)(
    "DuckDuckGo-only built-in search never falls back to Bing on %s",
    async (mode) => {
      const runner = vi.fn(async () => {
        throw Object.assign(new Error("spawn ddgs ENOENT"), {
          code: "ENOENT",
        });
      });
      const urls: string[] = [];
      const fetchFn = vi.fn(async (url: any) => {
        urls.push(String(url));
        if (mode === "error") throw new Error("duckduckgo down");
        return {
          ok: true,
          status: 200,
          text: async () => "<html><body>no results</body></html>",
        };
      }) as any;
      await expect(
        fetchWebSearchResults("q", 5, fetchFn, {
          searchProvider: "ddgs-duckduckgo",
          env: {},
          runner: runner as any,
          auditSink: () => {},
        }),
      ).rejects.toThrow(/DuckDuckGo lite/);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain("lite.duckduckgo.com");
      expect(urls.join(" ")).not.toContain("bing.com");
    },
  );

  test.each([
    ["on", "strict", "kp=1"],
    ["moderate", "moderate", ""],
    ["off", "off", "kp=-1"],
  ] as const)(
    "SafeSearch %s is preserved on DuckDuckGo and Bing fallback",
    async (safesearch, adlt, kp) => {
      const runner = vi.fn(async () => {
        throw Object.assign(new Error("spawn ddgs ENOENT"), {
          code: "ENOENT",
        });
      });
      const urls: string[] = [];
      const fetchFn = vi.fn(async (url: any) => {
        urls.push(String(url));
        return {
          ok: true,
          status: 200,
          text: async () =>
            String(url).includes("duckduckgo")
              ? "<html><body>blocked</body></html>"
              : `<li class="b_algo"><h2><a href="https://example.com/from-bing">From Bing</a></h2><p>snippet</p></li>`,
        };
      }) as any;
      const results = await fetchWebSearchResults("q", 5, fetchFn, {
        searchProvider: "ddgs",
        engines: ["brave"],
        safesearch,
        env: {},
        runner: runner as any,
        auditSink: () => {},
      });
      expect(results.at(-1)?.description).toBe("https://example.com/from-bing");
      expect(urls[0]).toContain("lite.duckduckgo.com");
      if (kp) expect(urls[0]).toContain(kp);
      expect(urls[1]).toContain("bing.com");
      expect(urls[1]).toContain(`adlt=${adlt}`);
    },
  );

  test("Bing fallback is skipped when SafeSearch cannot be enforced", () => {
    expect(bingSafeSearchParam("on")).toBe("strict");
    expect(bingSafeSearchParam("moderate")).toBe("moderate");
    expect(bingSafeSearchParam("off")).toBe("off");
    expect(bingSafeSearchParam("unknown" as any)).toBeUndefined();
  });

  test("built-in failure diagnostics name each source and extraction failure", async () => {
    const runner = vi.fn(async () => {
      throw Object.assign(new Error("spawn ddgs ENOENT"), { code: "ENOENT" });
    });
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => "<html><body>no results here</body></html>",
    })) as any;
    await expect(
      fetchWebSearchResults("q", 5, fetchFn, {
        searchProvider: "ddgs",
        engines: ["brave"],
        env: {},
        runner: runner as any,
        auditSink: () => {},
      }),
    ).rejects.toThrow(
      /DuckDuckGo lite: no results extracted.*Bing: no results extracted/s,
    );
  });

  test("validate and status are ready without ddgs CLI via built-in fallback", async () => {
    const env = { PATH: "/nonexistent" };
    await expect(
      validateWebSearchEngine("ddgs-duckduckgo", noFetch, { env }),
    ).resolves.toMatchObject({ engine: "ddgs-duckduckgo" });
    const status = await getWebSearchStatus(noFetch, { env });
    expect(status.engines.find((e) => e.id === "ddgs-duckduckgo")?.state).toBe(
      "ready",
    );
    expect(status.engines.find((e) => e.id === "crawl4ai")?.state).toBe(
      "needs-setup",
    );
  });

  test("all-fail aggregate lists each engine once, short, skips unconfigured", async () => {
    const fetchFn = vi.fn(async (url: any) => {
      if (String(url).includes("exa")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              result: {
                isError: true,
                content: [
                  {
                    text: "Failed to fetch web context: You've hit Exa's free MCP rate limit. Sign in to a free Exa account for dedicated rate limits, free starter credits, and access to all Exa MCP tools. No payment method required.\n\n1. Create a free API key at https://dashboard.exa.ai/mcp-key\n2. Send requests to https://mcp.exa.ai/mcp with the x-api-key header",
                  },
                ],
              },
            }),
        };
      }
      return { ok: false, status: 403, text: async () => "blocked" };
    }) as any;
    const error = (await fetchWebSearchResults("q", 5, fetchFn, {
      env: {},
      runner: async () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
      auditSink: () => {},
    }).catch((e) => e as Error)) as Error;
    expect(error.message).toContain("Exa failed: rate limit");
    expect(error.message).not.toContain("Crawl4AI");
    expect(error.message).not.toContain("x-api-ke");
    expect(error.message).not.toContain("pip install");
    expect(error.message.match(/DDGS failed/g)).toHaveLength(1);
    expect(error.message.match(/DuckDuckGo only failed/g)).toHaveLength(1);
    expect(error.message.length).toBeLessThan(600);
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
      "provider=ddgs",
      "provider=exa",
      "provider=exa",
    ]);
    expect(items[1].description).toBe("https://example.com");
    expect(items[1].content).toContain("Source: Exa");
    expect(items[0].content).toContain("Web search fallback");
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

describe("generic ordered fallback and managed MCP engines", () => {
  test("Exa is pinned and sends optional key only as x-api-key", async () => {
    const calls: any[] = [];
    const fetchFn = vi.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            result: {
              content: [{ text: "Title: A\nURL: https://example.com/a\nbody" }],
            },
          }),
      };
    }) as any;
    const results = await fetchWebSearchResults("secret query", 5, fetchFn, {
      env: { EXA_API_KEY: "test-exa-key" },
      auditSink: () => {},
    });
    expect(results[0].content).toContain("Source: Exa");
    expect(calls[0].url).toContain("tools=web_search_exa");
    expect(calls[0].init.headers["x-api-key"]).toBe("test-exa-key");
    expect(JSON.parse(calls[0].init.body).params.name).toBe("web_search_exa");
  });

  test("failure informs and switches to next engine in order", async () => {
    const notices: string[] = [];
    const fetchFn = vi.fn(async () => ({
      ok: false,
      status: 429,
      text: async () => "slow down",
    })) as any;
    const runner = vi.fn(async () => ({
      stdout: JSON.stringify([
        { title: "DDG hit", href: "https://example.com/ddg", body: "body" },
      ]),
      stderr: "",
    }));
    const results = await fetchWebSearchResults("q", 5, fetchFn, {
      preset: "exa",
      order: ["exa", "ddgs-duckduckgo", "ddgs", "crawl4ai"],
      env: {},
      runner,
      auditSink: () => {},
      onFallback: (message) => notices.push(message),
    });
    expect(results[0].name).toBe("Web search warning");
    expect(results[0].content).toContain("Exa failed");
    expect(results[0].content).toContain("DuckDuckGo only");
    expect(notices).toHaveLength(1);
    expect(results[1].content).toContain("Source: DDGS");
  });

  test("Crawl4AI validates credits and calls only search", async () => {
    const calls: any[] = [];
    const fetchFn = vi.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/tools/balance")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ credits_left: 42 }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            result: {
              content: [
                {
                  text: JSON.stringify({
                    balance: "999",
                    rows: [
                      {
                        title: "Team A 2-1 Team B",
                        url: "https://example.com/c",
                        snippet: "Team A beat Team B 2-1 on 2026-12-20.",
                      },
                    ],
                  }),
                },
              ],
            },
          }),
      };
    }) as any;
    const results = await fetchWebSearchResults("q", 5, fetchFn, {
      preset: "crawl4ai",
      order: ["crawl4ai", "exa", "ddgs", "ddgs-duckduckgo"],
      env: { CRAWL4AI_API_KEY: "test-crawl-key" },
      auditSink: () => {},
    });
    expect(results[0].content).toContain("Source: Crawl4AI (MCP search)");
    expect(results[0].content).toContain("Title: Team A 2-1 Team B");
    expect(results[0].content).toContain("URL: https://example.com/c");
    expect(results[0].content).toContain("Snippet: Team A beat Team B 2-1");
    expect(results[0].content).not.toContain("balance");
    expect(results[0].description).toBe("https://example.com/c");
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.crawl4ai.com/tools/balance",
      "https://api.crawl4ai.com/mcp",
    ]);
    expect(JSON.parse(calls[1].init.body).params.name).toBe("search");
    expect(JSON.parse(calls[1].init.body).params.arguments).toEqual({
      q: "q",
      rich: true,
    });
  });

  test("all engines fail gives one clear error listing attempts", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("offline");
    }) as any;
    await expect(
      fetchWebSearchResults("q", 5, fetchFn, {
        env: {},
        runner: async () => {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
        auditSink: () => {},
      }),
    ).rejects.toThrow(/failed on every engine.*Exa failed.*DDGS failed/s);
  });
});

describe("web search evidence fallback", () => {
  test("insufficient dated Crawl4AI results fall back to Exa", async () => {
    const notices: string[] = [];
    const fetchFn = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes("/tools/balance")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ credits_left: 42 }),
        };
      }
      if (u.includes("crawl4ai")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              result: {
                content: [
                  {
                    text: JSON.stringify({
                      rows: [
                        {
                          title: "Germany 2026 Results",
                          url: "https://example.com/germany",
                          snippet:
                            "Germany results from June 2026 and November 2026, generic landing page text with no December match evidence at all here.",
                        },
                      ],
                    }),
                  },
                ],
              },
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            result: {
              content: [
                {
                  text: "Title: Bundesliga results\nURL: https://example.com/bundesliga\nPublished: 2026-12-20\nHighlights:\nSaturday, 19 December 2026 Leverkusen 4-1 Frankfurt. Sunday, 20 December 2026 Freiburg 2-1 Stuttgart.",
                },
              ],
            },
          }),
      };
    }) as any;
    const results = await fetchWebSearchResults(
      "who won football matches in Germany last week (date range 2026-12-19 to 2026-12-25; today 2026-12-26)",
      5,
      fetchFn,
      {
        preset: "crawl4ai",
        order: ["crawl4ai", "exa", "ddgs", "ddgs-duckduckgo"],
        env: { CRAWL4AI_API_KEY: "test-crawl-key" },
        auditSink: () => {},
        onFallback: (m) => notices.push(m),
      },
    );
    expect(notices[0]).toContain("Crawl4AI insufficient");
    expect(notices[0]).toContain("Results below are from Exa");
    expect(results.some((r) => r.content.includes("Leverkusen 4-1"))).toBe(
      true,
    );
  });
});
