import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { build } from "vite";

import { BrowserBroker } from "../../../desktop/src/main/browser/browserBroker.ts";
import {
  encodeNativeMessage,
  NativeMessageDecoder,
} from "../../../desktop/src/nativeHost/protocol.mjs";

const SOURCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src",
);
const INSTALLATION_ID = "7e0c3f49-16b2-44c9-85c1-a6d64d76f170";
const TIME_ORIGIN = 1_700_000_000_000;

let contentBundle;
let workerInstance = 0;

async function contentScript() {
  contentBundle ??= build({
    configFile: false,
    logLevel: "silent",
    publicDir: false,
    build: {
      write: false,
      minify: false,
      lib: {
        entry: path.join(SOURCE_DIR, "content.js"),
        formats: ["iife"],
        name: "continueContent",
      },
    },
  }).then((result) => [result].flat()[0].output[0].code);
  return await contentBundle;
}

function fakeIndexedDb() {
  const values = new Map();
  const request = (result) => {
    const pending = { result };
    queueMicrotask(() => pending.onsuccess?.());
    return pending;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const transaction = {
        objectStore: () => ({
          get: (key) => request(values.get(key)),
          put: (value, key) => values.set(key, value),
          delete: (key) => values.delete(key),
        }),
      };
      queueMicrotask(() => transaction.oncomplete?.());
      return transaction;
    },
  };
  return { open: () => request(db) };
}

function openPage(url, html) {
  const dom = new JSDOM(html, {
    url,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  dom.window.Element.prototype.getClientRects = () => [{}];
  let listener;
  dom.window.chrome = {
    runtime: {
      id: "extension",
      onMessage: { addListener: (value) => (listener = value) },
    },
  };
  return {
    window: dom.window,
    async inject() {
      if (!listener) dom.window.eval(await contentScript());
    },
    send(message) {
      if (!listener) throw new Error("Receiving end does not exist");
      return new Promise((resolve) =>
        listener(message, { id: "extension" }, (response) =>
          resolve(JSON.parse(JSON.stringify(response))),
        ),
      );
    },
  };
}

export async function until(predicate, message = "condition") {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

export async function createBridge(t, pages, overrides = {}) {
  const runtimeDirectory = await mkdtemp(path.join(os.tmpdir(), "cb-"));
  const previousRuntimeDirectory = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtimeDirectory;

  const tabs = pages.map(({ url, html, title = "Test page" }, index) => ({
    id: index + 1,
    url,
    title,
    active: index === 0,
    page: openPage(url, html),
  }));
  const secrets = new Map();
  const audit = [];
  const approvals = [];
  const pairingCodes = [];
  const events = [];
  const frames = [];
  const storage = {};
  let uiListener;
  let socket;

  const permissions = new Set();
  globalThis.indexedDB = fakeIndexedDb();
  globalThis.chrome = {
    runtime: {
      id: "extension",
      getURL: (path) => `chrome-extension://extension/${path}`,
      lastError: undefined,
      sendMessage: async (message) => {
        events.push(structuredClone(message));
      },
      onMessage: { addListener: (listener) => (uiListener = listener) },
      connectNative() {
        let onMessage;
        let onDisconnect;
        const deliver = (message) => queueMicrotask(() => onMessage(message));
        const port = {
          onMessage: { addListener: (listener) => (onMessage = listener) },
          onDisconnect: {
            addListener: (listener) => (onDisconnect = listener),
          },
          disconnect: () => {
            onDisconnect = undefined;
            socket?.destroy();
          },
          postMessage(message) {
            if (message.type === "bridge:discover") {
              deliver({
                type: "bridge:instances",
                instances: [{ installationId: INSTALLATION_ID, pid: 1 }],
              });
              return;
            }
            if (message.type === "bridge:connect") {
              const decoder = new NativeMessageDecoder();
              socket = createConnection(
                path.join(
                  runtimeDirectory,
                  "continue-browser",
                  "sockets",
                  INSTALLATION_ID + ".sock",
                ),
                () => deliver({ type: "bridge:connected" }),
              );
              socket.on("data", (chunk) => {
                for (const item of decoder.push(chunk)) {
                  if (item.type === "session:frame") frames.push(item);
                  onMessage(item);
                }
              });
              socket.on("close", () => onDisconnect?.());
              socket.on("error", () => undefined);
              return;
            }
            if (message.type === "session:frame") frames.push(message);
            socket.write(encodeNativeMessage(message));
          },
        };
        return port;
      },
    },
    storage: {
      local: {
        async get(defaults) {
          if (typeof defaults === "string") {
            return { [defaults]: storage[defaults] };
          }
          return Object.fromEntries(
            Object.entries(defaults).map(([key, value]) => [
              key,
              storage[key] ?? value,
            ]),
          );
        },
        async set(values) {
          Object.assign(storage, structuredClone(values));
        },
        async remove(key) {
          delete storage[key];
        },
      },
    },
    permissions: {
      contains: async ({ origins }) =>
        origins.every((origin) => permissions.has(origin)),
      remove: async ({ origins }) => {
        for (const origin of origins) permissions.delete(origin);
        return true;
      },
    },
    tabs: {
      query: async () => tabs,
      get: async (id) => tabs.find((tab) => tab.id === id),
      sendMessage: async (id, message) =>
        await tabs.find((tab) => tab.id === id).page.send(message),
    },
    scripting: {
      async executeScript({ target, files }) {
        const tab = tabs.find((item) => item.id === target.tabId);
        if (files) {
          await tab.page.inject();
          return [];
        }
        return [
          {
            result: {
              origin: new URL(tab.url).origin,
              documentTimeOrigin: TIME_ORIGIN,
            },
          },
        ];
      },
    },
  };

  const state = { auditFails: false, approve: async () => true };
  const broker = new BrowserBroker({
    installationId: INSTALLATION_ID,
    desktopVersion: "test",
    secretStore: {
      canPersist: true,
      set: async (name, value) => void secrets.set(name, value),
      get: (name) => secrets.get(name),
      names: () => [...secrets.keys()],
      delete: (name) => secrets.delete(name),
    },
    appendAudit: async (_project, entry) => {
      if (state.auditFails) throw new Error("audit disk failure");
      audit.push(entry);
    },
    showPairingCode: async (details) => {
      pairingCodes.push(details);
      await new Promise((resolve) =>
        details.signal.addEventListener("abort", resolve, { once: true }),
      );
    },
    confirmPairing: async () => true,
    confirmAction: async (request) => {
      approvals.push(request);
      return await state.approve(request);
    },
    ...overrides,
  });
  await broker.start();
  await import(`../../src/service_worker.js?instance=${++workerInstance}`);

  const extensionPage = {
    id: "extension",
    url: "chrome-extension://extension/src/popup.html",
  };
  const ui = async (type, data = {}, sender = extensionPage) => {
    const response = await new Promise((resolve) =>
      uiListener({ type, ...data }, sender, resolve),
    );
    if (!response.ok) throw new Error(response.error);
    return response.result;
  };
  const event = (type) =>
    until(() => events.find((item) => item.type === type), type);

  t.after(async () => {
    await ui("ui:disconnect").catch(() => undefined);
    await broker.stop();
    for (const tab of tabs) tab.page.window.close();
    process.env.XDG_RUNTIME_DIR = previousRuntimeDirectory;
    await rm(runtimeDirectory, { recursive: true, force: true });
  });

  const bridge = {
    broker,
    tabs,
    secrets,
    audit,
    approvals,
    pairingCodes,
    events,
    frames,
    storage,
    state,
    ui,
    async connect() {
      await ui("ui:discover");
      await ui("ui:connect", { installationId: INSTALLATION_ID });
      await until(
        () =>
          events.some(
            (item) => item.type === "browser:state" && item.connected,
          ),
        "Desktop connection",
      );
    },
    async challenge() {
      broker.openPairingWindow();
      await ui("ui:pair");
      return await event("browser:pairing-challenge");
    },
    async grant(tabId, requestId = randomUUID()) {
      const { url } = tabs.find((tab) => tab.id === tabId);
      const { protocol, hostname, port, origin } = new URL(url);
      const effectivePort = port || (protocol === "https:" ? "443" : "80");
      permissions.add(`${protocol}//${hostname}:${effectivePort}/*`);
      const createdAt = Date.now();
      delete storage.lastDesktopGrantResult;
      await ui("ui:grant-origin", {
        origin,
        tabId,
        documentTimeOrigin: TIME_ORIGIN,
        createdAt,
        requestId,
      });
      await until(() => storage.lastDesktopGrantResult, "grant result");
      return requestId;
    },
    async ready() {
      await bridge.connect();
      await bridge.challenge();
      await ui("ui:confirm-pair");
      await event("browser:pairing-complete");
      await ui("ui:start");
      for (const tab of tabs) await bridge.grant(tab.id);
      return bridge;
    },
    request(operation, chat = "chat-a") {
      return broker.handleAgentRequest(
        {
          workspaceId: "workspace",
          engineGeneration: 1,
          continueSessionId: chat,
          isCurrent: () => true,
        },
        { requestId: randomUUID(), continueSessionId: chat, operation },
      );
    },
    async handles(chat) {
      const result = await bridge.request({ kind: "list-tabs" }, chat);
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      return result.tabs.map((tab) => tab.tabHandle);
    },
    async read(tabHandle) {
      const result = await bridge.request({ kind: "read-page", tabHandle });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      return result.page;
    },
  };
  return bridge;
}
