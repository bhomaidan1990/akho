import * as z from "zod";
import { dataSchema } from "./data/index.js";
import { mcpServerSchema, partialMcpServerSchema } from "./mcp/index.js";
import {
  modelSchema,
  partialModelSchema,
  requestOptionsSchema,
} from "./models.js";

/** Legacy context entries: parsed only so old configs warn and load. */
export const contextSchema = z.object({
  name: z.string().optional(),
  provider: z.string(),
  params: z.any().optional(),
});

export type { MCPServer } from "./mcp/index.js";

const promptSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  prompt: z.string(),
  sourceFile: z.string().optional(),
});

export type Prompt = z.infer<typeof promptSchema>;

/** Legacy docs entries: parsed only so old configs warn and load. */
const docSchema = z.object({
  name: z.string(),
  startUrl: z.string(),
  rootUrl: z.string().optional(),
  faviconUrl: z.string().optional(),
  useLocalCrawling: z.boolean().optional(),
  sourceFile: z.string().optional(),
});

const ruleObjectSchema = z.object({
  name: z.string(),
  rule: z.string(),
  description: z.string().optional(),
  globs: z.union([z.string(), z.array(z.string())]).optional(),
  regex: z.union([z.string(), z.array(z.string())]).optional(),
  alwaysApply: z.boolean().optional(),
  invokable: z.boolean().optional(),
  sourceFile: z.string().optional(),
});
const ruleSchema = z.union([z.string(), ruleObjectSchema]);

/**
 * A schema for rules.json files
 */
export const rulesJsonSchema = z.object({
  name: z.string(),
  version: z.string(),
  author: z.string().optional(),
  license: z.string().optional(),
  rules: z.record(z.string(), z.string()).optional(),
});

export type Rule = z.infer<typeof ruleSchema>;
export type RuleObject = z.infer<typeof ruleObjectSchema>;

const defaultUsesSchema = z.string();

export const blockItemWrapperSchema = <
  T extends z.ZodObject,
  U extends z.ZodType = z.ZodString,
>(
  schema: T,
  usesSchema: U = defaultUsesSchema as unknown as U,
) =>
  z.object({
    uses: usesSchema,
    with: z.record(z.string(), z.string()).optional(),
    override: schema.partial().optional(),
  });

export const blockOrSchema = <
  T extends z.ZodObject,
  U extends z.ZodType = z.ZodString,
>(
  schema: T,
  usesSchema: U = defaultUsesSchema as unknown as U,
) => z.union([schema, blockItemWrapperSchema(schema, usesSchema)]);

export const commonMetadataSchema = z.object({
  tags: z.string().optional(),
  sourceCodeUrl: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  license: z.string().optional(),
  iconUrl: z.string().optional(),
});

const envRecord = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]),
);

export const baseConfigYamlSchema = z.object({
  name: z.string(),
  version: z.string(),
  schema: z.string().optional(),
  metadata: z
    .record(z.string(), z.string())
    .and(commonMetadataSchema.partial())
    .optional(),
  env: envRecord.optional(),
  requestOptions: requestOptionsSchema.optional(),
});

// Legacy uses entries are preserved as data strings. No bundled
// slug catalog drives validation, defaults, or selection.
const modelsUsesSchema = z.string();

export const experimentalConfigYamlSchema = z.object({
  /** Auto-compact conversation at a share of usable context (default on). */
  autoCompactEnabled: z.boolean().optional(),
  /** Auto-compaction threshold percent of usable context, 50-95 (default 80). */
  autoCompactThresholdPercent: z.number().min(50).max(95).optional(),
  directMcpToolsMaxTokens: z.number().int().min(0).optional(),
  /** Capability-based model routing for chat selection, off by default. */
  enableModelRouting: z.boolean().optional(),
  /** Routing trace and explanation, independent of routing. False suppresses both. */
  enableModelRoutingTrace: z.boolean().optional(),
  modelRouting: z
    .object({
      preferredTier: z.enum(["fast", "balanced", "strong"]).optional(),
      taskType: z.enum(["simple", "standard", "complex"]).optional(),
      risk: z.enum(["low", "normal", "high"]).optional(),
      allowedOrigins: z
        .array(z.enum(["local", "ssh", "remote", "cloud", "unknown"]))
        .optional(),
      maxCost: z.number().nonnegative().optional(),
      maxPricingAgeDays: z.number().nonnegative().optional(),
    })
    .optional(),
  /** Phase A read-only subagent workers (issue #418), off by default. */
  enableSubagentsPhaseA: z.boolean().optional(),
  /** Bounded decomposition planning, off by default. */
  enableDecompositionPlanning: z.boolean().optional(),
  /** Parallel read-only plan workers, safe-default off (issue #23). */
  enableParallelReadOnlyWorkers: z.boolean().optional(),
  /** Phase B single write worker, off by default. */
  enableSubagentsPhaseB: z.boolean().optional(),
  enableSubagentsPhaseBTestExecution: z.boolean().optional(),
  /** Phase C parallel writers, off by default. */
  enableSubagentsPhaseC: z.boolean().optional(),
  subagentsMaxWriters: z.number().int().min(1).max(3).optional(),
  /** Worker cap for Phase A, clamped to 1..3 at runtime. */
  subagentsMaxWorkers: z.number().int().min(1).max(3).optional(),
  workerCapacity: z
    .object({
      localConcurrencyOverride: z.number().int().min(1).max(64).optional(),
      localOverrideMeasurementRef: z.string().max(256).optional(),
      providerConcurrencyLimit: z.number().int().min(1).max(64).optional(),
      mcpConcurrencyLimit: z.number().int().min(1).max(64).optional(),
      globalConcurrencyLimit: z.number().int().min(1).max(64).optional(),
      maxTelemetryAgeMs: z.number().int().min(0).optional(),
    })
    .optional(),
  toolOutputCompression: z
    .object({
      enabled: z.boolean().optional(),
      minChars: z.number().int().positive().optional(),
      targetChars: z.number().int().positive().optional(),
      minSavingsPercent: z.number().min(1).max(99).optional(),
      contextLines: z.number().int().min(0).max(20).optional(),
      maxLineChars: z.number().int().positive().optional(),
      storeMaxChars: z.number().int().positive().optional(),
      code: z
        .object({
          enabled: z.boolean().optional(),
          minBodyLines: z.number().int().positive().optional(),
        })
        .optional(),
      json: z
        .object({
          maxItems: z.number().int().positive().optional(),
          minTableRows: z.number().int().positive().optional(),
          opaqueStringChars: z.number().int().positive().optional(),
        })
        .optional(),
      kompress: z
        .object({
          enabled: z.boolean().optional(),
          modelDir: z.string().optional(),
          threshold: z.number().min(0.05).max(0.95).optional(),
          chunkTokens: z.number().int().min(16).optional(),
          minWords: z.number().int().positive().optional(),
        })
        .optional(),
    })
    .optional(),
});

export const configYamlSchema = baseConfigYamlSchema.extend({
  experimental: experimentalConfigYamlSchema.optional(),
  models: z
    .array(
      z.union([
        modelSchema,
        z.object({
          uses: modelsUsesSchema,
          with: z.record(z.string(), z.string()).optional(),
          override: partialModelSchema.optional(),
        }),
      ]),
    )
    .optional(),
  context: z.array(blockOrSchema(contextSchema)).optional(),
  data: z.array(blockOrSchema(dataSchema)).optional(),
  mcpServers: z
    .array(
      z.union([
        mcpServerSchema,
        z.object({
          uses: defaultUsesSchema,
          with: z.record(z.string(), z.string()).optional(),
          override: partialMcpServerSchema.optional(),
        }),
      ]),
    )
    .optional(),
  rules: z
    .array(
      z.union([
        ruleSchema,
        z.object({
          uses: defaultUsesSchema,
          with: z.record(z.string(), z.string()).optional(),
        }),
      ]),
    )
    .optional(),
  prompts: z.array(blockOrSchema(promptSchema)).optional(),
  docs: z.array(blockOrSchema(docSchema)).optional(),
});

export type ConfigYaml = z.infer<typeof configYamlSchema>;

export const assistantUnrolledSchema = baseConfigYamlSchema.extend({
  experimental: experimentalConfigYamlSchema.optional(),
  models: z.array(modelSchema.nullable()).optional(),
  context: z.array(contextSchema.nullable()).optional(),
  data: z.array(dataSchema.nullable()).optional(),
  mcpServers: z.array(mcpServerSchema.nullable()).optional(),
  rules: z.array(ruleSchema.nullable()).optional(),
  prompts: z.array(promptSchema.nullable()).optional(),
  docs: z.array(docSchema.nullable()).optional(),
});

export type AssistantUnrolled = z.infer<typeof assistantUnrolledSchema>;

export const assistantUnrolledSchemaNonNullable = baseConfigYamlSchema.extend({
  experimental: experimentalConfigYamlSchema.optional(),
  models: z.array(modelSchema).optional(),
  context: z.array(contextSchema).optional(),
  data: z.array(dataSchema).optional(),
  mcpServers: z.array(mcpServerSchema).optional(),
  rules: z.array(ruleSchema).optional(),
  prompts: z.array(promptSchema).optional(),
  docs: z.array(docSchema).optional(),
});

export type AssistantUnrolledNonNullable = z.infer<
  typeof assistantUnrolledSchemaNonNullable
>;

export const isAssistantUnrolledNonNullable = (
  a: AssistantUnrolled,
): a is AssistantUnrolledNonNullable =>
  (!a.models || a.models.every((m) => m !== null)) &&
  (!a.context || a.context.every((c) => c !== null)) &&
  (!a.data || a.data.every((d) => d !== null)) &&
  (!a.mcpServers || a.mcpServers.every((s) => s !== null)) &&
  (!a.rules || a.rules.every((r) => r !== null)) &&
  (!a.prompts || a.prompts.every((p) => p !== null)) &&
  (!a.docs || a.docs.every((d) => d !== null));

export const blockSchema = baseConfigYamlSchema.and(
  z.union([
    z.object({ models: z.array(modelSchema).length(1) }),
    z.object({ context: z.array(contextSchema).length(1) }),
    z.object({ data: z.array(dataSchema).length(1) }),
    z.object({ mcpServers: z.array(mcpServerSchema).length(1) }),
    z.object({
      rules: z.array(ruleSchema).length(1),
    }),
    z.object({ prompts: z.array(promptSchema).length(1) }),
    z.object({ docs: z.array(docSchema).length(1) }),
  ]),
);

export type Block = z.infer<typeof blockSchema>;

export const continueCommandSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  prompt: z.string(),
  placeholders: z.array(z.string()).optional(),
  context: z.string().optional(),
  contextWindowSize: z.number().optional(),
  model: z.string().optional(),
  systemMessage: z.string().optional(),
  slashCommand: z.string().optional(),
  hideFromCommandPalette: z.boolean().optional(),
  hideFromSlashCommands: z.boolean().optional(),
  mode: z.enum(["insert", "replace", "diff"]).optional(),
  addEnhancedContext: z.boolean().optional(),
});

export const languageMarkerSchema = z.object({
  language: z.string(),
  markers: z.array(z.string()),
});

export const sidebarSchema = z.object({
  enabled: z.boolean().optional(),
  defaultOpen: z.boolean().optional(),
  defaultWidth: z.number().optional(),
  showButtonsThreshold: z.number().optional(),
});

const toolSchema = z.object({
  name: z.string(),
  description: z.string(),
  defaultIcon: z.string().optional(),
});

export const autoindentExtensionsSchema = z.array(z.string());

export const configSchema = z.object({
  models: z.array(modelSchema).optional(),
  defaultModel: z.string().optional(),
  defaultRecentMessages: z.number().optional(),
  commands: z.array(continueCommandSchema).optional(),
  tools: z.array(toolSchema).optional(),
  contextProviders: z.array(z.any()).optional(),
  langMarkers: z.array(languageMarkerSchema).optional(),
  sidebar: sidebarSchema.optional(),
  tabAutocompleteModel: z.string().optional(),
  rules: z.array(ruleObjectSchema).optional(),
  doneWithBannerForever: z.boolean().optional(),
  autoindentExtensions: autoindentExtensionsSchema.optional(),
  proxy: z.string().optional(),
  api_base: z.string().optional(),
  api_key: z.string().optional(),
  env: envRecord.optional(),
  requestOptions: requestOptionsSchema.optional(),
});

export type Config = z.infer<typeof configSchema>;
