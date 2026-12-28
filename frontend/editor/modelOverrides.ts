/**
 * Per-model context/output override form values for the provider
 * edit form. One row per listed model; blank means no override and
 * the engine defaults apply. Values are bounded again in the main
 * process on save, this only keeps the form honest.
 */

export interface ModelOverride {
  contextLength?: number;
  maxTokens?: number;
}

export interface OverrideRowValues {
  contextLength: string;
  maxTokens: string;
}

function bounded(value: string, max?: number): number | undefined {
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) &&
    parsed >= 256 &&
    (max === undefined || parsed <= max)
    ? parsed
    : undefined;
}

export function overrideRowValues(
  models: string[],
  overrides: Record<string, ModelOverride> | undefined,
): Record<string, OverrideRowValues> {
  const out: Record<string, OverrideRowValues> = {};
  for (const model of models) {
    const override = overrides?.[model];
    out[model] = {
      contextLength: override?.contextLength
        ? String(override.contextLength)
        : "",
      maxTokens: override?.maxTokens ? String(override.maxTokens) : "",
    };
  }
  return out;
}

export function collectModelOverrides(
  rows: Record<string, OverrideRowValues>,
): Record<string, ModelOverride> | undefined {
  const out: Record<string, ModelOverride> = {};
  for (const [model, row] of Object.entries(rows)) {
    const contextLength = bounded(row.contextLength);
    const maxTokens = bounded(row.maxTokens, 262144);
    if (contextLength || maxTokens) {
      out[model] = {
        ...(contextLength ? { contextLength } : {}),
        ...(maxTokens ? { maxTokens } : {}),
      };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Models that get an override row. Explicitly listed models plus any
 * model that already has a stored override, so editing a provider
 * never silently drops limits for a model missing from the list.
 * With neither (AUTODETECT providers), one AUTODETECT row carries
 * limits for the discovered models.
 */
export function modelsForOverrideRows(
  models: string[],
  overrides: Record<string, ModelOverride> | undefined,
): string[] {
  const rows = [...models];
  for (const model of Object.keys(overrides ?? {})) {
    if (!rows.includes(model)) rows.push(model);
  }
  return rows.length ? rows : ["AUTODETECT"];
}

/**
 * Row values for a render. Stored overrides (editing a provider)
 * win outright and never mix with the previous form state; without
 * them (model input changed mid-edit) the values already typed in
 * this form session are preserved per model.
 */
export function mergeOverrideRowValues(
  models: string[],
  overrides: Record<string, ModelOverride> | undefined,
  preserved: Record<string, OverrideRowValues>,
): Record<string, OverrideRowValues> {
  const values = overrideRowValues(models, overrides);
  if (!overrides) {
    for (const model of models) {
      if (preserved[model]) values[model] = preserved[model];
    }
  }
  return values;
}
