import type { ExperimentalConfig } from "..";

export interface ToolOutputCompressionSettings {
  enabled: boolean;
  minChars: number;
  targetChars: number;
  minSavingsPercent: number;
  contextLines: number;
  maxLineChars: number;
  storeMaxChars: number;
  code: { enabled: boolean; minBodyLines: number };
  json: { maxItems: number; minTableRows: number; opaqueStringChars: number };
  kompress: {
    enabled: boolean;
    modelDir: string | undefined;
    threshold: number;
    chunkTokens: number;
    minWords: number;
  };
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}

function boundedNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
    ? value
    : fallback;
}

export function resolveToolOutputCompressionSettings(
  experimental: ExperimentalConfig | undefined,
): ToolOutputCompressionSettings {
  const raw = experimental?.toolOutputCompression;
  return {
    // On by default: result budgeting protects a 32768-token context.
    // Only an explicit enabled: false opts out.
    enabled: raw?.enabled !== false,
    minChars: positiveInteger(raw?.minChars, 2000),
    targetChars: positiveInteger(raw?.targetChars, 6000),
    minSavingsPercent: boundedNumber(raw?.minSavingsPercent, 1, 99, 10),
    contextLines: boundedNumber(raw?.contextLines, 0, 20, 2),
    maxLineChars: positiveInteger(raw?.maxLineChars, 400),
    storeMaxChars: positiveInteger(raw?.storeMaxChars, 20_000_000),
    code: {
      enabled: raw?.code?.enabled !== false,
      minBodyLines: positiveInteger(raw?.code?.minBodyLines, 6),
    },
    json: {
      maxItems: positiveInteger(raw?.json?.maxItems, 15),
      minTableRows: positiveInteger(raw?.json?.minTableRows, 2),
      opaqueStringChars: positiveInteger(raw?.json?.opaqueStringChars, 256),
    },
    kompress: {
      enabled: raw?.kompress?.enabled === true,
      modelDir: raw?.kompress?.modelDir || undefined,
      threshold: boundedNumber(raw?.kompress?.threshold, 0.05, 0.95, 0.5),
      chunkTokens: positiveInteger(raw?.kompress?.chunkTokens, 512),
      minWords: positiveInteger(raw?.kompress?.minWords, 60),
    },
  };
}
