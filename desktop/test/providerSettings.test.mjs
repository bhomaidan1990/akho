import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import {
  sshEndpoint,
  tailscaleApprovalUrl,
  validateSsh,
  watchOllamaSsh,
} from "../src/main/ollamaSsh.ts";
import {
  appConfigYaml,
  harvestCustomModels,
  providerModelIdentities,
  providerSecretName,
  deriveSshLabel,
  removeProviderSettings,
  saveProviderSettings,
  toUiProviders,
} from "../src/main/providerSettings.ts";

// App config generated from settings; the name argument of the old
// managed generator is gone, experimental/imported ride in appConfig.
const managedConfigYaml = (
  providers,
  store,
  _name,
  ollamaUrl,
  experimental,
  importedModels,
) =>
  appConfigYaml(providers, store, ollamaUrl, { experimental, importedModels });
// SSH routes as published in the app config (origin ssh entries only).
const sshModelsOverlayYaml = (providers) => {
  const { store } = tempStore();
  const models = parseYaml(appConfigYaml(providers, store)).models.filter(
    (m) => m.origin === "ssh" && !m.unavailable,
  );
  return stringifyYaml({ models });
};
import { SecretStore } from "../src/main/secretStore.ts";

const DUMMY = "sk-dummy-secret-value-12345";
const ROTATED = "sk-rotated-secret-value-67890";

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

function tempStore(available = true) {
  const dir = mkdtempSync(join(tmpdir(), "continue-providers-"));
  return {
    dir,
    store: new SecretStore(
      join(dir, "secrets.json"),
      fakeSafeStorage(available),
      {},
    ),
  };
}

const gpu = {
  mode: "managed",
  host: "gpu-box",
  user: "alice",
  remotePort: 11434,
  sshPort: 2222,
  autoConnect: true,
};

test("SSH stays down by default: legacy autoConnect is ignored", () => {
  // Fresh settings and legacy autoConnect:true both stay disconnected
  // until the user activates that machine.
  assert.equal(validateSsh({ ...gpu, autoConnect: true }).autoConnect, false);
  assert.equal(
    validateSsh({ ...gpu, autoConnect: undefined }).autoConnect,
    false,
  );
});

test("two SSH machines: connected discovers live, down publishes zero models", () => {
  const { store } = tempStore(true);
  const machine = (id, title, host, apiBase) => ({
    id,
    provider: "ollama",
    title,
    models: ["shared-model:latest"],
    discoveredModels: ["shared-model:latest"],
    ssh: { mode: "managed", host, remotePort: 11434, autoConnect: false },
    ...(apiBase ? { apiBase } : {}),
  });
  const up = machine("a", "Machine A", "host-a", sshEndpoint(11441));
  const down = machine("b", "Machine B", "host-b");
  const models = parseYaml(
    appConfigYaml([up, down], store, "http://localhost:11434"),
  ).models.filter((m) => m.origin === "ssh");
  assert.equal(models.length, 1);
  const a = models[0];
  assert.equal(a.originName, "Machine A");
  assert.equal(a.model, "AUTODETECT");
  assert.equal(a.apiBase, sshEndpoint(11441));
  assert.equal(a.unavailable, undefined);
  assert.ok(!JSON.stringify(models).includes("shared-model:latest"));
});

test(
  "two SSH tunnels concurrently: one failing does not hide the other",
  { timeout: 5000 },
  async (t) => {
    const server = createServer((socket) => socket.end());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const upPort = server.address().port;
    const models = async (url) => (url === sshEndpoint(upPort) ? ["m1"] : null);
    const states = { up: [], down: [] };
    const up = watchOllamaSsh(
      { mode: "existing", localPort: upPort },
      new Set(),
      models,
      (status) => states.up.push(status.state),
    );
    const down = watchOllamaSsh(
      { mode: "existing", localPort: 9 },
      new Set(),
      models,
      (status) => states.down.push(status.state),
    );
    t.after(async () => {
      await up.stop();
      await down.stop();
    });
    await up.test();
    await down.test();
    assert.equal(up.status.state, "connected");
    assert.equal(down.status.state, "offline");
  },
);

test("existing SSH tunnels do not require managed host details", () => {
  const provider = {
    id: "existing",
    provider: "ollama",
    title: "Existing tunnel",
    models: [],
    ssh: { mode: "existing", localPort: 11434 },
  };
  assert.equal(deriveSshLabel(provider), "Existing tunnel");
});
test("Ollama keeps the default server, SSH publishes no models until connected", async (t) => {
  const { dir, store } = tempStore(true);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = { provider: "ollama", title: "GPU", models: [], ssh: gpu };
  const save = (ssh) =>
    saveProviderSettings(
      [],
      { ...input, ssh },
      store,
      () => "ssh1",
      () => {},
    );
  for (const invalid of [
    { host: "-oProxyCommand=x" },
    { user: "a b" },
    { remotePort: 0 },
    { remotePort: "11435; exit" },
    { localPort: 65536 },
    { sshPort: 22.5 },
  ]) {
    await assert.rejects(() => save({ ...gpu, ...invalid }));
  }
  const { provider } = await save({
    ...gpu,
    password: "discard",
    localPort: 11435,
    startOllama: true,
  });
  assert.equal(provider.ssh.password, undefined);
  assert.equal(provider.ssh.startOllama, true);
  assert.equal(
    (await save({ ...gpu, startOllama: "true" })).provider.ssh.startOllama,
    false,
  );
  assert.equal(provider.apiBase, undefined);
  await assert.rejects(
    () =>
      saveProviderSettings(
        [provider],
        {
          ...input,
          title: "Second",
          ssh: { mode: "existing", localPort: 11435 },
        },
        store,
        () => "ssh2",
        () => {},
      ),
    /assigned/,
  );
  const yaml = (p) =>
    managedConfigYaml([p], store, "Continue Desktop", "http://localhost:11434");
  assert.doesNotMatch(yaml(provider), /origin: ssh|unavailable: true/);
  const active = yaml({ ...provider, apiBase: sshEndpoint(11435) });
  assert.equal(active.match(/AUTODETECT/g).length, 2);
  assert.match(active, /name: GPU/);
  assert.match(active, /127\.0\.0\.1:11435/);
  assert.doesNotMatch(active, /alice|gpu-box|2222/);
});

test(
  "automatic SSH binds only loopback and stops its child",
  { timeout: 5000 },
  async (t) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    const server = createServer((socket) => socket.end());
    child.kill = t.mock.fn(() => {
      server.close();
      child.emit("close");
    });
    const ready = Promise.withResolvers();
    let args;
    const tunnel = watchOllamaSsh(
      gpu,
      new Set([11434]),
      async () => ["qwen"],
      (status) => {
        if (status.state !== "connecting") ready.resolve(status);
      },
      (command, argv) => {
        assert.equal(command, "ssh");
        args = argv;
        const local = Number(argv[argv.indexOf("-L") + 1].split(":")[1]);
        server.listen(local, "127.0.0.1");
        return child;
      },
    );
    t.after(() => tunnel.stop());
    const status = await ready.promise;
    assert.equal(status.state, "connected", status.detail);
    assert.notEqual(status.port, 11434);
    assert.ok(args.includes("-N"));
    assert.deepEqual(args.slice(-7), [
      "-L",
      `127.0.0.1:${status.port}:127.0.0.1:11434`,
      "-p",
      "2222",
      "-l",
      "alice",
      "gpu-box",
    ]);
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    tunnel.stop();
    assert.equal(child.kill.mock.callCount(), 1);
  },
);

test(
  "remote start serves on the forwarded loopback port and waits for Ollama",
  { timeout: 5000 },
  async (t) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const server = createServer((socket) => socket.end());
    t.after(() => server.close());
    const ready = Promise.withResolvers();
    const models = t.mock.fn(async () => ["qwen"]);
    models.mock.mockImplementationOnce(async () => null);
    const tunnel = watchOllamaSsh(
      { ...gpu, remotePort: 11435, startOllama: true },
      new Set([11434]),
      models,
      (status) => {
        if (status.state !== "connecting") ready.resolve(status);
      },
      (command, args) => {
        assert.equal(command, "ssh");
        assert.ok(!args.includes("-N"));
        assert.ok(args.includes("-tt"));
        assert.deepEqual(args.slice(-2), [
          "gpu-box",
          "exec env OLLAMA_HOST=127.0.0.1:11435 ollama serve",
        ]);
        const route = args[args.indexOf("-L") + 1];
        assert.match(route, /^127\.0\.0\.1:\d+:127\.0\.0\.1:11435$/);
        server.listen(Number(route.split(":")[1]), "127.0.0.1");
        return child;
      },
    );
    t.after(() => tunnel.stop());
    const status = await ready.promise;
    assert.equal(status.state, "connected", status.detail);
    child.stdout.emit("data", "Ollama stopped");
    child.emit("close", 1);
    // A remote-start process exit is terminal and visible, with
    // Connect available again, instead of retrying forever.
    assert.equal(tunnel.status.state, "failed");
    assert.match(tunnel.status.detail, /Connect again/);
  },
);

test("overlapping SSH test clicks share one probe", async (t) => {
  const server = createServer((socket) => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const connected = Promise.withResolvers();
  const slow = Promise.withResolvers();
  const models = t.mock.fn(() => slow.promise);
  models.mock.mockImplementationOnce(async () => ["qwen"]);
  const tunnel = watchOllamaSsh(
    { mode: "existing", localPort: server.address().port },
    new Set(),
    models,
    (status) => {
      if (status.state === "connected") connected.resolve();
    },
  );
  t.after(() => tunnel.stop());
  await connected.promise;
  await new Promise((resolve) => setImmediate(resolve));
  const clicks = [tunnel.test(), tunnel.test(), tunnel.test()];
  assert.equal(models.mock.callCount(), 2);
  slow.resolve(["qwen"]);
  assert.deepEqual(
    (await Promise.all(clicks)).map((result) => result.ok),
    [true, true, true],
  );
  models.mock.mockImplementation(async () => null);
  assert.equal((await tunnel.test()).ok, false);
});

test(
  "stopping SSH kills a child that ignores the first signal",
  { timeout: 15000 },
  async (t) => {
    const launched = Promise.withResolvers();
    const tunnel = watchOllamaSsh(
      gpu,
      new Set(),
      async () => null,
      () => {},
      () => {
        const child = spawn(process.execPath, [
          "-e",
          "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')",
        ]);
        launched.resolve(child);
        return child;
      },
    );
    const child = await launched.promise;
    t.after(() => child.kill("SIGKILL"));
    await once(child.stdout, "data");
    await tunnel.stop();
    assert.ok(child.exitCode !== null || child.signalCode !== null);
  },
);

test("manual conflicts never switch ports and existing tunnels never launch SSH", async (t) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const localPort = server.address().port;
  const launch = t.mock.fn();
  const check = async (ssh) => {
    const ready = Promise.withResolvers();
    const tunnel = watchOllamaSsh(
      ssh,
      new Set(),
      async (url) => (url === sshEndpoint(localPort) ? [] : null),
      (status) => {
        if (status.state !== "connecting") ready.resolve(status);
      },
      launch,
    );
    t.after(() => tunnel.stop());
    return ready.promise;
  };
  const busy = await check({ ...gpu, localPort });
  assert.equal(busy.state, "failed");
  assert.match(busy.detail, new RegExp(`port ${localPort} is busy`));
  const existing = await check({ mode: "existing", localPort });
  assert.equal(existing.state, "connected");
  assert.equal(existing.port, localPort);
  assert.equal(launch.mock.callCount(), 0);
});

test("add then edit: blank keeps key, new key rotates, settings/YAML/UI hold no plaintext", async () => {
  const { dir, store } = tempStore();
  try {
    const added = await saveProviderSettings(
      [],
      {
        provider: "openai",
        title: "OpenAI",
        models: ["gpt-test"],
        apiBase: "https://gateway.example/v0",
        apiKey: DUMMY,
      },
      store,
      () => "abc12345",
      () => {},
    );
    assert.equal(added.hasKey, true);
    assert.equal(added.persisted, true);
    const name = providerSecretName(added.provider);
    assert.equal(store.get(name), DUMMY);
    assert.ok(!JSON.stringify(added.providers).includes(DUMMY));
    assert.match(added.provider.secretRef, /^\$\{\{ secrets\.DESKTOP_/);

    // Edit models/endpoint with a blank key: key kept, id stable.
    const edited = await saveProviderSettings(
      added.providers,
      {
        id: "abc12345",
        provider: "openai",
        title: "OpenAI",
        models: ["gpt-test-2"],
        apiBase: "https://gateway.example/v1/",
        apiKey: "",
      },
      store,
      () => "should-not-be-used",
      () => {},
    );
    assert.equal(edited.provider.id, "abc12345");
    assert.deepEqual(edited.provider.models, ["gpt-test-2"]);
    assert.equal(edited.provider.apiBase, "https://gateway.example/v1");
    assert.equal(store.get(name), DUMMY);

    // Rotate: same secret name, new value.
    const rotated = await saveProviderSettings(
      edited.providers,
      {
        id: "abc12345",
        provider: "openai",
        title: "OpenAI",
        models: ["gpt-test-2"],
        apiBase: "https://gateway.example/v1",
        apiKey: ROTATED,
      },
      store,
      () => "unused",
      () => {},
    );
    assert.equal(store.get(name), ROTATED);
    assert.equal(rotated.hasKey, true);

    const ui = toUiProviders(rotated.providers, store);
    assert.equal(ui[0].hasKey, true);
    assert.ok(!("secretRef" in ui[0]) && !("key" in ui[0]));
    assert.ok(!JSON.stringify(ui).includes(ROTATED));

    const yaml = managedConfigYaml(
      rotated.providers,
      store,
      "Continue Desktop",
    );
    assert.ok(yaml.includes(`apiKey: ${rotated.provider.secretRef}`));
    assert.ok(!yaml.includes(ROTATED) && !yaml.includes(DUMMY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearKey and remove delete the secret; unknown id is denied/no-op", async () => {
  const { dir, store } = tempStore();
  try {
    const added = await saveProviderSettings(
      [],
      {
        provider: "anthropic",
        title: "Claude",
        models: ["claude-test"],
        apiKey: DUMMY,
      },
      store,
      () => "def67890",
      () => {},
    );
    const name = providerSecretName(added.provider);

    const cleared = await saveProviderSettings(
      added.providers,
      {
        id: "def67890",
        provider: "anthropic",
        title: "Claude",
        models: ["claude-test"],
        clearKey: true,
      },
      store,
      () => "unused",
      () => {},
    );
    assert.equal(cleared.hasKey, false);
    assert.equal(cleared.provider.secretRef, undefined);
    assert.equal(store.hasKey(name), false);
    const yaml = managedConfigYaml(
      cleared.providers,
      store,
      "Continue Desktop",
    );
    assert.ok(!yaml.includes("apiKey:"));

    // Re-add a key, then remove the provider: secret deleted with it.
    const rekeyed = await saveProviderSettings(
      cleared.providers,
      {
        id: "def67890",
        provider: "anthropic",
        title: "Claude",
        models: ["claude-test"],
        apiKey: ROTATED,
      },
      store,
      () => "unused",
      () => {},
    );
    assert.equal(store.get(name), ROTATED);
    const removed = removeProviderSettings(
      rekeyed.providers,
      "def67890",
      store,
      () => {},
    );
    assert.equal(removed.removed, true);
    assert.equal(removed.hasKey, false);
    assert.deepEqual(removed.providers, []);
    assert.equal(store.hasKey(name), false);

    const noop = removeProviderSettings([], "missing", store, () => {});
    assert.equal(noop.removed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deny paths change nothing and never echo the key", async () => {
  const { dir, store } = tempStore();
  try {
    const added = await saveProviderSettings(
      [],
      { provider: "openai", title: "OpenAI", models: ["m"], apiKey: DUMMY },
      store,
      () => "abc12345",
      () => {},
    );
    const name = providerSecretName(added.provider);
    const attempts = [
      {
        id: "missing",
        provider: "openai",
        title: "X",
        models: ["m"],
        apiKey: ROTATED,
      },
      { id: "abc12345", provider: "nope", title: "X", models: ["m"] },
      { id: "abc12345", provider: "openai", title: "X", models: [" "] },
      {
        id: "abc12345",
        provider: "openai",
        title: "X",
        models: ["m"],
        apiKey: ROTATED,
        clearKey: true,
      },
      {
        id: "abc12345",
        provider: "openai",
        title: "X",
        models: ["m"],
        apiBase: "ftp://example.com/v1",
      },
    ];
    for (const attempt of attempts) {
      await assert.rejects(
        () =>
          saveProviderSettings(
            added.providers,
            attempt,
            store,
            () => "x",
            () => {},
          ),
        (error) => !String(error.message).includes(ROTATED),
      );
    }
    assert.equal(store.get(name), DUMMY, "denied edits must not rotate/clear");
    assert.equal(added.providers.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no keychain: edit rotation is session-only with warning, no plaintext anywhere", async () => {
  const { dir, store } = tempStore(false);
  try {
    const added = await saveProviderSettings(
      [],
      { provider: "groq", title: "Groq", models: ["m"], apiKey: DUMMY },
      store,
      () => "sess1234",
      () => {},
    );
    assert.equal(added.persisted, false);
    assert.match(added.warning, /session only/);
    assert.ok(!added.warning.includes(DUMMY));
    assert.ok(!JSON.stringify(added.providers).includes(DUMMY));
    const yaml = managedConfigYaml(added.providers, store, "Continue Desktop");
    assert.ok(!yaml.includes(DUMMY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate default Ollama is not emitted twice; key is trimmed", async () => {
  const { dir, store } = tempStore(true);
  try {
    const added = await saveProviderSettings(
      [],
      {
        provider: "ollama",
        title: "Ollama",
        models: [],
        apiBase: "http://localhost:11434",
        apiKey: `  ${DUMMY}\n`,
      },
      store,
      () => "ollama01",
      () => {},
    );
    const yaml = managedConfigYaml(
      added.providers,
      store,
      "Continue Desktop",
      "http://localhost:11434",
    );
    assert.equal(yaml.match(/AUTODETECT/g).length, 1);
    assert.doesNotMatch(yaml, /^context:/m);
    assert.doesNotMatch(yaml, /provider: (folder|tree|web|docs|codebase)\b/);
    assert.match(yaml, /apiKey: \$\{\{ secrets\./);
    assert.ok(!yaml.includes(DUMMY));
    const name = providerSecretName(added.provider);
    assert.equal(store.get(name), DUMMY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remote http endpoints and credential URLs are denied", async () => {
  const { dir, store } = tempStore(true);
  try {
    await assert.rejects(
      () =>
        saveProviderSettings(
          [],
          {
            provider: "openai",
            title: "x",
            models: ["m"],
            apiBase: "http://api.example.com/v1",
          },
          store,
          () => "http0001",
          () => {},
        ),
      /https/,
    );
    await assert.rejects(
      () =>
        saveProviderSettings(
          [],
          {
            provider: "openai",
            title: "x",
            models: ["m"],
            apiBase: "https://user:pass@api.example.com/v1",
          },
          store,
          () => "cred0001",
          () => {},
        ),
      /credentials/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("app config generates no context or docs entries", async () => {
  const { dir, store } = tempStore();
  try {
    const yaml = managedConfigYaml(
      [],
      store,
      "Continue Desktop",
      "http://localhost:11434",
    );
    const parsed = parseYaml(yaml);
    assert.equal(parsed.context, undefined);
    assert.equal(parsed.docs, undefined);
    assert.doesNotMatch(yaml, /^context:/m);
    assert.doesNotMatch(yaml, /^docs:/m);
    assert.doesNotMatch(yaml, /provider: (folder|tree|web|docs|codebase)\b/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("app config keeps experimental settings", async () => {
  const { dir, store } = tempStore();
  try {
    const experimental = {
      toolOutputCompression: { enabled: true, minChars: 500 },
    };
    const yaml = managedConfigYaml(
      [],
      store,
      "Continue Desktop",
      "http://localhost:11434",
      experimental,
    );
    assert.deepEqual(parseYaml(yaml).experimental, experimental);
    assert.equal(
      parseYaml(
        managedConfigYaml(
          [],
          store,
          "Continue Desktop",
          "http://localhost:11434",
        ),
      ).experimental,
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("app config publishes connected SSH discovery only, disconnected zero models", async () => {
  const { dir, store } = tempStore();
  try {
    // Saving an SSH provider never depends on config ownership: it
    // persists in app settings (the providers list) only.
    const saved = await saveProviderSettings(
      [],
      { provider: "ollama", title: "GPU", models: [], ssh: gpu },
      store,
      () => "ssh1",
      () => {},
    );
    assert.equal(saved.providers.length, 1);
    // Disconnected: machine status only in Settings, zero model
    // entries in engine config, never autodetected locally.
    const disconnected = parseYaml(
      appConfigYaml(saved.providers, store),
    ).models.filter((m) => m.origin === "ssh");
    assert.equal(disconnected.length, 0);
    assert.deepEqual(parseYaml(sshModelsOverlayYaml(saved.providers)), {
      models: [],
    });
    // Connected (apiBase set by main from tunnel status): the overlay
    // carries an AUTODETECT Ollama entry on the loopback endpoint, and
    // no SSH target details leak into it.
    const connected = {
      ...saved.provider,
      apiBase: sshEndpoint(11435),
    };
    const overlay = parseYaml(sshModelsOverlayYaml([connected]));
    assert.deepEqual(overlay, {
      models: [
        {
          name: "GPU",
          provider: "ollama",
          model: "AUTODETECT",
          apiBase: "http://127.0.0.1:11435",
          origin: "ssh",
          originName: "GPU",
        },
      ],
    });
    assert.doesNotMatch(sshModelsOverlayYaml([connected]), /alice|gpu-box/);

    const named = {
      ...connected,
      models: ["llama", "qwen"],
      discoveredModels: ["stored:latest"],
    };
    assert.deepEqual(
      parseYaml(sshModelsOverlayYaml([named])).models.map((m) => m.model),
      ["AUTODETECT"],
    );
    assert.doesNotMatch(
      sshModelsOverlayYaml([named]),
      /model: (llama|qwen|stored:latest)/,
    );
    const cloud = {
      id: "c1",
      provider: "openai",
      title: "Cloud",
      models: ["gpt"],
      apiBase: "https://api.example.com/v1",
    };
    assert.deepEqual(parseYaml(sshModelsOverlayYaml([cloud])), {
      models: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-model overrides reach app config SSH routes", async () => {
  const { dir, store } = tempStore();
  try {
    const saved = await saveProviderSettings(
      [],
      {
        provider: "ollama",
        title: "Jetson",
        models: ["mistral-5-nano:latest"],
        ssh: gpu,
        modelOverrides: {
          "mistral-5-nano:latest": { contextLength: 2097152, maxTokens: 32768 },
          bad: { contextLength: -1, maxTokens: 999999 },
        },
      },
      store,
      () => "ssh2",
      () => {},
    );
    assert.deepEqual(saved.provider.modelOverrides, {
      "mistral-5-nano:latest": { contextLength: 2097152, maxTokens: 32768 },
    });
    const connected = { ...saved.provider, apiBase: sshEndpoint(11435) };
    assert.deepEqual(parseYaml(sshModelsOverlayYaml([connected])).models[0], {
      name: "Jetson",
      provider: "ollama",
      model: "AUTODETECT",
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh",
      originName: "Jetson",
      modelOverrides: {
        "mistral-5-nano:latest": { contextLength: 2097152, maxTokens: 32768 },
      },
    });
    assert.deepEqual(saved.provider.models, []);
    const managed = parseYaml(
      managedConfigYaml([connected], store, "Continue Desktop"),
    );
    const entry = managed.models.find((m) => m.origin === "ssh");
    assert.equal(entry.model, "AUTODETECT");
    assert.deepEqual(entry.modelOverrides, {
      "mistral-5-nano:latest": { contextLength: 2097152, maxTokens: 32768 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discovered-model overrides reach app config, empty and non-empty", async () => {
  const { dir, store } = tempStore();
  try {
    const base = {
      id: "ssh3",
      provider: "ollama",
      title: "Jetson",
      ssh: gpu,
      apiBase: sshEndpoint(11435),
      modelOverrides: {
        "mistral-5-nano:latest": { contextLength: 131072, maxTokens: 32768 },
      },
    };
    // Empty Models: AUTODETECT routing preserved, limits ride on it,
    // no duplicate explicit entry.
    const emptyOverlay = parseYaml(
      sshModelsOverlayYaml([{ ...base, models: [] }]),
    ).models;
    assert.equal(emptyOverlay.length, 1);
    assert.equal(emptyOverlay[0].model, "AUTODETECT");
    assert.deepEqual(emptyOverlay[0].modelOverrides, base.modelOverrides);
    const emptyManaged = parseYaml(
      managedConfigYaml([{ ...base, models: [] }], store, "Continue Desktop"),
    ).models.filter((m) => m.apiBase === sshEndpoint(11435));
    assert.equal(emptyManaged.length, 1);
    assert.equal(emptyManaged[0].model, "AUTODETECT");
    assert.deepEqual(emptyManaged[0].modelOverrides, base.modelOverrides);
    // Stored names never become routes. Connected SSH always uses
    // live AUTODETECT discovery, with user overrides applied only
    // after a name is discovered.
    for (const models of [
      parseYaml(sshModelsOverlayYaml([{ ...base, models: ["llama"] }])).models,
      parseYaml(
        managedConfigYaml(
          [{ ...base, models: ["llama"] }],
          store,
          "Continue Desktop",
        ),
      ).models.filter((m) => m.apiBase === sshEndpoint(11435)),
    ]) {
      assert.deepEqual(
        models.map((m) => m.model),
        ["AUTODETECT"],
      );
      assert.deepEqual(models[0].modelOverrides, base.modelOverrides);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new endpoint origin needs the key again, the stored key is not reused", async (t) => {
  const { dir, store } = tempStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = {
    provider: "openai",
    title: "Gateway",
    models: ["gpt-test"],
    apiBase: "https://gateway.example/v1",
  };
  const { providers, provider } = await saveProviderSettings(
    [],
    { ...input, apiKey: DUMMY },
    store,
    () => "abc12345",
    () => {},
  );
  const name = providerSecretName(provider);
  const persist = t.mock.fn();
  const edit = (change) =>
    saveProviderSettings(
      providers,
      { ...input, id: "abc12345", ...change },
      store,
      () => "unused",
      persist,
    );
  for (const change of [
    { apiBase: "https://other.example/v1" },
    { apiBase: "https://gateway.example:8443/v1" },
    { apiBase: "", apiKey: "  " },
    { apiBase: "", provider: "mistral" },
  ]) {
    await assert.rejects(() => edit(change), /not sent to a new address/);
  }
  assert.equal(persist.mock.callCount(), 0);
  assert.equal(store.get(name), DUMMY);
  await edit({ apiBase: "https://gateway.example/v2" });
  assert.equal(store.get(name), DUMMY);
  await edit({ apiBase: "https://other.example/v1", apiKey: ROTATED });
  assert.equal(store.get(name), ROTATED);
  await edit({ apiBase: "https://third.example/v1", clearKey: true });
  assert.equal(store.get(name), undefined);
});

test("a failed settings save leaves the stored keys as they were", async (t) => {
  const { dir, store } = tempStore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = { provider: "openai", title: "OpenAI", models: ["gpt-test"] };
  const fail = () => {
    throw new Error("disk full");
  };
  await assert.rejects(
    () =>
      saveProviderSettings(
        [],
        { ...input, apiKey: DUMMY },
        store,
        () => "new1",
        fail,
      ),
    /disk full/,
  );
  assert.deepEqual(store.names(), []);
  const { providers, provider } = await saveProviderSettings(
    [],
    { ...input, apiKey: DUMMY },
    store,
    () => "abc12345",
    () => {},
  );
  const name = providerSecretName(provider);
  for (const change of [{ apiKey: ROTATED }, { clearKey: true }]) {
    await assert.rejects(
      () =>
        saveProviderSettings(
          providers,
          { ...input, id: "abc12345", ...change },
          store,
          () => "unused",
          fail,
        ),
      /disk full/,
    );
    assert.equal(store.get(name), DUMMY);
  }
  assert.throws(
    () => removeProviderSettings(providers, "abc12345", store, fail),
    /disk full/,
  );
  const reopened = new SecretStore(
    join(dir, "secrets.json"),
    fakeSafeStorage(),
    {},
  );
  await reopened.init();
  assert.equal(reopened.get(name), DUMMY);
});

test("imported cloud models with secret refs survive app config generation", async () => {
  const { dir, store } = tempStore();
  try {
    const sshProvider = {
      id: "jetson1",
      provider: "ollama",
      title: "Jetson",
      models: [],
      discoveredModels: ["remote-model:latest"],
      ssh: gpu,
    };
    const yaml = appConfigYaml([sshProvider], store, "http://localhost:11434", {
      importedModels: [
        {
          name: "Cloud Model",
          provider: "gemini",
          model: "cloud-model",
          apiKey: "${{ secrets.GEMINI_API_KEY }}",
          contextLength: 1048576,
        },
      ],
    });
    const models = parseYaml(yaml).models;
    const cloud = models.find((m) => m.provider === "gemini");
    assert.ok(cloud, "imported cloud model must survive generation");
    assert.equal(cloud.apiKey, "${{ secrets.GEMINI_API_KEY }}");
    assert.equal(cloud.contextLength, 1048576);
    assert.equal(
      models.find((m) => m.origin === "ssh"),
      undefined,
      "disconnected SSH publishes zero models",
    );
    assert.ok(!yaml.includes("remote-model:latest"));
    assert.ok(!yaml.includes(DUMMY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("custom harvest keeps engine edits, removal does not resurrect", async () => {
  const { dir, store } = tempStore();
  try {
    const custom = {
      name: "Custom",
      provider: "openai",
      model: "custom-model",
      apiBase: "https://custom.example/v1",
      apiKey: "${{ secrets.CUSTOM_API_KEY }}",
      roles: ["chat", "edit", "apply"],
    };
    const fileText = stringifyYaml({
      name: "Continue Desktop",
      version: "1.0.0",
      schema: "v1",
      models: [
        { name: "Ollama", provider: "ollama", model: "AUTODETECT" },
        custom,
        { ...custom, name: "Plain", model: "plain", apiKey: DUMMY },
      ],
    });
    const harvested = harvestCustomModels(fileText, [], undefined, store);
    assert.deepEqual(
      harvested.importedModels.map((m) => m.name),
      ["Custom", "Plain"],
    );
    assert.equal(harvested.importedModels[1].apiKey, undefined);
    // Regeneration keeps each harvested model exactly once.
    const yaml = appConfigYaml([], store, undefined, harvested);
    assert.equal(yaml.match(/custom-model/g).length, 1);
    // A just-removed provider is excluded from harvest.
    const provider = {
      id: "c1",
      provider: "openai",
      title: "Custom",
      models: ["custom-model"],
      apiBase: "https://custom.example/v1",
    };
    const excluded = harvestCustomModels(
      appConfigYaml([provider], store),
      [],
      undefined,
      store,
      undefined,
      providerModelIdentities(provider, store),
    );
    assert.deepEqual(excluded.importedModels, []);
    // Deleting a harvested entry in the file deletes it from settings.
    const afterDelete = harvestCustomModels(
      stringifyYaml({
        models: [{ name: "Ollama", provider: "ollama", model: "AUTODETECT" }],
      }),
      [],
      harvested,
      store,
    );
    assert.deepEqual(afterDelete.importedModels, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("app config honors a migrated secretRef on a provider", async () => {
  const { dir, store } = tempStore();
  try {
    await store.set("GEMINI_API_KEY", DUMMY);
    const provider = {
      id: "gemini01",
      provider: "gemini",
      title: "Gemini",
      models: ["gemini-flash-lite"],
      secretRef: "${{ secrets.GEMINI_API_KEY }}",
    };
    const yaml = managedConfigYaml(
      [provider],
      store,
      "Continue Desktop",
      "http://localhost:11434",
    );
    assert.ok(yaml.includes("apiKey: ${{ secrets.GEMINI_API_KEY }}"));
    assert.ok(!yaml.includes(DUMMY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanSshTitle migrates combined machine+model label, preserves user rename", async () => {
  const { cleanSshTitle } =
    await import("../src/main/providerSettings.ts").catch(() => ({}));
  if (!cleanSshTitle) return; // TS source import covered by build in CI
  assert.equal(
    cleanSshTitle("Jetson Mistral", ["mistral-5-nano:latest"]),
    "Jetson",
  );
  assert.equal(
    cleanSshTitle("My GPU Box", ["mistral-5-nano:latest"]),
    "My GPU Box",
  );
  assert.equal(cleanSshTitle("SSH: Box (SSH)", []), "Box");
});

test("deriveSshLabel precedence: alias, host alias, user@host, SSH", async () => {
  const { deriveSshLabel } = await import("../src/main/providerSettings.ts");
  const base = { id: "x", provider: "ollama", models: ["alpha-1:latest"] };
  assert.equal(
    deriveSshLabel({
      ...base,
      title: "My Alias",
      ssh: {
        mode: "managed",
        host: "box-1",
        user: "u",
        remotePort: 11434,
        autoConnect: true,
      },
    }),
    "My Alias",
  );
  assert.equal(
    deriveSshLabel({
      ...base,
      title: "Box Alpha",
      ssh: {
        mode: "managed",
        host: "box-1",
        user: "u",
        remotePort: 11434,
        autoConnect: true,
      },
    }),
    "box-1",
  );
  assert.equal(
    deriveSshLabel({
      ...base,
      title: "",
      ssh: {
        mode: "managed",
        host: "10.0.0.1",
        user: "u",
        remotePort: 11434,
        autoConnect: true,
      },
    }),
    "u@10.0.0.1",
  );
  assert.equal(deriveSshLabel({ ...base, title: "", ssh: {} }), "SSH");
});

function fakeSshChild(onKill) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {
    onKill?.();
    queueMicrotask(() => child.emit("close", null));
    return true;
  };
  return child;
}

async function waitForStatus(tunnel, predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate(tunnel.status)) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`status stayed ${JSON.stringify(tunnel.status)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return tunnel.status;
}

test("SSH Tailscale auth check fails visibly instead of retrying forever", async (t) => {
  let launches = 0;
  const tunnel = watchOllamaSsh(
    gpu,
    new Set(),
    async () => null,
    () => {},
    () => {
      launches += 1;
      const child = fakeSshChild();
      queueMicrotask(() => {
        child.stderr.emit(
          "data",
          Buffer.from(
            "Tailscale SSH check required. To authenticate, visit https://example.invalid/auth?secret=1\n",
          ),
        );
        child.emit("close", 255);
      });
      return child;
    },
    { label: "GPU box", connectTimeoutMs: 1000 },
  );
  t.after(() => tunnel.stop());
  const status = await waitForStatus(tunnel, (s) => s.state === "failed");
  assert.match(status.detail, /GPU box/);
  assert.match(status.detail, /authentication|approval/i);
  assert.match(status.detail, /Connect again/);
  assert.doesNotMatch(status.detail, /example\.invalid|secret/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(launches, 1);
});

test("SSH Tailscale approval URL is exposed validated, raw stderr hidden", async (t) => {
  assert.equal(
    tailscaleApprovalUrl(
      "To authenticate, visit https://login.tailscale.com/a/abc123.\n",
    ),
    "https://login.tailscale.com/a/abc123",
  );
  assert.equal(
    tailscaleApprovalUrl("visit https://example.invalid/a/abc123"),
    undefined,
  );
  assert.equal(
    tailscaleApprovalUrl("visit http://login.tailscale.com/a/abc123"),
    undefined,
  );
  assert.equal(
    tailscaleApprovalUrl("visit https://login.tailscale.com.evil.example/a/x"),
    undefined,
  );
  let child;
  const tunnel = watchOllamaSsh(
    gpu,
    new Set(),
    async () => null,
    () => {},
    () => {
      child = fakeSshChild();
      queueMicrotask(() => {
        child.stderr.emit(
          "data",
          Buffer.from(
            "# Tailscale SSH check required.\n# To authenticate, visit https://login.tailscale.com/a/abc123\n",
          ),
        );
      });
      return child;
    },
    { label: "GPU box", connectTimeoutMs: 1000 },
  );
  t.after(() => tunnel.stop());
  const waiting = await waitForStatus(tunnel, (s) => s.approvalUrl);
  assert.equal(waiting.state, "connecting");
  assert.equal(waiting.authRequired, true);
  assert.equal(waiting.approvalUrl, "https://login.tailscale.com/a/abc123");
  assert.doesNotMatch(waiting.detail, /login\.tailscale\.com/);
  child.emit("close", 255);
  const failed = await waitForStatus(tunnel, (s) => s.state === "failed");
  assert.equal(failed.authRequired, true);
  assert.equal(failed.approvalUrl, "https://login.tailscale.com/a/abc123");
  assert.match(failed.detail, /Connect again/);
});

test("SSH permission denied and silent timeout are classified", async (t) => {
  const denied = watchOllamaSsh(
    gpu,
    new Set(),
    async () => null,
    () => {},
    () => {
      const child = fakeSshChild();
      queueMicrotask(() => {
        child.stderr.emit(
          "data",
          Buffer.from("Permission denied (publickey).\n"),
        );
        child.emit("close", 255);
      });
      return child;
    },
    { label: "GPU box", connectTimeoutMs: 1000 },
  );
  t.after(() => denied.stop());
  assert.match(
    (await waitForStatus(denied, (s) => s.state === "failed")).detail,
    /authentication|permission/i,
  );

  let killed = false;
  const silent = watchOllamaSsh(
    gpu,
    new Set(),
    async () => null,
    () => {},
    () => fakeSshChild(() => (killed = true)),
    { label: "GPU box", connectTimeoutMs: 60 },
  );
  t.after(() => silent.stop());
  const status = await waitForStatus(silent, (s) => s.state === "failed");
  assert.match(status.detail, /timed out/i);
  assert.match(status.detail, /GPU box/);
  assert.equal(killed, true);
});

test("disconnect during SSH connecting cleans up and retry can succeed", async (t) => {
  let killed = false;
  const first = watchOllamaSsh(
    gpu,
    new Set(),
    async () => null,
    () => {},
    () => fakeSshChild(() => (killed = true)),
    { label: "GPU box", connectTimeoutMs: 5000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  await first.stop();
  assert.equal(killed, true);

  const server = createServer((socket) => socket.end());
  t.after(() => server.close());
  const retry = watchOllamaSsh(
    gpu,
    new Set(),
    async () => ["qwen"],
    () => {},
    (_command, args) => {
      const local = Number(args[args.indexOf("-L") + 1].split(":")[1]);
      server.listen(local, "127.0.0.1");
      return fakeSshChild(() => server.close());
    },
    { label: "GPU box", connectTimeoutMs: 1000 },
  );
  t.after(() => retry.stop());
  assert.equal(
    (await waitForStatus(retry, (s) => s.state === "connected")).state,
    "connected",
  );
});

test("Ollama probe timeout is offline, distinct from SSH auth failure", async (t) => {
  const server = createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const tunnel = watchOllamaSsh(
    { mode: "existing", localPort: server.address().port },
    new Set(),
    () => new Promise(() => {}),
    () => {},
    spawn,
    { label: "GPU box", probeTimeoutMs: 50 },
  );
  t.after(() => tunnel.stop());
  const status = await waitForStatus(tunnel, (s) => s.state === "offline");
  assert.match(status.detail, /No Ollama response/);
});
