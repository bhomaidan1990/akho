/**
 * Generic MCP tool capability policy (issue 446): declared tool
 * input/output modalities, resolved the same way for every MCP
 * server, plus the model gate that keeps image-output tools away
 * from a chat model that cannot see images and has no Image
 * description model to transform the result to text.
 *
 * Resolution merges every usable signal per side, most restrictive
 * first in effect:
 * 1. Server declaration in the tool `_meta` under
 *    `continue/modalities`: `{ input: ["text"], output: ["image"] }`.
 *    A partial declaration merges its missing side from the preset
 *    or schema below. An invalid side is ignored and falls back the
 *    same way, it never defaults that side to text. A server
 *    declaration cannot narrow a preset image output away: output
 *    is the union of the usable declared, preset and schema sides,
 *    so image from any signal stays image.
 * 2. Preset policy declaration per tool (see mcpPresets.ts), for
 *    recognized preset invocations whose tools are known.
 * 3. Schema inference: an `image/*` content media type means image.
 *    A `format: "binary"` or `format: "byte"` string means binary,
 *    which is unknown content, not automatically image, and is not
 *    gated. Inference only adds its signal next to the text default.
 * 4. Default text input and text output.
 *
 * Mixed image+text output contract: declared image output is gated
 * before the call even when text is also declared, because the text
 * part is not assumed to substitute for the image (a screenshot
 * caption is not the screenshot). Use a text-output neighbour tool
 * instead. Once a call has executed, for example when a describer
 * then fails or the image was undeclared, the text part is
 * preserved with a notice and the image is stripped, with no
 * retry-encouraging error. See describeImagesForTextModel.
 *
 * Runtime code never branches on a server, tool, or model name to
 * decide modalities: declarations are data, inference reads schema
 * signals only. Text and binary output are never gated.
 *
 * This module must stay free of Node/fs imports: the GUI imports it too.
 */

export type McpModality = "text" | "image" | "binary";

export interface McpToolModalities {
  input: McpModality[];
  output: McpModality[];
}

/** One side may be missing or invalid in a partial declaration. */
export interface PartialMcpToolModalities {
  input?: McpModality[];
  output?: McpModality[];
}

export type McpModalitySource = "meta" | "preset" | "schema" | "default";

export interface ResolvedMcpToolModalities {
  input: McpModality[];
  output: McpModality[];
  source: McpModalitySource;
}

/** `_meta` key a server uses to declare tool modalities. */
export const MCP_MODALITIES_META_KEY = "continue/modalities";

function normalizeSide(value: unknown): McpModality[] | undefined {
  const values =
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value
        : undefined;
  if (!values) return undefined;
  const modalities: McpModality[] = [];
  for (const entry of values) {
    if (
      (entry === "text" || entry === "image" || entry === "binary") &&
      !modalities.includes(entry)
    ) {
      modalities.push(entry);
    }
  }
  return modalities.length ? modalities : undefined;
}

/**
 * Validate an untrusted modality declaration, side by side. A
 * missing or invalid side stays missing so resolution merges it
 * from preset or schema; it is never defaulted to text here, which
 * would let a partial or malformed declaration narrow a known
 * image output to text. A value that is not a declaration object
 * at all is rejected.
 */
export function normalizeMcpToolModalities(
  value: unknown,
): PartialMcpToolModalities | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const input = normalizeSide(record.input);
  const output = normalizeSide(record.output);
  return {
    ...(input ? { input } : {}),
    ...(output ? { output } : {}),
  };
}

const MAX_SCHEMA_SCAN_NODES = 200;

interface SchemaSignals {
  image: boolean;
  binary: boolean;
}

/**
 * Schema signals in one JSON schema subtree: an `image/*` content
 * media type is image, a string declared `format: "binary"` or
 * `format: "byte"` is binary (unknown content, not image). Bounded
 * scan, schema shape only, never property names.
 */
function schemaSignals(schema: unknown): SchemaSignals {
  const signals: SchemaSignals = { image: false, binary: false };
  let budget = MAX_SCHEMA_SCAN_NODES;
  const visit = (node: unknown, depth: number): void => {
    if (!node || typeof node !== "object" || depth > 6 || budget-- <= 0) {
      return;
    }
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    if (
      typeof record.contentMediaType === "string" &&
      record.contentMediaType.toLowerCase().startsWith("image/")
    ) {
      signals.image = true;
    }
    if (record.format === "binary" || record.format === "byte") {
      signals.binary = true;
    }
    for (const entry of Object.values(record)) visit(entry, depth + 1);
  };
  visit(schema, 0);
  return signals;
}

function schemaSide(schema: unknown): McpModality[] | undefined {
  const signals = schemaSignals(schema);
  if (!signals.image && !signals.binary) return undefined;
  return [
    ...(signals.image ? (["image"] as const) : []),
    ...(signals.binary ? (["binary"] as const) : []),
    "text",
  ];
}

function unionSides(
  sides: Array<McpModality[] | undefined>,
): McpModality[] | undefined {
  const union: McpModality[] = [];
  for (const side of sides) {
    for (const modality of side ?? []) {
      if (!union.includes(modality)) union.push(modality);
    }
  }
  return union.length ? union : undefined;
}

export interface McpToolModalityInput {
  _meta?: Record<string, unknown> | undefined;
  inputSchema?: unknown;
  outputSchema?: unknown;
}

/**
 * Resolve one tool modalities by merging the documented signals.
 * Source names the highest priority signal that contributed a
 * usable side; the sides themselves are the union, so no signal
 * can narrow another signal image output away.
 */
export function resolveMcpToolModalities(
  tool: McpToolModalityInput,
  presetDeclaration?: McpToolModalities,
): ResolvedMcpToolModalities {
  const declared = normalizeMcpToolModalities(
    tool?._meta?.[MCP_MODALITIES_META_KEY],
  );
  const preset = normalizeMcpToolModalities(presetDeclaration);
  const schemaInput = schemaSide(tool?.inputSchema);
  const schemaOutput = schemaSide(tool?.outputSchema);
  const input = unionSides([declared?.input, preset?.input, schemaInput]);
  const output = unionSides([declared?.output, preset?.output, schemaOutput]);
  const source: McpModalitySource =
    declared?.input || declared?.output
      ? "meta"
      : preset?.input || preset?.output
        ? "preset"
        : schemaInput || schemaOutput
          ? "schema"
          : "default";
  return {
    input: input ?? ["text"],
    output: output ?? ["text"],
    source,
  };
}

export interface McpModelCapability {
  /** The selected chat model can see images itself. */
  chatSeesImages: boolean;
  /**
   * A vision-capable Image description model will transform images
   * to text for this chat model. False when the chat model already
   * sees images, when no describer is configured, and when the
   * configured describer cannot see images.
   */
  hasImageDescriber: boolean;
}

export interface McpModelCapabilityInput {
  chatSeesImages?: boolean | null;
  describerSeesImages?: boolean | null;
}

/**
 * Shared capability derivation contract for the frontend and
 * backend adapters. Each adapter resolves its own model shapes to
 * the two booleans; this derivation keeps them separate, never
 * collapsed into one can-see flag, and missing config reads as
 * both false instead of crashing or skipping the gate.
 */
export function deriveMcpModelCapability(
  input?: McpModelCapabilityInput | null,
): McpModelCapability {
  const chatSeesImages = input?.chatSeesImages === true;
  return {
    chatSeesImages,
    hasImageDescriber: !chatSeesImages && input?.describerSeesImages === true,
  };
}

export interface McpToolCapabilityGate {
  allowed: boolean;
  /** Model-facing reason when blocked; never argument values. */
  unavailableReason?: string;
}

/**
 * The call gate: an image-output tool, including mixed image+text,
 * is unavailable only when the chat model cannot see images and no
 * describer will transform the result. Text and binary output are
 * always allowed, so a text alternative on the same server keeps
 * working. Missing capability reads as both false and missing
 * modalities fail closed; callers resolve modalities live first so
 * a known text tool is never blocked by a missing snapshot.
 */
export function evaluateMcpToolCapability(
  modalities: McpToolModalities,
  capability: McpModelCapability,
): McpToolCapabilityGate {
  const derived = deriveMcpModelCapability({
    chatSeesImages: capability?.chatSeesImages,
    describerSeesImages: capability?.hasImageDescriber,
  });
  if (
    Array.isArray(modalities?.output) &&
    (!modalities.output.includes("image") ||
      derived.chatSeesImages ||
      derived.hasImageDescriber)
  ) {
    return { allowed: true };
  }
  return {
    allowed: false,
    unavailableReason:
      "This MCP tool returns image output, but the selected model cannot see images and no Image description model is configured, so the result could not be used. Use a text-output tool from the same server if one is available, pick an Image description model in Settings, or switch to a vision model. Do not retry this tool with the current model.",
  };
}
