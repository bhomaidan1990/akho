export interface JsonCrushOptions {
  targetChars: number;
  maxItems: number;
  minTableRows: number;
  opaqueStringChars: number;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const ERROR_KEYWORDS =
  /\b(error|errors|exception|failed|failure|critical|fatal|crash|panic|abort(ed)?|timeout|timed out|denied|rejected)\b/;

function isObject(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalar(value: Json): boolean {
  return value === null || typeof value !== "object";
}

function tryParseJson(text: string): Json | undefined {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return undefined;
  const hasUnsafeInteger = /[:[,]\s*-?\d{16,}/.test(trimmed);
  if (hasUnsafeInteger) return undefined;
  try {
    return JSON.parse(trimmed) as Json;
  } catch {
    return undefined;
  }
}

function isBase64Blob(value: string, minChars: number): boolean {
  if (value.length < minChars || /\s/.test(value)) return false;
  const body = value.replace(/^data:[\w/+.-]+;base64,/, "");
  const alphabet = body.match(/[A-Za-z0-9+/=_-]/g)?.length ?? 0;
  return (
    alphabet / body.length >= 0.95 && /[A-Z]/.test(body) && /[0-9]/.test(body)
  );
}

function compactString(
  value: string,
  lossy: boolean,
  crush: (value: Json, lossy: boolean) => Json,
  options: JsonCrushOptions,
): Json {
  const nested = tryParseJson(value);
  if (nested !== undefined && typeof nested === "object")
    return JSON.stringify(crush(nested, lossy));
  if (lossy && isBase64Blob(value, options.opaqueStringChars))
    return `<base64 data, ${(value.length / 1024).toFixed(1)} KB omitted>`;
  return value;
}

function asTable(items: Json[], minRows: number): JsonObject | undefined {
  if (items.length < minRows || !items.every(isObject)) return undefined;
  const objects = items as JsonObject[];
  const columns = Object.keys(objects[0]);
  if (!columns.length) return undefined;
  const signature = columns.join("\u0000");
  if (!objects.every((item) => Object.keys(item).join("\u0000") === signature))
    return undefined;
  if (
    !objects.every((item) => columns.every((column) => isScalar(item[column])))
  )
    return undefined;
  const table = {
    _table: columns,
    _rows: objects.map((item) => columns.map((column) => item[column])),
  };
  const rebuilt = table._rows.map((row) =>
    Object.fromEntries(columns.map((column, i) => [column, row[i]])),
  );
  return JSON.stringify(rebuilt) === JSON.stringify(objects)
    ? table
    : undefined;
}

function contentKey(value: Json): string {
  return JSON.stringify(value);
}

function errorIndexes(items: Json[]): number[] {
  return items
    .map((item, index) =>
      ERROR_KEYWORDS.test(contentKey(item).toLowerCase()) ? index : -1,
    )
    .filter((index) => index >= 0);
}

function structuralOutlierIndexes(objects: JsonObject[]): number[] {
  const keep = new Set<number>();
  const counts = new Map<string, number>();
  objects.forEach((item) =>
    Object.keys(item).forEach((key) =>
      counts.set(key, (counts.get(key) ?? 0) + 1),
    ),
  );
  for (const [key, count] of counts) {
    const share = count / objects.length;
    if (share < 0.2) {
      objects.forEach((item, index) => key in item && keep.add(index));
      continue;
    }
    if (share < 0.8) continue;
    const values = new Map<string, number[]>();
    objects.forEach((item, index) => {
      if (!(key in item) || !isScalar(item[key])) return;
      const value = String(item[key]);
      values.set(value, [...(values.get(value) ?? []), index]);
    });
    if (values.size < 2 || values.size > 50) continue;
    const ranked = [...values.values()].sort((a, b) => b.length - a.length);
    const top = ranked.slice(0, 5);
    const covered = top.reduce((sum, indexes) => sum + indexes.length, 0);
    if (covered / objects.length < 0.8) continue;
    ranked
      .slice(5)
      .forEach((indexes) => indexes.forEach((index) => keep.add(index)));
  }
  return [...keep];
}

function numericAnomalyIndexes(objects: JsonObject[]): number[] {
  const keep = new Set<number>();
  const keys = new Set(objects.flatMap((item) => Object.keys(item)));
  for (const key of keys) {
    const values = objects.map((item) => item[key]);
    const numeric = values.filter(
      (value): value is number => typeof value === "number",
    );
    if (numeric.length < 3 || numeric.length / objects.length < 0.8) continue;
    const mean =
      numeric.reduce((sum, value) => sum + value, 0) / numeric.length;
    const variance =
      numeric.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
      (numeric.length - 1);
    const stdev = Math.sqrt(variance);
    if (stdev === 0) continue;
    values.forEach((value, index) => {
      if (typeof value === "number" && Math.abs(value - mean) > 2 * stdev)
        keep.add(index);
    });
  }
  return [...keep];
}

function strideFill(
  selected: Set<number>,
  candidates: number[],
  limit: number,
): void {
  const remaining = candidates.filter((index) => !selected.has(index));
  const slots = limit - selected.size;
  if (slots <= 0 || !remaining.length) return;
  const step = remaining.length / slots;
  for (let i = 0; i < slots && i * step < remaining.length; i++) {
    selected.add(remaining[Math.floor(i * step)]);
  }
}

function selectIndexes(items: Json[], maxItems: number): number[] {
  const unique: number[] = [];
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const key = contentKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(index);
    }
  });
  const objects = items.every(isObject) ? (items as JsonObject[]) : undefined;
  const critical = new Set([
    ...errorIndexes(items),
    ...(objects ? structuralOutlierIndexes(objects) : []),
    ...(objects ? numericAnomalyIndexes(objects) : []),
  ]);
  const selected = new Set<number>();
  [...unique.slice(0, 3), ...unique.slice(-2)].forEach((index) =>
    selected.add(index),
  );
  const criticalUnique = unique.filter((index) => critical.has(index));
  if (criticalUnique.length <= maxItems * 3)
    criticalUnique.forEach((index) => selected.add(index));
  else strideFill(selected, criticalUnique, selected.size + maxItems * 3);
  strideFill(selected, unique, maxItems);
  return [...selected].sort((a, b) => a - b);
}

function crushArray(
  items: Json[],
  lossy: boolean,
  crush: (value: Json, lossy: boolean) => Json,
  options: JsonCrushOptions,
): Json {
  const children = items.map((item) => crush(item, lossy));
  if (!lossy || children.length <= options.maxItems) {
    return asTable(children, options.minTableRows) ?? children;
  }
  const kept = selectIndexes(children, options.maxItems);
  const omitted = children.length - kept.length;
  const keptItems = kept.map((index) => children[index]);
  const table = asTable(keptItems, options.minTableRows);
  if (table) {
    return {
      _table: ["#", ...(table._table as string[])],
      _rows: (table._rows as Json[][]).map((row, i) => [kept[i], ...row]),
      _omitted: `${omitted} of ${children.length} rows omitted; kept first, last, errors, outliers and a spread sample`,
    };
  }
  const out: Json[] = [];
  kept.forEach((index, i) => {
    if (i > 0 && index !== kept[i - 1] + 1)
      out.push(`[... ${index - kept[i - 1] - 1} items omitted]`);
    out.push(children[index]);
  });
  const tail = children.length - 1 - kept[kept.length - 1];
  if (tail > 0) out.push(`[... ${tail} items omitted]`);
  return out;
}

function crushValue(
  value: Json,
  lossy: boolean,
  options: JsonCrushOptions,
  depth = 0,
): Json {
  if (depth > 50) return value;
  const crush = (child: Json, childLossy: boolean) =>
    crushValue(child, childLossy, options, depth + 1);
  if (typeof value === "string")
    return compactString(value, lossy, crush, options);
  if (Array.isArray(value)) return crushArray(value, lossy, crush, options);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, crush(child, lossy)]),
    );
  }
  return value;
}

export function crushJson(
  text: string,
  options: JsonCrushOptions,
): string | undefined {
  const parsed = tryParseJson(text);
  if (parsed === undefined) return undefined;
  const lossless = JSON.stringify(crushValue(parsed, false, options));
  if (lossless.length <= options.targetChars) return lossless;
  return JSON.stringify(crushValue(parsed, true, options));
}
