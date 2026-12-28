import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";

import {
  classifyFetchError,
  classifyHttpStatus,
  modelsUrl,
  normalizeApiBase,
  parseModelsResponse,
  secretNameForProvider,
  secretRefForName,
  testCustomProviderConnection,
} from "./customProvider";

describe("secret ref generation", () => {
  it("is deterministic, env-safe, and host-disambiguated", () => {
    const a = secretNameForProvider("My Server!", "http://localhost:11434/v1");
    const b = secretNameForProvider("My Server!", "http://localhost:11434/v1/");
    const c = secretNameForProvider("My Server!", "https://example.com/v1");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^CUSTOM_MY_SERVER_[0-9A-F]{6}_API_KEY$/);
    expect(secretRefForName(a)).toBe(`\${{ secrets.${a} }}`);
  });

  it("falls back to the host when the name has no usable characters", () => {
    expect(secretNameForProvider("!!!", "http://127.0.0.1:8080/v1")).toMatch(
      /^CUSTOM_127_0_0_1_[0-9A-F]{6}_API_KEY$/,
    );
  });
});

describe("apiBase normalization / models URL", () => {
  it("strips trailing slashes, credentials, query and fragment", () => {
    expect(normalizeApiBase(" https://user:pw@host.example/v1/?x=1#y ")).toBe(
      "https://host.example/v1",
    );
  });

  it("builds /v1/models with or without an existing /v1 suffix", () => {
    expect(modelsUrl("http://localhost:11434/v1")).toBe(
      "http://localhost:11434/v1/models",
    );
    expect(modelsUrl("http://localhost:11434")).toBe(
      "http://localhost:11434/v1/models",
    );
  });

  it("rejects non-http(s) and unparseable URLs", () => {
    expect(() => normalizeApiBase("ftp://host/v1")).toThrowError(
      expect.objectContaining({ kind: "invalid_url" }),
    );
    expect(() => normalizeApiBase("not a url")).toThrowError(
      expect.objectContaining({ kind: "invalid_url" }),
    );
  });
});

describe("error classification", () => {
  it("distinguishes 401/403 auth from 404 not_found from other HTTP", () => {
    expect(classifyHttpStatus(401).kind).toBe("auth");
    expect(classifyHttpStatus(403).kind).toBe("auth");
    expect(classifyHttpStatus(404).kind).toBe("not_found");
    expect(classifyHttpStatus(500)).toMatchObject({
      kind: "http",
      status: 500,
    });
  });

  it("distinguishes timeout from network failures", () => {
    expect(
      classifyFetchError(
        Object.assign(new Error("aborted"), { name: "AbortError" }),
      ).kind,
    ).toBe("timeout");
    const refused = Object.assign(new Error("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    expect(classifyFetchError(refused)).toMatchObject({ kind: "network" });
    expect(classifyFetchError(refused).message).toContain("ECONNREFUSED");
  });
});

describe("models parsing", () => {
  it("parses OpenAI data[].id, dedupes and sorts", () => {
    expect(
      parseModelsResponse({
        data: [{ id: "b-model" }, { id: "a-model" }, { id: "b-model" }, {}],
      }),
    ).toEqual(["a-model", "b-model"]);
  });

  it("tolerates models[]/string entries and junk payloads", () => {
    expect(parseModelsResponse({ models: [{ name: "m1" }, "m2"] })).toEqual([
      "m1",
      "m2",
    ]);
    expect(parseModelsResponse(null)).toEqual([]);
    expect(parseModelsResponse({ data: "nope" })).toEqual([]);
  });
});

describe("testCustomProviderConnection", () => {
  const jsonResponse = (status: number, body: unknown) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    }) as Response;

  it("sends the bearer token and returns model ids", async () => {
    let seenAuth: string | undefined;
    let seenUrl = "";
    const result = await testCustomProviderConnection(
      { apiBase: "http://localhost:11434/v1", apiKey: "dummy-token" },
      (async (url: any, init: any) => {
        seenUrl = String(url);
        seenAuth = init.headers.Authorization;
        return jsonResponse(200, { data: [{ id: "llama" }] });
      }) as typeof fetch,
    );
    expect(seenUrl).toBe("http://localhost:11434/v1/models");
    expect(seenAuth).toBe("Bearer dummy-token");
    expect(result).toEqual({ ok: true, models: ["llama"] });
  });

  it("surfaces 401 as auth and never echoes the token", async () => {
    const result = await testCustomProviderConnection(
      { apiBase: "https://example.com/v1", apiKey: "dummy-token" },
      (async () =>
        jsonResponse(401, { error: "bad key dummy-token" })) as typeof fetch,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.kind).toBe("auth");
    expect(result.error?.message).not.toContain("dummy-token");
  });

  it("surfaces 404 and network failures distinctly", async () => {
    const notFound = await testCustomProviderConnection(
      { apiBase: "https://example.com/wrong" },
      (async () => jsonResponse(404, {})) as typeof fetch,
    );
    expect(notFound.error?.kind).toBe("not_found");

    const network = await testCustomProviderConnection(
      { apiBase: "http://localhost:9/v1" },
      (async () => {
        throw Object.assign(new Error("fetch failed"), {
          cause: { code: "ECONNREFUSED" },
        });
      }) as typeof fetch,
    );
    expect(network.error?.kind).toBe("network");
  });
});

describe("addCustomProviderModel (app-config.yaml write)", () => {
  it("preserves comments, writes only the secretRef, dedupes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-custom-"));
    const prev = process.env.CONTINUE_GLOBAL_DIR;
    process.env.CONTINUE_GLOBAL_DIR = dir;
    try {
      fs.writeFileSync(
        path.join(dir, "app-config.yaml"),
        "# my config\nname: test\nmodels: []\n",
      );
      vi.resetModules();
      const mod = await import("./customProvider");
      // Desktop main stored the token in SecretStore and forwards only
      // the reference (PR-A secret-ref behavior, kept in PR-1.3).
      const secretName = mod.secretNameForProvider(
        "Local Box",
        "http://localhost:11434/v1",
      );
      const result = mod.addCustomProviderModel({
        name: "Local Box",
        apiBase: "http://localhost:11434/v1/",
        secretName,
        secretRef: mod.secretRefForName(secretName),
        model: "llama-test",
        contextLength: 32768,
      });
      expect(result.added).toBe(true);
      const yaml = fs.readFileSync(path.join(dir, "app-config.yaml"), "utf8");
      expect(yaml).toContain("# my config");
      expect(yaml).toContain("llama-test");
      expect(yaml).toContain(result.secretRef!);
      expect(fs.existsSync(path.join(dir, ".env"))).toBe(false);

      const again = mod.addCustomProviderModel({
        name: "Local Box",
        apiBase: "http://localhost:11434/v1",
        secretName,
        secretRef: mod.secretRefForName(secretName),
        model: "llama-test",
      });
      expect(again.added).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.CONTINUE_GLOBAL_DIR;
      else process.env.CONTINUE_GLOBAL_DIR = prev;
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("denies a plaintext token: no .env fallback, no config write", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-custom-"));
    const prev = process.env.CONTINUE_GLOBAL_DIR;
    process.env.CONTINUE_GLOBAL_DIR = dir;
    try {
      fs.writeFileSync(
        path.join(dir, "app-config.yaml"),
        "name: test\nmodels: []\n",
      );
      vi.resetModules();
      const mod = await import("./customProvider");
      const result = mod.addCustomProviderModel({
        name: "Local Box",
        apiBase: "http://localhost:11434/v1",
        apiKey: "dummy-token",
        model: "llama-test",
      });
      expect(result.added).toBe(false);
      expect(result.error).toContain("plaintext");
      expect(fs.existsSync(path.join(dir, ".env"))).toBe(false);
      const yaml = fs.readFileSync(path.join(dir, "app-config.yaml"), "utf8");
      expect(yaml).not.toContain("dummy-token");
      expect(yaml).not.toContain("llama-test");
    } finally {
      if (prev === undefined) delete process.env.CONTINUE_GLOBAL_DIR;
      else process.env.CONTINUE_GLOBAL_DIR = prev;
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("list/update/remove custom providers (Phase 3 slice 3A)", () => {
  const DUMMY = "sk-dummy-secret-value-12345";

  async function withConfig(
    yaml: string,
    run: (mod: any, dir: string) => void,
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-custom-"));
    const prev = process.env.CONTINUE_GLOBAL_DIR;
    process.env.CONTINUE_GLOBAL_DIR = dir;
    try {
      fs.writeFileSync(path.join(dir, "app-config.yaml"), yaml);
      vi.resetModules();
      const mod = await import("./customProvider");
      run(mod, dir);
    } finally {
      if (prev === undefined) delete process.env.CONTINUE_GLOBAL_DIR;
      else process.env.CONTINUE_GLOBAL_DIR = prev;
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function seedYaml(mod: any) {
    const secretName = mod.secretNameForProvider(
      "Local Box",
      "http://localhost:11434/v1",
    );
    return {
      secretName,
      yaml: [
        "# keep this comment",
        "name: test",
        "models:",
        "  - name: Local Box",
        "    provider: openai",
        "    model: llama-test",
        "    apiBase: http://localhost:11434/v1",
        `    apiKey: ${mod.secretRefForName(secretName)}`,
        "    contextLength: 32768",
        "  - name: Preset",
        "    provider: anthropic",
        "    model: claude-test",
        "    apiKey: ${{ secrets.ANTHROPIC_API_KEY }}",
        "",
      ].join("\n"),
    };
  }

  it("lists custom providers hasKey-only, flags legacy plaintext", async () => {
    const { secretName, yaml } = seedYaml(await import("./customProvider"));
    await withConfig(yaml, (mod) => {
      const list = mod.listCustomProviderModels();
      expect(list).toEqual([
        {
          name: "Local Box",
          model: "llama-test",
          apiBase: "http://localhost:11434/v1",
          contextLength: 32768,
          hasKey: true,
        },
      ]);
      expect(JSON.stringify(list)).not.toContain(secretName);
      expect(JSON.stringify(list)).not.toContain("secrets.");
    });
    await withConfig(
      yaml.replace(/\$\{\{ secrets\.[^}]+ \}\}/, DUMMY),
      (mod) => {
        const list = mod.listCustomProviderModels();
        expect(list[0]).toMatchObject({ hasKey: true, plaintextKey: true });
        expect(JSON.stringify(list)).not.toContain(DUMMY);
      },
    );
  });

  it("edit keeps key on rename, rotates with new ref, clearKey orphans old secret", async () => {
    const { secretName, yaml } = seedYaml(await import("./customProvider"));
    await withConfig(yaml, (mod, dir) => {
      const identity = {
        name: "Local Box",
        model: "llama-test",
        apiBase: "http://localhost:11434/v1",
      };
      // Rename + model change, no token: ref carried over, no orphan.
      const renamed = mod.updateCustomProviderModel({
        original: identity,
        name: "Renamed Box",
        apiBase: "http://localhost:11434/v1",
        model: "llama-2",
        contextLength: null,
      });
      expect(renamed).toMatchObject({ updated: true, hasKey: true });
      expect(renamed.removedSecretNames).toBeUndefined();
      let text = fs.readFileSync(path.join(dir, "app-config.yaml"), "utf8");
      expect(text).toContain("# keep this comment");
      expect(text).toContain(mod.secretRefForName(secretName));
      expect(text).not.toContain("contextLength");
      expect(text).not.toContain(DUMMY);

      // Rotate under the new name: old secret orphaned for main to delete.
      const newName = mod.secretNameForProvider(
        "Renamed Box",
        "http://localhost:11434/v1",
      );
      const rotated = mod.updateCustomProviderModel({
        original: { ...identity, name: "Renamed Box", model: "llama-2" },
        name: "Renamed Box",
        apiBase: "http://localhost:11434/v1",
        model: "llama-2",
        secretName: newName,
        secretRef: mod.secretRefForName(newName),
      });
      expect(rotated.removedSecretNames).toEqual([secretName]);
      text = fs.readFileSync(path.join(dir, "app-config.yaml"), "utf8");
      expect(text).toContain(mod.secretRefForName(newName));
      expect(text).not.toContain(secretName);

      // Clear key: field dropped, secret orphaned.
      const cleared = mod.updateCustomProviderModel({
        original: { ...identity, name: "Renamed Box", model: "llama-2" },
        name: "Renamed Box",
        apiBase: "http://localhost:11434/v1",
        model: "llama-2",
        clearKey: true,
      });
      expect(cleared).toMatchObject({ updated: true, hasKey: false });
      expect(cleared.removedSecretNames).toEqual([newName]);
      text = fs.readFileSync(path.join(dir, "app-config.yaml"), "utf8");
      expect(text).not.toContain(newName);
      // Preset entry untouched throughout.
      expect(text).toContain("ANTHROPIC_API_KEY");
    });
  });

  it("asks for the token again when the server address changes", async () => {
    const { yaml, secretName } = seedYaml(await import("./customProvider"));
    await withConfig(yaml, (mod, dir) => {
      const file = path.join(dir, "app-config.yaml");
      const before = fs.readFileSync(file, "utf8");
      const edit = {
        original: {
          name: "Local Box",
          model: "llama-test",
          apiBase: "http://localhost:11434/v1",
        },
        name: "Local Box",
        model: "llama-test",
        apiBase: "https://other.example/v1",
      };
      const denied = mod.updateCustomProviderModel(edit);
      expect(denied.updated).toBe(false);
      expect(denied.error).toContain("not sent to a new address");
      expect(fs.readFileSync(file, "utf8")).toBe(before);

      const cleared = mod.updateCustomProviderModel({
        ...edit,
        clearKey: true,
      });
      expect(cleared.updated).toBe(true);
      expect(cleared.removedSecretNames).toEqual([secretName]);
    });
  });

  it("deny: plaintext token, unknown identity, clash, clearKey+token write nothing", async () => {
    const { yaml } = seedYaml(await import("./customProvider"));
    await withConfig(yaml, (mod, dir) => {
      const before = fs.readFileSync(path.join(dir, "app-config.yaml"), "utf8");
      const identity = {
        name: "Local Box",
        model: "llama-test",
        apiBase: "http://localhost:11434/v1",
      };
      const attempts = [
        {
          original: identity,
          name: "Local Box",
          apiBase: identity.apiBase,
          model: "llama-test",
          apiKey: DUMMY,
        },
        {
          original: { ...identity, name: "Ghost" },
          name: "Ghost",
          apiBase: identity.apiBase,
          model: "m",
        },
        {
          original: identity,
          name: "Preset",
          apiBase: identity.apiBase,
          model: "llama-test",
        },
        {
          original: identity,
          name: "Local Box",
          apiBase: identity.apiBase,
          model: "llama-test",
          apiKey: DUMMY,
          clearKey: true,
        },
        {
          original: identity,
          name: "Local Box",
          apiBase: "ftp://x/v1",
          model: "llama-test",
        },
      ];
      for (const attempt of attempts) {
        const result = mod.updateCustomProviderModel(attempt);
        expect(result.updated).toBe(false);
        expect(result.error).not.toContain(DUMMY);
        expect(result.removedSecretNames).toBeUndefined();
      }
      const removed = mod.removeCustomProviderModel({
        ...identity,
        name: "Ghost",
      });
      expect(removed.removed).toBe(false);
      expect(removed.removedSecretNames).toBeUndefined();
      expect(fs.readFileSync(path.join(dir, "app-config.yaml"), "utf8")).toBe(
        before,
      );
    });
  });

  it("remove deletes entry and orphans secret unless shared", async () => {
    const { secretName, yaml } = seedYaml(await import("./customProvider"));
    await withConfig(yaml, (mod, dir) => {
      const result = mod.removeCustomProviderModel({
        name: "Local Box",
        model: "llama-test",
        apiBase: "http://localhost:11434/v1/",
      });
      expect(result).toMatchObject({ removed: true, hasKey: false });
      expect(result.removedSecretNames).toEqual([secretName]);
      const text = fs.readFileSync(path.join(dir, "app-config.yaml"), "utf8");
      expect(text).not.toContain("Local Box");
      expect(text).toContain("Preset");
    });
    // Same secret referenced by a second model: kept.
    const shared = yaml.replace(
      "  - name: Preset",
      [
        "  - name: Second Box",
        "    provider: openai",
        "    model: llama-other",
        "    apiBase: http://localhost:11434/v1",
        `    apiKey: \${{ secrets.${secretName} }}`,
        "  - name: Preset",
      ].join("\n"),
    );
    await withConfig(shared, (mod) => {
      const result = mod.removeCustomProviderModel({
        name: "Local Box",
        model: "llama-test",
        apiBase: "http://localhost:11434/v1",
      });
      expect(result.removed).toBe(true);
      expect(result.removedSecretNames).toBeUndefined();
    });
  });
});
