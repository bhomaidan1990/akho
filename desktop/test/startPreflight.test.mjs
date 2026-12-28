import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  dataHomePath,
  desktopEntryPath,
  ensureDesktopEntry,
  isSandboxHelperOk,
  linuxInputMethodEnv,
  probeUnixSocket,
  sandboxFixMessage,
  sandboxHelperState,
  sandboxMissingMessage,
  shellQuote,
  devBundles,
  ensureFreshBundles,
  staleBundles,
  missingDependencies,
  ensureDependencies,
} from "../scripts/startPreflight.mjs";

test("sandbox helper ok only when root-owned mode 4755", () => {
  assert.equal(isSandboxHelperOk({ uid: 0, mode: 0o1004755 }), true);
  assert.equal(isSandboxHelperOk({ uid: 1000, mode: 0o1004755 }), false);
  assert.equal(isSandboxHelperOk({ uid: 0, mode: 0o1000755 }), false);
  assert.equal(isSandboxHelperOk(null), false);
});

test("sandbox helper state distinguishes ok, bad, and missing", () => {
  assert.equal(sandboxHelperState({ uid: 0, mode: 0o1004755 }), "ok");
  assert.equal(sandboxHelperState({ uid: 1000, mode: 0o1000755 }), "bad");
  assert.equal(sandboxHelperState(null), "missing");
  assert.equal(sandboxHelperState(undefined), "missing");
});

test("fix message gives exact chown/chmod and dev alternative", () => {
  const msg = sandboxFixMessage("/opt/electron/chrome-sandbox");
  assert.match(msg, /sudo chown root:root '\/opt\/electron\/chrome-sandbox'/);
  assert.match(msg, /sudo chmod 4755 '\/opt\/electron\/chrome-sandbox'/);
  assert.match(msg, /ELECTRON_DISABLE_SANDBOX=1 npm start/);
});

test("missing helper message is actionable and keeps sandbox on", () => {
  const msg = sandboxMissingMessage("/opt/electron/chrome-sandbox");
  assert.match(msg, /missing/);
  assert.match(msg, /npm install/);
  assert.match(msg, /sudo chown root:root/);
  assert.match(msg, /ELECTRON_DISABLE_SANDBOX=1 npm start/);
});

test("shellQuote handles spaces and single quotes", () => {
  assert.equal(shellQuote("/opt/my app/chrome-sandbox"), "'/opt/my app/chrome-sandbox'");
  assert.equal(shellQuote("/opt/it's/chrome-sandbox"), "'/opt/it'\\''s/chrome-sandbox'");
  const msg = sandboxFixMessage("/home/a b/it's/chrome-sandbox");
  assert.ok(msg.includes("sudo chown root:root '/home/a b/it'\\''s/chrome-sandbox'"));
  assert.ok(msg.includes("sudo chmod 4755 '/home/a b/it'\\''s/chrome-sandbox'"));
});

test("desktop entry path honors XDG_DATA_HOME, shared with installer", () => {
  assert.equal(dataHomePath({ XDG_DATA_HOME: "/tmp/xdg" }, "/home/u"), "/tmp/xdg");
  assert.equal(dataHomePath({}, "/home/u"), "/home/u/.local/share");
  assert.equal(
    desktopEntryPath({ XDG_DATA_HOME: "/tmp/xdg" }, "/home/u"),
    "/tmp/xdg/applications/continue-desktop.desktop",
  );
  assert.equal(
    desktopEntryPath({}, "/home/u"),
    "/home/u/.local/share/applications/continue-desktop.desktop",
  );
});

function entryDeps(overrides = {}) {
  const calls = { installer: 0, logs: [] };
  const deps = {
    platform: "linux",
    env: {},
    home: "/home/u",
    exists: () => false,
    runInstaller: () => { calls.installer += 1; return 0; },
    log: (m) => calls.logs.push(m),
    ...overrides,
  };
  return { deps, calls };
}

test("desktop entry: existing entry skips installer", () => {
  const { deps, calls } = entryDeps({ exists: () => true });
  assert.equal(ensureDesktopEntry(deps), "exists");
  assert.equal(calls.installer, 0);
});

test("desktop entry: missing entry invokes installer once", () => {
  const { deps, calls } = entryDeps();
  assert.equal(ensureDesktopEntry(deps), "installed");
  assert.equal(calls.installer, 1);
});

test("desktop entry: CONTINUE_NO_DESKTOP_ENTRY=1 skips", () => {
  const { deps, calls } = entryDeps({ env: { CONTINUE_NO_DESKTOP_ENTRY: "1" } });
  assert.equal(ensureDesktopEntry(deps), "skipped");
  assert.equal(calls.installer, 0);
});

test("desktop entry: installer failure does not abort startup", () => {
  const failing = entryDeps({ runInstaller: () => 1 });
  assert.equal(ensureDesktopEntry(failing.deps), "failed");
  assert.equal(failing.calls.logs.length, 1);
  const throwing = entryDeps({ runInstaller: () => { throw new Error("boom"); } });
  assert.equal(ensureDesktopEntry(throwing.deps), "failed");
});

test("desktop entry: XDG_DATA_HOME is the checked location", () => {
  const seen = [];
  const { deps } = entryDeps({
    env: { XDG_DATA_HOME: "/tmp/xdg" },
    exists: (p) => { seen.push(p); return true; },
  });
  assert.equal(ensureDesktopEntry(deps), "exists");
  assert.deepEqual(seen, ["/tmp/xdg/applications/continue-desktop.desktop"]);
});

function ibusDeps(overrides = {}) {
  const probed = [];
  const deps = {
    home: "/home/u",
    readDir: () => {
      throw new Error("no bus dir");
    },
    readFile: () => "",
    isReachable: async (path) => {
      probed.push(path);
      return false;
    },
    ...overrides,
  };
  return { deps, probed };
}

test("ibus env falls back to simple when no bus address is found", async () => {
  const env = {
    GTK_IM_MODULE: "ibus",
    QT_IM_MODULE: "ibus",
    XMODIFIERS: "@im=ibus",
  };
  const { deps, probed } = ibusDeps();
  const out = await linuxInputMethodEnv(env, deps);
  assert.equal(out.fellBack, true);
  assert.equal(out.env.GTK_IM_MODULE, "gtk-im-context-simple");
  assert.equal(out.env.QT_IM_MODULE, "simple");
  assert.equal(out.env.XMODIFIERS, "@im=none");
  assert.equal(env.GTK_IM_MODULE, "ibus"); // input untouched
  assert.deepEqual(probed, []);
});

test("ibus env falls back when socket path exists but is stale", async () => {
  // Regression: a stale socket file left by a dead ibus-daemon used
  // to count as available because only existence was checked.
  const env = {
    GTK_IM_MODULE: "ibus",
    XMODIFIERS: "@im=ibus",
    IBUS_ADDRESS: "unix:path=/run/user/1000/ibus/bus,guid=stale",
  };
  const { deps, probed } = ibusDeps({
    readDir: () => ["host-0"],
    readFile: () =>
      "IBUS_ADDRESS=unix:path=/run/user/1000/ibus/bus,guid=stale\n",
  });
  const out = await linuxInputMethodEnv(env, deps);
  assert.equal(out.fellBack, true);
  assert.equal(out.env.GTK_IM_MODULE, "gtk-im-context-simple");
  assert.deepEqual(probed, ["/run/user/1000/ibus/bus"]);
});

test("ibus env kept when bus socket is reachable", async () => {
  const env = {
    GTK_IM_MODULE: "ibus",
    XMODIFIERS: "@im=ibus",
    IBUS_ADDRESS: "unix:path=/run/user/1000/ibus/bus,guid=live",
  };
  const { deps, probed } = ibusDeps({
    isReachable: async (path) => {
      probed.push(path);
      return path === "/run/user/1000/ibus/bus";
    },
  });
  const out = await linuxInputMethodEnv(env, deps);
  assert.equal(out.fellBack, false);
  assert.equal(out.env, env); // session env untouched
  assert.deepEqual(probed, ["/run/user/1000/ibus/bus"]);
});

test("stale env address is rewritten to reachable bus-file address", async () => {
  const live = "unix:path=/run/user/1000/ibus/bus-live,guid=live";
  const env = {
    GTK_IM_MODULE: "ibus",
    IBUS_ADDRESS: "unix:path=/run/user/1000/ibus/bus-stale,guid=stale",
  };
  const { deps, probed } = ibusDeps({
    readDir: () => ["host-0", "host-1"],
    readFile: (path) =>
      path.endsWith("host-0")
        ? "IBUS_ADDRESS=tcp:host=localhost,port=1234\n"
        : `IBUS_ADDRESS=${live}\n`,
    isReachable: async (path) => {
      probed.push(path);
      return path === "/run/user/1000/ibus/bus-live";
    },
  });
  const out = await linuxInputMethodEnv(env, deps);
  assert.equal(out.fellBack, false);
  assert.equal(out.env.IBUS_ADDRESS, live);
  assert.equal(out.env.GTK_IM_MODULE, "ibus");
  assert.equal(env.IBUS_ADDRESS.includes("bus-stale"), true); // input untouched
  // Unparseable tcp candidate is skipped without probing or crashing.
  assert.deepEqual(probed, [
    "/run/user/1000/ibus/bus-stale",
    "/run/user/1000/ibus/bus-live",
  ]);
});

test("abstract bus address is probed with a leading NUL byte", async () => {
  const env = {
    GTK_IM_MODULE: "ibus",
    IBUS_ADDRESS: "unix:abstract=/tmp/dbus-abc,guid=x",
  };
  const { deps, probed } = ibusDeps({
    isReachable: async (path) => {
      probed.push(path);
      return true;
    },
  });
  const out = await linuxInputMethodEnv(env, deps);
  assert.equal(out.fellBack, false);
  assert.deepEqual(probed, ["\0/tmp/dbus-abc"]);
});

test("stripped IM env prefers reachable bus matching DISPLAY", async () => {
  const env = { DISPLAY: ":1" };
  const live0 = "unix:path=/run/user/1000/ibus/bus-0,guid=live0";
  const live1 = "unix:path=/run/user/1000/ibus/bus-1,guid=live1";
  const { deps, probed } = ibusDeps({
    readDir: () => ["host-unix-0", "host-unix-1"],
    readFile: (path) =>
      path.endsWith("unix-0")
        ? `IBUS_ADDRESS=${live0}\n`
        : `IBUS_ADDRESS=${live1}\n`,
    isReachable: async (path) => {
      probed.push(path);
      return true;
    },
  });
  const out = await linuxInputMethodEnv(env, deps);
  assert.equal(out.fellBack, false);
  assert.equal(out.env.GTK_IM_MODULE, "ibus");
  assert.equal(out.env.QT_IM_MODULE, "ibus");
  assert.equal(out.env.XMODIFIERS, "@im=ibus");
  assert.equal(out.env.IBUS_ADDRESS, live1);
  assert.deepEqual(probed, ["/run/user/1000/ibus/bus-1"]);
});

test("stripped IM env falls back to simple when no bus is reachable", async () => {
  const { deps } = ibusDeps();
  const out = await linuxInputMethodEnv({ DISPLAY: ":0" }, deps);
  assert.equal(out.fellBack, true);
  assert.equal(out.env.GTK_IM_MODULE, "gtk-im-context-simple");
  assert.equal(out.env.QT_IM_MODULE, "simple");
  assert.equal(out.env.XMODIFIERS, "@im=none");
});

test("opt-out and non-ibus sessions do not probe", async () => {
  let probes = 0;
  const { deps } = ibusDeps({
    readDir: () => {
      throw new Error("must not read bus dir");
    },
    isReachable: async () => {
      probes += 1;
      return false;
    },
  });
  const optOut = await linuxInputMethodEnv(
    { GTK_IM_MODULE: "ibus", CONTINUE_KEEP_IBUS: "1" },
    deps,
  );
  assert.equal(optOut.fellBack, false);
  const nonIbus = await linuxInputMethodEnv({ GTK_IM_MODULE: "xim" }, deps);
  assert.equal(nonIbus.fellBack, false);
  assert.equal(probes, 0);
});

function fakeConnect(behavior) {
  const calls = [];
  const connect = (path) => {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.destroy = () => {
      socket.destroyed = true;
    };
    calls.push({ path, socket });
    if (behavior) queueMicrotask(() => socket.emit(behavior));
    return socket;
  };
  return { connect, calls };
}

test("probeUnixSocket: connect event means reachable, socket destroyed", async () => {
  const { connect, calls } = fakeConnect("connect");
  assert.equal(
    await probeUnixSocket("/run/ibus/bus", { connect, timeoutMs: 50 }),
    true,
  );
  assert.equal(calls[0].path, "/run/ibus/bus");
  assert.equal(calls[0].socket.destroyed, true);
});

test("probeUnixSocket: error means unavailable, socket destroyed", async () => {
  const { connect, calls } = fakeConnect("error");
  assert.equal(
    await probeUnixSocket("/run/ibus/bus", { connect, timeoutMs: 50 }),
    false,
  );
  assert.equal(calls[0].socket.destroyed, true);
});

test("probeUnixSocket: timeout means unavailable, socket destroyed", async () => {
  const { connect, calls } = fakeConnect(null);
  assert.equal(
    await probeUnixSocket("/run/ibus/bus", { connect, timeoutMs: 10 }),
    false,
  );
  assert.equal(calls[0].socket.destroyed, true);
});

test("probeUnixSocket against a real Unix socket server", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "continue-ibus-probe-"));
  const socketPath = join(dir, "bus");
  const server = createServer((socket) => socket.destroy());
  try {
    await new Promise((resolve) => server.listen(socketPath, resolve));
    assert.equal(await probeUnixSocket(socketPath), true);
    await new Promise((resolve) => server.close(resolve));
    assert.equal(await probeUnixSocket(socketPath), false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale bundle detected when a source input is newer than output", () => {
  const bundles = devBundles("/repo", "/repo/desktop");
  const times = new Map();
  const io = {
    mtime: (path) => (times.has(path) ? times.get(path) : 100),
    walk: (path) => [path],
  };
  assert.deepEqual(staleBundles(bundles, io), []);
  // The GUI imports @continuedev/shared directly, so shared source changes
  // must invalidate both the GUI and engine bundles.
  times.set("/repo/shared", 200);
  assert.deepEqual(staleBundles(bundles, io).map((b) => b.name), ["gui", "engine"]);
  times.delete("/repo/shared");
  times.set("/repo/backend", 200);
  assert.deepEqual(staleBundles(bundles, io).map((b) => b.name), ["engine"]);
  times.set("/repo/desktop/out/main.cjs", null);
  assert.ok(staleBundles(bundles, io).map((b) => b.name).includes("shell"));
});

test("ensureFreshBundles rebuilds stale in order and cascades gui to shell", () => {
  const bundles = devBundles("/repo", "/repo/desktop");
  const times = new Map([["/repo/frontend/chat/src", 200]]);
  const io = {
    mtime: (path) => (times.has(path) ? times.get(path) : 100),
    walk: (path) => [path],
  };
  const ran = [];
  const rebuilt = ensureFreshBundles(bundles, io, (bundle) => {
    ran.push(bundle.name);
    times.set(bundle.output, 300);
    if (bundle.name === "gui") times.set("/repo/frontend/chat/dist", 300);
    return 0;
  }, {});
  assert.deepEqual(ran, ["gui", "shell"]);
  assert.deepEqual(rebuilt, ["gui", "shell"]);
  assert.deepEqual(
    ensureFreshBundles(bundles, io, () => 1, { CONTINUE_ALLOW_STALE_BUNDLES: "1" }),
    [],
  );
});

test("ensureFreshBundles fails fast with exact rebuild command", () => {
  const bundles = devBundles("/repo", "/repo/desktop");
  const io = { mtime: () => null, walk: (path) => [path] };
  assert.throws(
    () => ensureFreshBundles(bundles, io, () => 1, {}),
    /npm run build -w frontend\/chat/,
  );
});


test("missing desktop dependencies are detected and installed once", () => {
  const pkg = { dependencies: { a: "1", "typescript-language-server": "6.1.0" } };
  const exists = (path) => path.endsWith("node_modules/a/package.json");
  assert.deepEqual(missingDependencies(pkg, exists, "/desktop"), [
    "typescript-language-server",
  ]);
  let runs = 0;
  const installed = ensureDependencies(
    "/desktop",
    { exists, readFile: () => JSON.stringify(pkg) },
    () => { runs += 1; return 0; },
  );
  assert.deepEqual(installed, ["typescript-language-server"]);
  assert.equal(runs, 1);
  assert.deepEqual(
    ensureDependencies("/desktop", { exists: () => true, readFile: () => JSON.stringify(pkg) }, () => { runs += 1; return 0; }),
    [],
  );
  assert.equal(runs, 1);
});

test("desktop entry: stale entry pointing at another checkout is refreshed", () => {
  const { deps, calls } = entryDeps();
  deps.exists = () => true;
  deps.desktopDir = "/home/user/workspace/akho/desktop";
  deps.readFile = () =>
    "Exec=/old/continue/desktop/out/main.cjs --class=continue-desktop";
  assert.equal(ensureDesktopEntry(deps), "installed");
  assert.equal(calls.installer, 1);
  deps.readFile = () =>
    "Exec=/home/user/workspace/akho/desktop/out/main.cjs --class=continue-desktop";
  assert.equal(ensureDesktopEntry(deps), "exists");
  assert.equal(calls.installer, 1);
});
