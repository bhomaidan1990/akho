import type {
  IDE,
  ILLM,
  FetchFunction,
  Tool,
  ToolCall,
  ContextItem,
  ContinueConfig,
} from "@continuedev/shared";
import type { CodebaseIndexer } from "./indexing/CodebaseIndexer";

export * from "@continuedev/shared";

export interface ToolExtras {
  ide: IDE;
  llm: ILLM;
  fetch: FetchFunction;
  tool: Tool;
  toolCallId?: string;
  /** Explicit per-run model key selected by the user in the chat UI. */
  modelKey?: string;
  abortSignal?: AbortSignal;
  sessionId?: string;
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
