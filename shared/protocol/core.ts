import type { McpErrorRecord, ToolOperation } from "../tools/operations";
import type {
  BlockType,
  ConfigResult,
  DevDataLogEvent,
  ModelRole,
} from "../config/yaml-schema/browser";
import type { ToolPolicy } from "../tools/terminalSecurity";
import type { OrchestrationRuntimeState } from "../subagents/orchestrationRuntime";

import type {
  AutocompleteCodeSnippet,
  AutocompleteInput,
  CompletionSuggestion,
  RecentlyEditedRange,
} from "../contracts/autocomplete";
import type {
  AddCustomProviderModelInput,
  AddCustomProviderModelResult,
  CustomProviderIdentity,
  CustomProviderModelInfo,
  CustomProviderTestResult,
  RemoveCustomProviderModelResult,
  UpdateCustomProviderModelInput,
  UpdateCustomProviderModelResult,
} from "../contracts/customProvider";
import type { ProviderModelUsage } from "../contracts/providerUsage";
import type { WebReaderStatus } from "../contracts/webReader";
import type { WebSearchEngineId, WebSearchStatus } from "../webSearch/engines";
import type { SessionChunk } from "../util/sessionChunks";
import type { SharedConfigSchema } from "../config/sharedConfig";
import type {
  GlobalContextModelSelections,
  ProfileDescription,
} from "../contracts/profile";

import type { McpServerInput } from "../context/mcp/mcpServerInput";
import type { McpServerScope, McpServerUpdateResult } from "../contracts/mcp";
import type {
  BaseSessionMetadata,
  BrowserSerializedContinueConfig,
  ManagedMcpServer,
  ChatMessage,
  CompiledMessagesResult,
  CompleteOnboardingPayload,
  ContextItem,
  ContextItemWithId,
  DiffLine,
  ExperimentalModelRoles,
  FileSymbolMap,
  LLMFullCompletionOptions,
  McpUiState,
  MessageModes,
  MessageOption,
  ModelDescription,
  PromptLog,
  RangeInFile,
  SerializedContinueConfig,
  Session,
  StreamDiffLinesPayload,
  ToolCall,
  InternalToolCallOptions,
} from "../index";
import type {
  MemoryFact,
  MemoryScope,
  MemorySuggestion,
} from "../contracts/memory";
import type {
  AuditAppendInput,
  AuditListResult,
  DurableAuditEntry,
} from "../contracts/audit";
import type {
  DiagnosisReport,
  DiagnosticsDiagnoseInput,
  DiagnosticsDismissInput,
  DiagnosticsExportReportInput,
  DiagnosticsExportReportResult,
  DiagnosticsHealthResult,
  DiagnosticsListResult,
  DiagnosticsRecordMcpToolFailureInput,
  McpRecordLoopFailureInput,
  McpRecordLoopFailureResult,
  DiagnosticsSetModeInput,
  RepairApplyInput,
  RepairApplyResult,
  RepairPreview,
  RepairPreviewInput,
} from "../contracts/diagnostics";
import type {
  SessionExportFormat,
  SessionLike,
  SessionSearchResult,
} from "../contracts/history";
import type { NextEditOutcome, ProcessedItem } from "../contracts/nextEdit";
import type {
  CreateScheduleInput,
  Schedule,
  ScheduleRun,
  SchedulerState,
} from "../scheduler/types";
import type { ContinueErrorReason } from "../util/errors";

export enum OnboardingModes {
  API_KEY = "API Key",
  LOCAL = "Local",
}

export interface ListHistoryOptions {
  offset?: number;
  limit?: number;
  workspaceDirectory?: string;
}

export type ToCoreFromIdeOrWebviewProtocol = {
  // Special
  ping: [string, string];
  abort: [undefined, void];
  cancelApply: [undefined, void];

  // History
  "history/list": [ListHistoryOptions, BaseSessionMetadata[]];
  "history/delete": [{ id: string }, void];
  "history/load": [{ id: string }, Session];
  "history/loadChunk": [
    { id: string; index: number; transferId: string },
    SessionChunk & { total: number },
  ];
  "history/save": [Session, void];
  "history/saveChunk": [
    { sessionId: string; transferId: string } & SessionChunk,
    void,
  ];
  "history/clear": [undefined, void];
  "history/search": [{ query: string; limit?: number }, SessionSearchResult[]];
  "history/export": [
    { id: string; format: SessionExportFormat },
    { filename: string; content: string },
  ];
  "memory/enabled": [undefined, boolean];
  "memory/setEnabled": [{ enabled: boolean }, boolean];
  "memory/list": [
    { query?: string; scope?: MemoryScope } | undefined,
    MemoryFact[],
  ];
  "memory/add": [{ text: string; scope?: MemoryScope }, MemoryFact];
  "memory/update": [
    { id: string; text: string; scope?: MemoryScope },
    MemoryFact,
  ];
  "memory/delete": [{ id: string; scope?: MemoryScope }, boolean];
  "memory/clear": [undefined, void];
  "memory/learn": [undefined, void];
  "memory/suggestions": [undefined, MemorySuggestion[]];
  "memory/keepSuggestion": [{ id: string; text?: string }, MemoryFact];
  "memory/dismissSuggestion": [{ id: string }, void];
  // Durable permission audit (slice 3D). Append is allowlist-validated and
  // re-redacted in core; there is deliberately no audit/clear message.
  "audit/append": [AuditAppendInput, DurableAuditEntry];
  "audit/list": [{ limit?: number } | undefined, AuditListResult];
  // Diagnostics failure ledger (issue #394) and deterministic
  // root-cause diagnosis (issue #395). Diagnosis is read-only and
  // runs only on explicit user action. No repair execution here.
  "diagnostics/list": [undefined, DiagnosticsListResult];
  "diagnostics/dismiss": [DiagnosticsDismissInput, DiagnosticsListResult];
  "diagnostics/setMode": [DiagnosticsSetModeInput, DiagnosticsListResult];
  // Best-effort ledger report: fire-and-forget, never gates policy.
  "diagnostics/recordMcpToolFailure": [
    DiagnosticsRecordMcpToolFailureInput,
    void,
  ];
  // Awaited loop accounting: counted, or unavailable safe-stop.
  "mcp/recordLoopFailure": [
    McpRecordLoopFailureInput,
    McpRecordLoopFailureResult,
  ];
  "diagnostics/diagnose": [DiagnosticsDiagnoseInput, DiagnosisReport];
  "diagnostics/exportReport": [
    DiagnosticsExportReportInput,
    DiagnosticsExportReportResult,
  ];
  // Health registry and allowlisted safe repairs (issue #396).
  "diagnostics/health": [undefined, DiagnosticsHealthResult];
  "diagnostics/repairPreview": [RepairPreviewInput, RepairPreview];
  "diagnostics/repairApply": [RepairApplyInput, RepairApplyResult];
  "devdata/log": [DevDataLogEvent, void];
  "config/addModel": [
    {
      model: SerializedContinueConfig["models"][number];
      role?: keyof ExperimentalModelRoles;
    },
    void,
  ];
  "config/addLocalWorkspaceBlock": [
    { blockType: BlockType; baseFilename?: string },
    void,
  ];
  "config/addGlobalRule": [undefined | { baseFilename?: string }, void];
  "config/deleteRule": [{ filepath: string }, void];
  "config/newPromptFile": [undefined, void];
  "config/newAssistantFile": [undefined, void];
  "config/getSerializedProfileInfo": [
    undefined,
    {
      result: ConfigResult<BrowserSerializedContinueConfig>;
      profileId: string | null;
      profiles: ProfileDescription[];
    },
  ];
  "config/deleteModel": [{ title: string }, { removedSecretNames: string[] }];
  // Custom OpenAI-compatible provider (Settings GUI). Desktop main
  // strips the token into SecretStore (safeStorage, no plaintext
  // fallback) and forwards only a ${{ secrets.NAME }} reference;
  // testCustomProvider is transient and must never be logged.
  "config/testCustomProvider": [
    { apiBase: string; apiKey?: string },
    CustomProviderTestResult,
  ];
  "config/addCustomProviderModel": [
    AddCustomProviderModelInput,
    AddCustomProviderModelResult,
  ];
  // Phase 3 slice 3A edit/remove. List payloads are hasKey-only;
  // update/remove results may name orphaned secrets for desktop main
  // to delete from the SecretStore, and main strips those names (and
  // any secretRef) before a renderer sees the result.
  "config/listCustomProviderModels": [undefined, CustomProviderModelInfo[]];
  "config/updateCustomProviderModel": [
    UpdateCustomProviderModelInput,
    UpdateCustomProviderModelResult,
  ];
  "config/removeCustomProviderModel": [
    CustomProviderIdentity,
    RemoveCustomProviderModelResult,
  ];
  "config/refreshProfiles": [
    (
      | undefined
      | {
          reason?: string;
          selectProfileId?: string;
        }
    ),
    void,
  ];
  "config/openProfile": [{ profileId: string | undefined }, void];
  "config/updateSharedConfig": [SharedConfigSchema, SharedConfigSchema];
  "config/updateSelectedModel": [
    {
      profileId: string;
      role: ModelRole;
      title: string | null;
    },
    GlobalContextModelSelections,
  ];

  "mcp/reloadServer": [
    {
      id: string;
    },
    void,
  ];
  "mcp/setServerEnabled": [{ id: string; enabled: boolean }, void];
  // MCP server manager GUI. Mutations reload config and return the fresh
  // list; connection itself still goes through workspace trust (#24).
  "mcp/listServers": [{ reload?: boolean } | undefined, ManagedMcpServer[]];
  "mcp/addServers": [
    { servers: McpServerInput[]; scope: McpServerScope; disabled?: boolean },
    ManagedMcpServer[],
  ];
  "mcp/updateServer": [
    { id: string; server: McpServerInput },
    { servers: ManagedMcpServer[]; update: McpServerUpdateResult },
  ];
  "mcp/removeServer": [{ id: string }, ManagedMcpServer[]];
  "mcp/setServerTrust": [
    { id: string; trusted: boolean; sourceFile: string; fingerprint: string },
    ManagedMcpServer[],
  ];
  "mcp/getPrompt": [
    {
      serverName: string;
      promptName: string;
      args?: Record<string, string>;
    },
    {
      prompt: string;
      description: string | undefined;
    },
  ];
  "mcp/startAuthentication": [
    {
      serverId: string;
      serverUrl: string;
    },
    void,
  ];
  "mcp/removeAuthentication": [
    {
      serverId: string;
      serverUrl: string;
    },
    void,
  ];
  "context/getSymbolsForFiles": [{ uris: string[] }, FileSymbolMap];
  "autocomplete/complete": [AutocompleteInput, CompletionSuggestion[]];
  "autocomplete/cancel": [undefined, void];
  "autocomplete/accept": [{ completionId: string }, void];
  "nextEdit/predict": [
    {
      input: AutocompleteInput;
      options?: {
        withChain?: boolean;
        usingFullFileDiff?: boolean;
      };
    },
    NextEditOutcome | undefined,
  ];
  "nextEdit/reject": [{ completionId: string }, void];
  "nextEdit/accept": [{ completionId: string }, void];
  "nextEdit/startChain": [undefined, void];
  "nextEdit/deleteChain": [undefined, void];
  "nextEdit/isChainAlive": [undefined, boolean];
  "nextEdit/queue/getProcessedCount": [undefined, number];
  "nextEdit/queue/dequeueProcessed": [undefined, ProcessedItem | null];
  "nextEdit/queue/processOne": [
    {
      ctx: {
        completionId: string;
        manuallyPassFileContents?: string;
        manuallyPassPrefix?: string;
        selectedCompletionInfo?: AutocompleteInput["selectedCompletionInfo"];
        isUntitledFile: boolean;
        recentlyVisitedRanges: AutocompleteCodeSnippet[];
        recentlyEditedRanges: RecentlyEditedRange[];
      };
      recentlyVisitedRanges: AutocompleteCodeSnippet[];
      recentlyEditedRanges: RecentlyEditedRange[];
    },
    void,
  ];
  "nextEdit/queue/clear": [undefined, void];
  "nextEdit/queue/abort": [undefined, void];
  "llm/complete": [
    {
      prompt: string;
      completionOptions: LLMFullCompletionOptions;
      title: string;
    },
    string,
  ];
  "llm/listModels": [{ title: string }, string[] | undefined];
  "llm/streamChat": [
    {
      messages: ChatMessage[];
      composerText?: string;
      recallText?: string;
      completionOptions: LLMFullCompletionOptions;
      title: string;
      modelKey?: string;
      messageOptions?: MessageOption;
    },
    AsyncGenerator<ChatMessage, PromptLog>,
  ];
  streamDiffLines: [StreamDiffLinesPayload, AsyncGenerator<DiffLine>];
  "llm/compileChat": [
    {
      messages: ChatMessage[];
      options: LLMFullCompletionOptions;
      modelKey?: string;
      composerText?: string;
      recallText?: string;
    },
    CompiledMessagesResult,
  ];
  "chatDescriber/describe": [
    {
      text: string;
      modelKey?: string;
    },
    { title?: string; error?: string },
  ];
  "conversation/compact": [
    {
      index: number;
      sessionId: string;
      trigger?: "manual" | "auto" | "slash";
    },
    string | undefined,
  ];
  "stats/getTokensPerDay": [
    undefined,
    { day: string; promptTokens: number; generatedTokens: number }[],
  ];
  "stats/getTokensPerModel": [
    undefined,
    { model: string; promptTokens: number; generatedTokens: number }[],
  ];
  // Providers dashboard: per provider/model totals, request counts,
  // last-used, and a 14-day daily series from tokens_generated.
  "stats/getProviderUsage": [undefined, ProviderModelUsage[]];
  "webReader/getStatus": [undefined, WebReaderStatus];
  "webReader/setKey": [{ apiKey: string }, WebReaderStatus];
  "webSearch/getStatus": [undefined, WebSearchStatus];
  "webSearch/connect": [
    { engine: WebSearchEngineId },
    { engine: WebSearchEngineId; message: string },
  ];
  "webSearch/setKey": [
    { engine: WebSearchEngineId; apiKey: string },
    WebSearchStatus,
  ];
  "tts/kill": [undefined, void];

  // Codebase indexing
  "index/setPaused": [boolean, void];
  "index/forceReIndex": [
    undefined | { dirs?: string[]; shouldClearIndexes?: boolean },
    void,
  ];
  "index/indexingProgressBarInitialized": [undefined, void];
  "onboarding/complete": [CompleteOnboardingPayload, void];

  // File changes
  "files/changed": [{ uris?: string[] }, void];
  "files/opened": [{ uris?: string[] }, void];
  "files/created": [{ uris?: string[] }, void];
  "files/deleted": [{ uris?: string[] }, void];
  "files/closed": [{ uris?: string[] }, void];

  addAutocompleteModel: [{ model: ModelDescription }, void];

  "tools/call": [
    {
      toolCall: ToolCall;
      sessionId?: string;
      /** Current-session opt-in for Autonomous browser mutation handling. */
      autonomousOptedIn?: boolean;
      /** Approval covered one session re-init plus retry (issue 440). */
      mcpSessionRecoveryApproved?: boolean;
      mcpSessionRecoveryApprovalBinding?: string;
      taskId?: string;
      internalOptions?: InternalToolCallOptions;
      mode?: MessageModes;
      modelKey?: string;
    },
    {
      contextItems: ContextItem[];
      errorMessage?: string;
      errorReason?: ContinueErrorReason;
      mcpUiState?: McpUiState;
      mcpError?: McpErrorRecord;
    },
  ];
  // Stop path (#432): abort the exact in-flight core tool call.
  // aborted is false when the call already settled or is unknown.
  "tools/abort": [{ toolCallId: string }, { aborted: boolean }];
  "tools/evaluatePolicy": [
    {
      toolName: string;
      basePolicy: ToolPolicy;
      parsedArgs: Record<string, unknown>;
      processedArgs?: Record<string, unknown>;
    },
    { policy: ToolPolicy; displayValue?: string },
  ];
  "tools/preprocessArgs": [
    { toolName: string; args: Record<string, unknown> },
    {
      preprocessedArgs?: Record<string, unknown>;
      errorReason?: ContinueErrorReason;
      errorMessage?: string;
    },
  ];
  "tools/journal": [{ sessionId: string }, ToolOperation[]];
  // Phase A subagents (issue #418): cancel one read-only worker.
  /** Effective model-host capacity used by orchestration dispatchers. */
  "subagents/getOrchestrationState": [undefined, OrchestrationRuntimeState];
  "subagents/cancelWorker": [
    { runId: string; workerId: string },
    { cancelled: boolean },
  ];
  "subagents/applyWorkerDiff": [
    { runId: string },
    {
      applied: boolean;
      appliedFiles?: string[];
      error?: string;
      cleanupWarning?: string;
      verificationReasons?: string[];
    },
  ];
  "subagents/rejectWorkerDiff": [
    { runId: string },
    { rejected: boolean; error?: string },
  ];
  "subagents/abandonWorkerRun": [
    { runId: string },
    { abandoned: boolean; error?: string },
  ];
  "subagents/workerEvents": [
    { afterSeq: number },
    {
      events: {
        eventId: string;
        seq: number;
        runId: string;
        workerId?: string;
        attempt: number;
        type: string;
        ts: number;
        payload: Record<string, unknown>;
      }[];
      headSeq: number;
      snapshotNeeded: boolean;
      snapshot?: {
        headSeq: number;
        runs: {
          runId: string;
          runRef?: string;
          attempt: number;
          createdAt: number;
          workers: {
            workerId: string;
            title: string;
            status: string;
            applyState?: string;
            waitingReason?: string;
            modelTitle?: string;
            modelLocation?: string;
            elapsedMs?: number;
            tokensUsed?: number;
            contextTokens?: number;
            scheduling?: import("../subagents/workerResult").WorkerSchedulingState;
          }[];
          settled: boolean;
          classification: string;
          reason: string;
          pendingApproval: boolean;
          unresolvedDiffIds: string[];
          planVersions: {
            planVersion: number;
            planHash: string;
            subtaskIds: string[];
            parentPlanVersion?: number;
            originatingCheckIds?: string[];
            decisionReason?: string;
            approvalReasons?: string[];
            plan?: import("../subagents/decompositionPlan").DecompositionPlan;
          }[];
          checkProvenanceRefs: {
            checkId: string;
            provenanceRef: string;
            status: string;
          }[];
          checkRecords: import("../subagents/verification").CheckRecord[];
          repairHistory: import("../subagents/repairReplan").RepairHistoryEntry[];
          approvalState?: import("../subagents/repairReplan").ApprovalState;
          replanCount: number;
        }[];
      };
      journalHealth?: {
        durable: boolean;
        degraded: boolean;
        failures: number;
        lastError?: string;
        headSeq: number;
      };
    },
  ];
  "subagents/inspectRun": [
    { runRef: string },
    {
      found: boolean;
      settled?: boolean;
      snapshot?: import("../subagents/workerResult").WorkerRunSnapshot;
    },
  ];
  "subagents/recoveredWriteRuns": [
    Record<string, never>,
    {
      runs: {
        runId: string;
        title: string;
        state: string;
        baseCommit: string;
        createdAt: number;
        diff?: import("../subagents/workerResult").WorkerDiffSummary;
        lastError?: string;
        checks?: import("../subagents/verification").CheckRecord[];
        verificationOutcome?: import("../subagents/verification").CheckOutcome;
        applyApplicable: boolean;
        applyBlockedReason?: string;
      }[];
    },
  ];
  "plan/snapshot": [
    { commands: string[]; since?: string },
    { snapshot: string; diff: string; state: string },
  ];
  isItemTooBig: [{ item: ContextItemWithId }, boolean];
  "process/markAsBackgrounded": [{ toolCallId: string }, void];
  "process/killTerminalProcess": [{ toolCallId: string }, void];
  // Scheduler + headless runs (PR-G; design adapted from
  // aaif-goose/goose scheduler, Apache-2.0, reimplemented)
  "scheduler/list": [undefined, SchedulerState];
  "scheduler/create": [CreateScheduleInput, Schedule];
  "scheduler/update": [
    { id: string; patch: Partial<CreateScheduleInput> & { enabled?: boolean } },
    Schedule,
  ];
  "scheduler/delete": [{ id: string }, void];
  "scheduler/setEnabled": [{ enabled: boolean }, SchedulerState];
  "scheduler/runNow": [{ id: string }, ScheduleRun];

  "models/fetch": [
    { provider: string; apiKey?: string; apiBase?: string },
    {
      name: string;
      modelId?: string;
      description?: string;
      icon?: string;
      popular?: boolean;
      contextLength?: number;
      maxTokens?: number;
      supportsTools?: boolean;
    }[],
  ];
};
