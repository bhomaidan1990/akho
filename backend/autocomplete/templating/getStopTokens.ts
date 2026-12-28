import { CompletionOptions } from "../..";
import { AutocompleteLanguageInfo } from "../constants/AutocompleteLanguageInfo";

const SRC_DIRECTORY = "/src/";
const PYTHON_ENCODING = "#- coding: utf-8";
const CODE_BLOCK_END = "```";

const commonStops = [SRC_DIRECTORY, PYTHON_ENCODING, CODE_BLOCK_END];

/**
 * Stop tokens come from template metadata completion options plus
 * generic stops. A model name never adds stop tokens; template
 * specific stops belong in that template definition.
 */
export function getStopTokens(
  completionOptions: Partial<CompletionOptions> | undefined,
  _lang: AutocompleteLanguageInfo,
  _model: string,
): string[] {
  return [...(completionOptions?.stop || []), ...commonStops];
}
