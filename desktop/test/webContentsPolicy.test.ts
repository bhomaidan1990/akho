import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  isAllowedPermission,
  isExternalUrl,
  isTrustedSender,
} from "../src/main/webContentsPolicy.ts";

const page = join(import.meta.dirname, "a folder #1", "index.html");

test("only the main frame of the expected page is trusted", () => {
  const mainFrame = { url: `${pathToFileURL(page).href}?a=1#b` };
  const contents = { mainFrame };
  const event = { sender: contents, senderFrame: mainFrame };
  assert.equal(isTrustedSender(event, contents, page), true);
  assert.equal(
    isTrustedSender({ ...event, sender: { mainFrame } }, contents, page),
    false,
  );
  for (const senderFrame of [null, { url: mainFrame.url }]) {
    assert.equal(
      isTrustedSender({ ...event, senderFrame }, contents, page),
      false,
    );
  }
  for (const url of ["https://example.com/index.html", "file:///other.html"]) {
    const frame = { url };
    const moved = { mainFrame: frame };
    assert.equal(
      isTrustedSender({ sender: moved, senderFrame: frame }, moved, page),
      false,
    );
  }
});

test("links open outside the app only for web and mail URLs", () => {
  assert.equal(isExternalUrl("https://example.com"), true);
  assert.equal(isExternalUrl("mailto:a@example.com"), true);
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "nope"]) {
    assert.equal(isExternalUrl(url), false);
  }
});

test("permissions are denied unless the app needs them", () => {
  assert.equal(isAllowedPermission("clipboard-sanitized-write"), true);
  for (const permission of ["media", "geolocation", "notifications", "usb"]) {
    assert.equal(isAllowedPermission(permission), false);
  }
});

test("every IPC channel is registered through a sender check", () => {
  const source = readFileSync(
    join(import.meta.dirname, "..", "src", "main", "main.ts"),
    "utf8",
  );
  const direct = [...source.matchAll(/ipcMain\.(?:on|handle)\(\s*([^,\s]+)/g)];
  assert.deepEqual(
    direct.map((match) => match[1]),
    [
      "channel",
      "channel",
      "channel",
      '"host-info"',
      '"to-host"',
      '"logs:show"',
    ],
  );
});
