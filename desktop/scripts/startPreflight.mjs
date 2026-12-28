// Pure helpers for Linux start preflight (issues #206, #207).
// Kept side-effect free so they can be unit tested without Electron.
// The one exception is probeUnixSocket, whose connect function is
// injectable so tests never need a real daemon.
import { createConnection } from "node:net";
import { join } from "node:path";

/** True when chrome-sandbox is root-owned with setuid mode 4755. */
export function isSandboxHelperOk(stat) {
  if (!stat) return false;
  return stat.uid === 0 && (stat.mode & 0o7777) === 0o4755;
}

/**
 * Sandbox helper state: "ok" (present, root-owned 4755),
 * "bad" (present, wrong owner or mode), "missing" (not found).
 * Electron ships chrome-sandbox beside the binary. When it is
 * missing or misconfigured, Chromium falls back to the user
 * namespace sandbox, which Ubuntu AppArmor can block, and then
 * aborts. We never silently disable the sandbox instead.
 */
export function sandboxHelperState(stat) {
  if (!stat) return "missing";
  return isSandboxHelperOk(stat) ? "ok" : "bad";
}

/** Single-quote a path for safe copy-paste into a POSIX shell. */
export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/** Actionable fix text for a misconfigured sandbox helper. */
export function sandboxFixMessage(helperPath) {
  const quoted = shellQuote(helperPath);
  return [
    "Continue Desktop cannot start: Electron sandbox helper is misconfigured.",
    `  ${helperPath} must be owned by root with mode 4755.`,
    "Fix it once with:",
    `  sudo chown root:root ${quoted}`,
    `  sudo chmod 4755 ${quoted}`,
    "Then run npm start again.",
    "Dev-only alternative (disables the Chromium sandbox, do not use daily):",
    "  ELECTRON_DISABLE_SANDBOX=1 npm start",
  ].join("\n");
}

/** Actionable fix text when the sandbox helper file is missing. */
export function sandboxMissingMessage(helperPath) {
  const quoted = shellQuote(helperPath);
  return [
    "Continue Desktop cannot start: Electron sandbox helper is missing.",
    `  Expected it at ${helperPath}.`,
    "Restore it by reinstalling Electron in desktop/, then fix ownership:",
    "  npm install",
    `  sudo chown root:root ${quoted}`,
    `  sudo chmod 4755 ${quoted}`,
    "Then run npm start again.",
    "Dev-only alternative (disables the Chromium sandbox, do not use daily):",
    "  ELECTRON_DISABLE_SANDBOX=1 npm start",
  ].join("\n");
}

/** XDG data home, shared by startup check and the installer. */
export function dataHomePath(env, home) {
  return env.XDG_DATA_HOME || join(home, ".local", "share");
}

/** Path of the user-local desktop entry for Continue. */
export function desktopEntryPath(env, home) {
  return join(dataHomePath(env, home), "applications", "continue-desktop.desktop");
}

/**
 * Install the desktop entry once on Linux when missing (#206).
 * Dependencies are injected for tests. Never throws: installer
 * failure is reported and startup continues.
 * Returns "skipped" | "exists" | "installed" | "failed".
 */
export function ensureDesktopEntry({ platform, env, home, exists, readFile, desktopDir, runInstaller, log }) {
  if (platform !== "linux" || env.CONTINUE_NO_DESKTOP_ENTRY) return "skipped";
  try {
    const entry = desktopEntryPath(env, home);
    if (exists(entry)) {
      const current =
        !desktopDir ||
        !readFile ||
        readFile(entry).includes(join(desktopDir, "out", "main.cjs"));
      if (current) return "exists";
    }
    const status = runInstaller();
    if (status !== 0) {
      log("Could not install desktop entry. Run manually: node scripts/install-desktop-entry.mjs");
      return "failed";
    }
    return "installed";
  } catch {
    log("Could not install desktop entry. Run manually: node scripts/install-desktop-entry.mjs");
    return "failed";
  }
}

/**
 * True when a Unix socket actually accepts a connection.
 *
 * Existence is not availability: a stale socket file remains on disk
 * after ibus-daemon dies, and connecting to it fails with
 * ECONNREFUSED. So probe with a real connect, bounded by a short
 * timeout. Connect success means a live daemon is listening; error
 * (ECONNREFUSED, ENOENT) or timeout means unavailable. The probe
 * socket is always destroyed; a connect-then-disconnect before
 * D-Bus auth is normal for the daemon. The connect function is
 * injectable for tests.
 */
export function probeUnixSocket(
  socketPath,
  { connect = createConnection, timeoutMs = 300 } = {},
) {
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    const finish = (reachable) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {}
      resolve(reachable);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      socket = connect(socketPath);
    } catch {
      finish(false);
      return;
    }
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Electron launch environment for Linux input methods.
 *
 * GNOME sessions export GTK_IM_MODULE=ibus / XMODIFIERS=@im=ibus even
 * when ibus-daemon is not running (or its bus socket is stale). GTK
 * then logs "IBUS-WARNING **: Unable to connect to ibus" at startup
 * and "Events queue growing too big, will start to drop" later, and
 * input events really are dropped. Existence of the socket file does
 * not prove the daemon is alive, because the file remains after the
 * daemon dies, so candidate bus addresses (IBUS_ADDRESS first, then
 * ~/.config/ibus/bus/* entries) are probed with a real connection.
 * The first reachable candidate keeps ibus, and IBUS_ADDRESS is
 * rewritten to it when the session value was stale. A stripped
 * environment (no GTK/QT/XMODIFIERS) is normalized too: GTK defaults
 * to ibus anyway, so leaving it unset drops physical key events when
 * the bus it picks is stale. Candidates matching DISPLAY or
 * WAYLAND_DISPLAY are probed first, and a reachable bus sets explicit
 * ibus variables. When no candidate is reachable, fall back to the
 * simple input method for this launch only. CONTINUE_KEEP_IBUS=1 and
 * explicit non-ibus sessions keep the session environment untouched
 * and do not probe. Dependencies are injected for tests.
 * Returns a promise of { env, fellBack }.
 */
export async function linuxInputMethodEnv(
  env,
  { home, readDir, readFile, isReachable = probeUnixSocket },
) {
  const wantsIbus =
    env.GTK_IM_MODULE === "ibus" ||
    env.QT_IM_MODULE === "ibus" ||
    /(^|,)@im=ibus(,|$)/.test(env.XMODIFIERS ?? "");
  const stripped =
    !env.GTK_IM_MODULE && !env.QT_IM_MODULE && !env.XMODIFIERS;
  if ((!wantsIbus && !stripped) || env.CONTINUE_KEEP_IBUS === "1") {
    return { env, fellBack: false };
  }
  const socketFromAddress = (address) => {
    const path = /^unix:path=([^,]+)/.exec(address ?? "");
    if (path) return path[1];
    const abstract = /^unix:abstract=([^,]+)/.exec(address ?? "");
    // Node addresses Linux abstract sockets with a leading NUL byte.
    if (abstract) return "\0" + abstract[1];
    return null;
  };
  // Bus files are named <machine-id>-unix-<display> for X11 and
  // <machine-id>-unix-wayland-<n> for Wayland. Prefer the candidate
  // for this launch's display over stale files from other sessions.
  const displayKey = env.WAYLAND_DISPLAY
    ? `unix-${env.WAYLAND_DISPLAY}`
    : env.DISPLAY
      ? `unix-${/^[^:]*:(\d+)/.exec(env.DISPLAY)?.[1] ?? ""}`
      : null;
  const candidates = [];
  const addCandidate = (address, name = "") => {
    const trimmed = address?.trim();
    if (trimmed && !candidates.some((c) => c.address === trimmed)) {
      candidates.push({
        address: trimmed,
        matchesDisplay: !!displayKey && name.endsWith(`-${displayKey}`),
      });
    }
  };
  addCandidate(env.IBUS_ADDRESS);
  try {
    for (const name of readDir(join(home, ".config", "ibus", "bus"))) {
      try {
        const text = readFile(join(home, ".config", "ibus", "bus", name));
        addCandidate(/^IBUS_ADDRESS=(.+)$/m.exec(text ?? "")?.[1], name);
      } catch {}
    }
  } catch {}
  candidates.sort(
    (a, b) => Number(b.matchesDisplay) - Number(a.matchesDisplay),
  );
  for (const { address } of candidates.slice(0, 16)) {
    const socket = socketFromAddress(address);
    if (!socket) continue;
    let reachable = false;
    try {
      reachable = await isReachable(socket);
    } catch {}
    if (!reachable) continue;
    if (stripped) {
      return {
        env: {
          ...env,
          GTK_IM_MODULE: "ibus",
          QT_IM_MODULE: "ibus",
          XMODIFIERS: "@im=ibus",
          IBUS_ADDRESS: address,
        },
        fellBack: false,
      };
    }
    if (address === env.IBUS_ADDRESS) return { env, fellBack: false };
    return { env: { ...env, IBUS_ADDRESS: address }, fellBack: false };
  }
  return {
    env: {
      ...env,
      GTK_IM_MODULE: "gtk-im-context-simple",
      QT_IM_MODULE: "simple",
      XMODIFIERS: "@im=none",
    },
    fellBack: true,
  };
}

export function devBundles(repoDir, desktopDir) {
  const inRepo = (paths) => paths.map((path) => join(repoDir, path));
  const inDesktop = (paths) => paths.map((path) => join(desktopDir, path));
  const bundle = (name, output, inputs, cwd, args) => ({
    name, output, inputs, cwd, args, command: `npm ${args.join(" ")}`,
  });
  return [
    bundle("gui", join(repoDir, "frontend/chat/dist/index.html"),
      inRepo(["frontend/chat/src", "frontend/chat/index.html", "shared",
        "frontend/chat/package.json", "frontend/chat/vite.config.ts",
        "frontend/chat/tailwind.config.cjs", "frontend/chat/postcss.config.cjs"]),
      repoDir, ["run", "build", "-w", "frontend/chat"]),
    bundle("engine", join(desktopDir, "out/engine.cjs"),
      [...inRepo(["backend", "shared"]),
       ...inDesktop(["src/engine", "src/ipc", "src/security",
         "scripts/build-engine.mjs", "scripts/installedVersion.mjs",
         "scripts/importMetaUrl.js", "package.json"])],
      desktopDir, ["run", "build:engine"]),
    bundle("shell", join(desktopDir, "out/main.cjs"),
      [...inDesktop(["src/main", "src/ipc", "src/security", "src/nativeHost",
         "skills", "resources", "scripts/build-shell.mjs"]),
       ...inRepo(["frontend/editor", "frontend/chat/dist",
         "browser-extension/dist"])],
      desktopDir, ["run", "build:shell"]),
  ];
}

export function staleBundles(bundles, io) {
  return bundles.filter((bundle) => {
    const output = io.mtime(bundle.output);
    if (output == null) return true;
    return bundle.inputs.some((input) =>
      io.walk(input).some((file) => (io.mtime(file) ?? 0) > output),
    );
  });
}

export function ensureFreshBundles(bundles, io, run, env, log = () => {}) {
  if (env.CONTINUE_ALLOW_STALE_BUNDLES === "1") return [];
  const rebuilt = [];
  for (const bundle of bundles) {
    if (!staleBundles([bundle], io).length) continue;
    log(`Stale ${bundle.name} bundle; rebuilding: ${bundle.command}`);
    if (run(bundle) !== 0) {
      throw new Error(
        `Stale ${bundle.name} bundle and rebuild failed. Run: cd ${bundle.cwd} && ${bundle.command}`,
      );
    }
    rebuilt.push(bundle.name);
  }
  return rebuilt;
}

export function missingDependencies(packageJson, exists, desktopDir) {
  return Object.keys(packageJson.dependencies ?? {}).filter(
    (name) => !exists(join(desktopDir, "node_modules", name, "package.json")),
  );
}

export function ensureDependencies(desktopDir, io, run, log = () => {}) {
  const missing = missingDependencies(
    JSON.parse(io.readFile(join(desktopDir, "package.json"))),
    io.exists,
    desktopDir,
  );
  if (!missing.length) return [];
  log(`Missing desktop dependencies (${missing.join(", ")}); running npm install`);
  if (run() !== 0) {
    throw new Error(
      `Desktop dependencies are missing (${missing.join(", ")}) and npm install failed. Run: cd ${desktopDir} && npm install`,
    );
  }
  return missing;
}
