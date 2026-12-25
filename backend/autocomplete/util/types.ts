import type { TabAutocompleteOptions } from "../..";

export type {
  RecentlyEditedRange,
  AutocompleteInput,
} from "@continuedev/shared/contracts/autocomplete";

export interface AutocompleteOutcome extends TabAutocompleteOptions {
  accepted?: boolean;
  time: number;
  prefix: string;
  suffix: string;
  prompt: string;
  completion: string;
  modelProvider: string;
  modelName: string;
  completionOptions: any;
  cacheHit: boolean;
  numLines: number;
  filepath: string;
  gitRepo?: string;
  completionId: string;
  uniqueId: string;
  timestamp: string;
  enabledStaticContextualization?: boolean;
}
