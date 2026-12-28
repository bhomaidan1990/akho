import type {
  AutocompleteInput,
  CompletionSuggestion,
} from "./contracts/autocomplete";
import type { IDE, Problem, RangeInFileWithNextEditInfo } from "./index";

export type WorkbenchQuery =
  | { kind: "current" }
  | { kind: "open" }
  | { kind: "problems"; fileUri?: string }
  | { kind: "terminal" };

export interface WorkbenchContext {
  current?: Awaited<ReturnType<IDE["getCurrentFile"]>>;
  open?: string[];
  problems?: Problem[];
  terminal?: string;
}

export interface Entry {
  name: string;
  isDir: boolean;
}

export interface WorkspaceSearchResult {
  filepath: string;
  lineNumber: number;
  text: string;
}

export interface ApplyState {
  streamId: string;
  sessionId?: string;
  restored?: boolean;
  status: string;
  filepath?: string;
  fileContent?: string;
  originalFileContent?: string;
  /** Durable edit transaction identity (PR-2.1). */
  txId?: string;
  workspaceId?: string;
  engineGeneration?: number;
  kind?: "create" | "modify";
  txOutcome?: string;
}

export interface ProjectInfo {
  id: string;
  path: string;
  name: string;
}

export interface ReviewState {
  sessionId: string;
  txIds: string[];
}

export interface PlanPanelTaskState {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
  checkLabel?: string;
  reviewDiff?: string;
  reviewSnapshot?: string;
  acceptDisabled?: boolean;
}

/** View state for the Plan card in the desktop bottom panel. */
export interface PlanPanelState {
  sessionId: string;
  completed: number;
  total: number;
  tasks: PlanPanelTaskState[];
  markdownPath?: string;
  showAction: boolean;
  actionLabel?: string;
  actionDisabled?: boolean;
  error?: string;
  /** Agent run active in this session, for close-folder ask. */
  running?: boolean;
}

export interface ProjectState {
  activeId: string | null;
  reviewState?: ReviewState;
  planState?: PlanPanelState;
  mode?: string;
  projects: ProjectInfo[];
}

export type SshConnection =
  | { mode: "existing"; localPort: number }
  | {
      mode: "managed";
      host: string;
      user?: string;
      sshPort?: number;
      remotePort: number;
      localPort?: number;
      autoConnect: boolean;
      startOllama?: boolean;
    };

export interface SshStatus {
  state: "connecting" | "connected" | "offline" | "failed" | "disconnected";
  port?: number;
  detail: string;
  /** SSH is waiting on, or failed for, user authentication approval. */
  authRequired?: boolean;
  /** Validated Tailscale approval URL only, never raw stderr. */
  approvalUrl?: string;
}

export interface ProviderInfo {
  id: string;
  provider: string;
  title: string;
  models: string[];
  modelOverrides?: Record<
    string,
    { contextLength?: number; maxTokens?: number }
  >;
  apiBase?: string;
  hasKey: boolean;
  ssh?: SshConnection;
  sshStatus?: SshStatus;
}

export interface PlaintextSecretInfo {
  id: string;
  source: string;
  label: string;
  secretName: string;
  secretRef: string;
  hasKey: boolean;
  replacesExisting: boolean;
}

export interface SettingsInfo {
  ollamaUrl: string;
  configPath: string;
  canStoreKeys: boolean;
  providers: ProviderInfo[];
}

export interface ChatModel {
  /** Stable selection identity; titles can collide across providers. */
  key?: string;
  title: string;
  provider: string;
  apiBase?: string;
  origin?: "ssh";
  originName?: string;
}

export interface ChatModels {
  models: ChatModel[];
  selected: string | null;
}

export interface ModelState {
  roles: Record<string, ChatModels>;
  autoCompact: { enabled: boolean; thresholdPercent: number };
  profiles: { id: string; title: string }[];
  selectedProfileId: string | null;
  save?: "saving" | "saved" | "failed";
}

export interface ShellOutcome {
  runId?: string;
  kind: string;
  exitCode?: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  truncated?: { stdout: boolean; stderr: boolean };
  durationMs?: number;
  killReason?: "timeout" | "cancelled";
  error?: string;
  errorCode?: string;
}

export interface GitFileChange {
  path: string;
  origPath?: string;
  index: string;
  worktree: string;
  additions?: number;
  deletions?: number;
}
export interface GitState {
  isRepo: boolean;
  gitMissing?: boolean;
  branch: string;
  detached: boolean;
  head?: string;
  upstream?: string;
  protectedBranch?: boolean;
  ahead: number;
  behind: number;
  files: GitFileChange[];
  truncated: boolean;
  branches: string[];
  history: {
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    date: string;
  }[];
  stashes: { index: number; message: string }[];
  error?: string;
}
export type GitRequest =
  | { action: "state" }
  | { action: "diff"; path: string; staged: boolean }
  | { action: "stage" | "unstage"; path: string }
  | { action: "discard" | "deleteUntracked"; path: string; confirm: boolean }
  | {
      action: "stageHunk" | "unstageHunk" | "discardHunk";
      path: string;
      patch: string;
      confirm?: boolean;
    }
  | { action: "commit"; message: string }
  | { action: "switchBranch"; name: string; create?: boolean }
  | { action: "fetch" | "pull" }
  | { action: "push"; confirmProtected?: boolean }
  | { action: "commitDiff"; hash: string }
  | { action: "stashPush"; message?: string }
  | {
      action: "stashApply" | "stashPop" | "stashDrop";
      index: number;
      confirm?: boolean;
    };
export interface GitResult {
  ok: boolean;
  message?: string;
  state?: GitState;
  diff?: {
    path: string;
    staged: boolean;
    original: string;
    modified: string;
    hunks: {
      path: string;
      header: string;
      patch: string;
      additions: number;
      deletions: number;
    }[];
    binary: boolean;
  };
  commitDiff?: { hash: string; text: string };
}

export interface Desktop {
  info(): Promise<{ path: string; name: string; branch: string }>;
  list(dir: string): Promise<Entry[]>;
  searchWorkspace(
    query: string,
    maxResults?: number,
  ): Promise<WorkspaceSearchResult[]>;
  watchDirs(dirs: string[]): void;
  onFilesChanged(handler: (dir: string) => void): void;
  read(path: string): Promise<string>;
  readImage(path: string): Promise<{ dataUrl: string; size: number }>;
  readPdf(path: string): Promise<Uint8Array>;
  write(path: string, content: string): Promise<void>;
  createFile(path: string, content: string): Promise<void>;
  renameFile(oldPath: string, newPath: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
  complete(
    projectId: string,
    input: AutocompleteInput,
  ): Promise<CompletionSuggestion[]>;
  fileEdited(projectId: string, edit: RangeInFileWithNextEditInfo): void;
  layout(rect: { x: number; y: number; width: number; height: number }): void;
  setChatVisible(visible: boolean): void;
  tabChanged(
    projectId: string,
    change: "opened" | "closed",
    fileUri: string,
  ): void;
  sendToChat(messageType: string, data: unknown): void;
  settleDiff(
    accept: boolean,
    settle: {
      sessionId: string;
      txId: string;
      workspaceId: string;
    },
  ): void;
  reviewDiff(review: {
    sessionId: string;
    txId: string;
    workspaceId: string;
    content: string;
  }): void;
  projects(): Promise<ProjectState>;
  activate(id: string | null): Promise<void>;
  closeProject(id: string): Promise<void>;
  openFolder(): Promise<void>;
  openRecent(path: string): Promise<void>;
  recent(): Promise<{ path: string; name: string; exists: boolean }[]>;
  forgetRecent(path: string): Promise<void>;
  ollamaStatus(url?: string): Promise<{ url: string; models: string[] | null }>;
  settings(): Promise<SettingsInfo>;
  toggleTheme(): Promise<void>;
  setOllama(url: string): Promise<void>;
  saveProvider(
    provider: unknown,
  ): Promise<{ hasKey: boolean; persisted: boolean; warning?: string }>;
  removeProvider(id: string): Promise<{ removed: boolean; hasKey: boolean }>;
  testProvider(id: string): Promise<{ ok: boolean; detail: string }>;
  setSshConnected(id: string, connected: boolean): Promise<void>;
  onSshStatus(handler: () => void): void;
  readLogs(): Promise<string>;
  copyLogs(): Promise<{ ok: boolean }>;
  saveLogs(): Promise<{ ok: boolean; path?: string }>;
  listPlaintextSecrets(): Promise<PlaintextSecretInfo[]>;
  migratePlaintextSecret(id: string): Promise<
    | { ok: true; migrated: string; remaining: PlaintextSecretInfo[] }
    | {
        ok: false;
        skipped: true;
        reason: "encryption-unavailable" | "not-found" | "rewrite-failed";
        message: string;
        remaining: PlaintextSecretInfo[];
      }
  >;
  git(request: GitRequest): Promise<GitResult>;
  shellRunArgv(request: unknown): Promise<ShellOutcome>;
  shellRunRawShell(request: unknown): Promise<ShellOutcome>;
  shellCancel(runId: string): Promise<boolean>;
  onShellStarted(
    handler: (started: { runId: string; kind: string }) => void,
  ): void;
  onProjects(handler: (state: ProjectState) => void): void;
  onContextRequest(
    handler: (projectId: string, query: WorkbenchQuery) => WorkbenchContext,
  ): void;
  onCommand(handler: (command: string) => void): void;
  onOpenFile(
    handler: (file: { filepath: string; txId?: string }) => void,
  ): void;
  onInsertText(handler: (text: string) => void): void;
  onApplyState(handler: (state: ApplyState) => void): void;
  onModelState(handler: (state: ModelState) => void): void;
  onPlanState(handler: (state: PlanPanelState) => void): void;
  platform: string;
  popupMenu(label: string, x: number, y: number): void;
  lspRequest(method: string, params: unknown): Promise<unknown>;
  lspNotify(method: string, params: unknown): Promise<void>;
  onLspDiagnostics(
    handler: (value: { uri: string; diagnostics: unknown[] }) => void,
  ): void;
}
