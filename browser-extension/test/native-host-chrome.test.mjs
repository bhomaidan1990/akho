import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";
import test from "node:test";

import {
  encodeNativeMessage,
  NativeMessageDecoder,
} from "../../desktop/src/nativeHost/protocol.mjs";

const EXTENSION_ID = "pjnnfabgdliijhdadaiaagbagjgehfnf";
const CHROME_VERSION = "159.0.8154.112";
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST_PATH = path.resolve(
  TEST_DIR,
  "../../desktop/src/nativeHost/main.mjs",
);

test(
  "pinned Chrome launches the registered host and relays framed messages end to end",
  { skip: !process.env.CHROME_BIN, timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "continue-chrome-native-host-"),
    );
    const home = path.join(root, "home");
    const configHome = path.join(home, ".config");
    const runtimeDirectory = path.join(root, "runtime");
    // Chrome for Testing reads native host manifests from its own config
    // directory, not the google-chrome directory used by stable Chrome.
    const profileDirectory = path.join(root, "profile");
    const chromeManifestDirectories = [
      "google-chrome",
      "google-chrome-for-testing",
      "chromium",
    ]
      .map((product) => path.join(configHome, product, "NativeMessagingHosts"))
      .concat(path.join(profileDirectory, "NativeMessagingHosts"));
    const baseDirectory = path.join(runtimeDirectory, "continue-browser");
    const instancesDirectory = path.join(baseDirectory, "instances");
    const socketsDirectory = path.join(baseDirectory, "sockets");
    const installationId = "11111111-2222-4333-8444-555555555555";
    const socketPath = path.join(socketsDirectory, "desktop.sock");
    const wrapperPath = path.join(root, "continue-native-host.sh");

    let browser;
    let server;
    let pageServer;

    t.after(async () => {
      await browser?.close().catch(() => undefined);
      if (server?.listening) {
        await new Promise((resolve) => server.close(resolve));
      }
      if (pageServer?.listening) {
        await new Promise((resolve) => pageServer.close(resolve));
      }
      await rm(root, { recursive: true, force: true });
    });

    await Promise.all([
      mkdir(home, { recursive: true, mode: 0o700 }),
      mkdir(configHome, { recursive: true, mode: 0o700 }),
      mkdir(runtimeDirectory, { recursive: true, mode: 0o700 }),
      ...chromeManifestDirectories.map((directory) =>
        mkdir(directory, { recursive: true, mode: 0o700 }),
      ),
      mkdir(instancesDirectory, { recursive: true, mode: 0o700 }),
      mkdir(socketsDirectory, { recursive: true, mode: 0o700 }),
    ]);
    await chmod(runtimeDirectory, 0o700);
    await writeFile(
      wrapperPath,
      `#!/bin/sh
export CONTINUE_BROWSER_EXTENSION_ID=${EXTENSION_ID}
exec "${process.execPath}" "${HOST_PATH}" "$@"
`,
      { mode: 0o700 },
    );
    await chmod(wrapperPath, 0o700);
    const hostManifest = JSON.stringify({
      name: "com.continue.desktop",
      description: "Continue Desktop Chrome integration test host",
      path: wrapperPath,
      type: "stdio",
      allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
    });
    for (const directory of chromeManifestDirectories) {
      await writeFile(
        path.join(directory, "com.continue.desktop.json"),
        hostManifest,
        { mode: 0o600 },
      );
    }

    server = createServer((socket) => {
      const decoder = new NativeMessageDecoder();
      socket.on("data", (chunk) => {
        for (const message of decoder.push(chunk)) {
          if (message.type === "browser:probe") {
            socket.write(
              encodeNativeMessage({
                type: "mock:reply",
                requestId: message.requestId,
              }),
            );
          }
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    await chmod(socketPath, 0o600);
    await writeFile(
      path.join(instancesDirectory, installationId + ".json"),
      JSON.stringify({
        installationId,
        protocolVersion: 1,
        socketPath,
        desktopVersion: "chrome-integration-test",
        pid: process.pid,
        createdAt: Date.now(),
      }),
      { mode: 0o600 },
    );

    browser = await puppeteer.launch({
      headless: false,
      executablePath: process.env.CHROME_BIN,
      userDataDir: profileDirectory,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        "--no-sandbox",
        "--enable-extensions",
        "--disable-dev-shm-usage",
        "--disable-extensions-except=" + path.resolve(TEST_DIR, "../dist"),
        "--load-extension=" + path.resolve(TEST_DIR, "../dist"),
        "--no-first-run",
        "--no-default-browser-check",
      ],
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: configHome,
        XDG_RUNTIME_DIR: runtimeDirectory,
      },
    });
    const version = await browser.version();
    assert.ok(
      version.includes(CHROME_VERSION),
      `Expected Chrome ${CHROME_VERSION}, got ${version}`,
    );

    const wakePage = await browser.newPage();
    await wakePage.goto(`chrome-extension://${EXTENSION_ID}/src/popup.html`);
    const extensionTarget = await browser.waitForTarget(
      (target) =>
        target.type() === "service_worker" &&
        target.url().startsWith(`chrome-extension://${EXTENSION_ID}/`),
      { timeout: 15_000 },
    );
    const worker = await extensionTarget.worker();
    assert.ok(worker, "Chrome did not expose the extension service worker");

    const result = await worker.evaluate(async () => {
      const port = chrome.runtime.connectNative("com.continue.desktop");
      const waitFor = (type) =>
        new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            port.disconnect();
            reject(
              new Error("Timed out waiting for native host message: " + type),
            );
          }, 15_000);
          const listener = (message) => {
            if (message.type !== type) return;
            clearTimeout(timeout);
            port.onMessage.removeListener(listener);
            resolve(message);
          };
          port.onMessage.addListener(listener);
          port.onDisconnect.addListener(() => {
            if (chrome.runtime.lastError) {
              clearTimeout(timeout);
              reject(new Error(chrome.runtime.lastError.message));
            }
          });
        });
      try {
        const discoveryPromise = waitFor("bridge:instances");
        port.postMessage({ type: "bridge:discover" });
        const discovery = await discoveryPromise;
        const installationId = discovery.instances[0]?.installationId;
        if (!installationId) {
          throw new Error(
            "Native host did not discover the test Desktop instance",
          );
        }

        const connectedPromise = waitFor("bridge:connected");
        port.postMessage({ type: "bridge:connect", installationId });
        const connected = await connectedPromise;

        const replyPromise = waitFor("mock:reply");
        port.postMessage({
          type: "browser:probe",
          requestId: "chrome-native-host-probe",
        });
        const reply = await replyPromise;
        return {
          extensionId: chrome.runtime.id,
          discovery,
          connected,
          reply,
        };
      } finally {
        port.disconnect();
      }
    });

    assert.equal(result.extensionId, EXTENSION_ID);
    assert.deepEqual(
      result.discovery.instances.map((item) => item.installationId),
      [installationId],
    );
    assert.deepEqual(result.connected, {
      type: "bridge:connected",
      protocolVersion: 1,
      installationId,
    });
    assert.deepEqual(result.reply, {
      type: "mock:reply",
      requestId: "chrome-native-host-probe",
    });

    pageServer = createHttpServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(
        '<!doctype html><html lang="en"><body><p>Main document text</p><div id="shadow-host"></div><div id="sensitive-shadow-host" aria-label="Password verification"></div><iframe id="same-origin-frame"></iframe><iframe id="opaque-frame" sandbox="allow-scripts"></iframe></body></html>',
      );
    });
    await new Promise((resolve, reject) => {
      pageServer.once("error", reject);
      pageServer.listen(0, "127.0.0.1", () => {
        pageServer.removeListener("error", reject);
        resolve();
      });
    });
    const address = pageServer.address();
    assert.ok(address && typeof address === "object");
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.evaluate(async () => {
      const frameLoads = ["#same-origin-frame", "#opaque-frame"].map(
        (selector) =>
          new Promise((resolve) => {
            document.querySelector(selector).addEventListener("load", resolve, {
              once: true,
            });
          }),
      );
      const host = document.querySelector("#shadow-host");
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML =
        '<p>Open shadow root text</p><button id="shadow-action">Shadow action</button>';
      window.__shadowClicks = 0;
      shadow.querySelector("button").addEventListener("click", () => {
        window.__shadowClicks += 1;
      });
      const sensitiveShadow = document
        .querySelector("#sensitive-shadow-host")
        .attachShadow({ mode: "open" });
      sensitiveShadow.innerHTML =
        '<div><button id="sensitive-action">Continue</button></div>';
      const frame = document.querySelector("#same-origin-frame");
      frame.srcdoc =
        '<!doctype html><html lang="en"><body><p>Same-origin frame text</p><input id="frame-note" type="text" aria-label="Frame note"><button id="frame-action">Frame action</button></body></html>';
      document.querySelector("#opaque-frame").srcdoc =
        "<!doctype html><html lang='en'><body>Opaque frame text</body></html>";
      // The sandboxed frame is cross-origin, so its contentDocument is null
      // and readyState can never be observed from the parent document.
      await Promise.all(frameLoads);
    });
    await page.evaluate(() => {
      const runtime = {
        id: "continue-content-adapter-test",
        onMessage: {
          addListener(listener) {
            window.__continueContentMessage = listener;
          },
        },
      };
      window.chrome ??= {};
      Object.defineProperty(window.chrome, "runtime", {
        configurable: true,
        value: runtime,
      });
    });
    await page.addScriptTag({
      path: path.resolve(TEST_DIR, "../dist/content.js"),
    });

    const pageSnapshot = await page.evaluate(
      () =>
        new Promise((resolve) => {
          window.__continueContentMessage(
            {
              type: "continue:operation",
              operation: { kind: "read-page", tabHandle: "content-test-tab" },
            },
            { id: window.chrome.runtime.id },
            resolve,
          );
        }),
    );
    assert.equal(pageSnapshot.ok, true);
    assert.ok(pageSnapshot.page.text.includes("Open shadow root text"));
    assert.ok(pageSnapshot.page.text.includes("Same-origin frame text"));
    assert.equal(pageSnapshot.page.text.includes("Opaque frame text"), false);
    assert.equal(pageSnapshot.page.text.includes("Continue"), false);
    const shadowAction = pageSnapshot.page.elements.find(
      (element) => element.label === "Shadow action",
    );
    const frameNote = pageSnapshot.page.elements.find(
      (element) => element.label === "Frame note",
    );
    const sensitiveShadowAction = pageSnapshot.page.elements.find(
      (element) => element.label === "Continue",
    );
    assert.ok(shadowAction, "open shadow-root controls should be discoverable");
    assert.ok(frameNote, "same-origin frame controls should be discoverable");
    assert.equal(frameNote.sensitive, false);
    assert.ok(
      sensitiveShadowAction,
      "shadow controls in sensitive context remain classified",
    );
    assert.equal(sensitiveShadowAction.sensitive, true);

    const shadowClick = await page.evaluate(
      (elementHandle) =>
        new Promise((resolve) => {
          window.__continueContentMessage(
            {
              type: "continue:operation",
              operation: { kind: "click", elementHandle },
            },
            { id: window.chrome.runtime.id },
            resolve,
          );
        }),
      shadowAction.elementHandle,
    );
    assert.equal(shadowClick.ok, true);
    assert.equal(await page.evaluate(() => window.__shadowClicks), 1);

    const frameFill = await page.evaluate(
      (elementHandle) =>
        new Promise((resolve) => {
          window.__continueContentMessage(
            {
              type: "continue:operation",
              operation: {
                kind: "fill",
                elementHandle,
                value: "frame updated",
              },
            },
            { id: window.chrome.runtime.id },
            resolve,
          );
        }),
      frameNote.elementHandle,
    );
    assert.equal(frameFill.ok, true);
    assert.equal(
      await page.evaluate(
        () =>
          document
            .querySelector("#same-origin-frame")
            .contentDocument.querySelector("#frame-note").value,
      ),
      "frame updated",
    );

    await page.evaluate(() => {
      document.querySelector("#same-origin-frame").srcdoc =
        '<!doctype html><html lang="en"><body><p>Replacement frame document</p></body></html>';
    });
    await page.waitForFunction(() =>
      document
        .querySelector("#same-origin-frame")
        ?.contentDocument?.body?.textContent?.includes(
          "Replacement frame document",
        ),
    );
    const staleFrameFill = await page.evaluate(
      (elementHandle) =>
        new Promise((resolve) => {
          window.__continueContentMessage(
            {
              type: "continue:operation",
              operation: {
                kind: "fill",
                elementHandle,
                value: "must not reach replacement frame",
              },
            },
            { id: window.chrome.runtime.id },
            resolve,
          );
        }),
      frameNote.elementHandle,
    );
    assert.equal(staleFrameFill.ok, false);
    assert.equal(staleFrameFill.code, "stale-target");

    const scroll = await page.evaluate(
      () =>
        new Promise((resolve) => {
          window.__continueContentMessage(
            {
              type: "continue:operation",
              operation: { kind: "scroll", amount: 100, direction: "down" },
            },
            { id: window.chrome.runtime.id },
            resolve,
          );
        }),
    );
    assert.equal(scroll.ok, true);
  },
);
