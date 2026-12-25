export type McpServerScope = "global" | "workspace";

/** Outcome of an edit, so the GUI can re-key pinning and warn. */
export interface McpServerUpdateResult {
  renamed?: {
    oldName: string;
    /** Actual loaded name (single-file JSON servers load by slug). */
    newName: string;
    /** Tools known at rename time; empty if it was not connected. */
    toolNames: string[];
  };
  fingerprintChanged: boolean;
  /** Workspace server that will not start until (re-)trusted. */
  requiresReconsent: boolean;
  /** On rename: trust carried over (fingerprint unchanged). */
  trustPreserved?: boolean;
}
