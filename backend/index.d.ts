import type {
  IDE,
  ILLM,
  FetchFunction,
  Tool,
  ToolCall,
  ContextItem,
  ContinueConfig,
  InternalToolCallOptions,
} from "@continuedev/shared";
import type { CodebaseIndexer } from "./indexing/CodebaseIndexer";

export * from "@continuedev/shared";

export interface ToolExtras {
  ide: IDE;
  llm: ILLM;
  fetch: FetchFunction;
  tool: Tool;
  toolCallId?: string;
  internalOptions?: InternalToolCallOptions;
  modelKey?: string;
  abortSignal?: AbortSignal;
  sessionId?: string;
  /** True only when the current UI session explicitly opted into Autonomous. */
  autonomousOptedIn?: boolean;
  /**
   * Approval covered one declared session re-init plus one retry
   * (issue 440). Absent means guidance-only recovery.
   */
  mcpSessionRecoveryApproved?: boolean;
  /** One-time binding; boolean alone never authorizes recovery. */
  mcpSessionRecoveryApprovalBinding?: string;
  onPartialOutput?: (params: {
    toolCallId: string;
    contextItems: ContextItem[];
  }) => void;
  config: ContinueConfig;
  codeBaseIndexer?: CodebaseIndexer;
}
