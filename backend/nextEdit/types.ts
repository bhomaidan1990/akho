import { SnippetPayload } from "../autocomplete/snippets";
import { HelperVars } from "../autocomplete/util/HelperVars";

export type {
  AutocompleteInput,
  RecentlyEditedRange,
} from "@continuedev/shared/contracts/autocomplete";
export type { NextEditOutcome } from "@continuedev/shared/contracts/nextEdit";

export interface PromptMetadata {
  prompt: UserPrompt;
  userEdits: string;
  userExcerpts: string;
}

export type Prompt = SystemPrompt | UserPrompt;

export interface SystemPrompt {
  role: "system";
  content: string;
}

export interface UserPrompt {
  role: "user";
  content: string;
}

export interface NextEditTemplate {
  template: string;
}

export interface TemplateVars {}

export interface InstinctTemplateVars extends TemplateVars {
  contextSnippets: string;
  currentFileContent: string;
  editDiffHistory: string; // could be a singe large unified diff
  currentFilePath: string;
  languageShorthand: string;
}

export interface MercuryTemplateVars extends TemplateVars {
  recentlyViewedCodeSnippets: string;
  currentFileContent: string;
  editDiffHistory: string; // could be a singe large unified diff
  currentFilePath: string;
}

/**
 * Context object containing all necessary information for model-specific operations.
 */
export interface ModelSpecificContext {
  helper: HelperVars;
  snippetPayload: SnippetPayload;
  editableRegionStartLine: number;
  editableRegionEndLine: number;
  diffContext: string[];
  autocompleteContext: string;
  historyDiff?: string;
  workspaceDirs?: string[];
}

/**
 * Configuration for editable region calculation.
 */
export interface EditableRegionConfig {
  usingFullFileDiff?: boolean;
  maxTokens?: number;
  topMargin?: number;
  bottomMargin?: number;
}

/**
 * Configuration for prompt generation.
 */
export interface PromptConfig {
  includeHistory?: boolean;
  includeRecentEdits?: boolean;
  maxContextSnippets?: number;
}
