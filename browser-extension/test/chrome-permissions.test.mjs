import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer";
import test from "node:test";

const CHROME_VERSION = "159.0.8154.112";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(server.address().port);
    });
  });
}

test(
  "pinned Chrome enforces exact-port host permission and script-injection boundaries",
  { skip: !process.env.CHROME_BIN, timeout: 60_000 },
  async (t) => {
    const extensionDir = await mkdtemp(
      path.join(os.tmpdir(), "continue-port-extension-"),
    );
    const profileDir = await mkdtemp(
      path.join(os.tmpdir(), "continue-port-profile-"),
    );
    const firstServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><title>Exact port</title>");
    });
    const secondServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><title>Neighbor port</title>");
    });
    let browser;
    t.after(async () => {
      await browser?.close().catch(() => undefined);
      await Promise.all([
        new Promise((resolve) => firstServer.close(resolve)),
        new Promise((resolve) => secondServer.close(resolve)),
      ]);
      await rm(extensionDir, { recursive: true, force: true });
      await rm(profileDir, { recursive: true, force: true });
    });
    const firstPort = await listen(firstServer);
    const secondPort = await listen(secondServer);
    const exactOrigin = `http://127.0.0.1:${firstPort}`;
    const neighborOrigin = `http://127.0.0.1:${secondPort}`;

    await writeFile(
      path.join(extensionDir, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "Continue exact-port permission test",
        version: "1.0.0",
        permissions: ["tabs", "scripting"],
        optional_host_permissions: ["http://*/*", "https://*/*"],
        key: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwFTMQEPJV7drT3I1tFNqvIfEDpulw8lapKjg1a+mMdfrwTwzZA+fUpoHXJMFn6rCWaWfL6toViFV7c2e1/oiMceKSCGmkqhyIcjTRgX+uvfo/5o4SY3v/D+UaM+dfpqzJfLhf6zS2qxhIpZeIV8VGOF6ZYop6FeveBkb+pSLWYJlxJ5JgcJUCgxuufkUNhNlJC/Vz1WcTmZNR1b3RvthTA/eKlj2LxWV2T21TwkXR2Kc003bUoPKRGmd6Fx8V2fA3Up82jgZUxUetcMx5PQqiFRzUuOJM+o3mLd/4rUir+5fF/+yDo/AX/VmVjlcqO9BSMaFhZmvxJWHfzCNopuwnwIDAQAB",
        background: { service_worker: "worker.js" },
      }),
    );
    await writeFile(
      path.join(extensionDir, "worker.js"),
      "chrome.runtime.onMessage.addListener(() => {});",
    );
    await writeFile(
      path.join(extensionDir, "probe.html"),
      '<!doctype html><title>Permission probe</title><body><button id="grant">Grant exact origin</button><script src="probe.js"></script></body>',
    );
    await writeFile(
      path.join(extensionDir, "probe.js"),
      `
        const query = new URLSearchParams(location.search);
        const exactOrigin = query.get("exact");
        const neighborOrigin = query.get("neighbor");
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        document.querySelector("#grant").addEventListener("click", async () => {
          try {
            const granted = await chrome.permissions.request({
              origins: [exactOrigin + "/*"],
            });
            const [exactPermission, neighborPermission] = await Promise.all([
              chrome.permissions.contains({ origins: [exactOrigin + "/*"] }),
              chrome.permissions.contains({ origins: [neighborOrigin + "/*"] }),
            ]);
            let exactTab;
            let neighborTab;
            for (let attempt = 0; attempt < 50; attempt++) {
              const tabs = await chrome.tabs.query({});
              exactTab = tabs.find((tab) => tab.url?.startsWith(exactOrigin + "/"));
              neighborTab = tabs.find((tab) => tab.url?.startsWith(neighborOrigin + "/"));
              if (exactTab?.id !== undefined && neighborTab?.id !== undefined) break;
              await sleep(100);
            }
            if (exactTab?.id === undefined || neighborTab?.id === undefined) {
              throw new Error("Chrome did not open both local test origins");
            }
            await chrome.scripting.executeScript({
              target: { tabId: exactTab.id },
              func: () => document.title,
            });
            let neighborInjectionDenied = false;
            try {
              await chrome.scripting.executeScript({
                target: { tabId: neighborTab.id },
                func: () => document.title,
              });
            } catch {
              neighborInjectionDenied = true;
            }
            chrome.runtime.sendMessage({ type: "wake" });
      document.body.dataset.result = JSON.stringify({
              granted,
              exactPermission,
              neighborPermission,
              exactInjection: true,
              neighborInjectionDenied,
            });
          } catch (error) {
            document.body.dataset.error = String(error);
          }
        });
      `,
    );

    const launch = () =>
      puppeteer.launch({
        headless: false,
        executablePath: process.env.CHROME_BIN,
        userDataDir: profileDir,
        ignoreDefaultArgs: ["--disable-extensions"],
        args: [
          "--no-sandbox",
          "--enable-extensions",
          "--disable-dev-shm-usage",
          "--disable-extensions-except=" + extensionDir,
          "--load-extension=" + extensionDir,
          "--no-first-run",
          "--no-default-browser-check",
        ],
      });
    // The native permission prompt cannot be approved through CDP. Register
    // the extension once, then record the exact-origin grant in the profile
    // exactly as Chrome does after the user approves that prompt. The probe
    // below still calls chrome.permissions.request for the exact origin.
    browser = await launch();
    const registrationPage = await browser.newPage();
    await registrationPage.goto(
      "chrome-extension://pjnnfabgdliijhdadaiaagbagjgehfnf/probe.html",
    );
    await browser.waitForTarget(
      (target) =>
        target.type() === "service_worker" &&
        target.url().startsWith("chrome-extension://"),
      { timeout: 15_000 },
    );
    await browser.close();
    const preferencesPath = path.join(profileDir, "Default", "Preferences");
    const preferences = JSON.parse(await readFile(preferencesPath, "utf8"));
    const settings =
      preferences.extensions.settings.pjnnfabgdliijhdadaiaagbagjgehfnf;
    assert.ok(settings, "Chrome did not register the probe extension");
    settings.active_permissions.explicit_host = [exactOrigin + "/*"];
    settings.granted_permissions.explicit_host = [exactOrigin + "/*"];
    await writeFile(preferencesPath, JSON.stringify(preferences));
    browser = await launch();
    const version = await browser.version();
    assert.ok(
      version.includes(CHROME_VERSION),
      `Expected Chrome ${CHROME_VERSION}, got ${version}`,
    );
    const wakePage = await browser.newPage();
    await wakePage.goto(
      `chrome-extension://pjnnfabgdliijhdadaiaagbagjgehfnf/probe.html`,
    );
    await wakePage.evaluate(() => chrome.runtime.sendMessage({ type: "wake" }));
    const serviceWorker = await browser.waitForTarget(
      (target) =>
        target.type() === "service_worker" &&
        target.url().startsWith("chrome-extension://"),
      { timeout: 15_000 },
    );
    const extensionId = new URL(serviceWorker.url()).host;

    const exactPage = await browser.newPage();
    await exactPage.goto(exactOrigin);
    const neighborPage = await browser.newPage();
    await neighborPage.goto(neighborOrigin);
    const probe = await browser.newPage();
    await probe.goto(
      `chrome-extension://${extensionId}/probe.html?exact=${encodeURIComponent(exactOrigin)}&neighbor=${encodeURIComponent(neighborOrigin)}`,
    );
    await probe.click("#grant");
    await probe.waitForFunction(
      () => document.body.dataset.result || document.body.dataset.error,
      { timeout: 15_000 },
    );
    const error = await probe.evaluate(() => document.body.dataset.error);
    assert.equal(error, undefined, error);
    const result = await probe.evaluate(() =>
      JSON.parse(document.body.dataset.result),
    );
    assert.deepEqual(result, {
      granted: true,
      exactPermission: true,
      neighborPermission: false,
      exactInjection: true,
      neighborInjectionDenied: true,
    });
  },
);
