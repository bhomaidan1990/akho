import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";

import {
  hideConfigSecrets,
  saveConfigText,
} from "../src/main/configSecrets.ts";
import { SecretStore } from "../src/main/secretStore.ts";

const CONFIG = `name: mine
models:
  # apiKey: fake-commented
  - name: A
    provider: openai
    model: gpt
    apiKey: "fake-a"   # my key
    requestOptions:
      headers:
        Authorization: Bearer fake-header
  - { name: B, provider: openai, model: b, apiKey: fake-b }
  - name: C
    apiKey: \${{ secrets.C_KEY }}
    contextLength: 100
mcpServers:
  - name: s
    env:
      GITHUB_TOKEN: |
        fake-block
      DEBUG: "1"
`;

function newStore(t: TestContext, encryptionAvailable = true) {
  const dir = mkdtempSync(join(tmpdir(), "continue-config-secrets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const flip = (text: string) =>
    [...text].map((c) => String.fromCharCode(c.charCodeAt(0) ^ 0x5a)).join("");
  const store = new SecretStore(
    join(dir, "secrets.json"),
    {
      encryptionAvailable,
      encryptStringAsync: async (s) => Buffer.from(flip(s)),
      decryptStringAsync: async (b) => ({ result: flip(b.toString()) }),
    },
    {},
  );
  return { store, file: join(dir, "secrets.json") };
}

const save = async (
  store: SecretStore,
  text: string,
  current = "",
  hidden = new Map<string, string>(),
) => {
  let written: string | undefined;
  const result = await saveConfigText({
    text,
    hidden,
    current,
    store,
    write: (next) => {
      written = next;
    },
  });
  return { ...result, written };
};

test("no plaintext key reaches the editor and an unchanged save is byte-identical", async (t) => {
  const { store } = newStore(t);
  const { text, hidden } = hideConfigSecrets(CONFIG);
  assert.doesNotMatch(text, /fake-/);
  assert.equal(hidden.size, 5);
  assert.match(text, /# my key/);
  assert.match(text, /\$\{\{ secrets\.C_KEY \}\}/);
  assert.match(text, /DEBUG: "1"/);
  assert.equal(parse(text).models.length, 3);
  const { written, moved } = await save(store, text, CONFIG, hidden);
  assert.equal(written, CONFIG);
  assert.equal(moved, 0);
  assert.deepEqual(store.names(), []);
});

test("keys are hidden in a file that is not valid YAML", () => {
  assert.doesNotMatch(
    hideConfigSecrets("models: [\n  apiKey: fake-a\n  token: fake-b\n").text,
    /fake-/,
  );
});

test("a newly typed key goes to the keychain and only a reference is written", async (t) => {
  const { store, file } = newStore(t);
  const { text, hidden } = hideConfigSecrets(CONFIG);
  const edited = text.replace(
    "    contextLength: 100",
    "    contextLength: 100\n  - name: D\n    apiKey: fake-new\n  - name: E\n    apiKey: fake-other",
  );
  const { written, moved } = await save(store, edited, CONFIG, hidden);
  assert.equal(moved, 2);
  assert.doesNotMatch(written!, /fake-(new|other)/);
  assert.match(written!, /apiKey: "fake-a"/);
  const names = parse(written!)
    .models.slice(3)
    .map(
      (model: { apiKey: string }) =>
        /^\$\{\{ secrets\.(\w+) \}\}$/.exec(model.apiKey)![1],
    );
  assert.deepEqual(
    names.map((name: string) => store.get(name)),
    ["fake-new", "fake-other"],
  );
  assert.doesNotMatch(readFileSync(file, "utf8"), /fake-/);
});

test("two different keys of the same entry name do not overwrite each other", async (t) => {
  const { store } = newStore(t);
  await save(store, "models:\n  - apiKey: fake-1\n  - apiKey: fake-2\n");
  assert.deepEqual(
    store.names().map((name) => store.get(name)),
    ["fake-1", "fake-2"],
  );
});

test("without a keychain a new key is refused, other edits still save", async (t) => {
  const { store } = newStore(t, false);
  const { text, hidden } = hideConfigSecrets(CONFIG);
  await assert.rejects(
    () => save(store, `${text}token: fake-new\n`, CONFIG, hidden),
    (error: Error) =>
      /no system keychain/.test(error.message) && !/fake-/.test(error.message),
  );
  const { written } = await save(
    store,
    text.replace("name: mine", "name: yours"),
    CONFIG,
    hidden,
  );
  assert.equal(written, CONFIG.replace("name: mine", "name: yours"));
});

test("a failed write leaves the keychain as it was", async (t) => {
  const { store } = newStore(t);
  await assert.rejects(
    () =>
      saveConfigText({
        text: "name: x\napiKey: fake-new\n",
        hidden: new Map(),
        current: "",
        store,
        write: () => {
          throw new Error("disk full");
        },
      }),
    /disk full/,
  );
  assert.deepEqual(store.names(), []);
});

test("an unknown hidden key is refused instead of written", async (t) => {
  const { store } = newStore(t);
  const { text } = hideConfigSecrets(CONFIG);
  await assert.rejects(() => save(store, text, CONFIG), /no longer known/);
});
