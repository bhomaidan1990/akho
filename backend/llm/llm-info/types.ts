import type { ModelCapability, TemplateType } from "../../index.js";

export type UseCase = "chat" | "autocomplete" | "rerank" | "embed";

export type ParameterType = "string" | "number" | "boolean";

export interface Parameter {
  key: string;
  required: boolean;
  valueType: ParameterType;
  displayName?: string;
  description?: string;
  defaultValue?: any;
}

/**
 * Bundled catalog metadata. Entries in providers/ are data with
 * provenance, not logic: capability, template, and limit decisions
 * read these fields, and no code may infer them from a model name.
 * Resolution order is user override, server metadata, then this
 * catalog. Unknown fails closed with a hint.
 */
export interface LlmInfo {
  model: string;
  displayName?: string;
  description?: string;
  contextLength?: number;
  maxCompletionTokens?: number;
  /** Catalog match pattern for provider-issued id variants. Data only. */
  regex?: RegExp;
  chatTemplate?: TemplateType;
  capabilities?: ModelCapability;
  promptTemplates?: {
    autocomplete?: string;
    edit?: string;
    apply?: string;
  };
  mediaTypes?: MediaType[];
  recommendedFor?: UseCase[];
  extraParameters?: Parameter[];
}

export type LlmInfoWithProvider = LlmInfo & {
  provider: string;
  provenance: string;
  defaultCapabilities?: ModelCapability;
};

export enum MediaType {
  Text = "text",
  Image = "image",
  Audio = "audio",
  Video = "video",
}

export const AllMediaTypes = [
  MediaType.Text,
  MediaType.Image,
  MediaType.Audio,
  MediaType.Video,
];

export interface ApiProviderInfo {
  displayName: string;
  supportsStreaming: boolean;
  handlesTemplating: boolean;
}

export type ModelProviderCapability =
  "stream" | "fim" | "image" | "template_chat" | "tools";

export interface ModelProvider {
  id: string;
  displayName: string;
  /** Provenance for every catalog entry from this provider. */
  provenance: string;
  /**
   * Catalog capabilities shared by this provider entries. An entry
   * capability overrides these. Applied only when an entry matches;
   * never inferred from a model name.
   */
  defaultCapabilities?: ModelCapability;
  models: Omit<LlmInfo, "provider">[];
  extraParameters?: Parameter[];
}
