import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parse as parseYaml } from "yaml";

import { migrateLegacyConfig } from "../src/main/legacyConfigMigration.ts";
import { appConfigYaml } from "../src/main/providerSettings.ts";
import { SecretStore } from "../src/main/secretStore.ts";

const DUMMY = "dummy-plaintext-key-value";

function fakeSafeStorage(available = true) {
  return {
    encryptionAvailable: available,
    encryptStringAsync: async (s) =>
      Buffer.from(
        [...s].map((c) => String.fromCharCode(c.charCodeAt(0) ^ 0x5a)).join(""),
      ),
    decryptStringAsync: async (b) => ({
      result: [...b.toString()]
        .map((c) => String.fromCharCode(c.charCodeAt(0) ^ 0x5a))
        .join(""),
      shouldReEncrypt: false,
    }),
  };
}

function tempStore(t, available = true) {
  const dir = mkdtempSync(join(tmpdir(), "legacy-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new SecretStore(
    join(dir, "secrets.json"),
    fakeSafeStorage(available),
    {},
  );
}

const legacy = [
  "name: My Config",
  "version: 1.0.0",
  "schema: v1",
  "models:",
  "  - name: Ollama",
  "    provider: ollama",
  "    model: AUTODETECT",
  "  - name: cloud-model (Cloud)",
  "    provider: openai",
  "    model: cloud-model",
  "    apiBase: https://api.example.com/v1",
  "    apiKey: ${{ secrets.MY_CLOUD_KEY }}",
  "    roles: [chat, edit]",
  "    capabilities: [tool_use, image_input]",
  "    contextLength: 200000",
  "    defaultCompletionOptions:",
  "      maxTokens: 8192",
  "  - name: plain-model (Plain)",
  "    provider: groq",
  "    model: plain-model",
  `    apiKey: ${DUMMY}`,
  "  - name: other-model",
  "    provider: someprovider",
  "    model: other-model",
  "    apiKey: ${{ secrets.OTHER_KEY }}",
  "  - name: remote-model:latest",
  "    provider: ollama",
  "    model: remote-model:latest",
  "    apiBase: http://127.0.0.1:11435",
  "    origin: ssh",
  "    originName: Jetson",
  "docs:",
  "  - name: Docs",
  "    startUrl: https://docs.example.com",
  "rules:",
  "  - uses: file://./rules.md",
  "  - name: Be brief",
  "    rule: Answer briefly",
  "experimental:",
  "  autoCompactEnabled: false",
  "",
].join("\n");

const sshProvider = {
  id: "ssh1",
  provider: "ollama",
  title: "Jetson",
  models: [],
  ssh: {
    mode: "managed",
    host: "jetson-box",
    user: "alice",
    remotePort: 11434,
    autoConnect: true,
  },
};

test("migration imports models routes roles limits capabilities docs rules refs", async (t) => {
  const store = tempStore(t);
  let n = 0;
  const result = await migrateLegacyConfig({
    text: legacy,
    providers: [sshProvider],
    store,
    makeId: () => `id${++n}`,
    now: () => "2026-12-26T00:00:00.000Z",
  });
  assert.equal(result.marker.status, "done");
  assert.ok(result.marker.sourceHash);
  const cloud = result.providers.find((p) => p.provider === "openai");
  assert.equal(cloud.apiBase, "https://api.example.com/v1");
  assert.deepEqual(cloud.models, ["cloud-model"]);
  assert.equal(cloud.secretRef, "${{ secrets.MY_CLOUD_KEY }}");
  assert.deepEqual(cloud.modelDetails["cloud-model"].roles, ["chat", "edit"]);
  assert.deepEqual(cloud.modelDetails["cloud-model"].capabilities, [
    "tool_use",
    "image_input",
  ]);
  assert.equal(cloud.modelDetails["cloud-model"].contextLength, 200000);
  assert.equal(cloud.modelDetails["cloud-model"].maxTokens, 8192);
  const plain = result.providers.find((p) => p.provider === "groq");
  assert.ok(plain.secretRef.startsWith("${{ secrets.DESKTOP_"));
  assert.equal(
    store.get(plain.secretRef.match(/secrets\.([A-Z0-9_]+)/)[1]),
    DUMMY,
  );
  assert.ok(!JSON.stringify(result.providers).includes(DUMMY));
  assert.ok(!JSON.stringify(result.appConfig).includes(DUMMY));
  const ssh = result.providers.find((p) => p.ssh);
  assert.equal(ssh.discoveredModels, undefined);
  assert.deepEqual(ssh.models, []);
  assert.deepEqual(result.appConfig.docs, [
    { name: "Docs", startUrl: "https://docs.example.com" },
  ]);
  assert.equal(result.appConfig.rules[0].uses, "file://./rules.md");
  assert.equal(result.appConfig.experimental.autoCompactEnabled, false);
  assert.equal(result.appConfig.importedModels[0].provider, "someprovider");
  assert.equal(
    result.appConfig.importedModels[0].apiKey,
    "${{ secrets.OTHER_KEY }}",
  );
  const yaml = parseYaml(
    appConfigYaml(
      result.providers,
      store,
      "http://localhost:11434",
      result.appConfig,
    ),
  );
  assert.ok(yaml.models.some((m) => m.model === "AUTODETECT" && !m.origin));
  assert.ok(!yaml.models.some((m) => m.origin === "ssh"));
  assert.ok(!JSON.stringify(yaml).includes("remote-model:latest"));
  assert.deepEqual(yaml.docs, result.appConfig.docs);
});

test("migration is idempotent and absent or malformed is ignored", async (t) => {
  const store = tempStore(t);
  let n = 0;
  const first = await migrateLegacyConfig({
    text: legacy,
    providers: [sshProvider],
    store,
    makeId: () => `id${++n}`,
  });
  const second = await migrateLegacyConfig({
    text: legacy,
    providers: first.providers,
    appConfig: first.appConfig,
    store,
    makeId: () => `id${++n}`,
  });
  assert.equal(second.providers.length, first.providers.length);
  assert.deepEqual(
    second.providers.map((p) => p.models),
    first.providers.map((p) => p.models),
  );
  const absent = await migrateLegacyConfig({
    text: undefined,
    providers: [],
    store,
    makeId: () => "x",
  });
  assert.equal(absent.marker.status, "absent");
  assert.equal(absent.changed, false);
  const malformed = await migrateLegacyConfig({
    text: "models: [unclosed",
    providers: [],
    store,
    makeId: () => "x",
  });
  assert.equal(malformed.marker.status, "malformed");
  assert.deepEqual(malformed.providers, []);
  assert.ok(malformed.marker.warnings.length);
});

test("plaintext key without keychain is warned and skipped, never stored", async (t) => {
  const store = tempStore(t, false);
  const result = await migrateLegacyConfig({
    text: legacy,
    providers: [],
    store,
    makeId: () => "id1",
  });
  const plain = result.providers.find((p) => p.provider === "groq");
  assert.equal(plain.secretRef, undefined);
  assert.ok(
    result.marker.warnings.some((w) => w.includes("Skipped plaintext")),
  );
  assert.ok(!JSON.stringify(result).includes(DUMMY));
});
