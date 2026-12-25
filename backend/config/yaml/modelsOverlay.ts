import fs from "fs";

import * as YAML from "yaml";

/**
 * Desktop SSH models overlay.
 *
 * When config.yaml is hand-maintained, the desktop app must not
 * rewrite it, yet SSH servers saved in app settings still need to
 * reach the engine. Main publishes connected SSH routes to an
 * app-owned overlay file and points the engine at it with
 * CONTINUE_DESKTOP_MODELS_OVERLAY; the models below are merged into
 * the loaded config in memory only.
 *
 * The overlay is deliberately narrow: Ollama models on a loopback
 * endpoint only. Anything else is ignored, so the file can never
 * become a side channel for arbitrary config, providers, or keys.
 */
export interface OverlayModel {
  name: string;
  provider: "ollama";
  model: string;
  apiBase: string;
  origin: "ssh";
  originName?: string;
  /** Per-model context cap override (bounded, see parseModelsOverlay). */
  contextLength?: number;
  /** Per-model output budget override; maxTokens only. */
  defaultCompletionOptions?: { maxTokens: number };
  /** Discovered-model limits on an AUTODETECT entry, bounded per entry. */
  modelOverrides?: Record<
    string,
    { contextLength?: number; maxTokens?: number }
  >;
}

/** Bounded integer override: anything else is stripped, never trusted. */
function boundedInt(value: unknown, max: number): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 256 &&
    value <= max
    ? value
    : undefined;
}

function isLoopbackApiBase(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function parseModelsOverlay(text: string): OverlayModel[] {
  let parsed: unknown;
  try {
    parsed = YAML.parse(text);
  } catch {
    return [];
  }
  const models = (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  const out: OverlayModel[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    const {
      name,
      provider,
      model,
      apiBase,
      origin,
      originName,
      contextLength,
      defaultCompletionOptions,
      modelOverrides,
    } = entry as Record<string, unknown>;
    if (
      provider !== "ollama" ||
      typeof name !== "string" ||
      !name.trim() ||
      typeof model !== "string" ||
      !model.trim() ||
      !isLoopbackApiBase(apiBase)
    ) {
      continue;
    }
    // Origin is display metadata only. Accept the one known value and
    // a bounded plain-text connection name; strip everything else.
    // The only numeric overrides that survive are a bounded context
    // cap and output budget, so an SSH model can carry per-model
    // limits (e.g. Mistral contextLength 131072, maxTokens 32768)
    // without the overlay becoming a general config side channel.
    const contextCap = boundedInt(contextLength, 1048576);
    const maxTokens = boundedInt(
      (defaultCompletionOptions as Record<string, unknown> | null)?.maxTokens,
      262144,
    );
    const discovered: OverlayModel["modelOverrides"] = {};
    if (
      model === "AUTODETECT" &&
      modelOverrides &&
      typeof modelOverrides === "object"
    ) {
      for (const [discoveredModel, raw] of Object.entries(
        modelOverrides as Record<string, unknown>,
      ).slice(0, 64)) {
        if (!discoveredModel.trim() || discoveredModel === "AUTODETECT")
          continue;
        const override = (raw ?? {}) as Record<string, unknown>;
        const ctx = boundedInt(override.contextLength, 1048576);
        const out = boundedInt(override.maxTokens, 262144);
        if (ctx || out) {
          discovered[discoveredModel] = {
            ...(ctx ? { contextLength: ctx } : {}),
            ...(out ? { maxTokens: out } : {}),
          };
        }
      }
    }
    out.push({
      name,
      provider,
      model,
      apiBase,
      origin: "ssh",
      ...(origin === "ssh" &&
      typeof originName === "string" &&
      originName.trim()
        ? { originName: originName.trim().slice(0, 120) }
        : {}),
      ...(contextCap ? { contextLength: contextCap } : {}),
      ...(maxTokens ? { defaultCompletionOptions: { maxTokens } } : {}),
      ...(Object.keys(discovered).length ? { modelOverrides: discovered } : {}),
    });
  }
  return out;
}

export function readModelsOverlay(
  path = process.env.CONTINUE_DESKTOP_MODELS_OVERLAY,
): OverlayModel[] {
  if (!path) return [];
  try {
    return parseModelsOverlay(fs.readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/**
 * Append overlay models that are not already present (same name,
 * model, and endpoint), so a hand-maintained entry for the same
 * tunnel is never duplicated.
 */
export function mergeModelsOverlay<T extends { name?: string } | null>(
  models: T[] | undefined,
  overlay: OverlayModel[],
): (T | OverlayModel)[] {
  const existing = models ?? [];
  const seen = new Set(
    existing.map((m) => {
      const e = (m ?? {}) as Record<string, unknown>;
      return `${e.name}\n${e.model}\n${e.apiBase}`;
    }),
  );
  return [
    ...existing,
    ...overlay.filter((m) => !seen.has(`${m.name}\n${m.model}\n${m.apiBase}`)),
  ];
}
