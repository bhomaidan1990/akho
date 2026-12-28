import type {
  ConfigValidationError,
  DataDestination,
  ModelRole,
  PromptTemplates,
  ToolOverrideConfig,
} from "./config/yaml-schema/browser";
import type { SharedConfigSchema } from "./config/sharedConfig";
import type { ToolPolicy } from "./tools/terminalSecurity";
import type { TextResourceContents } from "@modelcontextprotocol/sdk/types.js";
import type { OnboardingModes } from "./protocol/core";
import type {
  ComputerControlExecuteRequest,
  ComputerControlExecuteResult,
} from "./contracts/computerControl";
import type { LLMConfigurationStatuses } from "./llm/constants";
import type { BrowserRequest, BrowserResult } from "./contracts/browser";
import type {
  McpSessionRecoveryMetadata,
  McpSessionRecoverySetting,
} from "./context/mcp/mcpSessionRecovery";
import type { ResolvedMcpToolModalities } from "./context/mcp/mcpToolModalities";

export type { McpSessionRecoveryMetadata, McpSessionRecoverySetting };
export type { ResolvedMcpToolModalities };

export interface ChunkWithoutID {
  content: string;
  startLine: number;
  endLine: number;
  signature?: string;
  otherMetadata?: { [key: string]: any };
}

export interface Chunk extends ChunkWithoutID {
  digest: string;
  filepath: string;
  index: number; // Index of the chunk in the document at filepath
}

export interface IndexingProgressUpdate {
  progress: number;
  desc: string;
  shouldClearIndexes?: boolean;
  status:
    | "loading"
    | "waiting"
    | "indexing"
    | "done"
    | "failed"
    | "paused"
    | "disabled"
    | "cancelled";
  debugInfo?: string;
  warnings?: string[];
}

export type PromptTemplateFunction = (
  history: ChatMessage[],
  otherData: Record<string, string>,
) => string | ChatMessage[];

export type PromptTemplate = string | PromptTemplateFunction;

type RequiredLLMOptions =
  | "uniqueId"
  | "contextLength"
  | "embeddingId"
  | "maxEmbeddingChunkSize"
  | "maxEmbeddingBatchSize"
  | "completionOptions";

export interface ILLM
  extends
    Omit<LLMOptions, RequiredLLMOptions>,
    Required<Pick<LLMOptions, RequiredLLMOptions>> {
  get providerName(): string;
  get underlyingProviderName(): string;

  autocompleteOptions?: Partial<TabAutocompleteOptions>;
  knownContextLength?: number;
  /** Trained maximum only, never the effective window. */
  trainedContextLength?: number;
  /** Window Ollama currently has loaded, when observed via /api/ps. */
  loadedContextLength?: number;
  /** Explicit user configured window. */
  configuredContextLength?: number;
  /** Window a request will actually use, when known. */
  effectiveContextLength?: number;

  lastRequestId?: string;

  currentContext?(): Promise<{ current: number }>;

  complete(
    prompt: string,
    signal: AbortSignal,
    options?: LLMFullCompletionOptions,
  ): Promise<string>;

  streamComplete(
    prompt: string,
    signal: AbortSignal,
    options?: LLMFullCompletionOptions,
  ): AsyncGenerator<string, PromptLog>;

  streamFim(
    prefix: string,
    suffix: string,
    signal: AbortSignal,
    options?: LLMFullCompletionOptions,
  ): AsyncGenerator<string, PromptLog>;

  streamChat(
    messages: ChatMessage[],
    signal: AbortSignal,
    options?: LLMFullCompletionOptions,
    messageOptions?: MessageOption,
    ide?: Pick<IDE, "requestContextGrowth">,
  ): AsyncGenerator<ChatMessage, PromptLog>;

  chat(
    messages: ChatMessage[],
    signal: AbortSignal,
    options?: LLMFullCompletionOptions,
  ): Promise<ChatMessage>;

  compileChatMessages(
    messages: ChatMessage[],
    options: LLMFullCompletionOptions,
    window?: ChatContextWindow,
  ): CompiledMessagesResult;

  embed(chunks: string[]): Promise<number[][]>;

  rerank(query: string, chunks: Chunk[]): Promise<number[]>;

  countTokens(text: string): number;

  supportsImages(): boolean;

  supportsCompletions(): boolean;

  supportsPrefill(): boolean;

  supportsFim(): boolean;

  listModels(): Promise<string[]>;

  renderPromptTemplate(
    template: PromptTemplate,
    history: ChatMessage[],
    otherData: Record<string, string>,
    canPutWordsInModelsMouth?: boolean,
  ): string | ChatMessage[];

  getConfigurationStatus(): LLMConfigurationStatuses;
}

export interface ModelInstaller {
  installModel(
    modelName: string,
    signal: AbortSignal,
    progressReporter?: (task: string, increment: number, total: number) => void,
  ): Promise<any>;

  isInstallingModel(modelName: string): Promise<boolean>;
}

export type FetchFunction = (url: string | URL, init?: any) => Promise<any>;

export interface SessionUsage extends Usage {
  /** Total cumulative cost in USD for all LLM API calls in this session */
  totalCost: number;
}

export type PlanTaskStatus =
  "pending" | "in_progress" | "completed" | "blocked";

export const MAX_PLAN_RESEARCH_BATCH_SIZE = 3;

export type PlanStatus = "draft" | "approved" | "in_progress" | "completed";

export interface PlanTaskCheck {
  command: string;
  exitCode: number;
}

export interface PlanTaskContextBudget {
  sessionId: string;
  packetChars: number;
  estimatedTokens: number;
  dependencyResults: number;
  truncatedSections?: string[];
  sources: {
    originalRequest: number;
    objective: number;
    decisions: number;
    dependencies: number;
    task: number;
  };
}

export interface PlanTaskWriteBudget {
  contextTokens: number;
  toolCalls: number;
  timeSeconds: number;
  costUsd?: number;
}

export type PlanTaskWriteApplyState =
  "pending" | "applied" | "rejected" | "abandoned" | "conflict";

export interface PlanTask {
  id: string;
  title: string;
  description: string;
  context?: string;
  files: string[];
  status: PlanTaskStatus;
  /**
   * Execution policy for Plan → Act. "research" dispatches through the
   * read-only fleet; "write" uses the isolated Phase B worktree path;
   * omitted/"agent" preserves the existing fresh Agent-session path.
   * Declaring "write" expresses intent only and grants no permission.
   */
  execution?: "agent" | "research" | "write";
  writeCapabilities?: ("write_file" | "edit_file" | "delete_file")[];
  writeBudget?: PlanTaskWriteBudget;
  risk?: "low" | "normal" | "high";
  writeDispatchId?: string;
  writeWorkerRunId?: string;
  writeApplyState?: PlanTaskWriteApplyState;
  dependencies?: string[];
  acceptanceCriteria?: string[];
  contextBudget?: PlanTaskContextBudget;
  check?: PlanTaskCheck;
  /** Concise handoff result for later tasks and validation. */
  result?: string;
  researchResult?: import("./subagents/workerResult").WorkerResult;
  attempts?: number;
  checkResult?: {
    passed: boolean;
    failedAttempts: number;
    review?: { diff: string; snapshot?: string };
  };
}

export interface PlanDocument {
  id: string;
  title: string;
  objective: string;
  summary: string;
  /**
   * Verbatim user request that produced this plan. Carried in PLAN.md and
   * in every fresh task and validation packet, because constraints can
   * live only in the original prompt, not in objective or summary.
   */
  originalRequest?: string;
  /**
   * Non-silent PLAN.md parse warnings, for example metadata comments an
   * editor stripped and identity that was deterministically reattached.
   */
  markdownWarnings?: string[];
  tasks: PlanTask[];
  risks: string[];
  decisions?: string[];
  testStrategy: string[];
  tools?: string[];
  skills?: string[];
  status: PlanStatus;
  createdAt: number;
  updatedAt: number;
  approvedAt?: number;
  planningSessionId?: string;
  implementationSessionId?: string;
  checkBaseline?: string;
  /** PLAN.md artifact that carries this plan between sessions. */
  markdownPath?: string;
  /** Task the current Act session is scoped to; one fresh session per task. */
  currentTaskId?: string;
  validationSessionId?: string;
}

export interface Session {
  sessionId: string;
  title: string;
  workspaceDirectory: string;
  workspaceKey?: string;
  history: ChatHistoryItem[];
  /** Optional: per-session UI mode (chat/agent/plan/background) */
  mode?: MessageModes;
  /** Optional: title of the selected chat model for this session */
  chatModelTitle?: string | null;
  /** Optional structured plan for Plan → Review → Implement workflows. */
  plan?: PlanDocument;
  /** Optional: unsent composer content, including plain attachments and images. */
  composerState?: any;
  /** Optional: cumulative usage and cost for all LLM API calls in this session */
  usage?: SessionUsage;
  running?: boolean;
  workspaceState?: string;
}

export interface BaseSessionMetadata {
  sessionId: string;
  title: string;
  dateCreated: string;
  workspaceDirectory: string;
  messageCount?: number;
  running?: boolean;
}

export interface RangeInFile {
  filepath: string;
  range: Range;
}

export interface Location {
  filepath: string;
  position: Position;
}

export interface FileWithContents {
  filepath: string;
  contents: string;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface Position {
  line: number;
  character: number;
}

export interface FileEdit {
  filepath: string;
  range: Range;
  replacement: string;
}

export interface CompletionOptions extends BaseCompletionOptions {
  model: string;
}

export type ChatMessageRole =
  "user" | "assistant" | "thinking" | "system" | "tool";

export type TextMessagePart = {
  type: "text";
  text: string;
};

export type ImageMessagePart = {
  type: "imageUrl";
  imageUrl: { url: string };
};

export type MessagePart = TextMessagePart | ImageMessagePart;

export type MessageContent = string | MessagePart[];

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolCallDelta {
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface ToolResultChatMessage {
  role: "tool";
  content: string;
  toolCallId: string;
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

export interface UserChatMessage {
  role: "user";
  content: MessageContent;
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

export interface ThinkingChatMessage {
  role: "thinking";
  content: MessageContent;
  signature?: string;
  redactedThinking?: string;
  toolCalls?: ToolCallDelta[];
  reasoning_details?: {
    signature?: string;
    [key: string]: any;
  }[];
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

/**
 * This is meant to be equivalent to the OpenAI [usage object](https://platform.openai.com/docs/api-reference/chat/object#chat/object-usage)
 * but potentially with additional information that is needed for other providers.
 */
export interface Usage {
  completionTokens: number;
  promptTokens: number;
  promptTokensDetails?: {
    cachedTokens?: number;
    /** This an Anthropic-specific property */
    cacheWriteTokens?: number;
    audioTokens?: number;
  };
  completionTokensDetails?: {
    acceptedPredictionTokens?: number;
    reasoningTokens?: number;
    rejectedPredictionTokens?: number;
    audioTokens?: number;
  };
}

export interface AssistantChatMessage {
  role: "assistant";
  content: MessageContent;
  toolCalls?: ToolCallDelta[];
  usage?: Usage;
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

export interface SystemChatMessage {
  role: "system";
  content: string;
  /** Arbitrary per-message metadata (IDs, provider-specific info, etc.) */
  metadata?: Record<string, unknown>;
}

export type ChatMessage =
  | UserChatMessage
  | AssistantChatMessage
  | ThinkingChatMessage
  | SystemChatMessage
  | ToolResultChatMessage;

export interface ContextItemId {
  providerTitle: string;
  itemId: string;
}

export type ContextItemUriTypes = "file" | "url";

export interface ContextItemUri {
  type: ContextItemUriTypes;
  value: string;
}

export interface Screenshot {
  label: string;
  dataUrl: string;
  width: number;
  height: number;
  /** Geometry binding for computer control (issue #216 slice 3). */
  displayId?: string;
  scaleFactor?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  logicalX?: number;
  logicalY?: number;
  layoutFingerprint?: string;
}

export interface ContextItem {
  content: string;
  modelContent?: string;
  imageUrl?: string;
  name: string;
  description: string;
  editing?: boolean;
  editable?: boolean;
  icon?: string;
  uri?: ContextItemUri;
  hidden?: boolean;
  status?: string;
  exitCode?: number | null;
}

export interface ContextItemWithId extends ContextItem {
  id: ContextItemId;
}

export interface InputModifiers {
  fromComposer?: boolean;
}

export interface SymbolWithRange extends RangeInFile {
  name: string;
  type: string;
  content: string;
}

export type FileSymbolMap = Record<string, SymbolWithRange[]>;

export interface PromptLog {
  usage?: Usage;
  modelTitle: string;
  modelProvider: string;
  prompt: string;
  completion: string;
  preloadedSkills?: string[];
}

export type MessageModes = "chat" | "agent" | "plan" | "background";

export type ToolStatus =
  | "generating" // Tool call arguments are being streamed from the LLM
  | "generated" // Tool call is complete and ready for execution (awaiting approval)
  | "calling" // Tool is actively being executed
  | "errored" // Tool execution failed with an error
  | "done" // Tool execution completed successfully
  | "canceled"; // Tool call was canceled by user or system

export interface McpUiState {
  content: TextResourceContents;
}

export interface InternalToolCallOptions {
  waitForCompletion?: boolean;
}

// Will exist only on "assistant" messages with tool calls
export interface ToolCallState {
  toolCallId: string;
  toolCall: ToolCall;
  internalOptions?: InternalToolCallOptions;
  status: ToolStatus;
  parsedArgs: any;
  processedArgs?: Record<string, any>; // Added in preprocesing step
  /** Policy evaluation decided this generated call needs user approval. */
  awaitingApproval?: boolean;
  output?: ContextItem[];
  tool?: Tool;
  /**
   * Set when a malformed tool call was repaired before policy evaluation,
   * for example a direct MCP call rewritten to call_mcp_tool. Shown in the
   * turn trace; never sent to the model as a correction error.
   */
  repairNote?: string;
  mcpUiState?: McpUiState;
  /**
   * Approval covered one declared session re-init plus one retry
   * (issue 440). Set only by policy evaluation; absent means
   * guidance-only recovery.
   */
  mcpSessionRecoveryApproved?: boolean;
  /** One-time binding for the approved recovery, see issue 440. */
  mcpSessionRecoveryApprovalBinding?: string;
  startedAt?: number;
  endedAt?: number;
}

interface Reasoning {
  active: boolean;
  text: string;
  startAt: number;
  endAt?: number;
}

export interface ChatHistoryItem {
  message: ChatMessage;
  contextItems: ContextItemWithId[];
  editorState?: any;
  mode?: MessageModes;
  modifiers?: InputModifiers;
  promptLogs?: PromptLog[];
  toolCallStates?: ToolCallState[];
  isGatheringContext?: boolean;
  reasoning?: Reasoning;
  appliedRules?: RuleMetadata[];
  recalledMemory?: string[];
  conversationSummary?: string;
  /** Shown in the one continuous chat, never sent to the model. Used for
   * prior plan activity carried across internal fresh sessions. */
  displayOnly?: boolean;
  /** Sent to the model, never shown. Used for internal plan task packets. */
  hiddenFromDisplay?: boolean;
  /** Metadata for a compaction summary attached to this item. The original
   * messages remain in history (dimmed in the GUI); deleting the summary
   * reverts to sending the full history. */
  compaction?: {
    createdAt: number;
    trigger: "manual" | "auto" | "slash";
    /** History items covered by the summary (up to and including this one). */
    coveredMessageCount: number;
  };
}

export interface LLMFullCompletionOptions extends BaseCompletionOptions {
  log?: boolean;
  model?: string;
}

export type ToastType = "info" | "error" | "warning";

export interface LLMInteractionBase {
  interactionId: string;
  timestamp: number;
}

export interface LLMInteractionStartChat extends LLMInteractionBase {
  kind: "startChat";
  messages: ChatMessage[];
  options: CompletionOptions;
  provider: string;
}

export interface LLMInteractionStartComplete extends LLMInteractionBase {
  kind: "startComplete";
  prompt: string;
  options: CompletionOptions;
  provider: string;
}

export interface LLMInteractionStartFim extends LLMInteractionBase {
  kind: "startFim";
  prefix: string;
  suffix: string;
  options: CompletionOptions;
  provider: string;
}

export interface LLMInteractionChunk extends LLMInteractionBase {
  kind: "chunk";
  chunk: string;
}

export interface LLMInteractionMessage extends LLMInteractionBase {
  kind: "message";
  message: ChatMessage;
}

export interface LLMInteractionEnd extends LLMInteractionBase {
  promptTokens: number;
  generatedTokens: number;
  thinkingTokens: number;
  usage: Usage | undefined;
}

export interface LLMInteractionSuccess extends LLMInteractionEnd {
  kind: "success";
}

export interface LLMInteractionCancel extends LLMInteractionEnd {
  kind: "cancel";
}

export interface LLMInteractionError extends LLMInteractionEnd {
  kind: "error";
  name: string;
  message: string;
}

export type LLMInteractionItem =
  | LLMInteractionStartChat
  | LLMInteractionStartComplete
  | LLMInteractionStartFim
  | LLMInteractionChunk
  | LLMInteractionMessage
  | LLMInteractionSuccess
  | LLMInteractionCancel
  | LLMInteractionError;

// When we log a LLM interaction, we want to add the interactionId and timestamp
// in the logger code, so we need a type that omits these members from *each*
// member of the union. This can be done by using the distributive behavior of
// conditional types in Typescript.
//
// www.typescriptlang.org/docs/handbook/2/conditional-types.html#distributive-conditional-types
// https://stackoverflow.com/questions/57103834/typescript-omit-a-property-from-all-interfaces-in-a-union-but-keep-the-union-s
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export type LLMInteractionItemDetails = DistributiveOmit<
  LLMInteractionItem,
  "interactionId" | "timestamp"
>;

export interface ILLMInteractionLog {
  logItem(item: LLMInteractionItemDetails): void;
}

export interface ILLMLogger {
  createInteractionLog(): ILLMInteractionLog;
}

export interface LLMOptions {
  model: string;

  title?: string;
  uniqueId?: string;
  baseAgentSystemMessage?: string;
  basePlanSystemMessage?: string;
  baseChatSystemMessage?: string;
  autocompleteOptions?: Partial<TabAutocompleteOptions>;
  contextLength?: number;
  knownContextLength?: number;
  maxStopWords?: number;
  completionOptions?: Partial<CompletionOptions>;
  requestOptions?: RequestOptions;
  template?: TemplateType;
  promptTemplates?: Partial<Record<keyof PromptTemplates, PromptTemplate>>;
  templateMessages?: (messages: ChatMessage[]) => string;
  logger?: ILLMLogger;
  llmRequestHook?: (model: string, prompt: string) => any;
  apiKey?: string;

  // continueProperties
  apiKeyLocation?: string;
  envSecretLocations?: Record<string, string>;
  apiBase?: string;
  /** Display-only origin, e.g. an SSH tunnel to another machine. */
  origin?: "ssh";
  originName?: string;
  unavailable?: boolean;

  onPremProxyUrl?: string | null;

  aiGatewaySlug?: string;
  cacheBehavior?: CacheBehavior;
  capabilities?: ModelCapability;
  routing?: ModelRoutingMetadata;
  roles?: ModelRole[];

  useLegacyCompletionsEndpoint?: boolean;
  useResponsesApi?: boolean;

  // Embedding options
  embeddingId?: string;
  maxEmbeddingChunkSize?: number;
  maxEmbeddingBatchSize?: number;

  // Cloudflare options
  accountId?: string;

  // Azure options
  deployment?: string;
  apiVersion?: string;
  apiType?: string;

  // AWS options
  profile?: string;
  modelArn?: string;
  accessKeyId?: string;
  secretAccessKey?: string;

  // AWS and VertexAI Options
  region?: string;

  // VertexAI and Watsonx Options
  projectId?: string;

  // IBM watsonx Options
  deploymentId?: string;

  env?: Record<string, string | number | boolean>;

  sourceFile?: string;
  isFromAutoDetect?: boolean;
  detectedContextLength?: number;

  /** Tool overrides for this model */
  toolOverrides?: ToolOverride[];
}

// IDE

export type DiffType = "new" | "old" | "same";

export interface DiffObject {
  type: DiffType;
}

export interface DiffLine extends DiffObject {
  line: string;
}

export interface DiffChar extends DiffObject {
  char: string;
  oldIndex?: number; // Character index assuming a flattened line string.
  newIndex?: number;
  oldCharIndexInLine?: number; // Character index assuming new lines reset the character index to 0.
  newCharIndexInLine?: number;
  oldLineIndex?: number;
  newLineIndex?: number;
}

export interface Problem {
  filepath: string;
  range: Range;
  message: string;
}

export interface Thread {
  name: string;
  id: number;
}

export type IdeType = "desktop";

export interface IdeInfo {
  ideType: IdeType;
  name: string;
  version: string;
  remoteName: string;
  extensionVersion: string;
  isPrerelease: boolean;
}

export interface BranchAndDir {
  branch: string;
  directory: string;
}

export interface IndexTag extends BranchAndDir {
  artifactId: string;
}

export declare enum FileType {
  Unkown = 0,
  File = 1,
  Directory = 2,
  SymbolicLink = 64,
}

export interface IdeSettings {
  remoteConfigServerUrl: string | undefined;
  remoteConfigSyncPeriod: number;
  userToken: string;
  continueTestEnvironment: "none" | "production" | "staging" | "local";
  pauseCodebaseIndexOnStart: boolean;
}

export interface FileStats {
  size: number;
  lastModified: number;
}

/** Map of file name to stats */
export type FileStatsMap = {
  [path: string]: FileStats;
};

export type SkillFs = Pick<IDE, "listDir" | "readFile" | "fileExists">;

export interface IDE {
  /** Optional browser bridge; only provided by Continue Desktop. */
  browserRequest?(request: BrowserRequest): Promise<BrowserResult>;
  /** Cancels an in-flight browser request and latches the session stopped. */
  browserCancel?(
    requestId: string,
    continueSessionId: string,
  ): Promise<{ cancelled: boolean }>;

  getIdeInfo(): Promise<IdeInfo>;

  getIdeSettings(): Promise<IdeSettings>;

  getDiff(includeUnstaged: boolean): Promise<string[]>;

  getClipboardContent(): Promise<{ text: string; copiedAt: string }>;

  isTelemetryEnabled(): Promise<boolean>;

  isWorkspaceRemote(): Promise<boolean>;

  getUniqueId(): Promise<string>;

  getTerminalContents(): Promise<string>;

  getDebugLocals(threadIndex: number): Promise<string>;

  getTopLevelCallStackSources(
    threadIndex: number,
    stackDepth: number,
  ): Promise<string[]>;

  getAvailableThreads(): Promise<Thread[]>;

  getWorkspaceDirs(): Promise<string[]>;

  readonly userSkillFs?: SkillFs;

  fileExists(fileUri: string): Promise<boolean>;

  writeFile(path: string, contents: string): Promise<void>;

  removeFile(path: string): Promise<void>;

  /**
   * Rename one file, no-overwrite. Both URIs must be inside the
   * workspace; implementations authorize both paths with the
   * workspace filesystem policy and fail if the destination exists.
   */
  renameFile?(oldUri: string, newUri: string): Promise<void>;

  showVirtualFile(title: string, contents: string): Promise<void>;

  openFile(path: string): Promise<void>;

  openUrl(url: string): Promise<void>;

  getExternalUri?(uri: string): Promise<string>;

  runCommand(command: string, options?: TerminalOptions): Promise<void>;

  saveFile(fileUri: string): Promise<void>;

  readFile(fileUri: string): Promise<string>;

  readRangeInFile(fileUri: string, range: Range): Promise<string>;

  showLines(fileUri: string, startLine: number, endLine: number): Promise<void>;

  getOpenFiles(): Promise<string[]>;

  getCurrentFile(): Promise<
    | undefined
    | {
        isUntitled: boolean;
        path: string;
        contents: string;
      }
  >;

  getPinnedFiles(): Promise<string[]>;

  getSearchResults(
    query: string,
    maxResults?: number,
    directoryUri?: string,
  ): Promise<string>;

  getFileResults(pattern: string, maxResults?: number): Promise<string[]>;

  subprocess(command: string, cwd?: string): Promise<[string, string]>;

  getProblems(fileUri?: string | undefined): Promise<Problem[]>;

  getBranch(dir: string): Promise<string>;

  getTags(artifactId: string): Promise<IndexTag[]>;

  getRepoName(dir: string): Promise<string | undefined>;

  requestContextGrowth?(
    request: {
      apiBase: string;
      model: string;
      current: number;
      proposed: number;
      required: number;
      digest?: string;
    },
    signal?: AbortSignal,
  ): Promise<boolean>;

  showToast(
    type: ToastType,
    message: string,
    ...otherParams: any[]
  ): Promise<any>;

  captureScreenshot?(): Promise<Screenshot[]>;

  /**
   * Execute one validated computer control action (issue #216). Only
   * present when the host can forward to a desktop main process that
   * owns the lease, indicator, stop control, and platform adapter;
   * the backend only registers the computer_control tool when this
   * is present. Lease and policy refusals resolve as a result with
   * ok false, they do not throw.
   */
  computerControl?(
    request: ComputerControlExecuteRequest,
  ): Promise<ComputerControlExecuteResult>;

  /**
   * Raw bytes of a file (e.g. an image), policy-checked like readFile.
   * When maxBytes is given the implementation must reject larger files
   * via stat before reading them into memory.
   */
  readFileBinary?(fileUri: string, maxBytes?: number): Promise<Uint8Array>;

  getGitRootPath(dir: string): Promise<string | undefined>;

  listDir(dir: string): Promise<[string, FileType][]>;

  getFileStats(files: string[]): Promise<FileStatsMap>;

  // LSP
  gotoDefinition(location: Location): Promise<RangeInFile[]>;
  gotoTypeDefinition(location: Location): Promise<RangeInFile[]>;
  getSignatureHelp(location: Location): Promise<SignatureHelp | null>;
  getReferences(location: Location): Promise<RangeInFile[]>;
  getDocumentSymbols(textDocumentIdentifier: string): Promise<DocumentSymbol[]>;

  // Callbacks
  onDidChangeActiveTextEditor(callback: (fileUri: string) => void): void;
}

// Slash Commands

export interface SlashCommandDescription {
  name: string;
  description: string;
  prompt?: string;
  params?: { [key: string]: any };
}

export interface SlashCommandWithSource extends SlashCommandDescription {
  source: SlashCommandSource;
  sourceFile?: string;
  slug?: string;
  overrideSystemMessage?: string;
}

export type SlashCommandSource =
  | "built-in"
  | "json-custom-command"
  | "yaml-prompt-block"
  | "mcp-prompt"
  | "prompt-file-v1"
  | "prompt-file-v2"
  | "invokable-rule";

export interface SlashCommandDescWithSource extends SlashCommandDescription {
  source: SlashCommandSource;
  sourceFile?: string;
  slug?: string;
  mcpServerName?: string;
  mcpArgs?: MCPPromptArgs;
}

// Config

export type StepName =
  | "AnswerQuestionChroma"
  | "GenerateShellCommandStep"
  | "EditHighlightedCodeStep"
  | "ShareSessionStep"
  | "CommentCodeStep"
  | "ClearHistoryStep"
  | "StackOverflowStep"
  | "OpenConfigStep"
  | "GenerateShellCommandStep"
  | "DraftIssueStep";

export type TemplateType =
  | "llama2"
  | "alpaca"
  | "zephyr"
  | "phi2"
  | "phind"
  | "anthropic"
  | "chatml"
  | "none"
  | "openchat"
  | "deepseek"
  | "xwin-coder"
  | "neural-chat"
  | "codellama-70b"
  | "llava"
  | "gemma"
  | "granite"
  | "llama3"
  | "codestral";

export interface RequestOptions {
  timeout?: number;
  verifySsl?: boolean;
  caBundlePath?: string | string[];
  proxy?: string;
  headers?: { [key: string]: string };
  extraBodyProperties?: { [key: string]: any };
  noProxy?: string[];
  clientCertificate?: ClientCertificateOptions;
}

export interface CacheBehavior {
  cacheSystemMessage?: boolean;
  cacheConversation?: boolean;
}

export interface ClientCertificateOptions {
  cert: string;
  key: string;
  passphrase?: string;
}

export interface StepWithParams {
  name: StepName;
  params: { [key: string]: any };
}

export interface CustomCommand {
  name: string;
  prompt: string;
  description?: string;
  sourceFile?: string;
}

export interface Prediction {
  type: "content";
  content:
    | string
    | {
        type: "text";
        text: string;
      }[];
}

export interface McpToolMeta {
  ui?: {
    resourceUri?: string;
  };
  "ui/resourceUri"?: string;
}

export interface Tool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, any>;
    strict?: boolean | null;
  };
  displayTitle: string;
  wouldLikeTo?: string;
  isCurrently?: string;
  hasAlready?: string;
  readonly: boolean;
  isInstant?: boolean;
  uri?: string;
  faviconUrl?: string;
  group: string;
  originalFunctionName?: string;
  systemMessageDescription?: {
    prefix: string;
    exampleArgs?: Array<[string, string | number]>;
  };
  defaultToolPolicy?: ToolPolicy;
  toolCallIcon?: string;
  preprocessArgs?: (
    args: Record<string, unknown>,
    extras: {
      ide: IDE;
      fetch: FetchFunction;
    },
  ) => Promise<Record<string, unknown>>;
  evaluateToolCallPolicy?: (
    basePolicy: ToolPolicy,
    parsedArgs: Record<string, unknown>,
    processedArgs?: Record<string, unknown>,
  ) => ToolPolicy;
  mcpMeta?: McpToolMeta;
  /**
   * Effective session recovery for this MCP tool server (issue 440),
   * with init argument values masked for the GUI. False is an
   * explicit opt-out.
   */
  mcpSessionRecovery?: McpSessionRecoverySetting;
  /** Hash of the unmasked effective metadata, for binding/pinning. */
  mcpSessionRecoveryHash?: string;
  /** Resolved input/output modalities for this MCP tool (issue 446). */
  mcpModalities?: ResolvedMcpToolModalities;
}

/**
 * Configuration for overriding built-in tool prompts.
 * Extends ToolOverrideConfig with required name for array usage.
 */
export type ToolOverride = ToolOverrideConfig & {
  /** Tool name to override (matches function.name, e.g., "read_file") */
  name: string;
};

interface ToolChoice {
  type: "function";
  function: {
    name: string;
  };
}

export interface ConfigDependentToolParams {
  configErrors?: ConfigValidationError[];
  rules: RuleWithSource[];
  enableExperimentalTools: boolean;
  enableToolOutputCompression?: boolean;
  enableSkillCatalog?: boolean;
  enableSubagentsPhaseA?: boolean;
  enableSubagentsPhaseB?: boolean;
  enableSubagentsPhaseC?: boolean;
  isRemote: boolean;
  modelName: string | undefined;
  modelCapabilities?: ModelCapability;
  ide: IDE;
}

export type GetTool = (params: ConfigDependentToolParams) => Promise<Tool>;

export interface BaseCompletionOptions {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  mirostat?: number;
  stop?: string[];
  maxTokens?: number;
  numThreads?: number;
  useMmap?: boolean;
  keepAlive?: number;
  numGpu?: number;
  raw?: boolean;
  stream?: boolean;
  prediction?: Prediction;
  tools?: Tool[];
  toolChoice?: ToolChoice;
  responseSchema?: Record<string, unknown>;
  reasoning?: boolean;
  reasoningBudgetTokens?: number;
  /**
   * Explicit thinking level for this request. "low" is the tool-call
   * phase signal: callers that know this turn must produce a tool
   * call set it; absence preserves the model's high default.
   */
  reasoningLevel?: "low" | "high";
  promptCaching?: boolean;
}

/** Generic routing metadata supplied in model config, never inferred from names. */
export interface ModelRoutingMetadata {
  tier?: "fast" | "balanced" | "strong";
  pricing?: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    source?: string;
    asOf?: string;
  };
}

export interface ModelCapability {
  uploadImage?: boolean;
  tools?: boolean;
  nextEdit?: boolean;
  reasoning?: boolean;
  autocomplete?: boolean;
  fim?: boolean;
  lazyApply?: boolean;
  applyToken?: boolean;
  multiEdit?: boolean;
  /** Template identifiers are metadata, never inferred from a model name. */
  nextEditTemplate?: string;
  autocompleteTemplate?: string;
}

export interface ModelDescription {
  title: string;
  provider: string;
  underlyingProviderName: string;
  model: string;
  // Config-file input only; UI payloads carry hasKey, never the value.
  apiKey?: string;
  hasKey?: boolean;

  apiBase?: string;
  origin?: "ssh";
  originName?: string;
  unavailable?: boolean;
  apiKeyLocation?: string;
  envSecretLocations?: Record<string, string>;

  onPremProxyUrl?: string | null;

  contextLength?: number;
  trainedContextLength?: number;
  loadedContextLength?: number;
  configuredContextLength?: number;
  effectiveContextLength?: number;
  maxStopWords?: number;
  template?: TemplateType;
  completionOptions?: BaseCompletionOptions;
  baseAgentSystemMessage?: string;
  basePlanSystemMessage?: string;
  baseChatSystemMessage?: string;
  requestOptions?: RequestOptions;
  promptTemplates?: { [key: string]: string };
  cacheBehavior?: CacheBehavior;
  capabilities?: ModelCapability;
  routing?: ModelRoutingMetadata;
  roles?: ModelRole[];
  configurationStatus?: LLMConfigurationStatuses;

  sourceFile?: string;
  isFromAutoDetect?: boolean;

  /** Tool overrides for this model */
  toolOverrides?: ToolOverride[];
}

export interface JSONEmbedOptions {
  apiBase?: string;
  apiKey?: string;
  model?: string;
  deployment?: string;
  apiType?: string;
  apiVersion?: string;
  requestOptions?: RequestOptions;
  maxEmbeddingChunkSize?: number;
  maxEmbeddingBatchSize?: number;

  // AWS options
  profile?: string;

  // AWS and VertexAI Options
  region?: string;

  // VertexAI and Watsonx Options
  projectId?: string;
}

export interface EmbeddingsProviderDescription extends JSONEmbedOptions {
  provider: string;
}

export interface RerankerDescription {
  name: string;
  params?: { [key: string]: any };
}

// TODO: We should consider renaming this to AutocompleteOptions.
export interface TabAutocompleteOptions {
  disable: boolean;
  maxPromptTokens: number;
  debounceDelay: number;
  modelTimeout: number;
  maxSuffixPercentage: number;
  prefixPercentage: number;
  transform?: boolean;
  template?: string;
  /** Autocomplete template identifier from capability metadata. */
  templateId?: string;
  multilineCompletions: "always" | "never" | "auto";
  slidingWindowPrefixPercentage: number;
  slidingWindowSize: number;
  useCache: boolean;
  onlyMyCode: boolean;
  useRecentlyEdited: boolean;
  useRecentlyOpened: boolean;
  disableInFiles?: string[];
  useImports?: boolean;
  showWhateverWeHaveAtXMs?: number;
  // true = enabled, false = disabled, number = enabled with priority
  experimental_includeClipboard: boolean | number;
  experimental_includeRecentlyVisitedRanges: boolean | number;
  experimental_includeRecentlyEditedRanges: boolean | number;
  experimental_includeDiff: boolean | number;
  experimental_enableStaticContextualization: boolean;
}

export interface StdioOptions {
  type: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface WebSocketOptions {
  type: "websocket";
  url: string;
  requestOptions?: RequestOptions;
}

export interface SSEOptions {
  type: "sse";
  url: string;
  requestOptions?: RequestOptions;
}

export interface StreamableHTTPOptions {
  type: "streamable-http";
  url: string;
  requestOptions?: RequestOptions;
}

export type TransportOptions =
  StdioOptions | WebSocketOptions | SSEOptions | StreamableHTTPOptions;

export type MCPConnectionStatus =
  | "disabled"
  | "connecting"
  | "connected"
  | "error"
  | "authenticating"
  | "not-connected";

export type MCPPromptArgs = {
  name: string;
  description?: string;
  required?: boolean;
}[];

export interface MCPPrompt {
  name: string;
  description?: string;
  arguments?: MCPPromptArgs;
}

// https://modelcontextprotocol.io/docs/concepts/resources#direct-resources
export interface MCPResource {
  name: string;
  uri: string;
  description?: string;
  mimeType?: string;
}

// https://modelcontextprotocol.io/docs/concepts/resources#resource-templates
export interface MCPResourceTemplate {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface MCPTool {
  name: string;
  description?: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, any>;
  };
  outputSchema?: {
    type: "object";
    properties?: Record<string, any>;
  };
  _meta?: Record<string, unknown> | undefined;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface AgentPluginRuntime {
  root: string;
  /** Stable hash of the resolved package root, unique per installed instance. */
  instanceId: string;
  scope: "workspace" | "user";
  pluginName: string;
  serverKey: string;
  workingDirectory?: string;
}

type BaseInternalMCPOptions = {
  id: string;
  name: string;
  /** Declared session recovery metadata or false opt-out (issue 440). */
  sessionRecovery?: McpSessionRecoverySetting;
  faviconUrl?: string;
  timeout?: number;
  requestOptions?: RequestOptions;
  sourceFile?: string;
  agentPlugin?: AgentPluginRuntime;
};

export type InternalStdioMcpOptions = BaseInternalMCPOptions & {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
};

export type InternalStreamableHttpMcpOptions = BaseInternalMCPOptions & {
  type?: "streamable-http";
  url: string;
  apiKey?: string;
};

export type InternalSseMcpOptions = BaseInternalMCPOptions & {
  type?: "sse";
  url: string;
  apiKey?: string;
};

export type InternalWebsocketMcpOptions = BaseInternalMCPOptions & {
  type: "websocket"; // websocket requires explicit type
  url: string;
};

export type InternalMcpOptions =
  | InternalStdioMcpOptions
  | InternalStreamableHttpMcpOptions
  | InternalSseMcpOptions
  | InternalWebsocketMcpOptions;

export type MCPServerStatus = InternalMcpOptions & {
  status: MCPConnectionStatus;
  /**
   * Workspace-trust state at config load. Connected servers passed the
   * trust filter; untrusted servers never start. Optional for older
   * snapshots, where a connected status carries the same meaning.
   */
  trust?: McpTrustState;
  /** False when the user disabled this server. Optional on old snapshots. */
  enabled?: boolean;
  errors: string[];
  infos: string[];
  isProtectedResource: boolean;
  prompts: MCPPrompt[];
  tools: MCPTool[];
  resources: MCPResource[];
  resourceTemplates: MCPResourceTemplate[];
  sourceFile?: string;
  /**
   * Connection lifecycle generation (issue 440): increments on each
   * successful connect and disconnect, so a session-loss event can
   * be tied to a reconnect without storing any session id.
   */
  connectionGeneration?: number;
  /** Tail of the stdio server's stderr from the last connection attempt. */
  lastStderr?: string;
  /**
   * Negotiated server identity from the MCP `initialize` handshake
   * (server-reported name/version, length-capped; selected protocol
   * version). Display/diagnostics only; contains no secrets.
   */
  serverInfo?: {
    name: string;
    version: string;
    protocolVersion?: string;
  };
};

/** Where an MCP server definition was loaded from (MCP manager GUI). */
export type McpServerOrigin =
  | "global"
  | "workspace-continue"
  | "workspace-mcp-json"
  | "workspace-cursor"
  | "workspace-config"
  | "config"
  | "unknown";

/** Workspace-trust state (#24). Global/config servers need no trust. */
export type McpTrustState = "trusted" | "untrusted" | "not-required";

/**
 * One row of the MCP server manager: every known server, including
 * workspace servers that were not started because they are untrusted.
 * Sensitive plaintext env/header values are masked before this is sent
 * to the GUI; secret references (${{ secrets.X }}) are shown as-is.
 */
export interface ManagedMcpServer {
  id: string;
  name: string;
  origin: McpServerOrigin;
  sourceFile?: string;
  status: MCPConnectionStatus | "untrusted";
  trust: McpTrustState;
  /**
   * Canonical `mcp-fp-v2:<sha256>` fingerprint of the security-relevant
   * definition (command/args/cwd/url/env key names/transport/headers/
   * apiKey marker). Trust is pinned to this value; secret values never
   * enter it.
   */
  fingerprint?: string;
  /**
   * When a previously trusted definition changed in a security-relevant
   * field, the field-level diff to review before re-trusting.
   */
  trustDiff?: string[];
  enabled: boolean;
  /** True when the definition lives in a JSON/YAML file the manager can rewrite. */
  editable: boolean;
  transport: "stdio" | "sse" | "streamable-http" | "websocket";
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /** Masked unless it is a secret reference (see env/headers). */
  apiKey?: string;
  /** Explicit session recovery, init values masked (issue 440). */
  sessionRecovery?: McpSessionRecoverySetting;
  /** Effective recovery summary including preset metadata, masked. */
  sessionRecoverySummary?: McpSessionRecoverySetting;
  tools: MCPTool[];
  prompts: MCPPrompt[];
  resources: MCPResource[];
  errors: string[];
  infos: string[];
  lastStderr?: string;
  isProtectedResource: boolean;
}

export interface ContinueUIConfig {
  codeBlockToolbarPosition?: "top" | "bottom";
  fontSize?: number;
  displayRawMarkdown?: boolean;
  showChatScrollbar?: boolean;
  codeWrap?: boolean;
  showSessionTabs?: boolean;
  continueAfterToolRejection?: boolean;
  planCheckAttempts?: number;
  suggestPlan?: boolean;
  planSwitchPreference?: "ask" | "never" | "always";
  implementationModel?: string;
  localRequestLimit?: number;
  cloudRequestLimit?: number;
}

export interface ContextMenuConfig {
  comment?: string;
  docstring?: string;
  fix?: string;
  optimize?: string;
  fixGrammar?: string;
}

export interface ExperimentalModelRoles {
  repoMapFileSelection?: string;
  inlineEdit?: string;
  applyCodeBlock?: string;
  imageDescription?: string;
}

export interface ExperimentalMCPOptions {
  transport: TransportOptions;
  faviconUrl?: string;
  timeout?: number;
}

export type ApplyStateStatus =
  | "not-started" // Apply state created but not necessarily streaming
  | "streaming" // Changes are being applied to the file
  | "done" // Proposed edit persisted, awaiting user to accept/reject (new files included)
  | "closed"; // Transaction settled; see txOutcome for how

/** Durable edit transaction state (desktop PR-2.1 / ADR-03). */
export type EditTxStatus =
  | "proposed"
  | "approved"
  | "applying"
  | "applied"
  | "rejected"
  | "expired"
  | "failed"
  | "conflicted";

export type EditTxOutcome =
  "applied" | "rejected" | "expired" | "failed" | "conflict";

export interface ApplyState {
  streamId: string;
  sessionId?: string;
  status?: ApplyStateStatus;
  numDiffs?: number;
  filepath?: string;
  fileContent?: string;
  originalFileContent?: string;
  toolCallId?: string;
  autoFormattingDiff?: string;
  /** Durable edit transaction identity; settle by txId when present. */
  txId?: string;
  workspaceId?: string;
  engineGeneration?: number;
  kind?: "create" | "modify";
  txStatus?: EditTxStatus;
  /** Terminal outcome once closed; absent while pending. */
  txOutcome?: EditTxOutcome;
  partial?: boolean;
  /** Re-emitted pending review after restart/activate; needs manual review. */
  restored?: boolean;
}

export type StreamDiffLinesType = "edit" | "apply";
interface StreamDiffLinesOptionsBase {
  type: StreamDiffLinesType;
  prefix: string;
  highlighted: string;
  suffix: string;
  input: string;
  language: string | undefined;
  modelTitle: string | undefined;
  includeRulesInSystemMessage: boolean;
  fileUri?: string;
}

interface StreamDiffLinesOptionsEdit extends StreamDiffLinesOptionsBase {
  type: "edit";
}

interface StreamDiffLinesOptionsApply extends StreamDiffLinesOptionsBase {
  type: "apply";
  newCode: string;
}

export type StreamDiffLinesPayload =
  StreamDiffLinesOptionsApply | StreamDiffLinesOptionsEdit;

export interface HighlightedCodePayload {
  rangeInFileWithContents: RangeInFileWithContents;
  prompt?: string;
  shouldRun?: boolean;
}

export interface AcceptOrRejectDiffPayload {
  filepath?: string;
  streamId?: string;
  /** Preferred settlement identity (PR-2.1): tx + workspace + generation. */
  txId?: string;
  workspaceId?: string;
  engineGeneration?: number;
  idempotencyKey?: string;
}

export interface ShowFilePayload {
  filepath: string;
  txId?: string;
}

export interface ApplyToFilePayload {
  streamId: string;
  sessionId?: string;
  filepath?: string;
  text: string;
  toolCallId?: string;
  isSearchAndReplace?: boolean;
}

export interface RangeInFileWithContents {
  filepath: string;
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  contents: string;
}

export interface RangeInFileWithNextEditInfo {
  filepath: string;
  range: Range;
  fileContents: string;
  fileContentsBefore: string;
  editText: string;
  afterCursorPos: Position;
  beforeCursorPos: Position;
  workspaceDir: string;
}

export type SetCodeToEditPayload = RangeInFileWithContents | FileWithContents;

/**
 * Signature help represents the signature of something
 * callable. There can be multiple signatures but only one
 * active and only one active parameter.
 */
export declare class SignatureHelp {
  /**
   * One or more signatures.
   */
  signatures: SignatureInformation[];

  /**
   * The active signature.
   */
  activeSignature: number;

  /**
   * The active parameter of the active signature.
   */
  activeParameter: number;
}

/**
 * Represents the signature of something callable. A signature
 * can have a label, like a function-name, a doc-comment, and
 * a set of parameters.
 */
export declare class SignatureInformation {
  /**
   * The label of this signature. Will be shown in
   * the UI.
   */
  label: string;

  /**
   * The parameters of this signature.
   */
  parameters: ParameterInformation[];

  /**
   * The index of the active parameter.
   *
   * If provided, this is used in place of {@linkcode SignatureHelp.activeParameter}.
   */
  activeParameter?: number;
}

/**
 * Represents a parameter of a callable-signature. A parameter can
 * have a label and a doc-comment.
 */
export declare class ParameterInformation {
  /**
   * The label of this signature.
   *
   * Either a string or inclusive start and exclusive end offsets within its containing
   * {@link SignatureInformation.label signature label}. *Note*: A label of type string must be
   * a substring of its containing signature information's {@link SignatureInformation.label label}.
   */
  label: string | [number, number];
}

/**
 * Represents the configuration for a quick action in the Code Lens.
 * Quick actions are custom commands that can be added to function and class declarations.
 */
export interface QuickActionConfig {
  /**
   * The title of the quick action that will display in the Code Lens.
   */
  title: string;

  /**
   * The prompt that will be sent to the model when the quick action is invoked,
   * with the function or class body concatenated.
   */
  prompt: string;

  /**
   * If `true`, the result of the quick action will be sent to the chat panel.
   * If `false`, the streamed result will be inserted into the document.
   *
   * Defaults to `false`.
   */
  sendToChat: boolean;
}

export interface ExperimentalConfig {
  contextMenuPrompts?: ContextMenuConfig;
  modelRoles?: ExperimentalModelRoles;
  promptPath?: string;
  webSearchPreset?: SharedConfigSchema["webSearchPreset"];
  webSearchOrder?: SharedConfigSchema["webSearchOrder"];
  webSearchConnectedEngines?: SharedConfigSchema["webSearchConnectedEngines"];
  webReaderMode?: SharedConfigSchema["webReaderMode"];
  enableExperimentalTools?: boolean;
  enableSkillCatalog?: boolean;
  /** Capability-based model routing for chat selection (issue #12), off by default. Off preserves existing selection exactly. */
  enableModelRouting?: boolean;
  /**
   * Routing decision trace and explanation (issue #14), independent
   * of enableModelRouting. Undefined or true emits the bounded trace
   * and explanation while routing is on. False suppresses trace and
   * explanation without changing routed selection. No effect while
   * routing is off.
   */
  enableModelRoutingTrace?: boolean;
  /** Deterministic routing policy and budget, used only when routing is enabled. */
  modelRouting?: {
    preferredTier?: "fast" | "balanced" | "strong";
    taskType?: "simple" | "standard" | "complex";
    risk?: "low" | "normal" | "high";
    allowedOrigins?: Array<"local" | "ssh" | "remote" | "cloud" | "unknown">;
    maxCost?: number;
    maxPricingAgeDays?: number;
  };
  /** Phase A read-only subagent workers (issue #418), off by default. */
  enableSubagentsPhaseA?: boolean;
  /** Bounded decomposition planning (issue #16), off by default. Off restores single-agent behavior exactly. */
  enableDecompositionPlanning?: boolean;
  /** Parallel read-only plan workers (issue #23), off by default. Off keeps plan execution serial. */
  enableParallelReadOnlyWorkers?: boolean;
  /** Phase B single write worker in isolated worktree, off by default. */
  enableSubagentsPhaseB?: boolean;
  /**
   * Explicit approval for write workers to run the repository test
   * script with host permissions. Not a sandbox. Off by default.
   */
  enableSubagentsPhaseBTestExecution?: boolean;
  /**
   * Phase C parallel writers plus async registry and durable journal
   * (issues #442, #443), off by default. Off restores Phase B
   * single-writer behavior exactly.
   */
  enableSubagentsPhaseC?: boolean;
  /** Phase C writer cap, default 2, hard max 3. */
  subagentsMaxWriters?: number;
  /** Worker cap for Phase A, clamped to 1..3. */
  subagentsMaxWorkers?: number;
  /**
   * Worker capacity telemetry policy (issue #21). Local hosts stay
   * serial unless localConcurrencyOverride is set together with a
   * measurement reference. Provider and MCP limits are explicit
   * configured limits, separate pools. Missing values keep
   * capacity at one.
   */
  workerCapacity?: {
    localConcurrencyOverride?: number;
    localOverrideMeasurementRef?: string;
    providerConcurrencyLimit?: number;
    mcpConcurrencyLimit?: number;
    /** Global worker limit across concurrent plan runs (issue #22). */
    globalConcurrencyLimit?: number;
    maxTelemetryAgeMs?: number;
  };
  onlyUseSystemMessageTools?: boolean;

  /**
   * Quick actions are a way to add custom commands to the Code Lens of
   * function and class declarations.
   */
  quickActions?: QuickActionConfig[];

  /**
   * Automatically read LLM chat responses aloud using system TTS models
   */
  readResponseTTS?: boolean;

  /**
   * If set to true, we will attempt to pull down and install an instance of Chromium
   * that is compatible with the current version of Puppeteer.
   * This is needed to crawl a large number of documentation sites that are dynamically rendered.
   */
  useChromiumForDocsCrawling?: boolean;
  modelContextProtocolServers?: ExperimentalMCPOptions[];

  /**
   * If enabled, the codebase Agent tool uses tool-based retrieval
   * instead of embeddings, FTS, recently edited files, etc.
   */
  codebaseToolCallingOnly?: boolean;

  /**
   * If enabled, static contextualization will be used to
   * gather context for the model where necessary.
   */
  enableStaticContextualization?: boolean;

  /**
   * Automatically compact the conversation (replace older history with a
   * summary message) when the previous request filled at least
   * `autoCompactThresholdPercent` of the usable context window.
   * Defaults to true. Design adapted from aaif-goose/goose (Apache-2.0).
   */
  autoCompactEnabled?: boolean;

  /** Auto-compaction threshold as a percent of usable context, 50-95.
   * Defaults to 80. */
  autoCompactThresholdPercent?: number;

  toolOutputCompression?: ToolOutputCompressionConfig;

  /** Send MCP tools directly, without search_mcp_tools, while their
   * definitions fit this many tokens. Defaults to 3000. */
  directMcpToolsMaxTokens?: number;
}

export interface ToolOutputCompressionConfig {
  enabled?: boolean;
  minChars?: number;
  targetChars?: number;
  minSavingsPercent?: number;
  contextLines?: number;
  maxLineChars?: number;
  storeMaxChars?: number;
  code?: {
    enabled?: boolean;
    minBodyLines?: number;
  };
  json?: {
    maxItems?: number;
    minTableRows?: number;
    opaqueStringChars?: number;
  };
  kompress?: {
    enabled?: boolean;
    modelDir?: string;
    threshold?: number;
    chunkTokens?: number;
    minWords?: number;
  };
}

export interface AnalyticsConfig {
  provider: string;
  url?: string;
  clientKey?: string;
}

export interface JSONModelDescription {
  title: string;
  provider: string;
  underlyingProviderName: string;
  model: string;
  apiKey?: string;
  apiBase?: string;

  contextLength?: number;
  maxStopWords?: number;
  template?: TemplateType;
  completionOptions?: BaseCompletionOptions;
  capabilities?: ModelCapability;
  systemMessage?: string;
  requestOptions?: RequestOptions;
  cacheBehavior?: CacheBehavior;

  region?: string;
  profile?: string;
  modelArn?: string;
  apiType?: "openai" | "azure";
  apiVersion?: string;
  deployment?: string;
  projectId?: string;
  accountId?: string;
  aiGatewaySlug?: string;
  useLegacyCompletionsEndpoint?: boolean;
  useResponsesApi?: boolean;
  deploymentId?: string;
  isFromAutoDetect?: boolean;
}

// config.json
export interface SerializedContinueConfig {
  env?: string[];
  allowAnonymousTelemetry?: boolean;
  models: JSONModelDescription[];
  systemMessage?: string;
  completionOptions?: BaseCompletionOptions;
  requestOptions?: RequestOptions;
  slashCommands?: SlashCommandDescription[];
  customCommands?: CustomCommand[];
  // Legacy entries are stripped on load and otherwise ignored.
  contextProviders?: unknown;
  disableIndexing?: boolean;
  disableSessionTitles?: boolean;
  userToken?: string;
  embeddingsProvider?: EmbeddingsProviderDescription;
  tabAutocompleteModel?: JSONModelDescription | JSONModelDescription[];
  tabAutocompleteOptions?: Partial<TabAutocompleteOptions>;
  ui?: ContinueUIConfig;
  reranker?: RerankerDescription;
  experimental?: ExperimentalConfig;
  analytics?: AnalyticsConfig;
  // Legacy entries are stripped on load and otherwise ignored.
  docs?: unknown;
  data?: DataDestination[];
}

export type ConfigMergeType = "merge" | "overwrite";

export type ContinueRcJson = Partial<SerializedContinueConfig> & {
  mergeBehavior: ConfigMergeType;
};

export interface Config {
  /** If set to true, Continue will collect anonymous usage data to improve the product. If set to false, we will collect nothing. Read here to learn more: https://docs.continue.dev/telemetry */
  allowAnonymousTelemetry?: boolean;
  /** Each entry in this array will originally be a JSONModelDescription, the same object from your config.json.
   * Continue will do the rest of the work to construct prompt templates, handle context items, prune context, etc.
   */
  models: JSONModelDescription[];
  /** A system message to be followed by all of your models */
  systemMessage?: string;
  /** The default completion options for all models */
  completionOptions?: BaseCompletionOptions;
  /** Request options that will be applied to all models */
  requestOptions?: RequestOptions;
  /** The list of slash commands that will be available in the sidebar */
  slashCommands?: SlashCommandWithSource[];
  // Legacy entries are stripped on load and otherwise ignored.
  contextProviders?: unknown;
  /** If set to true, Continue will not index your codebase for retrieval */
  disableIndexing?: boolean;
  /** If set to true, Continue will not make extra requests to the LLM to generate a summary title of each session. */
  disableSessionTitles?: boolean;
  /** An optional token to identify a user. Not used by Continue unless you write custom coniguration that requires such a token */
  userToken?: string;
  /** The provider used to calculate embeddings. If left empty, Continue will use the bundled transformers.js embedder from the bundled manifest */
  embeddingsProvider?: EmbeddingsProviderDescription;
  /** The model that Continue will use for tab autocompletions. */
  tabAutocompleteModel?: JSONModelDescription | JSONModelDescription[];
  /** Options for tab autocomplete */
  tabAutocompleteOptions?: Partial<TabAutocompleteOptions>;
  /** UI styles customization */
  ui?: ContinueUIConfig;
  /** Options for the reranker */
  reranker?: RerankerDescription;
  /** Experimental configuration */
  experimental?: ExperimentalConfig;
  /** Analytics configuration */
  analytics?: AnalyticsConfig;
  // Legacy entries are stripped on load and otherwise ignored.
  docs?: unknown;
  data?: DataDestination[];
}

// in the actual Continue source code
export interface ContinueConfig {
  allowAnonymousTelemetry?: boolean;
  // systemMessage?: string;
  completionOptions?: BaseCompletionOptions;
  requestOptions?: RequestOptions;
  slashCommands: SlashCommandWithSource[];
  disableSessionTitles?: boolean;
  disableIndexing?: boolean;
  userToken?: string;
  tabAutocompleteOptions?: Partial<TabAutocompleteOptions>;
  ui?: ContinueUIConfig;
  experimental?: ExperimentalConfig;
  analytics?: AnalyticsConfig;
  tools: Tool[];
  mcpServerStatuses: MCPServerStatus[];
  rules: RuleWithSource[];
  modelsByRole: Record<ModelRole, ILLM[]>;
  selectedModelByRole: Record<ModelRole, ILLM | null>;
  data?: DataDestination[];
}

export interface BrowserSerializedContinueConfig {
  allowAnonymousTelemetry?: boolean;
  // systemMessage?: string;
  completionOptions?: BaseCompletionOptions;
  requestOptions?: RequestOptions;
  slashCommands: SlashCommandDescWithSource[];
  disableIndexing?: boolean;
  disableSessionTitles?: boolean;
  userToken?: string;
  ui?: ContinueUIConfig;
  experimental?: ExperimentalConfig;
  analytics?: AnalyticsConfig;
  tools: Omit<Tool, "preprocessArgs" | "evaluateToolCallPolicy">[];
  mcpServerStatuses: MCPServerStatus[];
  rules: RuleWithSource[];
  tabAutocompleteOptions?: Partial<TabAutocompleteOptions>;
  modelsByRole: Record<ModelRole, ModelDescription[]>;
  selectedModelByRole: Record<ModelRole, ModelDescription | null>;
}

// DOCS SUGGESTIONS AND PACKAGE INFO
export interface FilePathAndName {
  path: string;
  name: string;
}

export interface PackageFilePathAndName extends FilePathAndName {
  packageRegistry: string; // e.g. npm, pypi
}

export type ParsedPackageInfo = {
  name: string;
  packageFile: PackageFilePathAndName;
  language: string;
  version: string;
};

export type PackageDetails = {
  docsLink?: string;
  docsLinkWarning?: string;
  title?: string;
  description?: string;
  repo?: string;
  license?: string;
};

export type PackageDetailsSuccess = PackageDetails & {
  docsLink: string;
};

export type PackageDocsResult = {
  packageInfo: ParsedPackageInfo;
} & (
  | { error: string; details?: never }
  | { details: PackageDetailsSuccess; error?: never }
);

export interface TerminalOptions {
  reuseTerminal?: boolean;
  terminalName?: string;
  waitForCompletion?: boolean;
}

export type RuleSource =
  | "default-chat"
  | "default-plan"
  | "default-agent"
  | "model-options-chat"
  | "model-options-plan"
  | "model-options-agent"
  | "rules-block"
  | "colocated-markdown"
  | "json-systemMessage"
  | ".continuerules"
  | "agentFile";

export interface RuleMetadata {
  name?: string;
  slug?: string;
  source: RuleSource;
  globs?: string | string[];
  regex?: string | string[];
  description?: string;
  sourceFile?: string;
  alwaysApply?: boolean;
  invokable?: boolean;
  /**
   * Directory (URI or path) this rule is scoped to, e.g. the directory
   * containing an AGENTS.md. Scoped rules only apply to target files inside
   * this directory subtree; sibling directories never match.
   */
  scopeDirectory?: string;
  /** Workspace root URI containing scopeDirectory, for multi-root isolation. */
  scopeWorkspaceDirectory?: string;
  scopeRequiresAbsolutePath?: boolean;
}
export interface RuleWithSource extends RuleMetadata {
  rule: string;
}

export interface Skill {
  name: string;
  description: string;
  path: string;
  content: string;
  files: string[];
  license?: string;
  /** Agent Skills optional frontmatter: environment requirements. */
  compatibility?: string;
  /** Agent Skills optional frontmatter: arbitrary string metadata. */
  metadata?: Record<string, string>;
  /**
   * Agent Skills experimental `allowed-tools`, preserved declaratively.
   * It grants no permissions; existing tool authorization remains
   * authoritative.
   */
  allowedTools?: string;
  /** Full raw SKILL.md frontmatter, including unknown fields. */
  frontmatter?: Record<string, unknown>;
  /** Where the skill was discovered. */
  scope?: "workspace" | "user";
  /** URI of the skill directory containing SKILL.md. */
  directory?: string;
}

export interface CompleteOnboardingPayload {
  mode: OnboardingModes;
  provider?: string;
  apiKey?: string;
  /** Discovered local model names selected by the user, by role. */
  localModels?: {
    chat?: string;
    autocomplete?: string;
    embed?: string;
  };
}

export type ContextTokenCategory =
  | "system"
  | "summary"
  | "user"
  | "assistant"
  | "thinking"
  | "toolOutputs"
  | "toolDefinitions"
  | "other";

/**
 * Per-category token accounting for one compiled chat request (Context
 * X-Ray). Category counts sum to `totalTokens`, which is the estimated
 * request input token count. Design adapted from aaif-goose/goose
 * (Apache-2.0) context_xray; reimplemented for Continue.
 */
export interface ContextTokenBreakdown {
  demandTokens?: number;
  requiredTokens?: number;
  outputReserve?: number;
  safetyTokens?: number;
  providerUsage?: Usage;
  categories: Record<ContextTokenCategory, number>;
  recalledMemory?: string[];
  totalTokens: number;
  /** Effective context length used for the capacity meter, if known. */
  contextLength?: number;
  contextLengthSource?: ContextLengthSource;
  trainedContextLength?: number;
  /** Tokens available for input after output/safety reservations. */
  availableTokens: number;
  /** totalTokens / availableTokens */
  contextPercentage: number;
  /** Tokens dropped by pruning older messages from this request. */
  prunedTokens: number;
  /** Older tool outputs extractively summarized in this request. */
  summarizedToolOutputs: number;
}

export interface CompiledMessagesResult {
  contextPlanId?: string;
  compiledChatMessages: ChatMessage[];
  didPrune: boolean;
  contextPercentage: number;
  breakdown?: ContextTokenBreakdown;
}

export type ContextLengthSource =
  | "configured"
  | "loaded"
  | "model-default"
  | "approved-growth"
  | "unknown-default";

export interface ChatContextWindow {
  contextLength: number;
  maxTokens: number;
  numCtx?: number;
  increased?: boolean;
  source?: ContextLengthSource;
  trainedContextLength?: number;
}

export interface MessageOption {
  contextPlanId?: string;
  precompiled: boolean;
}

/* LSP-specific interfaces. */

// See https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#symbolKind.
// We shift this one index down to match vscode.SymbolKind.
export declare enum SymbolKind {
  File = 0,
  Module = 1,
  Namespace = 2,
  Package = 3,
  Class = 4,
  Method = 5,
  Property = 6,
  Field = 7,
  Constructor = 8,
  Enum = 9,
  Interface = 10,
  Function = 11,
  Variable = 12,
  Constant = 13,
  String = 14,
  Number = 15,
  Boolean = 16,
  Array = 17,
  Object = 18,
  Key = 19,
  Null = 20,
  EnumMember = 21,
  Struct = 22,
  Event = 23,
  Operator = 24,
  TypeParameter = 25,
}

// See https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#symbolTag.
export namespace SymbolTag {
  export const Deprecated: 1 = 1;
}

// See https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#symbolTag.
export type SymbolTag = 1;

// See https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#documentSymbol.
export interface DocumentSymbol {
  name: string;
  detail?: string;
  kind: SymbolKind;
  tags?: SymbolTag[];
  deprecated?: boolean;
  range: Range;
  selectionRange: Range;
  children?: DocumentSymbol[];
}
