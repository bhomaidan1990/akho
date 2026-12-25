import { createHash } from "node:crypto";
import { isPair, isScalar, parseDocument, visit } from "yaml";
import { SecretStore, secretRef } from "./secretStore.ts";

const SECRET_KEY =
  /(api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|authorization|cookie)$/i;
const SECRET_IN_LINE =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|authorization|cookie)["']?\s*[:=]\s*(\S.*?)\s*$/i;
const HIDDEN_KEY = /"<hidden key \d+, leave unchanged to keep it>"/g;

export interface HiddenConfig {
  text: string;
  hidden: Map<string, string>;
}

interface SecretField {
  start: number;
  end: number;
  value: string;
  key: string;
  owner: string;
}

function isPlaintext(value: string): boolean {
  return value.trim() !== "" && !value.includes("${");
}

function secretFields(text: string): SecretField[] {
  const fields: SecretField[] = [];
  visit(parseDocument(text), {
    Pair(_index, pair, path) {
      const { key, value } = pair;
      if (
        !isScalar(key) ||
        !SECRET_KEY.test(String(key.value)) ||
        !isScalar(value) ||
        !value.range ||
        !["string", "number"].includes(typeof value.value) ||
        !isPlaintext(String(value.value))
      ) {
        return;
      }
      const [start, end] = value.range;
      const owner = path.flatMap((node) => {
        if (isPair(node)) return [String(node.key)];
        const { items } = node as { items?: unknown[] };
        return (items ?? [])
          .filter(
            (item) =>
              isPair(item) &&
              /^(name|title|provider|model|apiBase|url)$/.test(
                String(item.key),
              ),
          )
          .map((item) => String((item as { value: unknown }).value));
      });
      fields.push({
        start,
        end: end - (/\n+$/.exec(text.slice(start, end))?.[0].length ?? 0),
        value: String(value.value),
        key: String(key.value),
        owner: owner.join("\n"),
      });
    },
  });
  return fields;
}

function secretsOutsideYaml(text: string): { start: number; end: number }[] {
  const readable = parseDocument(text).errors.length === 0;
  let offset = 0;
  return text.split("\n").flatMap((line) => {
    const lineStart = offset;
    offset += line.length + 1;
    const scanned = readable ? (/(?:^|\s)#.*/.exec(line)?.[0] ?? "") : line;
    const value = SECRET_IN_LINE.exec(scanned)?.[1];
    if (!value || !isPlaintext(value)) return [];
    const start = lineStart + line.lastIndexOf(value);
    return [{ start, end: start + value.length }];
  });
}

function replaceRanges(
  text: string,
  ranges: { start: number; end: number; replacement: string }[],
): string {
  let result = "";
  let position = 0;
  for (const { start, end, replacement } of ranges) {
    result += text.slice(position, start) + replacement;
    position = end;
  }
  return result + text.slice(position);
}

export function hideConfigSecrets(text: string): HiddenConfig {
  const hidden = new Map<string, string>();
  const ranges: { start: number; end: number; replacement: string }[] = [];
  const found = [...secretFields(text), ...secretsOutsideYaml(text)].sort(
    (a, b) => a.start - b.start,
  );
  for (const { start, end } of found) {
    if (start < (ranges.at(-1)?.end ?? 0)) continue;
    const replacement = `"<hidden key ${ranges.length + 1}, leave unchanged to keep it>"`;
    hidden.set(replacement, text.slice(start, end));
    ranges.push({ start, end, replacement });
  }
  return { text: replaceRanges(text, ranges), hidden };
}

function secretName(field: SecretField): string {
  const slug = field.key
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_");
  const hash = createHash("sha256")
    .update(`${field.owner}\n${field.key}`)
    .digest("hex")
    .slice(0, 12)
    .toUpperCase();
  return `CONFIG_${slug.slice(0, 40)}_${hash}`;
}

export async function saveConfigText(options: {
  text: string;
  hidden: Map<string, string>;
  current: string;
  store: SecretStore;
  write: (text: string) => void;
}): Promise<{ text: string; moved: number }> {
  const { store } = options;
  let unknownKey = false;
  const restored = options.text.replace(HIDDEN_KEY, (placeholder) => {
    const original = options.hidden.get(placeholder);
    if (original === undefined) unknownKey = true;
    return original ?? placeholder;
  });
  if (unknownKey) {
    throw new Error(
      "A hidden key in this text is no longer known. Close and reopen Edit as YAML, then try again.",
    );
  }
  const alreadyThere = new Set(
    secretFields(options.current).map((field) => field.value),
  );
  const typed = secretFields(restored).filter(
    (field) => !alreadyThere.has(field.value),
  );
  if (typed.length > 0 && !store.canPersist) {
    throw new Error(
      `Not saved: ${typed[0].key} is a key in plain text, and no system keychain is available to store it. Set it as an environment variable and write \${{ secrets.NAME }} instead.`,
    );
  }
  const undo: (() => void)[] = [];
  const names = new Map<string, string>();
  try {
    const ranges = [];
    for (const field of typed) {
      let name = secretName(field);
      for (
        let copy = 2;
        names.has(name) && names.get(name) !== field.value;
        copy++
      ) {
        name = `${secretName(field)}_${copy}`;
      }
      if (!names.has(name)) {
        undo.push(store.undoPoint(name));
        await store.set(name, field.value, { requirePersistence: true });
        names.set(name, field.value);
      }
      ranges.push({ ...field, replacement: secretRef(name) });
    }
    const text = replaceRanges(restored, ranges);
    options.write(text);
    return { text, moved: names.size };
  } catch (error) {
    for (const restore of undo.reverse()) restore();
    throw error;
  }
}
