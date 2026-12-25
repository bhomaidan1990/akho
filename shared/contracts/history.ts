export interface SessionSearchResult {
  sessionId: string;
  title: string;
  dateCreated: string;
  workspaceDirectory: string;
  messageCount?: number;
  /** Short excerpt around the first match (plain text). */
  snippet: string;
  /** Higher is better; title matches weigh more than body matches. */
  score: number;
  matchCount: number;
}

export type SessionExportFormat = "markdown" | "html";

export interface SessionLike {
  title?: string;
  mode?: string;
  chatModelTitle?: string | null;
  history: Array<{
    message: { role: string; content: unknown };
  }>;
}
