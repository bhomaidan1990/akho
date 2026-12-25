export type MemoryScope = "workspace" | "personal" | "legacy";

export interface MemoryFact {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** Where the fact came from: "gui", "tool", or free-form. */
  source?: string;
  sessionId?: string;
}

export interface MemorySuggestion {
  id: string;
  text: string;
  sessionId: string;
  sessionTitle: string;
  replaces?: Pick<MemoryFact, "id" | "text">;
}
