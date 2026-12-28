import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  buildEngineEnv,
  referencedNames,
  secretReferenceNames,
  WithheldEnvLog,
} from "../src/main/engineEnv.ts";

function folders(t: TestContext, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "continue-engine-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return referencedNames(
    join(dir, "global"),
    join(dir, "ws"),
    join(dir, "app-config.yaml"),
  );
}

test("the engine gets allowlisted variables and referenced secrets only", (t) => {
  const stored: Record<string, string> = {
    DESKTOP_A_API_KEY: "fake-a",
    DESKTOP_B_API_KEY: "fake-b",
  };
  const referenced = folders(t, {
    "app-config.yaml":
      "models:\n  - apiKey: ${{ secrets.DESKTOP_A_API_KEY }}\n  - apiKey: ${{ secrets.EXPORTED_KEY }}\n",
  });
  const { env, withheld } = buildEngineEnv(
    {
      PATH: "/usr/bin",
      LC_ALL: "C",
      https_proxy: "http://proxy",
      CONTINUE_GLOBAL_DIR: "/g",
      CONTINUE_API_KEY: "fake-c",
      EXPORTED_KEY: "fake-exported",
      GITHUB_TOKEN: "fake-token",
      MY_TOOL: "1",
      OTHER: "2",
      CONTINUE_ENGINE_ENV: "MY_TOOL, MISSING",
    },
    (name) => stored[name],
    referenced,
  );
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    LC_ALL: "C",
    https_proxy: "http://proxy",
    CONTINUE_GLOBAL_DIR: "/g",
    EXPORTED_KEY: "fake-exported",
    MY_TOOL: "1",
    CONTINUE_ENGINE_ENV: "MY_TOOL, MISSING",
    DESKTOP_A_API_KEY: "fake-a",
    CONTINUE_SECRET_ENV_NAMES: "DESKTOP_A_API_KEY,EXPORTED_KEY",
  });
  assert.deepEqual(withheld.sort(), [
    "CONTINUE_API_KEY",
    "GITHUB_TOKEN",
    "OTHER",
  ]);
});

test("a stored key wins over an exported variable of the same name", () => {
  const { env } = buildEngineEnv(
    { SHARED_KEY: "exported" },
    () => "stored",
    new Set(["SHARED_KEY"]),
  );
  assert.equal(env.SHARED_KEY, "stored");
});

test("references are found in every config file the engine reads", (t) => {
  const reference = (name: string) => `key: \${{ secrets.${name} }}\n`;
  const names = folders(t, {
    "app-config.yaml": "key: ${{ secrets.JSON_KEY }}\n",
    "global/config.yaml": "key: ${{ secrets.LEGACY_KEY }}\n",
    "global/agents/a.yaml": reference("owner/pkg/AGENT_KEY"),
    "global/mcpServers/s.json": '{"env": {"T": "${MCP_JSON_KEY}"}}',
    "global/sessions/x.yaml": reference("SESSION_KEY"),
    "ws/.continue/mcpServers/deep/s.yaml":
      reference("WS_KEY") + "x: ${{ inputs.INPUT_KEY }}\n",
    "ws/.mcp.json": '{"env": {"T": "${WS_MCP_KEY}"}}',
    "ws/.continue/agents/b.yaml": "models:\n  - uses: ./shared/block.yaml\n",
    "ws/shared/block.yaml":
      reference("BLOCK_KEY") + "uses: ./shared/block.yaml\n",
    "ws/notes.yaml": reference("UNRELATED_KEY"),
  });
  assert.deepEqual([...names].sort(), [
    "AGENT_KEY",
    "BLOCK_KEY",
    "INPUT_KEY",
    "JSON_KEY",
    "MCP_JSON_KEY",
    "WS_KEY",
    "WS_MCP_KEY",
  ]);
});

test("withheld env log is count-only and once per app run", () => {
  const log = new WithheldEnvLog();
  const first = log.message(["OTHER", "MY_TOOL"]);
  assert.match(first, /withheld 2 variables/);
  assert.match(first, /CONTINUE_ENGINE_ENV/);
  assert.match(first, /CONTINUE_DEBUG_ENGINE_ENV=1/);
  assert.doesNotMatch(first, /OTHER|MY_TOOL/);
  assert.equal(log.message(["OTHER", "MY_TOOL"]), null);
  assert.equal(log.message([]), null);
});

test("withheld env log lists names only in explicit debug mode", () => {
  const log = new WithheldEnvLog();
  const first = log.message(["OTHER", "MY_TOOL"], true);
  assert.match(first, /withheld 2 variables/);
  assert.match(first, /MY_TOOL, OTHER/);
  assert.equal(log.message(["OTHER"], true), null);
});

test("launch noise is classified: useful passes, noise drops, unknown warns once", () => {
  // Exact names Belal saw in the old full withheld list.
  const pass = [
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
    "rvm_bin_path",
    "rvm_path",
    "rvm_prefix",
    "rvm_version",
  ];
  const drop = [
    "COLORFGBG",
    "DESKTOP_SESSION",
    "ELECTRON_DISABLE_SANDBOX",
    "GDMSESSION",
    "GNOME_DESKTOP_SESSION_ID",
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
    "GTK_MODULES",
    "QT_ACCESSIBILITY",
    "SESSION_MANAGER",
    "SYSTEMD_EXEC_PID",
    "MEMORY_PRESSURE_WATCH",
    "_",
    "npm_command",
    "npm_config_cache",
    "npm_config_global_prefix",
    "npm_config_globalconfig",
    "npm_config_init_module",
    "npm_config_install_links",
    "npm_config_local_prefix",
    "npm_config_node_gyp",
    "npm_config_noproxy",
    "npm_config_npm_version",
    "npm_config_prefix",
    "npm_config_user_agent",
    "npm_config_userconfig",
    "npm_execpath",
    "npm_lifecycle_event",
    "npm_lifecycle_script",
    "npm_node_execpath",
    "npm_package_engines_node",
    "npm_package_json",
    "npm_package_name",
    "npm_package_version",
  ];
  const parent: Record<string, string> = { NODE: "/usr/local/bin/node" };
  for (const name of [...pass, ...drop]) parent[name] = "x";
  const { env, withheld } = buildEngineEnv(parent, () => undefined, new Set());
  for (const name of pass) assert.equal(env[name], "x", name);
  assert.equal(env.NODE, "/usr/local/bin/node");
  for (const name of drop) assert.equal(env[name], undefined, name);
  // Zero warning lines for the known list.
  assert.deepEqual(withheld, []);
  assert.equal(new WithheldEnvLog().message(withheld), null);

  // NODE that is not a path drops silently.
  const noNode = buildEngineEnv(
    { NODE: "production" },
    () => undefined,
    new Set(),
  );
  assert.equal(noNode.env.NODE, undefined);
  assert.deepEqual(noNode.withheld, []);

  // Unknown extra name: withheld, one count-only line.
  const unknown = buildEngineEnv(
    { ...parent, SOME_UNKNOWN_THING: "1" },
    () => undefined,
    new Set(),
  );
  assert.equal(unknown.env.SOME_UNKNOWN_THING, undefined);
  assert.deepEqual(unknown.withheld, ["SOME_UNKNOWN_THING"]);
  const log = new WithheldEnvLog();
  assert.match(log.message(unknown.withheld), /withheld 1 variable/);
  assert.equal(log.message(unknown.withheld), null);

  // Secret-like names never pass by prefix.
  const secret = buildEngineEnv(
    { CONTINUE_API_KEY: "x", XDG_TOKEN: "y" },
    () => undefined,
    new Set(),
  );
  assert.deepEqual(secret.env, {});
  assert.deepEqual(secret.withheld.sort(), ["CONTINUE_API_KEY", "XDG_TOKEN"]);

  // Prefix-based noise filtering must not silently discard secret-like names.
  const prefixedSecret = buildEngineEnv(
    { GNOME_API_KEY: "sensitive" },
    () => undefined,
    new Set(),
  );
  assert.deepEqual(prefixedSecret.env, {});
  assert.deepEqual(prefixedSecret.withheld, ["GNOME_API_KEY"]);
});

test("a project config cannot read the browser broker's secrets", () => {
  const names = [
    "BROWSER_DESKTOP_SIGNING_PRIVATE",
    "BROWSER_PAIRING_ABC",
    "BROWSER_LAST_START_ID",
    "BROWSER_USE_API_KEY",
  ];
  const { env } = buildEngineEnv({}, () => "value", new Set(names));
  assert.deepEqual(env, {
    BROWSER_USE_API_KEY: "value",
    CONTINUE_SECRET_ENV_NAMES: "BROWSER_USE_API_KEY",
  });
});

test("referenced secrets are named so the terminal can drop them", () => {
  const { env } = buildEngineEnv(
    {
      PATH: "/usr/bin",
      EXPORTED_KEY: "x",
      SHARED: "y",
      CONTINUE_ENGINE_ENV: "SHARED",
    },
    (name) => (name === "STORED_KEY" ? "z" : undefined),
    new Set(["PATH", "EXPORTED_KEY", "STORED_KEY", "SHARED", "ABSENT"]),
  );

  assert.equal(env.CONTINUE_SECRET_ENV_NAMES, "EXPORTED_KEY,STORED_KEY");
});

test("secret references are found in an MCP add payload before the file exists", () => {
  const payload = JSON.stringify({
    servers: [
      {
        name: "example",
        headers: {
          Authorization: "Bearer ${{ secrets.EXAMPLE_TOKEN }}",
          "X-Other": "${OTHER_KEY}",
        },
      },
    ],
  });
  assert.deepEqual([...secretReferenceNames(payload)].sort(), [
    "EXAMPLE_TOKEN",
    "OTHER_KEY",
  ]);
});
