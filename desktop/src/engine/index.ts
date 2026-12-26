import { Console } from "node:console";
import { watch } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { FromCoreProtocol, ToCoreProtocol } from "core/engine";

globalThis.console = new Console(process.stderr, process.stderr);

const workspaceDir = process.argv[2];
// Headless `continue run` / `continue schedule …` (PR-G): when the first
// argument is a CLI command instead of a workspace dir, run it and exit
// with its exit code. stdout is reserved for run output / JSON (console
// is redirected to stderr above).
if (
  workspaceDir === "run" ||
  workspaceDir === "schedule" ||
  workspaceDir === "help" ||
  workspaceDir === "--help"
) {
  // Dynamic import: the CLI path must not eagerly load Core (and its
  // native indexing dependencies) just to run a headless prompt.
  import("./runCli")
    .then(({ runHeadlessCli }) => runHeadlessCli(process.argv.slice(2)))
    .then(
      (code) => process.exit(code),
      (err) => {
        console.error(err);
        process.exit(1);
      },
    );
} else if (!workspaceDir) {
  console.error(
    "usage: engine <workspace-dir> | engine run --prompt <text> [--json] | engine schedule <list|add|…>",
  );
  process.exit(2);
} else {
  void startEngine(workspaceDir);
}

async function startEngine(workspaceDir: string) {
  const [
    { Core, shutdownSubagents },
    { ReverseMessageIde },
    { registerApplyHandlers },
    { IpcMessenger },
    { NodeIde },
    { workspaceIdForPath },
  ] = await Promise.all([
    import("core/engine"),
    import("@continuedev/shared/protocol/messenger/reverseMessageIde"),
    import("./applyEdits"),
    import("./IpcMessenger"),
    import("./NodeIde"),
    import("../ipc/workspaceId"),
  ]);

  const ide = new NodeIde(pathToFileURL(resolve(workspaceDir)).href);

  class EngineMessenger extends IpcMessenger<ToCoreProtocol, FromCoreProtocol> {
    request<T extends keyof FromCoreProtocol>(
      messageType: T,
      data: FromCoreProtocol[T][0],
    ): Promise<FromCoreProtocol[T][1]> {
      if (messageType === "getIdeInfo") {
        return ide.getIdeInfo() as Promise<FromCoreProtocol[T][1]>;
      }
      if (messageType === "getIdeSettings") {
        return ide.getIdeSettings() as Promise<FromCoreProtocol[T][1]>;
      }
      return super.request(messageType, data);
    }
  }

  const messenger = new EngineMessenger();
  // Browser requests are routed to Desktop main, which owns the paired Chrome
  // bridge and enforces workspace generation before forwarding operations.
  ide.browserRequest = (request) =>
    messenger.request("browser/request", request);
  ide.browserCancel = (requestId, continueSessionId) =>
    messenger.request("browser/cancel", { requestId, continueSessionId });
  ide.showToast = (...params) => messenger.request("showToast", params);
  if (messenger.engineGeneration && messenger.workspaceId) {
    ide.requestContextGrowth = messenger.requestContextGrowth;
  }
  ide.captureScreenshot = async () => {
    const result = await messenger.request("captureScreenshot", undefined);
    if ("error" in result) {
      throw new Error(String(result.error));
    }
    return result;
  };
  // Forward computer control to desktop main, which owns the lease,
  // indicator, stop control, and platform adapter. Lease and policy
  // refusals resolve as a result with ok false and a typed error code,
  // so unlike captureScreenshot an error field here is not a transport
  // failure and must reach the backend as structured content.
  ide.computerControl = (request) =>
    messenger.request("computerControlExecute", request);
  // Only a managed desktop process has a workbench to answer these requests.
  // Use a distinct channel: getCurrentFile etc. are also inbound GUI RPCs.
  if (messenger.workspaceId) {
    const context = (query: FromCoreProtocol["desktop/context"][0]) =>
      messenger.request("desktop/context", query);
    ide.getCurrentFile = async () => {
      const { current } = await context({ kind: "current" });
      return current && (await ide.fileExists(current.path))
        ? current
        : undefined;
    };
    ide.getOpenFiles = async () => (await context({ kind: "open" })).open ?? [];
    ide.getProblems = async (fileUri) =>
      (await context({ kind: "problems", fileUri })).problems ?? [];
    ide.getTerminalContents = async () =>
      (await context({ kind: "terminal" })).terminal ?? "";
  }
  const core = new Core(messenger, ide);
  // Graceful shutdown: desktop main stops the engine tree on quit.
  // Cancel async workers first so they settle as cancelled in the
  // journal instead of looking alive after restart, then exit
  // before the tree kill grace expires. Restored runs stay
  // inspectable and are never rerun automatically.
  let shuttingDown = false;
  const onShutdownSignal = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      shutdownSubagents();
    } catch {
      // Shutdown must proceed even if worker cleanup fails.
    }
    setTimeout(() => process.exit(0), 500).unref?.();
  };
  process.once("SIGTERM", onShutdownSignal);
  process.once("SIGINT", onShutdownSignal);
  new ReverseMessageIde(messenger.on.bind(messenger) as any, ide);
  // Durable edit transactions (PR-2.1): main injects the userData DB
  // path + stable workspace id + generation via env. Direct/manual
  // engine spawns fall back to the global Continue dir (still never
  // inside the workspace) and the path-derived workspace id.
  const workspacePath = resolve(workspaceDir);
  void watchCapabilities(workspacePath, core, ide).catch((error) =>
    console.warn("Workspace capability watcher stopped", error.code),
  );
  void watchAppConfig(core).catch((error) =>
    console.warn("App config watcher stopped", error.code),
  );
  const applyHandlers = registerApplyHandlers(messenger as any, core, ide, {
    workspaceId: messenger.workspaceId ?? workspaceIdForPath(workspacePath),
    workspacePath,
    engineGeneration: messenger.engineGeneration ?? 0,
    editTxDbPath:
      process.env.CONTINUE_EDIT_TX_DB ??
      join(
        process.env.CONTINUE_GLOBAL_DIR ?? join(homedir(), ".continue"),
        "edit-transactions.sqlite",
      ),
  });
  // Reconcile/restore pending edit transactions before ready, so no
  // settle can race startup reconciliation. A DB failure is logged
  // and applies fail closed; the engine itself still starts.
  await applyHandlers.ready.catch((error: Error) => {
    console.error(
      `Edit transaction store unavailable (edits disabled): ${error.message}`,
    );
  });
  // Ready handshake (PR-2.2 / ADR-04): main queues GUI messages until
  // this arrives and refuses a schema/generation/workspace mismatch.
  // Headless CLI runs never reach here and emit nothing.
  if (messenger.engineGeneration !== undefined) {
    messenger.send(
      "engine/ready" as any,
      {
        schemaVersion: 1,
        engineGeneration: messenger.engineGeneration,
        workspaceId: messenger.workspaceId,
      } as any,
    );
  }
  // Re-emit restored pending reviews; main also requests a replay
  // (editTx/listPending) on GUI load / project activate in case the
  // views were not listening yet.
  await applyHandlers.emitPending().catch((error: Error) => {
    console.error(`Restoring pending edits failed: ${error.message}`);
  });
}

async function watchAppConfig(core: import("core/engine").Core) {
  // Watch only the app-owned runtime config generated from app
  // settings. The legacy global config is never watched or read.
  const appConfigPath =
    process.env.CONTINUE_APP_CONFIG_PATH ??
    join(
      process.env.CONTINUE_GLOBAL_DIR ?? join(homedir(), ".continue"),
      "app-config.yaml",
    );
  for await (const { filename } of watch(dirname(appConfigPath), {
    persistent: false,
  })) {
    if (filename === basename(appConfigPath)) {
      await core.configHandler.reloadConfig("App settings changed");
    }
  }
}

async function watchCapabilities(
  workspace: string,
  core: import("core/engine").Core,
  ide: import("@continuedev/shared").IDE,
) {
  const { isCapabilityFile, defaultIgnoreDir } = await import("core/engine");
  for await (const { filename } of watch(workspace, {
    recursive: true,
    persistent: false,
  })) {
    if (!filename) continue;
    const uri = pathToFileURL(join(workspace, filename)).href;
    if (
      !isCapabilityFile(uri) ||
      defaultIgnoreDir.ignores(filename.replaceAll("\\", "/"))
    ) {
      continue;
    }
    try {
      const exists = await ide.fileExists(uri);
      await core.invoke(exists ? "files/changed" : "files/deleted", {
        uris: [uri],
      });
    } catch {
      console.warn("Failed to refresh workspace capabilities");
    }
  }
}
