import assert from "node:assert/strict";
import { test } from "node:test";

import { isKnownChromiumNoise } from "../scripts/stderrFilters.mjs";

const glib =
  "[88639:1219/195717.016754:ERROR:content/browser/browser_main_loop.cc:287] GLib-GObject: ../../../gobject/gsignal.c:2685: instance '0x36e401b92bd0' has no handler with id '1982'";
const mime =
  "[1234:1219/120000.000000:ERROR:base/nix/mime_util_xdg.cc:123] Invalid mime.cache file does not contain null prior to ALIAS_LIST_OFFSET=42";
const portalCancel =
  "[14678:1222/184059.709320:ERROR:components/dbus/xdg/request.cc:169] Request cancelled by user.";
const atom =
  "[144173:1223/224208.948803:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.files to kAtomsToCache";
const ibusConnect =
  "(electron:241572): IBUS-WARNING **: 07:00:24.580: Unable to connect to ibus: Could not connect: No such file or directory";
const ibusQueue =
  "(electron:241572): IBUS-WARNING **: 07:01:21.545: Events queue growing too big, will start to drop.";
const atomTransfer =
  "[144173:1223/224208.948671:ERROR:ui/gfx/x/atom_cache.cc:236] Add application/vnd.portal.filetransfer to kAtomsToCache";

test("known noise lines are filtered", () => {
  assert.equal(isKnownChromiumNoise(glib, {}), true);
  assert.equal(isKnownChromiumNoise(mime, {}), true);
  assert.equal(isKnownChromiumNoise(atom, {}), true);
  assert.equal(isKnownChromiumNoise(atomTransfer, {}), true);
  assert.equal(isKnownChromiumNoise(portalCancel, {}), true);
  assert.equal(isKnownChromiumNoise(ibusConnect, {}), true);
});

test("other ERROR lines pass through unchanged", () => {
  for (const line of [
    "[88639:1219/195911.244179:ERROR:electron/shell/browser/ui/message_box_gtk.cc:254] CloseMessageBox called with nonexistent ID",
    "[1234:1219/120000.000000:ERROR:content/browser/browser_main_loop.cc:287] GLib-GObject: something else broke",
    "[1234:1219/120000.000000:ERROR:content/browser/browser_main_loop.cc:287] GLib-CRITICAL **: g_signal_handler_disconnect: assertion failed",
    "(electron) 'safeStorage.encryptString' is deprecated",
    glib.slice(0, -5),
    `${glib} trailing`,
    "[14678:1222/184059.709320:ERROR:components/dbus/xdg/request.cc:169] Request failed: portal unavailable",
    "[144173:1223/224208.948803:ERROR:ui/gfx/x/atom_cache.cc:236] Add text/uri-list to kAtomsToCache",
    "[144173:1223/224208.948803:ERROR:ui/gfx/x/atom_cache.cc:236] Atom cache lookup failed",
    "(electron:241572): IBUS-WARNING **: 07:00:24.580: Unable to connect to ibus: Permission denied",
    // Real input loss, deliberately not filtered (see stderrFilters).
    ibusQueue,
    "(electron:98765): IBUS-WARNING **: 23:59:58.001: Events queue growing too big, will start to drop.",
    "(electron:241572): IBUS-CRITICAL **: ibus_input_context_set_capabilities: assertion failed",
  ])
    assert.equal(isKnownChromiumNoise(line, {}), false, line);
});

test("bypass env disables all filters", () => {
  const env = { CONTINUE_SHOW_CHROMIUM_NOISE: "1" };
  assert.equal(isKnownChromiumNoise(glib, env), false);
  assert.equal(isKnownChromiumNoise(mime, env), false);
  assert.equal(isKnownChromiumNoise(atom, env), false);
  assert.equal(isKnownChromiumNoise(atomTransfer, env), false);
  assert.equal(isKnownChromiumNoise(portalCancel, env), false);
  assert.equal(isKnownChromiumNoise(ibusConnect, env), false);
  assert.equal(isKnownChromiumNoise(ibusQueue, env), false);
});
