import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { rgPath } from "@vscode/ripgrep";
import { defaultIgnoresGlob } from "core/indexing/ignore";
import type { PlanPanelState, ReviewState } from "@continuedev/shared/editor";
import type { ToIdeFromWebviewOrCoreProtocol } from "@continuedev/shared/protocol/ide";
import type { ToIdeFromWebviewProtocol } from "@continuedev/shared/protocol/ideWebview";
import {
  describeError,
  errorLogLine,
  errorNotice,
  redactSecrets,
} from "@continuedev/shared/util/errorReport";
import { colorsEnabled } from "@continuedev/shared/util/colorEnv";
import { safeSend } from "./safeSend";
import { LspClient } from "./lspClient";
import { handleGitRequest, type GitRequest } from "./gitService";

import {
  BrowserWindow,
  Menu,
  MessageChannelMain,
  WebContentsView,
  app,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeTheme,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";

import { installBundledSkills } from "./bundledSkills";
import { mergeEnableFeatures } from "./chromiumFeatures";
import { getOrCreateInstallationId } from "../security/installationId";
import {
  BrowserBroker,
  type BrowserProjectContext,
} from "./browser/browserBroker";
import {
  installNativeHostManifest,
  BROWSER_EXTENSION_ID,
} from "./browser/nativeHostManifest.mjs";
import type { BrowserAuditAppendInput } from "@continuedev/shared/contracts/audit";
import {
  appendBrowserAuditEntry,
  appendPermissionAuditEntry,
  exportBrowserAuditMetadata,
  initializeBrowserAuditStore,
  verifyAuditStores,
} from "./audit/auditStore";
import { recordDesktopFailure } from "./diagnostics/diagnosticsStore";
import type { BrowserResult } from "@continuedev/shared/contracts/browser";
import {
  createAuthorizedText,
  deleteAuthorized,
  listAuthorized,
  readAuthorizedBytes,
  readAuthorizedText,
  renameAuthorized,
  writeAuthorizedText,
} from "../security/safeFs.ts";
import {
  executeArgv,
  PROCESS_EXECUTION_LIMITS,
} from "../security/processExecution";
import { createWorkspaceFsPolicy } from "../security/workspaceFsPolicy";
import {
  createContextApprovals,
  forgetContextApprovals,
} from "./contextApprovals";
import { contextMenuTemplate } from "./contextMenu";
import {
  buildEngineEnv,
  referencedNames,
  secretReferenceNames,
  WithheldEnvLog,
} from "./engineEnv";
import {
  captureScreens as captureScreensWith,
  displayLayoutFingerprint,
  isScreenshotCancelled,
} from "./screenCapture";
import { LogThrottle } from "./logThrottle";
import { parseToastMessage } from "./toastMessage";
import { NoticeManager } from "./noticeManager";
import type { DesktopNotice } from "@continuedev/shared/protocol/ideWebview";
import { openCappedLog } from "./cappedLog";
import { loopbackPort, sshEndpoint, watchOllamaSsh } from "./ollamaSsh";
import { readSettingsFile, writeSettingsFile } from "./settingsFile";
import {
  CRAWL4AI_SECRET_NAME,
  EXA_SECRET_NAME,
  SecretStore,
  migratePlaintextSecret,
  applyProviderSecretCleanup,
  interceptSecretMessage,
  scanPlaintextSecrets,
  secretRef,
  toUiPlaintextItems,
  type InterceptedSecret,
  type PlaintextContents,
} from "./secretStore";
import {
  appConfigYaml,
  harvestCustomModels,
  providerModelIdentities,
  providerSecretName,
  deriveSshLabel,
  removeProviderSettings,
  saveProviderSettings,
  stripStoredDiscoveredModels,
  toUiProviders,
  type AppConfigSettings,
  type ProviderSettingsEntry,
  type SaveProviderInput,
} from "./providerSettings";
import {
  migrateLegacyConfig,
  type LegacyMigrationMarker,
} from "./legacyConfigMigration";
import { stampEnvelope, validateEnvelope } from "../ipc/envelope";
import { workspaceIdForPath } from "../ipc/workspaceId";
import {
  EngineManager,
  EngineManagerRegistry,
  canonicalWorkspacePath,
  type EngineMessage,
} from "./engineManager";
import { guiTheme, palettes } from "./theme";
import { ComputerControlIndicator } from "./computerControl/indicator";
import {
  ComputerControlLeaseManager,
  FakeComputerControlAdapter,
  UnsupportedComputerControlAdapter,
  parseEnableRequest,
  type ComputerControlAuditSinkEvent,
} from "./computerControl/lease";
import { X11ComputerControlAdapter } from "./computerControl/x11";
import { ComputerControlExecutor } from "./computerControl/execute";
import { loadComputerControlPolicyGrants } from "./computerControl/policyGrant";
import {
  isAllowedPermission,
  isExternalUrl,
  isTrustedSender,
} from "./webContentsPolicy";

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
};
import {
  ShellRunManager,
  type ShellRunHandle,
  type ShellRunKind,
} from "./shellService";

interface Message {
  messageType: string;
  messageId: string;
  data: any;
}

type Provider = ProviderSettingsEntry;

interface Settings {
  ollamaUrl: string;
  recent: string[];
  providers: Provider[];
  contextApprovals?: Record<string, number>;
  theme?: "dark" | "light";
  /** Migrated non-provider config blocks; app settings are truth. */
  appConfig?: AppConfigSettings;
  /** Set after the one-time legacy config import; never re-read. */
  legacyConfigMigration?: LegacyMigrationMarker;
}

interface Project {
  id: string;
  consent: ReturnType<typeof createContextApprovals>;
  reviewState?: ReviewState;
  planState?: PlanPanelState;
  mode?: string;
  /** Canonical (realpath) workspace path; dedupe key for engines. */
  path: string;
  view: WebContentsView;
  /** Owns the engine process tree, generation, and pending IPC. */
  manager: EngineManager;
  terminalOutput?: string;
}

const outDir = __dirname;
const workbenchPage = join(outDir, "workbench", "index.html");
const chatPage = join(outDir, "gui", "index.html");

const projects: Project[] = [];
/** One engine per canonical workspace path (PR-2.2). */
const engineRegistry = new EngineManagerRegistry();
let browserBroker: BrowserBroker | undefined;
let active: Project | undefined;
let chatBounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };
let chatVisible = true;

function normalizeUrl(url: string) {
  const trimmed = url.trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function settingsPath() {
  return join(app.getPath("userData"), "settings.json");
}

/** Durable edit transactions DB (PR-2.1 / ADR-03): userData, never workspace. */
function editTxDbPath() {
  return join(app.getPath("userData"), "edit-transactions.sqlite");
}

function loadSettings(): Settings {
  const defaults: Settings = {
    ollamaUrl: normalizeUrl(process.env.OLLAMA_HOST ?? "localhost:11434"),
    recent: [],
    providers: [],
  };
  return readSettingsFile(settingsPath(), defaults);
}

let settings: Settings;
let secretStore: SecretStore;
const tunnels = new Map<string, ReturnType<typeof watchOllamaSsh>>();

function currentProviders() {
  return settings.providers.map((provider) => {
    if (!provider.ssh) return provider;
    const sshStatus = tunnels.get(provider.id)?.status;
    const apiBase =
      sshStatus?.state === "connected" && sshStatus.port
        ? sshEndpoint(sshStatus.port)
        : undefined;
    return { ...provider, apiBase, sshStatus };
  });
}

function reservedPorts(exceptId?: string) {
  const ports = new Set([11434, loopbackPort(settings.ollamaUrl) ?? 11434]);
  for (const provider of settings.providers) {
    if (provider.id === exceptId) continue;
    const port =
      tunnels.get(provider.id)?.status.port ??
      provider.ssh?.localPort ??
      loopbackPort(provider.apiBase);
    if (port) ports.add(port);
  }
  return ports;
}

function checkSshPort(base: string, exceptId?: string) {
  const port = loopbackPort(base);
  if (
    port &&
    settings.providers.some(
      (p) =>
        p.id !== exceptId &&
        p.ssh &&
        (tunnels.get(p.id)?.status.port ?? p.ssh.localPort) === port,
    )
  ) {
    throw new Error(`Port ${port} is assigned to SSH.`);
  }
}

function saveSettings() {
  // Defense in depth: never persist a legacy key field, only
  // secretRefs, and never persist discovered model names.
  const stripped = stripStoredDiscoveredModels(settings);
  settings.providers = stripped.providers;
  settings.appConfig = stripped.appConfig;
  const safe: Settings = {
    ...settings,
    providers: settings.providers.map(({ key: _key, ...rest }) => rest),
  };
  writeSettingsFile(settingsPath(), safe);
}

function saveProviders(providers: Provider[]) {
  const previous = settings.providers;
  settings.providers = providers;
  try {
    saveSettings();
  } catch (error) {
    settings.providers = previous;
    throw error;
  }
}

function globalDir() {
  return process.env.CONTINUE_GLOBAL_DIR ?? join(homedir(), ".continue");
}

/** Legacy global config path: read once by the importer, then ignored. */
function legacyConfigPath() {
  return join(globalDir(), "config.yaml");
}

/** App-owned runtime config generated from app settings (userData). */
function appConfigPath() {
  return join(app.getPath("userData"), "app-config.yaml");
}

function plaintextContents(): PlaintextContents {
  const path = join(globalDir(), ".env");
  return {
    dotEnv: existsSync(path) ? readFileSync(path, "utf8") : undefined,
  };
}

function secretName(provider: Provider) {
  return providerSecretName(provider);
}

function listPlaintextSecrets() {
  return toUiPlaintextItems(
    scanPlaintextSecrets(plaintextContents(), secretStore),
  );
}

/**
 * One-time legacy import. Runs only until the marker is stored in
 * settings; afterwards the legacy file is never read or written, so
 * malformed or later changed legacy content is ignored and the file
 * stays untouched. The real file is only read when present.
 */
async function migrateLegacyConfigOnce() {
  if (settings.legacyConfigMigration) return;
  const path = legacyConfigPath();
  const text = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const result = await migrateLegacyConfig({
    text,
    providers: settings.providers,
    appConfig: settings.appConfig,
    store: secretStore,
    makeId: () => randomUUID(),
  });
  settings.providers = result.providers;
  settings.appConfig = result.appConfig;
  settings.legacyConfigMigration = result.marker;
  saveSettings();
  for (const warning of result.marker.warnings) {
    console.warn(`Legacy config migration: ${warning}`);
  }
  if (result.marker.status === "done") {
    console.info(
      "Legacy global config migrated into app settings; the legacy file is now ignored and left untouched.",
    );
  }
}

const harvestExclusions = new Set<string>();

/**
 * Publish app settings to the app-owned runtime config the engine
 * loads (CONTINUE_APP_CONFIG_PATH). Custom-provider edits made
 * through the engine are harvested back into settings first.
 */
function writeAppConfig() {
  const path = appConfigPath();
  if (existsSync(path)) {
    const harvested = harvestCustomModels(
      readFileSync(path, "utf8"),
      currentProviders(),
      settings.appConfig,
      secretStore,
      settings.ollamaUrl,
      harvestExclusions,
    );
    if (harvested !== settings.appConfig) {
      settings.appConfig = harvested;
      saveSettings();
    }
  }
  harvestExclusions.clear();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(
    tmp,
    appConfigYaml(
      currentProviders(),
      secretStore,
      settings.ollamaUrl,
      settings.appConfig,
    ),
    { mode: 0o600 },
  );
  renameSync(tmp, path);
}

const withheldEnvLog = new WithheldEnvLog();

function engineChildForceColor(parentEnv: NodeJS.ProcessEnv): boolean {
  return colorsEnabled(parentEnv, Boolean(process.stderr?.isTTY));
}

function engineEnv(workspacePath: string) {
  // SecretStore values (keychain-decrypted or session-only) are injected
  // by name into the engine env; config only holds secret references.
  const { env, withheld } = buildEngineEnv(
    process.env,
    (name) => secretStore.get(name),
    new Set([
      ...referencedNames(globalDir(), workspacePath, appConfigPath()),
      CRAWL4AI_SECRET_NAME,
      EXA_SECRET_NAME,
    ]),
  );
  const withheldNotice = withheldEnvLog.message(
    withheld,
    process.env.CONTINUE_DEBUG_ENGINE_ENV === "1",
  );
  if (withheldNotice) console.info(withheldNotice);
  const { FORCE_COLOR: _inheritedForceColor, ...envWithoutForceColor } = env;
  return {
    ...envWithoutForceColor,
    ELECTRON_RUN_AS_NODE: "1",
    OLLAMA_HOST: settings.ollamaUrl,
    ...(engineChildForceColor(process.env) ? { FORCE_COLOR: "1" } : {}),
  };
}

/**
 * Sole path allow/deny entry point for the workbench `fs:*` IPC handlers
 * (ADR-01 / PR-1.1), shared with NodeIde. Workspace-only (no `~/.continue`
 * read root for the explorer), and `node_modules` stays denied as before;
 * the policy additionally denies sensitive paths (`.env*`, key material,
 * `.git/`, …) that the previous local check let through.
 */
function workspaceFsPolicy(workspace: string) {
  return createWorkspaceFsPolicy({
    workspaceRoot: workspace,
    denySegments: ["node_modules"],
  });
}

function gitBranch(workspace: string): Promise<string> {
  return new Promise((done) => {
    const git = spawn("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workspace,
    });
    let out = "";
    git.stdout.on("data", (chunk) => (out += chunk));
    git.on("error", () => done(""));
    git.on("close", (code) => done(code === 0 ? out.trim() : ""));
  });
}

async function ollamaModels(url: string): Promise<string[] | null> {
  try {
    const response = await fetch(`${normalizeUrl(url)}/api/tags`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      return null;
    }
    const body = await response.json();
    if (!Array.isArray(body?.models)) {
      return null;
    }
    return body.models.map((m: { name: string }) => m.name);
  } catch {
    return null;
  }
}

function isDirectory(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function folderFromArgs(argv = process.argv, cwd = process.cwd()) {
  return argv
    .slice(app.isPackaged ? 1 : 2)
    .filter((value) => !value.startsWith("-"))
    .map((value) => resolve(cwd, value))
    .filter(isDirectory)
    .pop();
}

/**
 * Send to the engine via its lifecycle manager (queued until ready,
 * envelope-stamped with the current generation). Returns false when
 * the engine is stopped/crashed instead of writing into a dead stdin.
 */
const engineSendLogThrottle = new LogThrottle();

function sendEngine(project: Project, msg: Message): boolean {
  try {
    project.manager.send(msg);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Engine stop/restart races (navigateTo, selectModel, cancel)
    // can fire dozens of times; log once per project+type per 30s.
    const suppressed = engineSendLogThrottle.check(
      `${project.path}|${msg.messageType}|${detail}`,
    );
    if (suppressed >= 0) {
      const log =
        msg.messageType === "config/updateSharedConfig" &&
        /stopped|stopping|restarting/i.test(detail)
          ? console.debug
          : console.warn;
      log(
        `Not sending ${msg.messageType} to engine for ${project.path}: ${detail}` +
          (suppressed > 0
            ? ` (${suppressed} similar suppressed in last 30s)`
            : ""),
      );
    }
    return false;
  }
}

/**
 * Ask the engine to re-emit pending edit transactions (PR-2.1):
 * restored reviews after restart and background-project edits on
 * activate. Queued by the manager until the engine is ready.
 */
function requestPendingEdits(project: Project) {
  sendEngine(project, {
    messageType: "editTx/listPending",
    messageId: randomUUID(),
    data: {},
  });
}

/**
 * Forward a GUI-originated request and track it as pending IPC: if the
 * engine generation ends (stop/crash/restart) before its terminal
 * frame, the GUI gets a terminal error frame for that messageId so its
 * request/stream thunks terminate instead of hanging (PR-2.2).
 */
function forwardToEngine(project: Project, msg: Message) {
  if (msg.messageType === "abort") {
    project.consent.cancel(msg.data ?? msg.messageId);
  }
  if (!sendEngine(project, msg)) {
    // A settings update can be in flight while an engine is stopping or
    // restarting. There is no live engine to accept this transient update;
    // complete it as a no-op instead of surfacing a spurious shutdown error.
    const shutdownNoOp =
      msg.messageType === "config/updateSharedConfig" &&
      ["stopped", "stopping", "restarting"].includes(project.manager.state);
    sendGui(project, {
      ...msg,
      data: shutdownNoOp
        ? { done: true, status: "success", content: undefined }
        : {
            done: true,
            status: "error",
            error: `Engine is ${project.manager.state}; request not sent`,
          },
    });
    return;
  }
  const pending = project.manager.trackRequest(msg);
  if (pending && project === active && chatVisible) {
    project.consent.track(msg, pending);
  }
  pending?.catch((error: Error) => {
    const report = describeError(msg.messageType, error);
    recordDesktopFailure(app.getPath("userData"), report);
    if (report.popup) {
      console.warn(errorLogLine(report));
    } else if (
      // Expected shutdown/restart rejections can repeat per queued
      // request; log once per project+type+message per 30s.
      engineSendLogThrottle.check(
        `pending|${project.path}|${msg.messageType}|${report.message}`,
      ) >= 0
    ) {
      console.debug(errorLogLine(report));
    }
    const shutdownNoOp =
      msg.messageType === "config/updateSharedConfig" &&
      /engine (stopped|restarting)/i.test(error.message);
    sendGui(project, {
      ...msg,
      data: shutdownNoOp
        ? { done: true, status: "success", content: undefined }
        : { done: true, status: "error", error: error.message },
    });
  });
}

/** Inject just-stored secrets into a running engine's env (main-only). */
function injectSecrets(stored: InterceptedSecret[]) {
  // Every open project has its own engine process. Injecting only
  // into the project where the key was saved leaves other workspaces
  // with a stale or missing key until their engine restarts, which
  // reads as "the token was not stored properly".
  for (const project of projects) {
    for (const secret of stored) {
      try {
        sendEngine(project, {
          messageType: "secrets/setEnv",
          messageId: randomUUID(),
          data: { name: secret.name, value: secret.value },
        });
      } catch {
        // Engine stopped or crashed: its next spawn env is built from
        // the SecretStore, so it picks the current value up then.
      }
    }
  }
}

const MCP_SECRET_REFRESH_MESSAGES = new Set([
  "mcp/addServers",
  "mcp/updateServer",
  "mcp/reloadServer",
  "mcp/setServerEnabled",
  "mcp/setServerTrust",
  "mcp/listServers",
]);

/**
 * Engine env is a spawn-time snapshot of referenced secrets. A server
 * definition added or trusted after spawn can reference a stored
 * secret the engine never received, which then reads as unresolved
 * even though the entry exists. Before forwarding MCP lifecycle
 * messages, inject every referenced secret that is in the store:
 * names from the message payload (add or update, file not written
 * yet) plus names referenced by definitions already on disk.
 */
function injectReferencedSecrets(project: Project, payload: unknown) {
  const names = referencedNames(globalDir(), project.path);
  try {
    for (const name of secretReferenceNames(JSON.stringify(payload ?? ""))) {
      names.add(name);
    }
  } catch {
    // Payload not serializable: on-disk references still injected.
  }
  const stored: InterceptedSecret[] = [];
  for (const name of names) {
    const value = secretStore.get(name);
    if (value !== undefined) {
      stored.push({
        name,
        value,
        persisted: secretStore.isPersisted(name),
      });
    }
  }
  if (stored.length) injectSecrets(stored);
}

function sendGui(project: Project, msg: Message) {
  if (!project.view.webContents.isDestroyed()) {
    safeSend(
      project.view.webContents,
      "to-gui",
      stampEnvelope(msg, {
        engineGeneration: project.manager.engineGeneration,
        workspaceId: project.id,
      }),
    );
  }
}

/**
 * Gentle in-app notifications replace native message and error boxes
 * in normal use. Cards render inside Continue only, bottom right,
 * non-modal. File and folder pickers stay native by design.
 */
const noticeManager = new NoticeManager();

function sendNoticeCard(notice: DesktopNotice, scope?: string): boolean {
  // A workspace-scoped action must never appear in a different
  // workspace's chat. Global notices/removals use the active/all views.
  const removal = !notice.message && !notice.title;
  const targets = scope
    ? projects.filter((project) => project.id === scope)
    : removal
      ? projects
      : [active ?? projects[0]].filter((project): project is Project =>
          Boolean(project),
        );
  let sent = false;
  for (const project of targets) {
    if (project.view.webContents.isDestroyed()) continue;
    sendGui(project, {
      messageType: "desktop/notice",
      messageId: randomUUID(),
      data: notice,
    } as Message);
    sent = true;
  }
  return sent;
}
noticeManager.setSender(sendNoticeCard);

function notifyCard(notice: DesktopNotice) {
  noticeManager.notify(notice);
}

function notifyErrorCard(title: string, message: string) {
  console.error(`[notice] error: ${title}: ${redactSecrets(message)}`);
  notifyCard({
    level: "error",
    title,
    message,
    dedupeKey: `error:${title}:${message}`,
  });
}

interface InAppMessageBoxOptions {
  type?: string;
  title?: string;
  message: string;
  detail?: string;
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
  noLink?: boolean;
  signal?: AbortSignal;
  /** Optional owning workspace for prompts that must die with that workspace. */
  scope?: string;
  /** Overrides the safe-default action timeout in NoticeManager. */
  timeoutMs?: number;
}

/**
 * Drop-in replacement for dialog.showMessageBox with the same
 * response-index contract. Dismiss, timeout, and abort resolve to
 * cancelId, so dangerous actions stay paused until explicitly chosen.
 */
async function showInAppMessageBox(
  options: InAppMessageBoxOptions,
): Promise<{ response: number }> {
  const buttons = options.buttons?.length ? options.buttons : ["OK"];
  const cancelId =
    options.cancelId !== undefined && options.cancelId >= 0
      ? options.cancelId
      : 0;
  const level: DesktopNotice["level"] =
    options.type === "error"
      ? "error"
      : options.type === "warning" || options.type === "question"
        ? "action"
        : "info";
  const actionId = await noticeManager.ask(
    {
      level,
      title: options.title ?? options.message,
      message: options.title ? options.message : (options.detail ?? ""),
      details: options.title ? options.detail : undefined,
      dedupeKey: `ask:${options.scope ?? "global"}:${options.title ?? ""}:${options.message}:${options.detail ?? ""}:${buttons.join("|")}`,
      actions: buttons.map((label, index) => ({
        id: String(index),
        label,
        style:
          index !== cancelId && index === buttons.length - 1
            ? ("primary" as const)
            : ("default" as const),
      })),
    },
    {
      safeActionId: String(cancelId),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      scope: options.scope,
    },
  );
  return { response: Number(actionId) };
}

async function captureScreens(maxSide: number) {
  return captureScreensWith({
    getSources: (options) => desktopCapturer.getSources(options),
    displays: screen.getAllDisplays(),
    primaryDisplayId: String(screen.getPrimaryDisplay().id),
    maxSide,
    platform: process.platform,
  });
}

async function appendBrowserAudit(
  context: BrowserProjectContext | undefined,
  entry: BrowserAuditAppendInput,
): Promise<void> {
  if (context) {
    const project = projects.find(
      (candidate) =>
        candidate.id === context.workspaceId &&
        candidate.manager.engineGeneration === context.engineGeneration,
    );
    if (
      !project ||
      !projects.includes(project) ||
      !context.isCurrent() ||
      (project.manager.state !== "ready" && project.manager.state !== "busy")
    ) {
      throw new Error("The browser audit workspace generation is stale");
    }
  }

  // The audit writer is shared by the Desktop main process and every
  // workspace engine. Its SQLite inter-process lock serializes the full
  // read/verify/append/fsync transaction, so lifecycle events can also be
  // recorded before a workspace engine exists (for example, pairing).
  await appendBrowserAuditEntry(entry);
}
let computerControlExecutor: ComputerControlExecutor | undefined;
let computerControlLeases: ComputerControlLeaseManager | undefined;

async function auditComputerControl(event: ComputerControlAuditSinkEvent) {
  await appendPermissionAuditEntry({
    timestamp: Date.now(),
    toolName: "computer_control",
    risk: "sensitive",
    mode: "manual",
    reason: "computer-control-ask",
    ...event,
  });
}

function handleEngineMessage(
  window: BrowserWindow,
  project: Project,
  msg: EngineMessage,
) {
  if (msg.messageType === "browser/request") {
    const generation = msg.engineGeneration;
    const currentEngine = () =>
      projects.includes(project) &&
      msg.workspaceId === project.id &&
      generation !== undefined &&
      generation === project.manager.engineGeneration &&
      (project.manager.state === "busy" || project.manager.state === "ready");

    const continueSessionId =
      msg.data && typeof msg.data.continueSessionId === "string"
        ? msg.data.continueSessionId
        : "";
    const context: BrowserProjectContext = {
      workspaceId: project.id,
      engineGeneration: generation ?? -1,
      continueSessionId,
      isCurrent: currentEngine,
    };
    void (async () => {
      let result: BrowserResult;
      try {
        result = browserBroker
          ? await browserBroker.handleAgentRequest(context, msg.data)
          : {
              ok: false,
              code: "disconnected",
              message: "The Desktop browser bridge is not available",
            };
      } catch (error) {
        result = {
          ok: false,
          code: "unsupported",
          message:
            error instanceof Error ? error.message : "Browser broker failed",
        };
      }
      if (currentEngine()) {
        sendEngine(project, {
          messageType: "browser/request",
          messageId: msg.messageId,
          data: result,
        });
      }
    })();
    return;
  }
  if (msg.messageType === "browser/cancel") {
    const generation = msg.engineGeneration;
    const currentEngine = () =>
      projects.includes(project) &&
      msg.workspaceId === project.id &&
      generation !== undefined &&
      generation === project.manager.engineGeneration &&
      (project.manager.state === "busy" || project.manager.state === "ready");
    const requestId =
      msg.data && typeof msg.data.requestId === "string"
        ? msg.data.requestId
        : "";
    const continueSessionId =
      msg.data && typeof msg.data.continueSessionId === "string"
        ? msg.data.continueSessionId
        : "";
    const context: BrowserProjectContext = {
      workspaceId: project.id,
      engineGeneration: generation ?? -1,
      continueSessionId,
      isCurrent: currentEngine,
    };
    void (async () => {
      let cancelled = false;
      try {
        cancelled = browserBroker
          ? (
              await browserBroker.cancelAgentRequest(
                context,
                requestId,
                continueSessionId,
              )
            ).cancelled
          : false;
      } catch {
        cancelled = false;
      }
      if (currentEngine()) {
        sendEngine(project, {
          messageType: "browser/cancel",
          messageId: msg.messageId,
          data: { cancelled },
        });
      }
    })();
    return;
  }
  if (msg.messageType === "desktop/cancelContextGrowth") {
    project.consent.cancel(msg.messageId);
    return;
  }
  if (msg.messageType === "desktop/requestContextGrowth") {
    const currentEngine = () =>
      msg.engineGeneration === project.manager.engineGeneration &&
      msg.workspaceId === project.id &&
      (project.manager.state === "busy" || project.manager.state === "ready");
    const interactive = () =>
      currentEngine() &&
      project === active &&
      projects.includes(project) &&
      chatVisible &&
      !window.isDestroyed() &&
      window.isVisible() &&
      !window.isMinimized() &&
      !window.webContents.isDestroyed() &&
      !window.webContents.isCrashed() &&
      !project.view.webContents.isDestroyed() &&
      !project.view.webContents.isCrashed();
    void project.consent
      .request(
        msg.messageId,
        msg.data,
        interactive,
        !window.isDestroyed() && window.isFocused(),
      )
      .then((approved) => {
        if (currentEngine())
          sendEngine(project, { ...msg, data: approved && interactive() });
      });
    return;
  }
  if (msg.messageType === "desktop/context") {
    const generation = project.manager.engineGeneration;
    const reply = (data: unknown) => {
      if (project.manager.engineGeneration !== generation) return;
      const response = { ...msg, data };
      // An oversized buffer must not cause a dropped IPC reply and a timeout.
      if (!validateEnvelope(JSON.stringify(response)).ok) response.data = {};
      sendEngine(project, response);
    };
    if (msg.data.kind === "terminal") {
      reply({ terminal: project.terminalOutput ?? "" });
      return;
    }
    if (window.isDestroyed()) return reply({});
    const { port1, port2 } = new MessageChannelMain();
    const timeout = setTimeout(() => {
      port1.close();
      reply({});
    }, 3000);
    port1.once("message", ({ data }) => {
      clearTimeout(timeout);
      port1.close();
      reply(data);
    });
    port1.start();
    if (window.webContents.isDestroyed()) return reply({});
    try {
      window.webContents.postMessage(
        "editor:context",
        { projectId: project.id, query: msg.data },
        [port2],
      );
    } catch {
      reply({});
    }
    return;
  }
  if (msg.messageType === "computerControlExecute") {
    const generation = project.manager.engineGeneration;
    const request = (msg.data ?? {}) as {
      action?: unknown;
      sessionId?: string;
      runKind?: string;
    };
    void (async () => {
      if (!computerControlExecutor) {
        return {
          ok: false,
          error: "unsupported-platform",
          message: "Computer control is not available in this build.",
        };
      }
      return computerControlExecutor.execute({
        action: request.action as never,
        sessionId: request.sessionId,
        runKind: (request.runKind ?? "interactive") as never,
        workspaceId: project.id,
        engineGeneration: generation,
      });
    })()
      .then((data) => {
        if (project.manager.engineGeneration === generation) {
          sendEngine(project, { ...msg, data } as Message);
        }
      })
      .catch((error: Error) => {
        sendEngine(project, {
          ...msg,
          data: {
            ok: false,
            error: "adapter-crashed",
            message: error.message,
          },
        } as Message);
      });
    return;
  }
  if (msg.messageType === "captureScreenshot") {
    const generation = project.manager.engineGeneration;
    void captureScreens(
      Number(process.env.CONTINUE_SCREENSHOT_MAX_WIDTH) || 1568,
    )
      .then((data) => {
        computerControlExecutor?.remember(data);
        return { data };
      })
      .catch((error: Error) => {
        // Portal cancellation is a user action: one clear line in
        // the log and the same clear message as the tool result,
        // never a raw Chromium error or a generic empty capture.
        if (isScreenshotCancelled(error)) {
          console.info(error.message);
        } else {
          console.error(error.message);
        }
        return {
          data: { done: true, status: "error", error: error.message },
        };
      })
      .then(({ data }) => {
        if (project.manager.engineGeneration === generation) {
          sendEngine(project, { ...msg, data } as Message);
        }
      });
    return;
  }
  if (msg.messageType === "showToast") {
    const toast = parseToastMessage(msg.data);
    if (!toast) {
      // Reply envelope for a GUI-originated toast, not a new request.
      // Forward it so the GUI request settles; never destructure it.
      sendGui(project, msg);
      return;
    }
    const { level, message, buttons, details, notice, noticeId } = toast;
    if (!buttons.length) {
      if (level !== "info") {
        console.warn(`[notice] ${level}: ${redactSecrets(message)}`);
      }
      sendEngine(project, { ...msg, data: undefined });
      notifyCard({
        id: noticeId,
        level,
        title: notice?.title,
        message,
        meta: notice?.meta,
        details,
        dedupeKey: notice?.dedupeKey ?? `toast:${level}:${message}`,
      });
      return;
    }
    // Never await the card in the engine-output path: one pending
    // decision must not block apply states or stream chunks behind
    // it. The reply goes through the manager, so a restart in
    // between drops it by generation instead of answering a
    // different engine instance. Dismiss resolves to the safe
    // button (Not now, Keep stopped, Deny, Cancel), never Allow.
    const generation = project.manager.engineGeneration;
    const safeIndex = Math.max(
      0,
      buttons.findIndex((button) =>
        /^(not now|keep stopped|deny|cancel|don't allow|do not allow)$/i.test(
          button,
        ),
      ),
    );
    void noticeManager
      .ask(
        {
          level: level === "error" ? "error" : "action",
          title: notice?.title ?? message,
          message: notice?.title ? message : "",
          meta: notice?.meta,
          details,
          dedupeKey:
            notice?.dedupeKey ??
            `toast-ask:${message}:${details ?? ""}:${buttons.join("|")}`,
          actions: buttons.map((label, index) => ({
            id: String(index),
            label,
            style:
              index !== safeIndex && index === buttons.length - 1
                ? ("primary" as const)
                : index !== safeIndex
                  ? ("primary" as const)
                  : ("default" as const),
          })),
        },
        { safeActionId: String(safeIndex), scope: project.id },
      )
      .then((actionId) => {
        if (project.manager.engineGeneration === generation) {
          sendEngine(project, {
            ...msg,
            data: buttons[Number(actionId)] ?? buttons[safeIndex],
          });
        }
      });
    return;
  }
  if (
    msg.messageType === "updateApplyState" &&
    project === active &&
    !window.isDestroyed()
  ) {
    // Workbench review queue is per active project; stamp the
    // workspace so it can drop states from a just-switched project.
    // Background projects' pending edits replay on activate via
    // editTx/listPending instead of surfacing here.
    safeSend(window.webContents, "apply-state", {
      ...msg.data,
      workspaceId: msg.data?.workspaceId ?? project.id,
    });
  }
  // Provider edit/remove results: delete orphaned secrets, strip
  // secret names/refs so the renderer only ever sees hasKey (3A).
  sendGui(project, applyProviderSecretCleanup(secretStore, msg));
}

function createEngineManager(
  window: BrowserWindow,
  project: () => Project,
  workspaceId: string,
  workspacePath: string,
): EngineManager {
  return new EngineManager({
    workspaceId,
    workspacePath,
    spawnSpec: () => ({
      command: process.execPath,
      args: [join(outDir, "engine.cjs"), workspacePath],
      env: {
        ...engineEnv(workspacePath),
        CONTINUE_USER_DATA_DIR: app.getPath("userData"),
        CONTINUE_APP_CONFIG_PATH: appConfigPath(),
        CONTINUE_EDIT_TX_DB: editTxDbPath(),
      },
    }),
    onMessage: (msg) => handleEngineMessage(window, project(), msg),
    onCrash: (info) => {
      if (
        computerControlLeases?.publicState().lease?.workspaceId === workspaceId
      ) {
        void computerControlLeases.revoke("engine-crash");
      }
      console.error(
        `Engine for ${workspacePath} crashed (code ${info.code}, ` +
          `signal ${info.signal}, generation ${info.generation})` +
          (info.willAutoRestart ? "; auto-restarting" : ""),
      );
      if (!info.willAutoRestart && !window.isDestroyed()) {
        notifyErrorCard(
          "Continue",
          `The engine for ${basename(workspacePath)} exited` +
            (info.code ? ` with code ${info.code}` : "") +
            ". Change a provider setting or reopen the folder to restart it.",
        );
      }
    },
    // Bounded: a config-error crash loop surfaces as `crashed` after
    // 3 attempts instead of spinning (counter resets after a stable minute).
    autoRestart: { maxAttempts: 3, backoffMs: 1_000, stableMs: 60_000 },
  });
}

function projectState() {
  return {
    activeId: active?.id ?? null,
    reviewState: active?.reviewState,
    planState: active?.planState,
    mode: active?.mode,
    projects: projects.map((p) => ({
      id: p.id,
      path: p.path,
      name: basename(p.path),
      engineState: p.manager.state,
      engineGeneration: p.manager.engineGeneration,
    })),
  };
}

function applyChatLayout() {
  for (const project of projects) {
    const shown = project === active && chatVisible;
    project.view.setVisible(shown);
    if (shown) {
      project.view.setBounds(chatBounds);
    }
  }
}

type HostMessage =
  | "openUrl"
  | Exclude<
      keyof ToIdeFromWebviewProtocol,
      | keyof ToIdeFromWebviewOrCoreProtocol
      | "applyToFile"
      | "acceptDiff"
      | "rejectDiff"
      | "editTx/review"
      | "edit/sendPrompt"
      | "desktop/computerControlEnable"
      | "desktop/computerControlStop"
      | "desktop/computerControlState"
      | "desktop/noticeAction"
    >;

// A background engine can finish delivering IPC after the renderer window
// starts closing. Check both BrowserWindow and WebContents before forwarding.
function hostHandlers(
  window: BrowserWindow,
  project: Project,
): Record<string, (data: any) => unknown> {
  const handlers: {
    [K in HostMessage]: (data: ToIdeFromWebviewProtocol[K][0]) => unknown;
  } = {
    openUrl: (url: string) => {
      if (isExternalUrl(url)) {
        return shell.openExternal(url);
      }
    },
    copyText: ({ text }: { text: string }) => clipboard.writeText(text),
    toggleDevTools: () => {
      if (!project.view.webContents.isDestroyed()) {
        project.view.webContents.toggleDevTools();
      }
    },
    showFile: ({ filepath, txId }: { filepath: string; txId?: string }) => {
      if (
        project === active &&
        !window.isDestroyed() &&
        !window.webContents.isDestroyed()
      ) {
        safeSend(window.webContents, "open-file", { filepath, txId });
      }
    },
    "desktop/reviewState": (state: ReviewState) => {
      if (
        typeof state?.sessionId !== "string" ||
        !Array.isArray(state.txIds) ||
        !state.txIds.every((id) => typeof id === "string")
      )
        return;
      const initial = !project.reviewState;
      project.reviewState = state;
      if (
        project === active &&
        !window.isDestroyed() &&
        !window.webContents.isDestroyed()
      ) {
        safeSend(window.webContents, "projects", projectState());
      }
      if (initial) requestPendingEdits(project);
    },
    "desktop/planState": (state: PlanPanelState) => {
      if (
        typeof state?.sessionId !== "string" ||
        !Array.isArray(state.tasks) ||
        typeof state.completed !== "number" ||
        typeof state.total !== "number"
      )
        return;
      project.planState = state;
      if (
        project === active &&
        !window.isDestroyed() &&
        !window.webContents.isDestroyed()
      ) {
        safeSend(window.webContents, "plan-state", state);
      }
    },
    "desktop/modeState": (data: { mode?: unknown }) => {
      if (typeof data?.mode !== "string") return;
      project.mode = data.mode;
      if (
        project === active &&
        !window.isDestroyed() &&
        !window.webContents.isDestroyed()
      ) {
        safeSend(window.webContents, "projects", projectState());
      }
    },
    "desktop/modelState": (data: unknown) => {
      // Only the active project's models may drive the sidebar/Settings;
      // a background project's state would mislabel the active one.
      if (
        project === active &&
        !window.isDestroyed() &&
        !window.webContents.isDestroyed()
      ) {
        safeSend(window.webContents, "model-state", data);
      }
    },
    insertAtCursor: ({ text }: { text: string }) => {
      if (
        project === active &&
        !window.isDestroyed() &&
        !window.webContents.isDestroyed()
      ) {
        window.webContents.focus();
        safeSend(window.webContents, "insert-text", text);
      }
    },
  };
  return handlers;
}

function currentPalette() {
  return palettes[nativeTheme.shouldUseDarkColors ? "dark" : "light"];
}

/** Right-click Copy, Cut, Paste, Select All for prompt and chat text. */
function attachContextMenu(contents: Electron.WebContents) {
  contents.on("context-menu", (_event, params) => {
    const template = contextMenuTemplate(params);
    if (template.length === 0) return;
    Menu.buildFromTemplate(template).popup({
      window: BrowserWindow.fromWebContents(contents) ?? undefined,
    });
  });
}

function createWindow() {
  const palette = currentPalette();
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    title: "Continue",
    icon: join(outDir, "icon.png"),
    backgroundColor: palette.background,
    autoHideMenuBar: false,
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const }
      : {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            color: palette.chrome,
            symbolColor: palette.menuText,
            height: 40,
          },
        }),
    webPreferences: {
      preload: join(outDir, "workbench-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (process.platform !== "darwin") {
    window.setMenuBarVisibility(false);
  }
  attachContextMenu(window.webContents);

  const fromWorkbench = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    isTrustedSender(event, window.webContents, workbenchPage);
  const onWorkbench = (
    channel: string,
    listener: (event: IpcMainEvent, ...args: any[]) => void,
  ) =>
    ipcMain.on(channel, (event, ...args) => {
      if (fromWorkbench(event)) listener(event, ...args);
    });
  const handleWorkbench = (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown,
  ) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!fromWorkbench(event)) {
        throw new Error("Not allowed from this window");
      }
      return listener(event, ...args);
    });

  const publish = () => {
    if (!window.isDestroyed()) {
      safeSend(window.webContents, "projects", projectState());
    }
  };

  // Computer control lease (issue #216, slice 2). Main owns the lease,
  // indicator, and stop shortcut. Real input injection is a later
  // slice: without the fake-adapter test flag, capability reports
  // unsupported honestly and enable stays off.
  const computerControlIndicator = new ComputerControlIndicator();
  const stopShortcutLabel =
    process.platform === "darwin" ? "Cmd+Option+Esc" : "Ctrl+Alt+Esc";
  const stopAccelerator =
    process.platform === "darwin"
      ? "Command+Option+Escape"
      : "Control+Alt+Escape";
  const fakeComputerControl =
    process.env.CONTINUE_COMPUTER_CONTROL_FAKE === "1";
  const x11ComputerControl =
    !fakeComputerControl &&
    process.platform === "linux" &&
    Boolean(process.env.DISPLAY) &&
    !process.env.WAYLAND_DISPLAY;
  const computerControlAdapter = x11ComputerControl
    ? new X11ComputerControlAdapter()
    : fakeComputerControl
      ? new FakeComputerControlAdapter(
          process.platform === "darwin"
            ? "macos"
            : process.platform === "win32"
              ? "windows"
              : "linux",
          process.env.WAYLAND_DISPLAY
            ? "wayland"
            : process.platform === "linux"
              ? "x11"
              : process.platform === "darwin"
                ? "macos"
                : "windows",
        )
      : new UnsupportedComputerControlAdapter(
          process.platform === "linux" && process.env.WAYLAND_DISPLAY
            ? "Wayland control needs the RemoteDesktop portal adapter, which is not in this build yet. X11 sessions are supported."
            : "Real input injection is not available on this platform yet. Linux X11 is supported; Wayland portal, Windows, and macOS adapters land in later slices.",
        );
  let pendingActionApproval: AbortController | undefined;
  const computerControl = new ComputerControlLeaseManager(
    computerControlAdapter,
    stopShortcutLabel,
    {
      // Consent card in chat is the confirmation, no second modal.
      confirmEnable: async () => true,
      registerStopShortcut: () =>
        globalShortcut.register(stopAccelerator, () => {
          void computerControl.stop("stopped-by-user");
        }),
      unregisterStopShortcut: () => {
        globalShortcut.unregister(stopAccelerator);
      },
      showIndicator: (state) => computerControlIndicator.show(state),
      hideIndicator: () => computerControlIndicator.hide(),
      audit: (event) => {
        void auditComputerControl(event).catch((error: Error) =>
          console.error(
            `[computer-control] audit not recorded: ${event.computerEvent}: ${error.message}`,
          ),
        );
      },
      onStateChange: (state) => {
        if (state.state !== "active") pendingActionApproval?.abort();
        for (const project of projects) {
          sendGui(project, {
            messageType: "desktop/computerControlStateChanged",
            messageId: randomUUID(),
            data: state,
          });
        }
      },
    },
  );
  computerControlLeases = computerControl;
  const computerControlTimer = setInterval(() => {
    if (computerControl.publicState().state === "active") {
      computerControl.tick();
      computerControlIndicator.update(computerControl.publicState());
      for (const project of projects) {
        sendGui(project, {
          messageType: "desktop/computerControlStateChanged",
          messageId: randomUUID(),
          data: computerControl.publicState(),
        });
      }
    }
  }, 1000);
  computerControlTimer.unref?.();
  const inputAdapter =
    computerControlAdapter instanceof X11ComputerControlAdapter
      ? computerControlAdapter
      : {
          name: computerControlAdapter.name,
          execute: async () => {
            throw new Error("No input adapter is available on this platform.");
          },
          releaseHeldInput: () => computerControlAdapter.releaseHeldInput(),
        };
  computerControlExecutor = new ComputerControlExecutor({
    leaseManager: computerControl,
    adapter: inputAdapter,
    capture: () =>
      captureScreens(Number(process.env.CONTINUE_SCREENSHOT_MAX_WIDTH) || 1568),
    currentLayoutFingerprint: () =>
      displayLayoutFingerprint(screen.getAllDisplays()),
    toInputPoint: (point) => {
      const { x, y } = screen.dipToScreenPoint(point);
      return { x: Math.round(x), y: Math.round(y) };
    },
    settleMs: Number(process.env.CONTINUE_COMPUTER_CONTROL_SETTLE_MS) || 300,
    confirmAction: async ({ details }) => {
      pendingActionApproval = new AbortController();
      const { response } = await showInAppMessageBox({
        type: "warning",
        buttons: ["Do not allow", "Allow this action"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: "Allow this computer control action?",
        detail: `${details}\n\nStop anytime with ${stopShortcutLabel}.`,
        signal: pendingActionApproval.signal,
        scope: active?.id,
      });
      return response === 1;
    },
    audit: auditComputerControl,
    loadPolicyGrants: () =>
      loadComputerControlPolicyGrants(
        join(app.getPath("userData"), "computer-control-policy.json"),
      ),
  });
  const revokeComputerControl = (reason: string) => {
    void computerControl.revoke(reason);
  };
  screen.on("display-metrics-changed", () =>
    revokeComputerControl("display-changed"),
  );
  powerMonitor.on("suspend", () => revokeComputerControl("suspend"));
  powerMonitor.on("lock-screen", () => revokeComputerControl("lock-screen"));
  window.on("closed", () => {
    clearInterval(computerControlTimer);
    revokeComputerControl("window-closed");
    noticeManager.settleAllSafe();
  });

  const dirWatchers = new Map<string, FSWatcher>();
  const dirRefreshTimers = new Map<string, NodeJS.Timeout>();
  const closeDirWatchers = () => {
    for (const watcher of dirWatchers.values()) watcher.close();
    dirWatchers.clear();
  };
  onWorkbench("fs:watch", (_event, dirs: unknown) => {
    if (!active || !Array.isArray(dirs)) {
      closeDirWatchers();
      return;
    }
    const policy = workspaceFsPolicy(active.path);
    const wanted = new Set(
      dirs.filter((dir): dir is string => typeof dir === "string"),
    );
    for (const [dir, watcher] of dirWatchers) {
      if (!wanted.has(dir)) {
        watcher.close();
        dirWatchers.delete(dir);
      }
    }
    for (const dir of wanted) {
      if (dirWatchers.has(dir)) continue;
      let watcher: FSWatcher;
      try {
        watcher = watch(
          policy.authorize(dir, "list"),
          { persistent: false },
          (type, name) => {
            if (type !== "rename" || (name && policy.isHiddenEntryName(name)))
              return;
            clearTimeout(dirRefreshTimers.get(dir));
            dirRefreshTimers.set(
              dir,
              setTimeout(() => {
                dirRefreshTimers.delete(dir);
                if (!window.isDestroyed())
                  safeSend(window.webContents, "fs:changed", dir);
              }, 150),
            );
          },
        );
      } catch {
        continue;
      }
      watcher.on("error", () => {
        watcher.close();
        dirWatchers.delete(dir);
      });
      dirWatchers.set(dir, watcher);
    }
  });

  const activate = (project: Project | undefined) => {
    if (active !== project) {
      revokeComputerControl("workspace-switch");
      active?.consent.cancel();
      closeDirWatchers();
    }
    active = project;
    applyChatLayout();
    publish();
    noticeManager.resendPending(project?.id);
    if (project) {
      // Surface this project's pending edit reviews (restored or
      // proposed while it was in the background).
      requestPendingEdits(project);
    }
  };

  const openProject = (rawPath: string) => {
    // Canonical path is the dedupe key: symlink/trailing-slash/`..`
    // variants of an open workspace activate it instead of spawning a
    // duplicate engine (duplicate indexing, split pending edits).
    const path = canonicalWorkspacePath(rawPath);
    const existing = projects.find((p) => p.path === path);
    settings.recent = [path, ...settings.recent.filter((r) => r !== path)];
    settings.recent = settings.recent.slice(0, 12);
    saveSettings();
    if (existing) {
      activate(existing);
      return;
    }
    const view = new WebContentsView({
      webPreferences: {
        preload: join(outDir, "preload.cjs"),
        contextIsolation: true,
        sandbox: true,
      },
    });
    attachContextMenu(view.webContents);
    view.setBackgroundColor(currentPalette().background);
    view.setVisible(false);
    window.contentView.addChildView(view);
    let project: Project;
    // Rapid close+reopen may re-acquire a still-stopping manager; reuse
    // its workspaceId so envelope routing stays consistent, and its
    // start() waits for the old tree to exit (no duplicate engine).
    const { manager } = engineRegistry.acquire(path, (canonical) =>
      // Stable workspace id (PR-2.1): derived from the canonical path
      // so durable edit transactions restore across app restarts
      // instead of being orphaned under a per-launch random UUID.
      createEngineManager(
        window,
        () => project,
        workspaceIdForPath(canonical),
        canonical,
      ),
    );
    const id = manager.workspaceId;
    const consent = createContextApprovals(
      settings,
      currentProviders,
      (options) => showInAppMessageBox({ ...options, scope: id }),
      saveSettings,
    );
    project = { id, path, view, manager, consent };
    projects.push(project);
    void manager.start().catch((error: Error) => {
      // Crash dialog is onCrash's job (final crash only); a start
      // rejection here is ready-timeout/handshake, already logged.
      console.error(`Engine start failed for ${path}: ${error.message}`);
    });
    view.webContents.on("dom-ready", () => {
      void view.webContents.insertCSS(guiTheme);
      noticeManager.resendPending(project.id);
    });
    // GUI (re)loaded: replay pending edit reviews it may have missed.
    view.webContents.on("did-start-navigation", (event) => {
      if (!event.isMainFrame || event.isSameDocument) return;
      project.consent.cancel();
      noticeManager.settleScopeSafe(project.id);
      project.reviewState = undefined;
      if (project === active) publish();
    });
    void view.webContents.loadURL(pathToFileURL(chatPage).href);
    activate(project);
  };

  const closeProject = async (id: string) => {
    const index = projects.findIndex((p) => p.id === id);
    if (index < 0) {
      return;
    }
    const [project] = projects.splice(index, 1);
    revokeComputerControl("session-close");
    project.consent.cancel();
    noticeManager.settleScopeSafe(project.id);
    window.contentView.removeChildView(project.view);
    project.view.webContents.close();
    if (active === project) {
      activate(projects[Math.min(index, projects.length - 1)]);
    } else {
      publish();
    }
    // Awaited process-tree cleanup: MCP servers and other engine
    // grandchildren are reaped, not orphaned (PR-2.2).
    await engineRegistry.release(project.path);
  };

  /**
   * Awaited, coalesced restart of every engine (settings changes).
   * Rapid provider edits collapse into one stop+start per workspace;
   * the view reloads only once its new engine generation is ready.
   */
  const restartEngines = async () => {
    revokeComputerControl("engine-restart");
    writeAppConfig();
    for (const project of projects) {
      noticeManager.settleScopeSafe(project.id);
    }
    await Promise.all(
      projects.map(async (project) => {
        try {
          await project.manager.restart();
          if (!project.view.webContents.isDestroyed()) {
            project.view.webContents.reload();
          }
        } catch (error) {
          console.error(
            `Engine restart failed for ${project.path}: ` +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      }),
    );
  };

  function refreshSshModels() {
    // Names are discovered by the engine from the connected endpoint
    // during config refresh. Desktop main never stores them.
    // App settings publish to the app-owned runtime config.
    writeAppConfig();
    for (const project of projects) {
      sendEngine(project, {
        messageType: "config/refreshProfiles",
        messageId: randomUUID(),
        data: { reason: "Ollama SSH connection changed" },
      });
    }
  }

  function stopSsh(id: string) {
    const tunnel = tunnels.get(id);
    if (!tunnel) return;
    const wasConnected = tunnel.status.state === "connected";
    const closed = tunnel.stop();
    tunnels.delete(id);
    if (wasConnected) refreshSshModels();
    return closed;
  }

  function connectSsh(provider: Provider) {
    if (!provider.ssh) return;
    let online = false;
    const tunnel = watchOllamaSsh(
      provider.ssh,
      reservedPorts(provider.id),
      ollamaModels,
      (status) => {
        console.log(
          "[ssh]",
          deriveSshLabel(provider),
          status.state,
          status.detail ?? "",
        );
        if (online || status.state === "connected") refreshSshModels();
        online = status.state === "connected";
        if (!window.isDestroyed()) safeSend(window.webContents, "ssh:status");
      },
      spawn,
      { label: deriveSshLabel(provider) },
    );
    tunnels.set(provider.id, tunnel);
  }

  handleWorkbench(
    "settings:ssh",
    async (event, id: string, connected: boolean) => {
      if (typeof connected !== "boolean")
        throw new Error("Invalid SSH request");
      const provider = settings.providers.find((p) => p.id === id);
      if (!provider?.ssh) throw new Error("SSH connection not found");
      await stopSsh(id);
      saveSettings();
      if (connected) connectSsh(provider);
      else refreshSshModels();
    },
  );

  const projectFor = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    projects.find((p) => isTrustedSender(event, p.view.webContents, chatPage));

  const sshMachineRows = () =>
    settings.providers
      .filter((provider) => provider.ssh)
      .map((provider) => {
        const status = tunnels.get(provider.id)?.status;
        return {
          id: provider.id,
          label: deriveSshLabel(provider),
          state: status?.state ?? "disconnected",
          detail: status?.detail,
        };
      });
  const handleChat = (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown,
  ) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!projectFor(event)) throw new Error("Not allowed from this window");
      return listener(event, ...args);
    });
  handleChat("sshMachines:list", () => sshMachineRows());
  handleChat(
    "sshMachines:setConnected",
    async (_event, id: string, connected: boolean) => {
      if (typeof connected !== "boolean")
        throw new Error("Invalid SSH request");
      const provider = settings.providers.find((p) => p.id === id);
      if (!provider?.ssh) throw new Error("SSH connection not found");
      await stopSsh(id);
      // Disconnect clears persisted discovered names and republishes
      // zero models for this machine before any reconnect discovery.
      saveSettings();
      if (connected) connectSsh(provider);
      else refreshSshModels();
      return sshMachineRows();
    },
  );

  const requireActive = () => {
    if (!active) {
      throw new Error("No folder is open");
    }
    return active.path;
  };

  const sendCommand = (command: string) => () =>
    safeSend(window.webContents, "command", command);

  // Shell panel (3E): every spawn goes through
  // ShellRunManager -> processExecution (argv, caps, cancel, audit).
  // Raw shell is confirmed here, in-app, per run, with the exact
  // command shown; the renderer cannot supply or remember a grant.
  const shellRuns = new ShellRunManager({
    confirmRawShell: async ({ command, cwd }) => {
      const { response } = await showInAppMessageBox({
        type: "warning",
        buttons: ["Cancel", "Run raw shell"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: "Run this exact shell command?",
        detail:
          `${command}\n\nWorking directory: ${cwd}\n\n` +
          "Raw shell runs with your full user privileges and full " +
          "shell syntax (pipes, redirection, substitution). It is " +
          "never auto-approved: you will be asked again for every run.",
        scope: active?.id,
      });
      return response === 1;
    },
    onAudit: (event) => console.error(`[shell] ${JSON.stringify(event)}`),
  });
  const shellHandler =
    (
      kind: ShellRunKind,
      start: (workspace: string, request: any) => ShellRunHandle,
    ) =>
    (event: Electron.IpcMainInvokeEvent, request: any) => {
      const failure = (error: unknown) => ({
        kind,
        error: error instanceof Error ? error.message : String(error),
        errorCode: (error as { code?: string })?.code,
      });
      try {
        const project = active;
        const handle = start(requireActive(), request);
        safeSend(event.sender, "shell:started", { runId: handle.runId, kind });
        return handle.done.then((result) => {
          if (project) {
            project.terminalOutput = [result.stdout, result.stderr]
              .filter(Boolean)
              .join("\n");
          }
          return result;
        }, failure);
      } catch (error) {
        return failure(error);
      }
    };

  const menu = Menu.buildFromTemplate([
    {
      label: "File",
      submenu: [
        {
          label: "New chat",
          accelerator: "CmdOrCtrl+N",
          click: sendCommand("new-chat"),
        },
        {
          label: "Open folder...",
          accelerator: "CmdOrCtrl+O",
          click: sendCommand("open-folder"),
        },
        {
          label: "Close tab or folder",
          accelerator: "CmdOrCtrl+W",
          click: sendCommand("close-tab-or-folder"),
        },
        {
          label: "Close folder",
          click: sendCommand("close-folder"),
        },
        {
          label: "Settings and config...",
          accelerator: "CmdOrCtrl+,",
          click: sendCommand("settings"),
        },
        {
          label: "Forget context approvals",
          click: () => {
            try {
              forgetContextApprovals(settings, projects, saveSettings);
            } catch {
              notifyErrorCard(
                "Continue",
                "Could not save the change to context approvals.",
              );
            }
          },
        },
        { type: "separator" },
        {
          label: "Stop computer control",
          click: () => void computerControl.stop("stopped-by-user"),
        },
        { label: "Exit", accelerator: "CmdOrCtrl+Q", role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        {
          label: "Command Palette",
          accelerator: "CmdOrCtrl+Shift+P",
          click: sendCommand("palette"),
        },
        {
          label: "Chat History",
          accelerator: "CmdOrCtrl+H",
          click: sendCommand("history"),
        },
        {
          label: "Toggle Explorer",
          accelerator: "CmdOrCtrl+B",
          click: sendCommand("toggle-explorer"),
        },
        {
          label: "Toggle Terminal",
          accelerator: "CmdOrCtrl+`",
          click: sendCommand("toggle-terminal"),
        },
        {
          label: "Move to Next Pane",
          accelerator: "F6",
          click: sendCommand("next-pane"),
        },
        { type: "separator" },
        { role: "toggleDevTools" },
      ],
    },
    {
      label: "Browser",
      submenu: [
        process.platform === "linux"
          ? {
              label: "Open Chrome pairing window...",
              click: () => {
                void showInAppMessageBox({
                  type: "info",
                  title: "Pair Chrome with Continue",
                  message:
                    "Open the Continue Browser Bridge extension popup after confirming.",
                  detail:
                    "A one-time pairing window will open for 120 seconds. Compare the short authentication string and both full key fingerprints in the extension and this card. Pairing is unavailable when secure OS keychain persistence is not available.",
                  buttons: ["Cancel", "Open pairing window"],
                  defaultId: 1,
                  cancelId: 0,
                  noLink: true,
                }).then(({ response }) => {
                  if (response === 1) {
                    browserBroker?.openPairingWindow();
                  }
                });
              },
            }
          : { label: "Chrome pairing (Linux only)", enabled: false },
        {
          label: "Stop browser access",
          click: () => {
            void browserBroker?.stopAllSessions().catch((error) => {
              notifyErrorCard(
                "Browser Stop",
                error instanceof Error
                  ? error.message
                  : "Could not stop browser access",
              );
            });
          },
        },
        {
          label: "Revoke site access...",
          click: () => {
            const grants = browserBroker?.siteGrants ?? [];
            void showInAppMessageBox({
              type: "question",
              title: "Revoke site access",
              message: grants.length
                ? "Which site should Continue lose access to?"
                : "No site currently has browser access.",
              buttons: [
                grants.length ? "Cancel" : "OK",
                ...grants.map((grant) => grant.origin),
              ],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            })
              .then(async ({ response }) => {
                const grant = grants[response - 1];
                if (grant) await browserBroker?.revokeSiteGrant(grant);
              })
              .catch((error) => {
                notifyErrorCard(
                  "Revoke site access",
                  error instanceof Error
                    ? error.message
                    : "Could not revoke site access",
                );
              });
          },
        },
        {
          label: "Revoke all Chrome pairings...",
          click: () => {
            void showInAppMessageBox({
              type: "warning",
              title: "Revoke Chrome pairings",
              message: "Revoke every paired Chrome profile?",
              detail:
                "Existing browser sessions will stop and each profile will need to pair again.",
              buttons: ["Cancel", "Revoke all"],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            })
              .then(async ({ response }) => {
                if (response === 1) await browserBroker?.revokeAll();
              })
              .catch((error) => {
                notifyErrorCard(
                  "Revoke Chrome pairings",
                  error instanceof Error
                    ? error.message
                    : "Could not revoke Chrome pairings",
                );
              });
          },
        },
        {
          label: "Export browser audit log...",
          click: () => {
            void (async () => {
              try {
                const consent = await showInAppMessageBox({
                  type: "warning",
                  title: "Export browser activity metadata?",
                  message:
                    "The export contains site origins, action types, timestamps, and decision outcomes that may reveal browsing activity.",
                  detail:
                    "It does not contain page contents, snapshots, screenshots, form values, full URLs, query strings, fragments, credentials, signing keys, or ciphertext. The file stays on this device unless you share it.",
                  buttons: ["Cancel", "Continue to save"],
                  defaultId: 0,
                  cancelId: 0,
                });
                if (consent.response !== 1) return;
                const save = await dialog.showSaveDialog(window, {
                  title: "Export verified browser audit",
                  defaultPath: join(
                    app.getPath("downloads"),
                    "continue-browser-audit.json",
                  ),
                  filters: [{ name: "JSON", extensions: ["json"] }],
                });
                if (save.canceled || !save.filePath) return;
                const exportData = await exportBrowserAuditMetadata();
                const temporaryPath = save.filePath + ".tmp-" + randomUUID();
                try {
                  const fd = openSync(temporaryPath, "wx", 0o600);
                  try {
                    writeFileSync(
                      fd,
                      JSON.stringify(exportData, null, 2) + "\n",
                    );
                    fsyncSync(fd);
                    fchmodSync(fd, 0o600);
                  } finally {
                    closeSync(fd);
                  }
                } catch (error) {
                  try {
                    unlinkSync(temporaryPath);
                  } catch {}
                  throw error;
                }
                try {
                  renameSync(temporaryPath, save.filePath);
                  chmodSync(save.filePath, 0o600);
                  if (process.platform !== "win32") {
                    const directoryFd = openSync(dirname(save.filePath), "r");
                    try {
                      fsyncSync(directoryFd);
                    } finally {
                      closeSync(directoryFd);
                    }
                  }
                } catch (error) {
                  try {
                    unlinkSync(temporaryPath);
                  } catch {}
                  throw error;
                }
                void showInAppMessageBox({
                  type: "info",
                  title: "Browser audit exported",
                  message: "The verified browser audit was exported.",
                  detail: `${exportData.entries.length} retained metadata events were included. Page contents and form values are not part of this export.`,
                  buttons: ["OK"],
                });
              } catch (error) {
                notifyErrorCard(
                  "Browser audit export",
                  error instanceof Error
                    ? error.message
                    : "Could not export browser audit",
                );
              }
            })();
          },
        },
      ],
    },
    {
      label: "Help",
      submenu: [
        {
          label: "About Continue Desktop",
          click: () =>
            void showInAppMessageBox({
              type: "info",
              title: "About Continue Desktop",
              message: "Continue Desktop",
              detail: `Version ${app.getVersion()}\nElectron ${process.versions.electron}`,
              buttons: ["OK"],
            }),
        },
        { type: "separator" },
        { label: "Show Logs", click: sendCommand("show-logs") },
        {
          label: "Copy Logs",
          click: () => clipboard.writeText(readLogTail(2_000_000)),
        },
        {
          label: "Save Logs As...",
          click: () => {
            void dialog
              .showSaveDialog(window, {
                title: "Save Continue logs",
                defaultPath: "continue-desktop.log",
              })
              .then((result) => {
                if (!result.canceled && result.filePath) {
                  writeFileSync(result.filePath, readLogTail(5_000_000), {
                    mode: 0o600,
                  });
                }
              });
          },
        },
        {
          label: "Open Logs Folder",
          click: () => shell.openPath(dirname(logFilePath())),
        },
        { type: "separator" },
        {
          label: "Verify audit logs",
          click: () => {
            void verifyAuditStores()
              .then(({ permission, browser }) => {
                const ok = permission.ok && browser.ok;
                void showInAppMessageBox({
                  type: ok ? "info" : "error",
                  title: "Audit log verification",
                  message: ok
                    ? "Both audit streams are valid."
                    : "At least one audit stream failed verification.",
                  detail: [
                    `Permission audit: ${permission.ok ? `valid (${permission.checked} records)` : (permission.error ?? "invalid")}`,
                    `Browser activity audit: ${browser.ok ? `valid (${browser.checked} records)` : (browser.error ?? "invalid")}`,
                  ].join("\n"),
                  buttons: ["OK"],
                });
              })
              .catch((error) => {
                notifyErrorCard(
                  "Audit log verification",
                  error instanceof Error
                    ? error.message
                    : "Could not verify audit logs",
                );
              });
          },
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
  onWorkbench("menu:popup", (event, label: unknown, x: unknown, y: unknown) => {
    if (
      typeof label !== "string" ||
      !["File", "Edit", "View", "Browser", "Help"].includes(label) ||
      typeof x !== "number" ||
      typeof y !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return;
    }
    menu.items
      .find((item) => item.label.replace("&", "") === label)
      ?.submenu?.popup({ window, x: Math.round(x), y: Math.round(y) });
  });

  ipcMain.on("host-info", (event) => {
    const project = projectFor(event);
    if (!project) {
      event.returnValue = null;
      return;
    }
    event.returnValue = {
      version: app.getVersion(),
      windowId: project.id,
      machineId: getOrCreateInstallationId(app.getPath("userData")),
      workspacePaths: [pathToFileURL(project.path).href],
      engineGeneration: project.manager.engineGeneration,
      schemaVersion: 1,
    };
  });
  // Message ids main itself issued to the chat view via gui:send
  // (navigateTo, focusContinueInputWithoutClear, newSession, ...).
  // Chat listeners answer each one with respond() under the same id;
  // those answers are GUI-only and must not be forwarded to the
  // engine, where they only produce repeated "engine stopped"
  // errors during shutdown/restart. Ids are kept briefly because
  // several listeners can answer the same message.
  const guiSendIds = new Map<string, number>();
  const rememberGuiSend = (messageId: string) => {
    const now = Date.now();
    for (const [id, at] of guiSendIds) {
      if (now - at > 60_000 || guiSendIds.size > 1000) guiSendIds.delete(id);
    }
    guiSendIds.set(messageId, now);
  };
  ipcMain.on("to-host", async (event, raw: Message) => {
    const project = projectFor(event);
    if (!project) {
      return;
    }
    const checked = validateEnvelope(raw, {
      engineGeneration: project.manager.engineGeneration,
      workspaceId: project.id,
    });
    if (!checked.ok) {
      console.error(
        `Dropping renderer message (${checked.reason}): ${checked.detail}`,
      );
      return;
    }
    let msg: Message = checked.message;
    if (guiSendIds.has(msg.messageId)) return; // gui:send answer, GUI-only
    if (
      msg.messageType === "desktop/computerControlEnable" ||
      msg.messageType === "desktop/computerControlStop" ||
      msg.messageType === "desktop/computerControlState"
    ) {
      // Sender already validated by projectFor + envelope above.
      // Binding fields come from main, never from the renderer payload.
      try {
        let content: unknown;
        if (msg.messageType === "desktop/computerControlEnable") {
          const parsed = parseEnableRequest(msg.data);
          if (!parsed) {
            content = {
              ok: false,
              error: "invalid-action",
              message: "Enable request was not understood.",
              state: computerControl.publicState(),
            };
          } else {
            const result = await computerControl.enable({
              ...parsed,
              workspaceId: project.id,
              workspaceName: basename(project.path),
              engineGeneration: project.manager.engineGeneration,
              runKind: "interactive",
              layoutFingerprint: displayLayoutFingerprint(
                screen.getAllDisplays(),
              ),
            });
            content = result.ok
              ? { ok: true, state: computerControl.publicState() }
              : {
                  ok: false,
                  error: result.error,
                  message: result.message,
                  state: computerControl.publicState(),
                };
          }
        } else if (msg.messageType === "desktop/computerControlStop") {
          await computerControl.stop("stopped-by-user");
          content = computerControl.publicState();
        } else {
          content = computerControl.publicState();
        }
        sendGui(project, {
          ...msg,
          data: { done: true, status: "success", content },
        });
      } catch (error) {
        sendGui(project, {
          ...msg,
          data: {
            done: true,
            status: "error",
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return;
    }
    if (msg.messageType === "desktop/noticeAction") {
      const data = msg.data as
        { noticeId?: unknown; actionId?: unknown } | undefined;
      if (
        typeof data?.noticeId === "string" &&
        typeof data?.actionId === "string"
      ) {
        noticeManager.resolve(data.noticeId, data.actionId);
      }
      return;
    }
    if (
      msg.messageType === "desktop/requestContextGrowth" ||
      msg.messageType === "desktop/cancelContextGrowth" ||
      msg.messageType === "desktop/notice"
    )
      return;
    // PR-1.3: strip plaintext provider secrets in main, before anything
    // reaches the engine or a config file. Config gets a secretRef only.
    let intercepted;
    try {
      intercepted = await interceptSecretMessage(secretStore, msg);
    } catch (error) {
      // Never echo the payload: it may contain a secret.
      sendGui(project, {
        ...msg,
        data: {
          done: true,
          status: "error",
          error:
            error instanceof Error ? error.message : "Secret storage failed",
        },
      });
      return;
    }
    injectSecrets(intercepted.stored);
    if (MCP_SECRET_REFRESH_MESSAGES.has(msg.messageType)) {
      injectReferencedSecrets(project, msg.data);
    }
    for (const warning of intercepted.warnings) {
      void showInAppMessageBox({
        type: "warning",
        message: "API key cannot be persisted",
        detail: warning,
        buttons: ["OK"],
      });
    }
    if (intercepted.action === "drop") {
      sendGui(project, {
        ...msg,
        data: { done: true, status: "error", error: intercepted.reason },
      });
      return;
    }
    msg = intercepted.message;
    if (msg.messageType === "applyToFile" && !msg.data?.sessionId) {
      msg.data = { ...msg.data, sessionId: project.reviewState?.sessionId };
    }
    const handler = hostHandlers(window, project)[msg.messageType];
    if (!handler) {
      forwardToEngine(project, msg);
      return;
    }
    try {
      const content = await handler(msg.data);
      sendGui(project, {
        ...msg,
        data: { done: true, status: "success", content },
      });
    } catch (error) {
      const report = describeError(msg.messageType, error);
      recordDesktopFailure(app.getPath("userData"), report);
      if (report.popup) {
        console.warn(errorLogLine(report));
      } else {
        console.debug(errorLogLine(report));
      }
      sendGui(project, {
        ...msg,
        data: { done: true, status: "error", error: String(error) },
      });
      if (report.popup) {
        sendGui(project, {
          messageType: "desktop/notice",
          messageId: randomUUID(),
          data: { level: "error", message: errorNotice(report) },
        });
      }
    }
  });

  onWorkbench("layout", (_event, rect: Electron.Rectangle) => {
    chatBounds = rect;
    applyChatLayout();
  });
  onWorkbench("chat:visible", (_event, visible: boolean) => {
    if (!visible) active?.consent.cancel();
    chatVisible = visible;
    applyChatLayout();
  });
  onWorkbench(
    "editor:tabChanged",
    (
      _event,
      projectId: string,
      change: "opened" | "closed",
      fileUri: string,
    ) => {
      const project = projects.find((p) => p.id === projectId);
      if (!project) return;
      sendEngine(project, {
        messageType: `files/${change}`,
        messageId: randomUUID(),
        data: { uris: [fileUri] },
      });
    },
  );
  onWorkbench("gui:send", (event, messageType: string, data: unknown) => {
    if (messageType === "desktop/focusSettings") {
      if (data === "navigation") window.webContents.focus();
      if (data === "content" && chatVisible) active?.view.webContents.focus();
      return;
    }
    if (active) {
      const messageId = randomUUID();
      rememberGuiSend(messageId);
      sendGui(active, { messageType, messageId, data });
    }
  });
  onWorkbench("editor:edited", (_event, projectId: string, edit: unknown) => {
    const project = projects.find((p) => p.id === projectId);
    if (!project) return;
    sendEngine(project, {
      messageType: "files/smallEdit",
      messageId: randomUUID(),
      data: { actions: [edit] },
    });
  });
  handleWorkbench(
    "editor:complete",
    async (_event, projectId: string, input: unknown) => {
      const project = projects.find((p) => p.id === projectId);
      const request = {
        messageType: "autocomplete/complete",
        messageId: randomUUID(),
        data: input,
      };
      if (!project || !sendEngine(project, request)) return [];
      const reply = await project.manager
        .trackRequest(request)
        ?.catch(() => undefined);
      return reply?.data?.content ?? [];
    },
  );
  handleWorkbench("projects:state", () => projectState());
  handleWorkbench("projects:activate", (_event, id: string | null) =>
    activate(projects.find((p) => p.id === id)),
  );
  handleWorkbench("projects:close", (_event, id: string) => closeProject(id));
  handleWorkbench("projects:openDialog", async () => {
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory"],
    });
    if (result.filePaths[0]) {
      openProject(result.filePaths[0]);
    }
  });
  handleWorkbench("projects:openRecent", (_event, path: string) => {
    if (!settings.recent.includes(path) || !isDirectory(path)) {
      throw new Error(`Folder not found: ${path}`);
    }
    openProject(path);
  });
  handleWorkbench("recent:list", () =>
    settings.recent.map((path) => ({
      path,
      name: basename(path),
      exists: isDirectory(path),
    })),
  );
  handleWorkbench("recent:forget", (_event, path: string) => {
    settings.recent = settings.recent.filter((r) => r !== path);
    saveSettings();
  });

  handleWorkbench("workspace:info", async () => {
    const path = requireActive();
    return { path, name: basename(path), branch: await gitBranch(path) };
  });
  handleWorkbench("ollama:status", async (_event, url?: string) => {
    const models = await ollamaModels(url ?? settings.ollamaUrl);
    return {
      url: url ? normalizeUrl(url) : settings.ollamaUrl,
      models,
    };
  });

  handleWorkbench("theme:toggle", () => {
    settings.theme = nativeTheme.shouldUseDarkColors ? "light" : "dark";
    saveSettings();
    nativeTheme.themeSource = settings.theme;
    const palette = currentPalette();
    window.setBackgroundColor(palette.background);
    if (process.platform !== "darwin") {
      window.setTitleBarOverlay({
        color: palette.chrome,
        symbolColor: palette.menuText,
      });
    }
    for (const project of projects) {
      project.view.setBackgroundColor(palette.background);
    }
  });
  handleWorkbench("settings:get", () => ({
    ollamaUrl: settings.ollamaUrl,
    configPath: settingsPath(),
    canStoreKeys: secretStore.canPersist,
    // hasKey only in UI payloads: no value, no secretRef.
    providers: toUiProviders(currentProviders(), secretStore),
  }));
  handleWorkbench("settings:setOllama", (_event, url: string) => {
    const base = normalizeUrl(new URL(normalizeUrl(url)).href);
    checkSshPort(base);
    settings.ollamaUrl = base;
    saveSettings();
    return restartEngines();
  });
  handleWorkbench(
    "settings:saveProvider",
    async (event, input: SaveProviderInput) => {
      if (input.apiBase) checkSshPort(normalizeUrl(input.apiBase), input.id);
      const local = input.ssh?.localPort;
      if (local && reservedPorts(input.id).has(local)) {
        throw new Error(
          `Local port ${local} is reserved. Choose a different port.`,
        );
      }
      // Add or edit (3A): edit keeps the id/secret name, a new key
      // rotates, blank keeps, clearKey deletes. Deny paths throw and
      // change nothing; the result is hasKey-only.
      const result = await saveProviderSettings(
        settings.providers,
        input,
        secretStore,
        () => randomUUID(),
        saveProviders,
      );
      const closed = stopSsh(result.provider.id);
      if (result.provider.ssh) {
        await closed;
        writeAppConfig();
        // Down by default: only an explicit Save & connect activates
        // this machine. Saving or editing alone never connects.
        if (input.connect === true) connectSsh(result.provider);
      } else {
        void restartEngines();
      }
      return {
        hasKey: result.hasKey,
        persisted: result.persisted,
        ...(result.warning ? { warning: result.warning } : {}),
      };
    },
  );
  handleWorkbench("settings:removeProvider", async (event, id: string) => {
    const existing = settings.providers.find((p) => p.id === id);
    const ssh = existing?.ssh;
    if (existing) {
      for (const identity of providerModelIdentities(
        currentProviders().find((p) => p.id === id) ?? existing,
        secretStore,
      )) {
        harvestExclusions.add(identity);
      }
    }
    const result = removeProviderSettings(
      settings.providers,
      id,
      secretStore,
      saveProviders,
    );
    const closed = stopSsh(id);
    if (ssh) {
      await closed;
      refreshSshModels();
    } else await restartEngines();
    return { removed: result.removed, hasKey: result.hasKey };
  });
  // Explicit per-item migration of legacy plaintext (.env). Listing never returns values; migrating one item
  // requires a keychain and leaves plaintext untouched on failure.
  handleWorkbench("secrets:listPlaintext", () => listPlaintextSecrets());
  handleWorkbench("secrets:migratePlaintext", async (_event, id: string) => {
    try {
      const contents = plaintextContents();
      const item = scanPlaintextSecrets(contents, secretStore).find(
        (candidate) => candidate.id === id,
      );
      const before = contents.dotEnv;
      // Structured result, never a handler throw: when OS encryption is
      // unavailable the UI shows one clear message and the plaintext
      // file is left untouched. The rewrite is atomic (tmp + rename)
      // and only runs after a verified decrypt round-trip in the store.
      const result = await migratePlaintextSecret(
        secretStore,
        item,
        before ?? "",
        (next) => {
          const path = join(globalDir(), ".env");
          const tmp = `${path}.tmp`;
          writeFileSync(tmp, next, { mode: 0o600 });
          renameSync(tmp, path);
        },
      );
      if (result.ok && item) {
        injectSecrets([
          { name: item.secretName, value: item.value, persisted: true },
        ]);
      }
      return { ...result, remaining: listPlaintextSecrets() };
    } catch {
      // Never surface as an unhandled handler error; plaintext untouched.
      return {
        ok: false as const,
        skipped: true as const,
        reason: "encryption-unavailable" as const,
        message:
          "Migration skipped: OS encryption is unavailable, so the key " +
          "was left where it is. Unlock or enable your system keychain " +
          "(GNOME Keyring or KWallet), restart Continue, and try again.",
        remaining: listPlaintextSecrets(),
      };
    }
  });
  ipcMain.handle("logs:show", (event) => {
    if (!fromWorkbench(event) && !projectFor(event)) {
      throw new Error("Not allowed from this window");
    }
    sendCommand("show-logs")();
  });
  handleWorkbench("logs:read", () => readLogTail());
  handleWorkbench("logs:copy", () => {
    clipboard.writeText(readLogTail(2_000_000));
    return { ok: true };
  });
  handleWorkbench("logs:save", async () => {
    const result = await dialog.showSaveDialog(window, {
      title: "Save Continue logs",
      defaultPath: "continue-desktop.log",
      filters: [{ name: "Log", extensions: ["log", "txt"] }],
    });
    if (result.canceled || !result.filePath) return { ok: false };
    writeFileSync(result.filePath, readLogTail(5_000_000), { mode: 0o600 });
    return { ok: true, path: result.filePath };
  });
  handleWorkbench("settings:testProvider", async (event, id: unknown) => {
    if (typeof id !== "string") {
      return { ok: false, detail: "Server not found" };
    }
    const provider = settings.providers.find((p) => p.id === id);
    if (!provider) {
      return { ok: false, detail: "Server not found" };
    }
    if (provider.provider === "ollama") {
      if (provider.ssh) {
        return (
          tunnels.get(provider.id)?.test() ?? {
            ok: false,
            detail: "Disconnected",
          }
        );
      }
      const models = await ollamaModels(provider.apiBase ?? settings.ollamaUrl);
      return models
        ? { ok: true, detail: `Connected · ${models.length} models` }
        : { ok: false, detail: "Offline" };
    }
    const base = (
      provider.apiBase ??
      {
        openai: "https://api.openai.com/v1",
        anthropic: "https://api.anthropic.com/v1",
        gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
        openrouter: "https://openrouter.ai/api/v1",
        mistral: "https://api.mistral.ai/v1",
        deepseek: "https://api.deepseek.com/v1",
        groq: "https://api.groq.com/openai/v1",
      }[provider.provider] ??
      ""
    ).replace(/\/+$/, "");
    if (!base) {
      return { ok: false, detail: "No endpoint configured" };
    }
    const key = secretStore.get(secretName(provider));
    try {
      const response = await fetch(`${base}/models`, {
        signal: AbortSignal.timeout(5000),
        headers: key
          ? provider.provider === "anthropic"
            ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
            : { authorization: `Bearer ${key}` }
          : {},
      });
      return response.ok
        ? { ok: true, detail: "Connected" }
        : {
            ok: false,
            detail:
              response.status === 401 || response.status === 403
                ? "Key rejected"
                : `HTTP ${response.status}`,
          };
    } catch {
      return { ok: false, detail: "Unreachable" };
    }
  });

  // Shell panel (3E). Requests are validated and
  // confined in ShellRunManager; results/errors return as values so the
  // panel can render deny reasons (incl. raw-shell not granted).
  handleWorkbench(
    "shell:runArgv",
    shellHandler("argv", (workspace, request) =>
      shellRuns.startArgv(workspace, request),
    ),
  );
  handleWorkbench(
    "shell:runRawShell",
    shellHandler("raw-shell", (workspace, request) =>
      shellRuns.startRawShell(workspace, request),
    ),
  );
  handleWorkbench("shell:cancel", (_event, runId: string) =>
    shellRuns.cancel(runId),
  );

  let lsp: LspClient | undefined;
  let lspRoot = "";
  const lspClient = () => {
    const root = requireActive();
    if (!lsp || lspRoot !== root) {
      lsp?.dispose();
      lspRoot = root;
      lsp = new LspClient(root, (value) =>
        safeSend(window.webContents, "lsp:diagnostics", value),
      );
    }
    return lsp;
  };
  handleWorkbench("lsp:request", (_event, method: string, params: unknown) =>
    lspClient().request(method, params),
  );
  handleWorkbench("lsp:notify", (_event, method: string, params: unknown) =>
    lspClient().notify(method, params),
  );

  handleWorkbench("fs:list", async (_event, dir: string) => {
    const policy = workspaceFsPolicy(requireActive());
    const entries = await listAuthorized(policy, dir || ".");
    return entries
      .filter((entry) => !policy.isHiddenEntryName(entry.name))
      .map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }))
      .sort((a, b) =>
        a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1,
      );
  });
  handleWorkbench(
    "fs:search",
    async (_event, query: string, maxResults?: number) => {
      if (
        typeof query !== "string" ||
        query.length > 256 ||
        /[\0\r\n]/.test(query)
      ) {
        throw new Error(
          "Search query must be a single line of at most 256 characters",
        );
      }
      const text = query.trim();
      if (!text) return [];

      const workspace = requireActive();
      const cwd = workspaceFsPolicy(workspace).authorize(workspace, "list");
      const result = await executeArgv({
        executable: rgPath,
        args: [
          "--color",
          "never",
          "--json",
          "--path-separator",
          "/",
          "--ignore-file",
          ".continueignore",
          "--ignore-file",
          ".gitignore",
          "--glob",
          defaultIgnoresGlob,
          "--fixed-strings",
          "--ignore-case",
          "--max-count",
          "50",
          "-e",
          text,
          ".",
        ],
        cwd,
        workspaceRoots: [workspace],
        timeoutMs: 15_000,
        maxOutputBytesPerStream: Math.min(
          PROCESS_EXECUTION_LIMITS.defaultMaxOutputBytesPerStream,
          512 * 1024,
        ),
        allowWorkspaceExecutable: true,
        context: { permissionMode: "argv", approver: "internal" },
      });

      if (result.exitCode === 1) return [];
      if (result.exitCode !== 0) {
        throw new Error(
          result.stderr ||
            `Workspace search exited with code ${result.exitCode}`,
        );
      }

      const requestedLimit =
        typeof maxResults === "number" && Number.isFinite(maxResults)
          ? Math.trunc(maxResults)
          : 200;
      const limit = Math.max(1, Math.min(200, requestedLimit));
      return result.stdout
        .split(/\r?\n/)
        .flatMap((line) => {
          try {
            const event = JSON.parse(line);
            const data = event.data;
            if (
              event.type !== "match" ||
              typeof data?.path?.text !== "string" ||
              typeof data?.line_number !== "number" ||
              typeof data?.lines?.text !== "string"
            ) {
              return [];
            }
            return [
              {
                filepath: data.path.text.replace(/^\.\//, ""),
                lineNumber: data.line_number,
                text: data.lines.text.trimEnd(),
              },
            ];
          } catch {
            return [];
          }
        })
        .slice(0, limit);
    },
  );
  // safeFs: O_NOFOLLOW/fd-pinned reads and atomic verified writes;
  // narrows the authorize-then-open TOCTOU window, does not close it.
  handleWorkbench("git:run", (_event, request: GitRequest) =>
    handleGitRequest(requireActive(), request),
  );
  handleWorkbench("fs:read", (_event, path: string) =>
    readAuthorizedText(workspaceFsPolicy(requireActive()), path),
  );
  handleWorkbench("fs:readImage", async (_event, path: string) => {
    const mime = IMAGE_MIME[path.split(".").pop()?.toLowerCase() ?? ""];
    if (!mime) throw new Error(`Not an image file: ${path}`);
    const bytes = await readAuthorizedBytes(
      workspaceFsPolicy(requireActive()),
      path,
    );
    if (bytes.length > 25 * 1024 * 1024) {
      throw new Error("Image is larger than 25 MB");
    }
    return {
      dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
      size: bytes.length,
    };
  });
  handleWorkbench("fs:readPdf", (_event, path: string) => {
    if (!/\.pdf$/i.test(path)) throw new Error(`Not a PDF file: ${path}`);
    return readAuthorizedBytes(
      workspaceFsPolicy(requireActive()),
      path,
      100 * 1024 * 1024,
    );
  });
  handleWorkbench("fs:create", (_event, path: string, content: string) =>
    createAuthorizedText(workspaceFsPolicy(requireActive()), path, content),
  );
  handleWorkbench("fs:rename", (_event, oldPath: string, newPath: string) =>
    renameAuthorized(workspaceFsPolicy(requireActive()), oldPath, newPath),
  );
  handleWorkbench("fs:delete", (_event, path: string) =>
    deleteAuthorized(workspaceFsPolicy(requireActive()), path),
  );
  handleWorkbench("fs:write", (_event, path: string, content: string) =>
    writeAuthorizedText(workspaceFsPolicy(requireActive()), path, content),
  );
  const reviewedProject = (edit: {
    sessionId: string;
    txId: string;
    workspaceId: string;
  }) =>
    active?.id === edit?.workspaceId &&
    active.reviewState?.sessionId === edit.sessionId &&
    active.reviewState.txIds.includes(edit.txId)
      ? active
      : undefined;
  onWorkbench(
    "diff:review",
    (
      _event,
      review: {
        sessionId: string;
        txId: string;
        workspaceId: string;
        content: string;
      },
    ) => {
      const project = reviewedProject(review);
      if (!project || typeof review.content !== "string") return;
      sendEngine(project, {
        messageType: "editTx/review",
        messageId: randomUUID(),
        data: { txId: review.txId, content: review.content },
      });
    },
  );
  onWorkbench(
    "diff:settle",
    (
      _event,
      accept: boolean,
      settle: { sessionId: string; txId: string; workspaceId: string },
    ) => {
      // Route by the transaction's workspace (PR-2.1), not whichever
      // project happens to be active; the engine re-verifies
      // workspace + generation before writing anything.
      const project = reviewedProject(settle);
      if (!project) return;
      sendGui(project, {
        messageType: "desktop/settleReview",
        messageId: randomUUID(),
        data: { ...settle, accept },
      });
    },
  );

  // SSH machines stay down on startup. The user activates each
  // machine with its Connect toggle; nothing connects by default.
  window.on("closed", () => {
    if (tunnels.size) {
      for (const tunnel of tunnels.values()) tunnel.stop();
      tunnels.clear();
      writeAppConfig();
    }
    // Tree cleanup for every engine; before-quit awaits the same
    // registry stop, so this is belt-and-braces for window-only close.
    shellRuns.cancelAll();
    lsp?.dispose();
    void engineRegistry.stopAll();
  });
  return { window, openProject };
}

function logFilePath() {
  return join(app.getPath("userData"), "logs", "continue-desktop.log");
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;

function teeOutputToLogFile() {
  let log: ReturnType<typeof openCappedLog>;
  try {
    mkdirSync(dirname(logFilePath()), { recursive: true });
    const size = statSync(logFilePath(), { throwIfNoEntry: false })?.size ?? 0;
    if (size > 0) {
      // Previous session goes to .1 so Copy/Save Logs never returns
      // stale errors from an older build as if they were current.
      renameSync(logFilePath(), `${logFilePath()}.1`);
    }
    log = openCappedLog(logFilePath(), LOG_MAX_BYTES);
    log(
      `=== Continue desktop session started ${new Date().toISOString()} ===\n`,
    );
  } catch {
    return; // logging must never block startup
  }
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = ((chunk: any, ...rest: any[]) => {
      try {
        log(chunk);
      } catch {
        // ignore log failures
      }
      try {
        return write(chunk, ...rest);
      } catch {
        return true;
      }
    }) as typeof stream.write;
  }
}

function readLogTail(maxBytes = 500_000): string {
  try {
    const size = statSync(logFilePath()).size;
    const start = Math.max(0, size - maxBytes);
    const fd = openSync(logFilePath(), "r");
    try {
      const buffer = Buffer.alloc(size - start);
      readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.toString("utf8");
      // Drop a partial first line when we started mid-file.
      return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * On Linux, Chromium picks the safeStorage backend from the desktop
 * environment. When XDG_CURRENT_DESKTOP is unset (terminal or SSH
 * launch) it falls back to `basic_text`, obfuscation with a hardcoded
 * password, and the deprecated sync encryptString throws
 * "Encryption is not available" while isAsyncEncryptionAvailable()
 * still resolves true. Select gnome-libsecret explicitly for
 * GNOME-family desktops and unknown environments, before app ready.
 * An explicit user --password-store switch always wins, and KDE
 * keeps Chromium's kwallet auto-detection.
 */
function selectLinuxPasswordStore() {
  if (process.platform !== "linux") return;
  if (app.commandLine.hasSwitch("password-store")) return;
  const desktop = (process.env.XDG_CURRENT_DESKTOP ?? "").toLowerCase();
  if (desktop.includes("kde") || desktop.includes("plasma")) return;
  const gnomeFamily =
    desktop === "" ||
    /gnome|ubuntu|unity|cinnamon|xfce|mate|budgie|pantheon/.test(desktop);
  if (gnomeFamily) {
    app.commandLine.appendSwitch("password-store", "gnome-libsecret");
  }
}

/**
 * Whether safeStorage encryption is backed by a real OS keychain.
 * isAsyncEncryptionAvailable() alone is not proof on Linux: it
 * resolves true for the basic_text fallback, and even with
 * gnome-libsecret selected, a missing session D-Bus silently
 * produces basic (v10) ciphertext instead of keyring-backed (v11)
 * ciphertext. Treat both as unavailable so persistence is honestly
 * disabled instead of storing obfuscated plaintext.
 */
async function keychainEncryptionAvailable(): Promise<boolean> {
  const available = await safeStorage
    .isAsyncEncryptionAvailable()
    .catch(() => false);
  if (!available) return false;
  if (process.platform !== "linux") return true;
  const backend = safeStorage.getSelectedStorageBackend();
  if (backend === "basic_text" || backend === "unknown") return false;
  try {
    const probe = await safeStorage.encryptStringAsync("continue-probe");
    return probe.subarray(0, 3).toString("latin1") === "v11";
  } catch {
    return false;
  }
}

async function main() {
  // Match the freedesktop entry (StartupWMClass / icon lookup) so
  // the start menu and dock show the Continue icon, not a gear.
  app.setName("continue-desktop");
  if (process.platform === "linux") {
    app.setDesktopName("continue-desktop.desktop");
  }
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  selectLinuxPasswordStore();
  teeOutputToLogFile();
  await app.whenReady();
  // Compact expired browser-only audit records under the shared lock before Desktop services start.
  if (process.platform === "linux") {
    try {
      const auditState = await initializeBrowserAuditStore();
      if (!auditState.verification.ok) {
        console.error(
          "Browser audit log is not verifiable; browser operations will fail closed:",
          auditState.verification.error,
        );
      }
    } catch (error) {
      console.error(
        "Browser audit log is unavailable; browser operations will fail closed:",
        error,
      );
    }
  }
  if (process.platform === "linux" && app.isPackaged) {
    try {
      installNativeHostManifest({
        configHome: app.getPath("appData"),
        launcherPath: join(process.resourcesPath, "native-host", "launcher.sh"),
        extensionId: BROWSER_EXTENSION_ID,
      });
    } catch (error) {
      console.warn(
        "Chrome Native Messaging host registration unavailable:",
        error instanceof Error ? error.message : error,
      );
    }
  }
  session.defaultSession.setPermissionRequestHandler(
    (_contents, permission, allow) => allow(isAllowedPermission(permission)),
  );
  session.defaultSession.setPermissionCheckHandler((_contents, permission) =>
    isAllowedPermission(permission),
  );
  settings = loadSettings();
  const beforeStrip = JSON.stringify(settings);
  settings = stripStoredDiscoveredModels(settings);
  nativeTheme.themeSource = settings.theme ?? "dark";
  secretStore = new SecretStore(join(app.getPath("userData"), "secrets.json"), {
    encryptionAvailable: await keychainEncryptionAvailable(),
    encryptStringAsync: (value) => safeStorage.encryptStringAsync(value),
    decryptStringAsync: (value) => safeStorage.decryptStringAsync(value),
  });
  // Import legacy provider ciphertext into SecretStore and strip it
  // from settings.json; settings then holds only a secretRef.
  let strippedLegacy = false;
  for (const provider of settings.providers) {
    if (provider.key) {
      secretStore.importCiphertext(secretName(provider), provider.key);
      delete provider.key;
      strippedLegacy = true;
    }
    if (secretStore.hasKey(secretName(provider))) {
      provider.secretRef = secretRef(secretName(provider));
    }
  }
  if (strippedLegacy || JSON.stringify(settings) !== beforeStrip) {
    saveSettings();
  }
  await secretStore.init();
  const undecryptable = secretStore.undecryptableNames();
  if (undecryptable.length > 0) {
    console.warn(
      `Stored secrets could not be decrypted (keychain locked or ` +
        `unavailable): ${undecryptable.join(", ")}. They remain stored; ` +
        `unlock the keychain and restart, or save the key again.`,
    );
  }
  await migrateLegacyConfigOnce();
  writeAppConfig();
  try {
    installBundledSkills(join(outDir, "skills"), join(globalDir(), "skills"));
  } catch (error) {
    console.warn(`Installing bundled skills failed: ${error}`);
  }
  const { window, openProject } = createWindow();
  browserBroker = new BrowserBroker({
    installationId: getOrCreateInstallationId(app.getPath("userData")),
    desktopVersion: app.getVersion(),
    secretStore,
    appendAudit: appendBrowserAudit,
    showPairingCode: async (details) => {
      if (window.isDestroyed()) return;
      await showInAppMessageBox({
        type: "info",
        title: "Chrome pairing code",
        message: `Pairing code: ${details.sas}`,
        detail: [
          "Compare this code with the one in the Continue Browser Bridge popup, then confirm there if both match.",
          "",
          `Extension key: ${details.extensionFingerprint}`,
          `Desktop key: ${details.desktopFingerprint}`,
        ].join("\n"),
        buttons: ["Cancel pairing"],
        noLink: true,
        signal: AbortSignal.any([
          details.signal,
          AbortSignal.timeout(Math.max(1, details.expiresAt - Date.now())),
        ]),
      });
    },
    confirmPairing: async (details) => {
      if (window.isDestroyed()) return false;
      const { response } = await showInAppMessageBox({
        type: "warning",
        title: "Confirm Chrome pairing",
        message:
          "Does the Chrome extension show the same authentication string?",
        detail: [
          `Authentication string: ${details.sas}`,
          "",
          `Extension key: ${details.extensionFingerprint}`,
          `Desktop key: ${details.desktopFingerprint}`,
          `Chrome profile: ${details.profileId}`,
          "",
          "Only confirm if the two trusted interfaces show identical values and you initiated this pairing.",
        ].join("\n"),
        buttons: ["Cancel", "Confirm pairing"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal: AbortSignal.timeout(
          Math.max(1, details.expiresAt - Date.now()),
        ),
      });
      return response === 1;
    },
    confirmAction: async (request) => {
      if (window.isDestroyed() || !window.isVisible()) return false;
      const remaining = request.expiresAt - Date.now();
      if (remaining <= 0) return false;
      const { response } = await showInAppMessageBox({
        type: "warning",
        title: "Continue browser action approval",
        message: request.title,
        detail: [
          `Origin: ${request.origin}`,
          "",
          ...request.details,
          "",
          "This confirmation applies only to the exact action(s) shown and expires after 60 seconds.",
        ].join("\n"),
        buttons: ["Cancel", "Approve once"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal: AbortSignal.any([
          request.signal,
          AbortSignal.timeout(remaining),
        ]),
      });
      return response === 1;
    },
  });
  try {
    await browserBroker.start();
  } catch (error) {
    console.warn(
      "Chrome browser bridge is disabled:",
      error instanceof Error ? error.message : error,
    );
  }
  app.on("second-instance", (_event, argv, workingDirectory) => {
    if (window.isMinimized()) window.restore();
    window.focus();
    const folder = folderFromArgs(argv, workingDirectory);
    if (folder) {
      openProject(folder);
    }
  });
  app.on("window-all-closed", () => app.quit());
  // Awaited engine-tree cleanup on quit (PR-2.2): defer quit until
  // every engine (and its MCP/grandchild tree) has exited, with the
  // registry's overall ceiling so quit can never hang forever.
  let quitDeferred = false;
  app.on("before-quit", (event) => {
    if (quitDeferred || (engineRegistry.size === 0 && !browserBroker)) {
      return;
    }
    quitDeferred = true;
    event.preventDefault();
    void Promise.allSettled([
      browserBroker?.stop() ?? Promise.resolve(),
      engineRegistry.stopAll(10_000),
    ]).finally(() => app.quit());
  });
  await window.loadURL(pathToFileURL(workbenchPage).href);
  const folder = folderFromArgs();
  if (folder) {
    openProject(folder);
  }
}

app.on("web-contents-created", (_event, contents) => {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
});
app.disableHardwareAcceleration();
if (process.platform === "linux") {
  // GNOME Wayland screen capture goes through xdg-desktop-portal and
  // PipeWire. Do not set xdg-portal-required-version: a bogus high
  // value disables the portal and screenshot capture fails (#205).
  app.commandLine.appendSwitch(
    "enable-features",
    mergeEnableFeatures(
      app.commandLine.getSwitchValue("enable-features"),
      "WebRTCPipeWireCapturer",
    ),
  );
}
void main();
