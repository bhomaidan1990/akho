import type { DiffLine, RangeInFile, TabAutocompleteOptions } from "../index";

export interface NextEditOutcome extends TabAutocompleteOptions {
  // Originally from Autocomplete.
  // accepted?: boolean;
  elapsed: number;
  // prefix: string;
  // suffix: string;
  // prompt: string;
  // completion: string;
  modelProvider: string;
  modelName: string;
  completionOptions: any;
  // cacheHit: boolean;
  // numLines: number;
  // filepath: string;
  completionId: string;
  gitRepo?: string;
  uniqueId: string;
  requestId?: string;
  timestamp: number;

  // New for Next Edit.
  fileUri: string;
  workspaceDirUri: string;
  prompt: string;
  userEdits: string;
  userExcerpts: string;
  originalEditableRange: string;
  completion: string;
  cursorPosition: { line: number; character: number };
  finalCursorPosition: { line: number; character: number };
  accepted?: boolean;
  aborted?: boolean;
  editableRegionStartLine: number;
  editableRegionEndLine: number;
  diffLines: DiffLine[];
}

export interface ProcessedItem {
  location: RangeInFile;
  outcome: NextEditOutcome; // Result from the model
}
