import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import electron from "electron";

import {
  ensureDesktopEntry,
  linuxInputMethodEnv,
  probeUnixSocket,
  sandboxFixMessage,
  sandboxHelperState,
  sandboxMissingMessage,
  devBundles,
  ensureFreshBundles,
  ensureDependencies,
} from "./startPreflight.mjs";
import { isKnownChromiumNoise } from "./stderrFilters.mjs";

const linux = process.platform === "linux";
const scriptDir = dirname(fileURLToPath(import.meta.url));

const desktopDir = join(scriptDir, "..");
const walk = (path, root = true) => {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === ".git") return [];
    if (!root && (entry.name === "dist" || entry.name === "out")) return [];
    if (/\.(test|vitest)\./.test(entry.name)) return [];
    return walk(join(path, entry.name), false);
  });
};
try {
  ensureDependencies(
    desktopDir,
    {
      exists: existsSync,
      readFile: (path) => readFileSync(path, "utf8"),
    },
    () =>
      spawnSync("npm", ["install", "--no-audit", "--no-fund"], {
        cwd: desktopDir,
        stdio: "inherit",
      }).status ?? 1,
    (message) => console.error(message),
  );
  ensureFreshBundles(
    devBundles(join(desktopDir, ".."), desktopDir),
    {
      mtime: (path) => {
        try {
          return statSync(path).mtimeMs;
        } catch {
          return null;
        }
      },
      walk,
    },
    (bundle) =>
      spawnSync("npm", bundle.args, { cwd: bundle.cwd, stdio: "inherit" })
        .status ?? 1,
    process.env,
    (message) => console.error(message),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (linux && !process.env.ELECTRON_DISABLE_SANDBOX) {
  // Fail fast with an actionable fix instead of a raw Chromium FATAL
  // when chrome-sandbox is missing or not root-owned setuid (#207).
  // Ubuntu also restricts unprivileged user namespaces via AppArmor,
  // which makes the setuid helper the only sandbox path there. When
  // namespaces are allowed, warn and let Chromium use them. The
  // sandbox is never silently disabled.
  const helper = join(dirname(electron), "chrome-sandbox");
  let stat = null;
  try {
    stat = statSync(helper);
  } catch {}
  const state = sandboxHelperState(stat);
  if (state !== "ok") {
    let apparmorRestricted = false;
    try {
      apparmorRestricted =
        readFileSync(
          "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
          "utf8",
        ).trim() === "1";
    } catch {}
    const message =
      state === "missing"
        ? sandboxMissingMessage(helper)
        : sandboxFixMessage(helper);
    if (apparmorRestricted) {
      console.error(message);
      process.exit(1);
    }
    console.error(
      `Warning: Electron sandbox helper is ${state} at ${helper}. ` +
        "Chromium will try the user namespace sandbox. " +
        "If it crashes with a sandbox FATAL, run:\n" +
        message,
    );
  }
}

// Install the user-local desktop entry once so the app shows its
// icon in the start menu after npm start (#206). Never fail start.
ensureDesktopEntry({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  exists: existsSync,
  readFile: (path) => readFileSync(path, "utf8"),
  desktopDir,
  runInstaller: () => {
    const installer = join(scriptDir, "install-desktop-entry.mjs");
    if (!existsSync(installer)) return 1;
    return spawnSync(process.execPath, [installer], { stdio: "inherit" }).status ?? 1;
  },
  log: (message) => console.error(message),
});

// --class sets WM_CLASS on Linux so GNOME matches the window to the
// continue-desktop .desktop entry (StartupWMClass) and shows the
// Continue icon in dock/start menu instead of the generic gear.
// Without it, dev launches report WM_CLASS=electron.
// Probe the IBus bus socket with a real connection before spawning
// Electron: a stale socket file left by a dead ibus-daemon must not
// count as available, or GTK drops input events.
const launchEnv = linux
  ? await linuxInputMethodEnv(process.env, {
      home: homedir(),
      readDir: readdirSync,
      readFile: (path) => readFileSync(path, "utf8"),
      isReachable: probeUnixSocket,
    })
  : { env: process.env, fellBack: false };
if (launchEnv.fellBack) {
  console.error(
    "IBus bus is not reachable; " +
      "using the simple input method for this launch. " +
      "Start ibus-daemon, or set CONTINUE_KEEP_IBUS=1 to keep ibus.",
  );
}
const child = spawn(
  electron,
  [
    ...(linux ? ["--class=continue-desktop"] : []),
    "out/main.cjs",
    ...process.argv.slice(2),
  ],
  {
    env: launchEnv.env,
    stdio: ["inherit", "inherit", linux ? "pipe" : "inherit"],
  },
);

if (linux) {
  const stderr = createInterface({ input: child.stderr });
  stderr.on("line", (line) => {
    if (!isKnownChromiumNoise(line)) process.stderr.write(`${line}\n`);
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGUSR2"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("close", (code, signal) => {
  if (signal) console.error(electron, "exited with signal", signal);
  process.exitCode = code ?? 1;
});
