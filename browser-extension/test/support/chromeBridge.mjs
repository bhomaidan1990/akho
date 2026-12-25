import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";

import { BrowserBroker } from "../../../desktop/src/main/browser/browserBroker.ts";

const EXTENSION_ID = "pjnnfabgdliijhdadaiaagbagjgehfnf";
const INSTALLATION_ID = "7e0c3f49-16b2-44c9-85c1-a6d64d76f170";
const SUPPORT_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST_PATH = path.resolve(
  SUPPORT_DIR,
  "../../../desktop/src/nativeHost/main.mjs",
);

async function until(predicate, message) {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

export async function createChromeBridge(t, html) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cbc-"));
  const previousRuntimeDirectory = process.env.XDG_RUNTIME_DIR;
  const cleanup = [];
  t.after(async () => {
    for (const step of cleanup.reverse()) await step();
    if (previousRuntimeDirectory === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = previousRuntimeDirectory;
    }
    await rm(root, { recursive: true, force: true });
  });

  const profile = path.join(root, "profile");
  const runtimeDirectory = path.join(root, "run");
  const extension = path.join(root, "extension");
  const wrapper = path.join(root, "host.sh");
  const configHome = path.join(root, "config");
  await mkdir(runtimeDirectory, { mode: 0o700 });
  process.env.XDG_RUNTIME_DIR = runtimeDirectory;

  await cp(path.resolve(SUPPORT_DIR, "../../dist"), extension, {
    recursive: true,
  });
  const manifestPath = path.join(extension, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.host_permissions = ["http://127.0.0.1/*"];
  await writeFile(manifestPath, JSON.stringify(manifest));

  await writeFile(
    wrapper,
    `#!/bin/sh\nexport CONTINUE_BROWSER_EXTENSION_ID=${EXTENSION_ID}\nexec "${process.execPath}" "${HOST_PATH}" "$@"\n`,
    { mode: 0o700 },
  );
  for (const directory of [
    profile,
    path.join(configHome, "google-chrome"),
    path.join(configHome, "google-chrome-for-testing"),
  ]) {
    const hosts = path.join(directory, "NativeMessagingHosts");
    await mkdir(hosts, { recursive: true });
    await writeFile(
      path.join(hosts, "com.continue.desktop.json"),
      JSON.stringify({
        name: "com.continue.desktop",
        description: "Continue Desktop test host",
        path: wrapper,
        type: "stdio",
        allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
      }),
    );
  }

  const server = createServer((request, response) => {
    if (new URL(request.url, "http://localhost").pathname !== "/") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));

  const secrets = new Map();
  const audit = [];
  const approvals = [];
  const state = { approve: async () => true };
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
    appendAudit: async (_project, entry) => void audit.push(entry),
    showPairingCode: ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      ),
    confirmPairing: async () => true,
    confirmAction: async (request) => {
      approvals.push(request);
      return await state.approve(request);
    },
  });
  await broker.start();
  cleanup.push(() => broker.stop());

  const browser = await puppeteer.launch({
    headless: false,
    executablePath: process.env.CHROME_BIN,
    userDataDir: profile,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      "--no-sandbox",
      "--enable-extensions",
      "--disable-dev-shm-usage",
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--no-first-run",
      "--no-default-browser-check",
    ],
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: configHome,
    },
  });
  cleanup.push(() => browser.close());

  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const popup = await browser.newPage();
  await popup.goto(`chrome-extension://${EXTENSION_ID}/src/popup.html`);
  const ui = (type, data = {}) =>
    popup.evaluate(
      async (message) => {
        const response = await chrome.runtime.sendMessage(message);
        if (!response?.ok) throw new Error(response?.error);
        return response.result;
      },
      { type, ...data },
    );

  await ui("ui:discover");
  await ui("ui:connect", { installationId: INSTALLATION_ID });
  await until(async () => (await ui("ui:get-state")).connected, "connection");
  broker.openPairingWindow();
  await ui("ui:pair");
  await until(async () => (await ui("ui:get-state")).challenge, "challenge");
  await ui("ui:confirm-pair");
  await until(async () => (await ui("ui:get-state")).paired, "pairing");
  await ui("ui:start");
  const grant = await popup.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((item) => item.url === url);
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        origin: location.origin,
        documentTimeOrigin: Math.round(performance.timeOrigin),
      }),
    });
    return { tabId: tab.id, ...frame.result };
  }, page.url());
  await ui("ui:grant-origin", {
    ...grant,
    createdAt: Date.now(),
    requestId: randomUUID(),
  });
  await until(
    async () => (await ui("ui:get-state")).lastDesktopGrantResult?.approved,
    "site grant",
  );

  const request = (operation) =>
    broker.handleAgentRequest(
      {
        workspaceId: "workspace",
        engineGeneration: 1,
        continueSessionId: "chat",
        isCurrent: () => true,
      },
      { requestId: randomUUID(), continueSessionId: "chat", operation },
    );
  const tabHandle = async () => {
    const result = await request({ kind: "list-tabs" });
    if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
    return result.tabs[0].tabHandle;
  };
  return { page, ui, request, tabHandle, approvals, audit, state };
}
