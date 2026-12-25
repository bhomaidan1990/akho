import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ALLOWED_NAMES = new Set(
  [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LANGUAGE",
    "TZ",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "USERNAME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "COMSPEC",
    "PATHEXT",
    "PSModulePath",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "DBUS_SESSION_BUS_ADDRESS",
    "SSH_AUTH_SOCK",
    "NODE_ENV",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "VERBOSE_FETCH",
    "FEATURE_FLAG_DISABLE_CUSTOM_FETCH",
    "ASKSAGE_EMAIL",
    "ASKSAGE_USER_API_URL",
    "ASKSAGE_SYSTEM_PROMPT",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "CONDA_DEFAULT_ENV",
    "PYTHONPATH",
    "LD_LIBRARY_PATH",
    "CMAKE_PREFIX_PATH",
    "PKG_CONFIG_PATH",
    "JAVA_HOME",
    "ANDROID_HOME",
    "GOPATH",
    "GOROOT",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "NVM_DIR",
    "PNPM_HOME",
    "CUDA_HOME",
    "CUDA_VISIBLE_DEVICES",
    "DOCKER_HOST",
    "KUBECONFIG",
    "RMW_IMPLEMENTATION",
    // Harmless desktop and toolchain names tools may read.
    "CHROME_DESKTOP",
    "COLOR",
    "COLORTERM",
    "DEBUGINFOD_URLS",
    "EDITOR",
    "FC_FONTATIONS",
    "GEM_HOME",
    "GEM_PATH",
    "GENICAM_GENTL64_PATH",
    "IRBRC",
    "MY_RUBY_HOME",
    "RUBY_VERSION",
    "RVM_BIN_PATH",
    "RVM_PATH",
    "RVM_PREFIX",
    "RVM_VERSION",
  ].map((name) => name.toUpperCase()),
);
const ALLOWED_PREFIXES = /^(LC|XDG|CONTINUE|ROS|AMENT|COLCON)_/;
const BROWSER_BROKER_SECRET =
  /^BROWSER_(DESKTOP_|PAIRING_|GRANTS_|STOP_LATCH$|LAST_START_ID$)/i;
const SECRET_LIKE_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/;

// Known launch and session noise: never passed to the engine and
// never warned about. PWD and OLDPWD must not leak the launch
// directory, the engine sets its own working directory.
// ELECTRON_DISABLE_SANDBOX belongs to the main process only.
// npm_* is launch metadata from the dev start script.
const DROP_SILENT_NAMES = new Set([
  "COLORFGBG",
  "DESKTOP_SESSION",
  "ELECTRON_DISABLE_SANDBOX",
  "GNOME_TERMINAL_SCREEN",
  "GNOME_TERMINAL_SERVICE",
  "IBUS_ADDRESS",
  "IM_CONFIG_PHASE",
  "INPUT_METHOD",
  "INIT_CWD",
  "LESSCLOSE",
  "LESSOPEN",
  "LS_COLORS",
  "MAIL",
  "MANAGERPID",
  "MOTD_SHOWN",
  "OLDPWD",
  "PWD",
  "SHLVL",
  "TEXTDOMAIN",
  "TEXTDOMAINDIR",
  "SSH_CLIENT",
  "SSH_CONNECTION",
  "VTE_VERSION",
  "WINDOWID",
  "WINDOWPATH",
  "XMODIFIERS",
  "_",
]);
const DROP_SILENT_PREFIX =
  /^(npm_|GNOME_|GDM|GTK_|QT_|SESSION_|SYSTEMD_|MEMORY_PRESSURE_)/i;

function isDropSilent(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    !SECRET_LIKE_NAME.test(upper) &&
    (DROP_SILENT_NAMES.has(upper) || DROP_SILENT_PREFIX.test(name))
  );
}

const CONFIG_FOLDERS = [
  "models",
  "context",
  "data",
  "mcpServers",
  "rules",
  "prompts",
  "docs",
  "agents",
  "assistants",
  "configs",
];

function isAllowed(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    ALLOWED_NAMES.has(upper) ||
    (ALLOWED_PREFIXES.test(upper) && !SECRET_LIKE_NAME.test(upper))
  );
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function configFiles(continueDir: string): string[] {
  return CONFIG_FOLDERS.flatMap((folder) => {
    try {
      return readdirSync(join(continueDir, folder), { recursive: true })
        .map((name) => join(continueDir, folder, String(name)))
        .filter((path) => /\.(ya?ml|json|md)$/i.test(path));
    } catch {
      return [];
    }
  });
}

export function secretReferenceNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const [, reference] of text.matchAll(
    /\$\{\{\s*(?:secrets|inputs)\.([^}\s]+)\s*\}\}/g,
  )) {
    names.add(reference.split("/").pop()!);
  }
  for (const [, name] of text.matchAll(/\$\{(\w+)\}/g)) names.add(name);
  return names;
}

export function referencedNames(
  globalDir: string,
  workspace: string,
): Set<string> {
  const queue = [
    ...["config.yaml", "config.json"].map((name) => join(globalDir, name)),
    ...configFiles(globalDir),
    ...configFiles(join(workspace, ".continue")),
    ...[".continuerc.json", ".mcp.json", join(".cursor", "mcp.json")].map(
      (name) => join(workspace, name),
    ),
  ];
  const seen = new Set<string>();
  const names = new Set<string>();
  for (const path of queue) {
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readText(path);
    if (text === undefined) continue;
    for (const [, reference] of text.matchAll(
      /\$\{\{\s*(?:secrets|inputs)\.([^}\s]+)\s*\}\}/g,
    )) {
      names.add(reference.split("/").pop()!);
    }
    if (path.endsWith(".json")) {
      for (const [, name] of text.matchAll(/\$\{(\w+)\}/g)) names.add(name);
    }
    for (const [, used] of text.matchAll(
      /\buses:\s*["']?(?:file:\/\/)?([./][^\s"']*)/g,
    )) {
      queue.push(resolve(dirname(path), used), resolve(workspace, used));
    }
  }
  return names;
}

export function buildEngineEnv(
  parent: Record<string, string | undefined>,
  secret: (name: string) => string | undefined,
  referenced: Set<string>,
): { env: Record<string, string>; withheld: string[] } {
  const extra = new Set(
    (parent.CONTINUE_ENGINE_ENV ?? "").split(",").map((name) => name.trim()),
  );
  const env: Record<string, string> = {};
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (isAllowed(name) || referenced.has(name) || extra.has(name)) {
      env[name] = value;
    } else if (name === "NODE" && /[/\\]/.test(value)) {
      // NODE passes only when it is a path to a node binary.
      env[name] = value;
    } else if (isDropSilent(name) || name === "NODE") {
      // Known launch noise, dropped without a warning.
    } else if (/^\w+$/.test(name)) {
      withheld.push(name);
    }
  }
  for (const name of referenced) {
    if (BROWSER_BROKER_SECRET.test(name)) continue;
    const value = secret(name);
    if (value !== undefined) env[name] = value;
  }
  const secretNames = [...referenced].filter(
    (name) => name in env && !isAllowed(name) && !extra.has(name),
  );
  if (secretNames.length) {
    env.CONTINUE_SECRET_ENV_NAMES = secretNames.join(",");
  }
  return { env, withheld };
}

/**
 * Formats the withheld-variable notice at most once per app process.
 * Normal runs get a count only, so engine respawns do not repeat a
 * long name list in the terminal. Full names require the explicit
 * CONTINUE_DEBUG_ENGINE_ENV=1 opt-in. The allowlist itself is
 * unchanged: this only controls logging.
 */
export class WithheldEnvLog {
  private logged = false;

  message(withheld: string[], debug = false): string | null {
    if (!withheld.length || this.logged) return null;
    this.logged = true;
    const count = withheld.length;
    const noun = count === 1 ? "variable" : "variables";
    if (debug) {
      const names = [...withheld].sort().join(", ");
      return (
        `Engine environment: withheld ${count} ${noun} not on the ` +
        `allowlist: ${names}. Add names to CONTINUE_ENGINE_ENV to ` +
        `pass specific variables.`
      );
    }
    return (
      `Engine environment: withheld ${count} ${noun} not on the ` +
      `allowlist. Add names to CONTINUE_ENGINE_ENV to pass specific ` +
      `variables, or set CONTINUE_DEBUG_ENGINE_ENV=1 to list ` +
      `withheld names.`
    );
  }
}
