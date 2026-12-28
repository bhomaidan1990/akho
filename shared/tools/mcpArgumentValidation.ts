/**
 * Shared MCP tool argument validation (issue 438).
 *
 * One validator for frontend policy evaluation (before the approval
 * card) and backend callTool (defense in depth if the frontend is
 * bypassed), so the two paths can never drift. Portable: no Node or
 * DOM APIs. Error text names schema fields, patterns and required
 * descriptions only; rejected argument values are never echoed, and
 * unknown field names that look like secrets are redacted.
 *
 * Validation is tri-state. A definite mismatch is "invalid" and is
 * blocked before approval and again in the backend. A schema feature
 * that cannot be decided locally within bounded work (an unsafe
 * pattern, an external $ref, an unknown format, the depth or work
 * cap) is "indeterminate": it never counts as a definite match, so
 * variant counting stays honest, and the frontend must ask the user
 * instead of letting Always Allow auto-execute. The MCP server
 * remains authoritative for indeterminate calls the user approves.
 */
import { redactSecrets } from "../util/errorReport";

export interface McpSchemaFieldContext {
  /** Field name or dotted path only, never a rejected value. */
  name: string;
  required: boolean;
  type?: string;
  pattern?: string;
  /** Short schema description, capped again when guidance is built. */
  description?: string;
  enumValues?: readonly string[];
}

export interface McpFailingFieldContext {
  name: string;
  kind: "missing" | "invalid" | "unknown";
}

/**
 * Schema context for specific guidance (issue 439): the failing tool
 * fields, which of them failed, and the configured tool names on the
 * server. Field names and schema text only, never argument values.
 */
export interface McpFailureSchemaContext {
  fields?: readonly McpSchemaFieldContext[];
  failingFields?: readonly McpFailingFieldContext[];
  availableTools?: readonly string[];
}

export type McpValidationStatus = "valid" | "invalid" | "indeterminate";

export interface McpArgumentAssessment {
  status: McpValidationStatus;
  /** Present only for a definite mismatch. */
  error?: string;
  /** Failing field paths only, never rejected values (issue #436). */
  fieldNames: string[];
  failures: McpFailingFieldContext[];
  /** Why local validation could not decide, bounded and value-free. */
  indeterminateReasons: string[];
}

const MAX_SCHEMA_PROPERTIES = 24;
const MAX_PATTERN_CHARS = 120;
const MAX_REQUIRED_DESCRIPTION_CHARS = 160;
const MAX_FIELD_NAME_CHARS = 80;
const MAX_ERRORS = 12;
const MAX_REASONS = 8;
const MAX_VALIDATION_DEPTH = 8;
const MAX_VARIANT_DEPTH = 8;
const MAX_VARIANT_BRANCHES = 64;
const MAX_WORK = 4096;
const MAX_SCAN = 256;

type JsonSchema = Record<string, any>;

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Own entries, stopping after cap entries so huge objects stay bounded. */
function boundedEntries(
  value: Record<string, any>,
  cap: number,
): [string, any][] {
  const entries: [string, any][] = [];
  for (const key in value) {
    if (!hasOwn(value, key)) continue;
    if (entries.length >= cap) break;
    entries.push([key, value[key]]);
  }
  return entries;
}

function truncate(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)}...` : text;
}

function displayFieldName(name: string): string {
  return truncate(name, MAX_FIELD_NAME_CHARS);
}

const SECRET_ASSIGNMENT =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|authorization|cookie)\s*[:=]/i;
const LONG_OPAQUE = /^[A-Za-z0-9+/=_-]{32,}$/;

/**
 * Unknown field names are model-supplied and can themselves be a
 * copied secret. Redact secret-looking names before they reach an
 * error message, guidance, the UI, or the failure ledger. Ordinary
 * typo names, including spaces and non-ASCII, stay visible so the
 * model can omit the exact field.
 */
export function redactUnknownFieldName(name: string): string {
  if (
    SECRET_ASSIGNMENT.test(name) ||
    LONG_OPAQUE.test(name) ||
    redactSecrets(name) !== name
  ) {
    return "[redacted unknown field]";
  }
  return displayFieldName(name);
}

function compactType(schema: any, depth = 0): string {
  if (schema === true) return "any";
  if (schema === false) return "never";
  if (!isRecord(schema) || depth > 4) return "any";
  if (hasOwn(schema, "const")) {
    return truncate(JSON.stringify(schema.const) ?? "any", 60);
  }
  if (Array.isArray(schema.enum)) {
    // Keep enough values that the model can pick a valid one; dropping
    // the tail of a short enum (for example 5 shading values) leaves
    // the corrected shape unable to teach the allowed set.
    const values = schema.enum
      .slice(0, 12)
      .map((v: any) => truncate(JSON.stringify(v) ?? "?", 40));
    const suffix = schema.enum.length > values.length ? "|..." : "";
    return truncate(`${values.join("|")}${suffix}`, 320);
  }
  const variants = schema.anyOf ?? schema.oneOf ?? schema.allOf;
  if (Array.isArray(variants)) {
    return truncate(
      variants
        .slice(0, 3)
        .map((variant: any) => compactType(variant, depth + 1))
        .join("|"),
      160,
    );
  }
  if (typeof schema.$ref === "string") {
    const tail = schema.$ref.split("/").pop() ?? "";
    return tail ? truncate(tail, 40) : "any";
  }
  const type = Array.isArray(schema.type)
    ? schema.type
        .slice(0, 4)
        .map((t: any) => truncate(String(t), 20))
        .join("|")
    : schema.type;
  if (type === "array") {
    const item = Array.isArray(schema.prefixItems)
      ? schema.prefixItems[0]
      : schema.items;
    return `${compactType(item, depth + 1)}[]`;
  }
  if (type === "object") return "object";
  if (typeof type !== "string") return "any";
  if (typeof schema.pattern === "string" && schema.pattern) {
    return `${truncate(type, 20)} matching /${schema.pattern.slice(0, MAX_PATTERN_CHARS)}/`;
  }
  return truncate(type, 40);
}

function shortDescription(schema: any): string | undefined {
  if (!isRecord(schema) || typeof schema.description !== "string") {
    return undefined;
  }
  // Truncate before normalizing so a huge description stays bounded.
  const text = schema.description.slice(0, 512).replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return truncate(text, MAX_REQUIRED_DESCRIPTION_CHARS);
}

function variantBranchEntries(schema: any): { keyword: string; branch: any }[] {
  if (!isRecord(schema)) return [];
  const entries: { keyword: string; branch: any }[] = [];
  for (const keyword of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(schema[keyword])) {
      for (const branch of schema[keyword].slice(0, MAX_VARIANT_BRANCHES)) {
        entries.push({ keyword, branch });
      }
    }
  }
  return entries;
}

/**
 * Visit a schema node and its anyOf/oneOf/allOf branches at the same
 * logical level, bounded by depth and branch count so an untrusted
 * schema cannot make summary or guidance building unbounded.
 */
function forEachVariantBranch(
  root: any,
  visit: (node: JsonSchema) => void,
): void {
  let seen = 0;
  const walk = (node: any, depth: number): void => {
    if (!isRecord(node) || depth > MAX_VARIANT_DEPTH) return;
    if (seen >= MAX_VARIANT_BRANCHES) return;
    seen++;
    visit(node);
    for (const { branch } of variantBranchEntries(node)) {
      walk(branch, depth + 1);
    }
  };
  walk(root, 0);
}

/**
 * Required fields named by anyOf/oneOf variant branches, including
 * variants nested under allOf. Plain allOf requirements are excluded:
 * those already produce their own missing-required errors.
 */
function variantRequiredFields(root: JsonSchema): string[] {
  const fields: string[] = [];
  let seen = 0;
  const walk = (node: any, depth: number, inVariant: boolean): void => {
    if (!isRecord(node) || depth > MAX_VARIANT_DEPTH) return;
    if (seen >= MAX_VARIANT_BRANCHES || fields.length >= 12) return;
    seen++;
    if (inVariant && Array.isArray(node.required)) {
      for (const name of node.required.slice(0, MAX_SCAN)) {
        if (fields.length >= 12) break;
        if (typeof name === "string" && !fields.includes(name)) {
          fields.push(name);
        }
      }
    }
    for (const { keyword, branch } of variantBranchEntries(node)) {
      walk(branch, depth + 1, inVariant || keyword !== "allOf");
    }
  };
  walk(root, 0, false);
  return fields;
}

export function summarizeMcpInputSchema(schema: unknown) {
  const root = (isRecord(schema) ? schema : {}) as JsonSchema;
  const required: string[] = [];
  const properties = new Map<string, any>();
  forEachVariantBranch(root, (node) => {
    if (Array.isArray(node.required)) {
      for (const name of node.required.slice(0, MAX_SCAN)) {
        if (required.length >= MAX_SCHEMA_PROPERTIES) break;
        if (typeof name === "string" && !required.includes(name)) {
          required.push(name);
        }
      }
    }
    if (isRecord(node.properties)) {
      for (const [name, prop] of boundedEntries(
        node.properties,
        MAX_SCHEMA_PROPERTIES * 2,
      )) {
        const existing = properties.get(name);
        if (existing === undefined) {
          if (properties.size >= MAX_SCHEMA_PROPERTIES) continue;
          properties.set(name, prop);
        } else if (!shortDescription(existing) && shortDescription(prop)) {
          properties.set(name, prop);
        }
      }
    }
  });
  const requiredSet = new Set(required);
  return {
    required: required.slice(0, MAX_SCHEMA_PROPERTIES),
    properties: Object.fromEntries(
      [...properties.entries()]
        .slice(0, MAX_SCHEMA_PROPERTIES)
        .map(([name, prop]) => {
          const description = requiredSet.has(name)
            ? shortDescription(prop)
            : undefined;
          return [
            displayFieldName(name),
            description
              ? `${compactType(prop)}: ${description}`
              : compactType(prop),
          ];
        }),
    ),
  };
}

const MAX_PATTERN_EVAL_CHARS = 200;
const MAX_PATTERN_VALUE_CHARS = 512;
const MAX_ALTERNATION_GROUPS = 4;
const patternCache = new Map<string, RegExp | null>();

function compileSafePattern(pattern: string): RegExp | null {
  const cached = patternCache.get(pattern);
  if (cached !== undefined) return cached;
  let compiled: RegExp | null = null;
  if (pattern.length <= MAX_PATTERN_EVAL_CHARS && isSafePattern(pattern)) {
    try {
      compiled = new RegExp(pattern);
    } catch {
      compiled = null;
    }
  }
  if (patternCache.size >= 64) {
    const oldest = patternCache.keys().next().value;
    if (oldest !== undefined) patternCache.delete(oldest);
  }
  patternCache.set(pattern, compiled);
  return compiled;
}

/**
 * Bounded pattern check for untrusted MCP schemas. JavaScript regex
 * has no execution bound, so only patterns without the classic
 * catastrophic-backtracking shapes are evaluated: no backreferences,
 * no lookaround, no quantified group that transitively contains a
 * quantifier or alternation (nested groups propagate both flags to
 * their parent, so ^((a|aa))+$ is rejected), at most one quantified
 * atom in the entire pattern, and at most a few alternation groups
 * in total (so a long repetition of unquantified alternation groups
 * such as ^(a|aa) repeated 28 times is rejected instead of
 * backtracking exponentially). Quantifier bounds are capped too.
 * This deliberately skips many otherwise safe patterns. Returns
 * undefined when the pattern is not safe to evaluate locally; the
 * caller treats that as indeterminate, never as a definite match.
 */
function isSafePattern(pattern: string): boolean {
  if (/\\[1-9]|\(\?[<!=P]/.test(pattern)) return false;
  const groupStack: {
    quantifier: boolean;
    alternation: boolean;
    counted: boolean;
  }[] = [];
  let quantifiedAtoms = 0;
  let alternationGroups = 0;
  let previousWasQuantifier = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      previousWasQuantifier = false;
      continue;
    }
    if (ch === "[") {
      i++;
      if (pattern[i] === "^") i++;
      if (pattern[i] === "]") i++;
      while (i < pattern.length && pattern[i] !== "]") {
        if (pattern[i] === "\\") i++;
        i++;
      }
      if (i >= pattern.length) return false;
      previousWasQuantifier = false;
      continue;
    }
    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        // Only non-capturing groups are evaluated; lookaround, named
        // groups and inline flags stay indeterminate.
        if (pattern[i + 2] !== ":") return false;
        i += 2;
      }
      groupStack.push({
        quantifier: false,
        alternation: false,
        counted: false,
      });
      previousWasQuantifier = false;
      continue;
    }
    if (ch === "|") {
      const top = groupStack[groupStack.length - 1];
      if (top) {
        top.alternation = true;
        if (!top.counted) {
          top.counted = true;
          if (++alternationGroups > MAX_ALTERNATION_GROUPS) return false;
        }
      }
      previousWasQuantifier = false;
      continue;
    }
    const braceQuantifier =
      ch === "{" ? /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i)) : null;
    const isQuantifier =
      ch === "+" || ch === "*" || ch === "?" || braceQuantifier !== null;
    if (ch === ")") {
      const group = groupStack.pop();
      if (!group) return false;
      const next = pattern[i + 1];
      const groupQuantified =
        next === "+" ||
        next === "*" ||
        next === "?" ||
        (next === "{" && /^\{\d+(,\d*)?\}/.test(pattern.slice(i + 1)));
      if (groupQuantified && (group.quantifier || group.alternation)) {
        return false;
      }
      const parent = groupStack[groupStack.length - 1];
      if (parent) {
        parent.quantifier = parent.quantifier || group.quantifier;
        parent.alternation = parent.alternation || group.alternation;
      }
      previousWasQuantifier = false;
      continue;
    }
    if (isQuantifier) {
      if (braceQuantifier) {
        const lower = Number(braceQuantifier[1]);
        const upper =
          braceQuantifier[2] === undefined || braceQuantifier[2] === ""
            ? lower
            : Number(braceQuantifier[2]);
        if (lower > 512 || upper > 512) return false;
      }
      const isLazySuffix = ch === "?" && previousWasQuantifier;
      if (previousWasQuantifier && !isLazySuffix) return false;
      if (!isLazySuffix && ++quantifiedAtoms > 1) return false;
      const top = groupStack[groupStack.length - 1];
      if (top) top.quantifier = true;
      if (braceQuantifier) i += braceQuantifier[0].length - 1;
      previousWasQuantifier = true;
      continue;
    }
    previousWasQuantifier = false;
  }
  return groupStack.length === 0;
}

export function safePatternMatches(
  pattern: string,
  value: string,
): boolean | undefined {
  if (value.length > MAX_PATTERN_VALUE_CHARS) return undefined;
  const compiled = compileSafePattern(pattern);
  if (!compiled) return undefined;
  return compiled.test(value);
}

/** Deep equality for enum and const, bounded. Undefined means too large. */
function deepEqual(
  a: unknown,
  b: unknown,
  depth: number,
  budget: { nodes: number },
): boolean | undefined {
  if (budget.nodes-- <= 0 || depth > MAX_VALIDATION_DEPTH) return undefined;
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      const equal = deepEqual(a[i], b[i], depth + 1, budget);
      if (equal !== true) return equal;
    }
    return true;
  }
  if (typeof a === "object") {
    const aKeys = boundedEntries(a as Record<string, any>, MAX_SCAN);
    const bRecord = b as Record<string, unknown>;
    if (aKeys.length >= MAX_SCAN) return undefined;
    let bCount = 0;
    for (const key in bRecord) {
      if (hasOwn(bRecord, key) && ++bCount > MAX_SCAN) return undefined;
    }
    if (aKeys.length !== bCount) return false;
    for (const [key, value] of aKeys) {
      if (!hasOwn(bRecord, key)) return false;
      const equal = deepEqual(value, bRecord[key], depth + 1, budget);
      if (equal !== true) return equal;
    }
    return true;
  }
  return false;
}

function canonicalKey(
  value: unknown,
  depth: number,
  budget: { nodes: number },
): string | undefined {
  if (budget.nodes-- <= 0 || depth > MAX_VALIDATION_DEPTH) return undefined;
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const part = canonicalKey(item, depth + 1, budget);
      if (part === undefined) return undefined;
      parts.push(part);
    }
    return `[${parts.join(",")}]`;
  }
  const entries = boundedEntries(value as Record<string, any>, MAX_SCAN);
  if (entries.length >= MAX_SCAN) return undefined;
  const parts: string[] = [];
  for (const [key, item] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    const part = canonicalKey(item, depth + 1, budget);
    if (part === undefined) return undefined;
    parts.push(`${JSON.stringify(key)}:${part}`);
  }
  return `{${parts.join(",")}}`;
}

/** Code point count, stopping once limit is exceeded. */
function codePointLengthUpTo(value: string, limit: number): number {
  let count = 0;
  for (const _ch of value) {
    if (++count > limit) return count;
  }
  return count;
}

function isValidDateParts(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** True, false, or undefined for a format not decided locally. */
function checkFormat(format: string, value: string): boolean | undefined {
  if (value.length > MAX_PATTERN_VALUE_CHARS) return undefined;
  switch (format) {
    case "email":
      return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case "uri": {
      if (/\s/.test(value)) return false;
      try {
        const url = new URL(value);
        return /^[a-z][a-z0-9+.-]*:$/i.test(url.protocol);
      } catch {
        return false;
      }
    }
    case "uri-reference": {
      if (/[\s\u0000-\u001f]/.test(value)) return false;
      try {
        new URL(value, "https://example.invalid/");
        return true;
      } catch {
        return false;
      }
    }
    case "hostname":
      return (
        value.length <= 253 &&
        /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i.test(
          value,
        )
      );
    case "ipv4": {
      const parts = value.split(".");
      return (
        parts.length === 4 &&
        parts.every(
          (part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255,
        )
      );
    }
    case "ipv6": {
      if (!value.includes(":")) return false;
      try {
        new URL(`http://[${value}]/`);
        return true;
      } catch {
        return false;
      }
    }
    case "date": {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      return (
        match !== null &&
        isValidDateParts(Number(match[1]), Number(match[2]), Number(match[3]))
      );
    }
    case "time": {
      const match =
        /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[zZ]|[+-]\d{2}:\d{2})?$/.exec(
          value,
        );
      return (
        match !== null &&
        Number(match[1]) <= 23 &&
        Number(match[2]) <= 59 &&
        Number(match[3]) <= 60
      );
    }
    case "date-time": {
      const match =
        /^(\d{4})-(\d{2})-(\d{2})[tT ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[zZ]|[+-]\d{2}:\d{2})$/.exec(
          value,
        );
      return (
        match !== null &&
        isValidDateParts(
          Number(match[1]),
          Number(match[2]),
          Number(match[3]),
        ) &&
        Number(match[4]) <= 23 &&
        Number(match[5]) <= 59 &&
        Number(match[6]) <= 60
      );
    }
    case "duration":
      return /^P(?=\w*\d)(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.test(
        value,
      );
    case "uuid":
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        value,
      );
    case "regex":
      try {
        new RegExp(value);
        return true;
      } catch {
        return false;
      }
    case "json-pointer":
      return value === "" || /^(\/(?:[^~/]|~[01])*)+$/.test(value);
    case "relative-json-pointer":
      return /^(0|[1-9]\d*)(?:#|(?:\/(?:[^~/]|~[01])*)*)$/.test(value);
    case "uri-template":
      return (
        !/[\s\u0000-\u001f]/.test(value) &&
        !/[{}]/.test(value.replace(/\{[^{}]*\}/g, ""))
      );
    default:
      return undefined;
  }
}

interface ValidationIssue {
  message: string;
  name: string;
  kind: McpFailingFieldContext["kind"];
}

interface Outcome {
  status: McpValidationStatus;
  issues: ValidationIssue[];
  reasons: string[];
}

interface ValidationContext {
  root: unknown;
  budget: number;
}

const VALID: Outcome = { status: "valid", issues: [], reasons: [] };

function invalidOutcome(issue: ValidationIssue): Outcome {
  return { status: "invalid", issues: [issue], reasons: [] };
}

function indeterminateOutcome(reason: string): Outcome {
  return {
    status: "indeterminate",
    issues: [],
    reasons: [truncate(reason, 120)],
  };
}

function mergeOutcomes(outcomes: Outcome[]): Outcome {
  const issues: ValidationIssue[] = [];
  const reasons: string[] = [];
  let status: McpValidationStatus = "valid";
  for (const outcome of outcomes) {
    if (outcome.status === "invalid") status = "invalid";
    else if (outcome.status === "indeterminate" && status === "valid") {
      status = "indeterminate";
    }
    for (const issue of outcome.issues) {
      if (issues.length < MAX_ERRORS) issues.push(issue);
    }
    for (const reason of outcome.reasons) {
      if (reasons.length < MAX_REASONS && !reasons.includes(reason)) {
        reasons.push(reason);
      }
    }
    if (
      status === "invalid" &&
      issues.length >= MAX_ERRORS &&
      reasons.length >= MAX_REASONS
    ) {
      break;
    }
  }
  return { status, issues, reasons };
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "null":
      return value === null;
    default:
      return typeof value === type;
  }
}

const KNOWN_TYPES = new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);

function resolveLocalRef(root: unknown, ref: string): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let current: any = root;
  for (const rawSegment of ref.slice(2).split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment)
        .replace(/~1/g, "/")
        .replace(/~0/g, "~");
    } catch {
      return undefined;
    }
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) return undefined;
      current = current[Number(segment)];
    } else if (isRecord(current) && hasOwn(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

interface KnownProperties {
  names: Set<string>;
  patterns: string[];
  truncated: boolean;
}

/**
 * Property names a schema level knows about, including names declared
 * only inside allOf/anyOf/oneOf branches or a local $ref. Strict JSON
 * Schema additionalProperties ignores subschema properties, but MCP
 * schemas commonly compose an object that way and rejecting those
 * fields was a false rejection, so the union counts as known here.
 * Branch validation still enforces each branch's own rules.
 */
function collectKnownProperties(schema: any, root: unknown): KnownProperties {
  const known: KnownProperties = {
    names: new Set(),
    patterns: [],
    truncated: false,
  };
  let nodes = 0;
  const walk = (node: any, depth: number, refs: Set<string>): void => {
    if (!isRecord(node) || depth > MAX_VARIANT_DEPTH) {
      if (isRecord(node)) known.truncated = true;
      return;
    }
    if (++nodes > MAX_VARIANT_BRANCHES) {
      known.truncated = true;
      return;
    }
    if (isRecord(node.properties)) {
      for (const [name] of boundedEntries(node.properties, MAX_SCAN)) {
        if (known.names.size >= MAX_SCAN) {
          known.truncated = true;
          break;
        }
        known.names.add(name);
      }
    }
    if (isRecord(node.patternProperties)) {
      for (const [pattern] of boundedEntries(
        node.patternProperties,
        MAX_VARIANT_BRANCHES,
      )) {
        if (known.patterns.length >= MAX_VARIANT_BRANCHES) {
          known.truncated = true;
          break;
        }
        if (!known.patterns.includes(pattern)) known.patterns.push(pattern);
      }
    }
    if (typeof node.$ref === "string" && !refs.has(node.$ref)) {
      const target = resolveLocalRef(root, node.$ref);
      if (target !== undefined) {
        walk(target, depth + 1, new Set([...refs, node.$ref]));
      }
    }
    for (const { branch } of variantBranchEntries(node)) {
      walk(branch, depth + 1, refs);
    }
  };
  walk(schema, 0, new Set());
  return known;
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 1_000_000
  );
}

const UNSUPPORTED_KEYWORDS = [
  "unevaluatedProperties",
  "unevaluatedItems",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",
  "$dynamicRef",
  "$recursiveRef",
] as const;

function validateValue(
  schema: any,
  value: unknown,
  path: string,
  depth: number,
  ctx: ValidationContext,
  refStack: readonly string[],
): Outcome {
  const label = path || "arguments";
  const issueName = path || "arguments";
  if (ctx.budget-- <= 0) {
    return indeterminateOutcome("validation work budget exceeded");
  }
  if (depth > MAX_VALIDATION_DEPTH) {
    return indeterminateOutcome(
      `schema nesting deeper than ${MAX_VALIDATION_DEPTH} levels at ${label}`,
    );
  }
  if (schema === true) return VALID;
  if (schema === false) {
    return invalidOutcome({
      message: `${label} is not allowed by the tool schema`,
      name: issueName,
      kind: "invalid",
    });
  }
  if (!isRecord(schema)) {
    return indeterminateOutcome(`schema at ${label} is not an object`);
  }

  const outcomes: Outcome[] = [];
  for (const keyword of UNSUPPORTED_KEYWORDS) {
    if (hasOwn(schema, keyword)) {
      outcomes.push(
        indeterminateOutcome(
          `schema keyword ${keyword} at ${label} is not evaluated locally`,
        ),
      );
    }
  }

  if (hasOwn(schema, "$ref")) {
    if (typeof schema.$ref !== "string") {
      outcomes.push(indeterminateOutcome(`$ref at ${label} is not a string`));
    } else if (refStack.includes(schema.$ref)) {
      outcomes.push(
        indeterminateOutcome(`recursive $ref at ${label} is not evaluated`),
      );
    } else {
      const target = resolveLocalRef(ctx.root, schema.$ref);
      if (target === undefined) {
        outcomes.push(
          indeterminateOutcome(`$ref at ${label} cannot be resolved locally`),
        );
      } else {
        outcomes.push(
          validateValue(target, value, path, depth, ctx, [
            ...refStack,
            schema.$ref,
          ]),
        );
      }
    }
    const sibling: JsonSchema = {};
    for (const [key, entry] of boundedEntries(schema, MAX_SCAN)) {
      if (
        key === "$ref" ||
        key === "$defs" ||
        key === "definitions" ||
        key === "$schema" ||
        key === "$id" ||
        key === "$anchor" ||
        key === "title" ||
        key === "description" ||
        key === "default" ||
        key === "examples" ||
        key === "deprecated" ||
        key === "readOnly" ||
        key === "writeOnly"
      ) {
        continue;
      }
      sibling[key] = entry;
    }
    if (Object.keys(sibling).length > 0) {
      outcomes.push(validateValue(sibling, value, path, depth, ctx, refStack));
    }
    return mergeOutcomes(outcomes);
  }

  if (hasOwn(schema, "const")) {
    const equal = deepEqual(schema.const, value, 0, { nodes: MAX_SCAN });
    if (equal === false) {
      return invalidOutcome({
        message: `${label} must be ${truncate(JSON.stringify(schema.const) ?? "the constant value", 60)}`,
        name: issueName,
        kind: "invalid",
      });
    }
    if (equal === undefined) {
      outcomes.push(
        indeterminateOutcome(`const at ${label} is too large to compare`),
      );
    }
  }
  if (hasOwn(schema, "enum")) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      outcomes.push(indeterminateOutcome(`enum at ${label} is malformed`));
    } else {
      let matched = false;
      let undecided = schema.enum.length > MAX_SCAN;
      for (const candidate of schema.enum.slice(0, MAX_SCAN)) {
        const equal = deepEqual(candidate, value, 0, { nodes: MAX_SCAN });
        if (equal === true) {
          matched = true;
          break;
        }
        if (equal === undefined) undecided = true;
      }
      if (!matched && !undecided) {
        return invalidOutcome({
          message: `${label} must be one of ${truncate(
            schema.enum
              .slice(0, 8)
              .map((v: any) => truncate(JSON.stringify(v) ?? "?", 40))
              .join("|"),
            200,
          )}`,
          name: issueName,
          kind: "invalid",
        });
      }
      if (!matched) {
        outcomes.push(
          indeterminateOutcome(`enum at ${label} is too large to compare`),
        );
      }
    }
  }

  const variantOutcome = (
    keyword: "anyOf" | "oneOf" | "allOf",
  ): Outcome | undefined => {
    if (!hasOwn(schema, keyword)) return undefined;
    const branches = schema[keyword];
    if (!Array.isArray(branches) || branches.length === 0) {
      return indeterminateOutcome(`${keyword} at ${label} is malformed`);
    }
    const truncated = branches.length > MAX_VARIANT_BRANCHES;
    const limited = branches.slice(0, MAX_VARIANT_BRANCHES);
    if (keyword === "allOf") {
      const parts: Outcome[] = [];
      for (const branch of limited) {
        const part = validateValue(
          branch,
          value,
          path,
          depth + 1,
          ctx,
          refStack,
        );
        parts.push(part);
        if (
          part.status === "invalid" &&
          mergeOutcomes(parts).issues.length >= MAX_ERRORS
        ) {
          break;
        }
      }
      if (truncated && !parts.some((part) => part.status === "invalid")) {
        parts.push(
          indeterminateOutcome(`allOf at ${label} has too many branches`),
        );
      }
      return mergeOutcomes(parts);
    }
    let definite = 0;
    let undecided = truncated;
    for (const branch of limited) {
      const part = validateValue(branch, value, path, depth + 1, ctx, refStack);
      if (part.status === "valid") {
        definite++;
        if (keyword === "anyOf") return VALID;
        if (definite > 1) {
          return invalidOutcome({
            message: `${label} matches more than one allowed schema variant`,
            name: issueName,
            kind: "invalid",
          });
        }
      } else if (part.status === "indeterminate") {
        undecided = true;
      }
    }
    if (keyword === "oneOf" && definite === 1 && !undecided) return VALID;
    if (undecided) {
      return indeterminateOutcome(
        `${keyword} at ${label} has a branch that cannot be decided locally`,
      );
    }
    return invalidOutcome({
      message: `${label} does not match any allowed schema variant`,
      name: issueName,
      kind: "invalid",
    });
  };
  for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
    const outcome = variantOutcome(keyword);
    if (outcome) outcomes.push(outcome);
  }

  if (hasOwn(schema, "not")) {
    const part = validateValue(
      schema.not,
      value,
      path,
      depth + 1,
      ctx,
      refStack,
    );
    if (part.status === "valid") {
      outcomes.push(
        invalidOutcome({
          message: `${label} must not match the forbidden schema variant`,
          name: issueName,
          kind: "invalid",
        }),
      );
    } else if (part.status === "indeterminate") {
      outcomes.push(
        indeterminateOutcome(`not at ${label} cannot be decided locally`),
      );
    }
  }
  if (hasOwn(schema, "if")) {
    const condition = validateValue(
      schema.if,
      value,
      path,
      depth + 1,
      ctx,
      refStack,
    );
    const thenOutcome = hasOwn(schema, "then")
      ? validateValue(schema.then, value, path, depth + 1, ctx, refStack)
      : VALID;
    const elseOutcome = hasOwn(schema, "else")
      ? validateValue(schema.else, value, path, depth + 1, ctx, refStack)
      : VALID;
    if (condition.status === "valid") outcomes.push(thenOutcome);
    else if (condition.status === "invalid") outcomes.push(elseOutcome);
    else if (thenOutcome.status === "valid" && elseOutcome.status === "valid") {
      // Either way the value satisfies the conditional.
    } else if (
      thenOutcome.status === "invalid" &&
      elseOutcome.status === "invalid"
    ) {
      outcomes.push(thenOutcome);
    } else {
      outcomes.push(
        indeterminateOutcome(`if at ${label} cannot be decided locally`),
      );
    }
  }

  if (hasOwn(schema, "type")) {
    const types = Array.isArray(schema.type)
      ? schema.type.slice(0, 8)
      : [schema.type];
    const known = types.filter(
      (type: any): type is string =>
        typeof type === "string" && KNOWN_TYPES.has(type),
    );
    if (known.length === 0) {
      outcomes.push(indeterminateOutcome(`type at ${label} is not recognized`));
    } else if (!known.some((type) => typeMatches(type, value))) {
      if (known.length < types.length) {
        outcomes.push(
          indeterminateOutcome(`type at ${label} is not recognized`),
        );
      } else {
        outcomes.push(
          invalidOutcome({
            message: `${label} must be ${known.join("|")}`,
            name: issueName,
            kind: "invalid",
          }),
        );
        return mergeOutcomes(outcomes);
      }
    }
  }

  const malformed = (keyword: string) =>
    outcomes.push(indeterminateOutcome(`${keyword} at ${label} is malformed`));

  if (typeof value === "number") {
    const bound = (keyword: string): number | undefined => {
      if (!hasOwn(schema, keyword)) return undefined;
      if (
        typeof schema[keyword] !== "number" ||
        !Number.isFinite(schema[keyword])
      ) {
        malformed(keyword);
        return undefined;
      }
      return schema[keyword];
    };
    const minimum = bound("minimum");
    const maximum = bound("maximum");
    if (minimum !== undefined && value < minimum) {
      outcomes.push(
        invalidOutcome({
          message: `${label} must be >= ${minimum}`,
          name: issueName,
          kind: "invalid",
        }),
      );
    }
    if (maximum !== undefined && value > maximum) {
      outcomes.push(
        invalidOutcome({
          message: `${label} must be <= ${maximum}`,
          name: issueName,
          kind: "invalid",
        }),
      );
    }
    for (const [keyword, isMinimum] of [
      ["exclusiveMinimum", true],
      ["exclusiveMaximum", false],
    ] as const) {
      if (!hasOwn(schema, keyword)) continue;
      const raw = schema[keyword];
      if (typeof raw === "boolean") {
        const base = isMinimum ? minimum : maximum;
        if (
          raw &&
          base !== undefined &&
          (isMinimum ? value <= base : value >= base)
        ) {
          outcomes.push(
            invalidOutcome({
              message: `${label} must be ${isMinimum ? ">" : "<"} ${base}`,
              name: issueName,
              kind: "invalid",
            }),
          );
        }
      } else if (typeof raw === "number" && Number.isFinite(raw)) {
        if (isMinimum ? value <= raw : value >= raw) {
          outcomes.push(
            invalidOutcome({
              message: `${label} must be ${isMinimum ? ">" : "<"} ${raw}`,
              name: issueName,
              kind: "invalid",
            }),
          );
        }
      } else {
        malformed(keyword);
      }
    }
    if (hasOwn(schema, "multipleOf")) {
      const divisor = schema.multipleOf;
      if (
        typeof divisor !== "number" ||
        !Number.isFinite(divisor) ||
        divisor <= 0
      ) {
        malformed("multipleOf");
      } else {
        const quotient = value / divisor;
        if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
          outcomes.push(
            invalidOutcome({
              message: `${label} must be a multiple of ${divisor}`,
              name: issueName,
              kind: "invalid",
            }),
          );
        }
      }
    }
  }

  if (typeof value === "string") {
    for (const [keyword, isMin] of [
      ["minLength", true],
      ["maxLength", false],
    ] as const) {
      if (!hasOwn(schema, keyword)) continue;
      if (!isNonNegativeInteger(schema[keyword])) {
        malformed(keyword);
        continue;
      }
      const limit = schema[keyword] as number;
      const length = codePointLengthUpTo(value, limit);
      if (isMin ? length < limit : length > limit) {
        outcomes.push(
          invalidOutcome({
            message: `${label} must be ${isMin ? "at least" : "at most"} ${limit} characters`,
            name: issueName,
            kind: "invalid",
          }),
        );
      }
    }
    if (hasOwn(schema, "pattern")) {
      if (typeof schema.pattern !== "string") {
        malformed("pattern");
      } else if (schema.pattern) {
        const matches = safePatternMatches(schema.pattern, value);
        if (matches === false) {
          outcomes.push(
            invalidOutcome({
              message: `${label} must match pattern /${schema.pattern.slice(0, MAX_PATTERN_CHARS)}/`,
              name: issueName,
              kind: "invalid",
            }),
          );
        } else if (matches === undefined) {
          outcomes.push(
            indeterminateOutcome(
              `pattern at ${label} is not evaluated locally`,
            ),
          );
        }
      }
    }
    if (hasOwn(schema, "format")) {
      if (typeof schema.format !== "string") {
        malformed("format");
      } else {
        const matches = checkFormat(schema.format, value);
        if (matches === false) {
          outcomes.push(
            invalidOutcome({
              message: `${label} must be a valid ${truncate(schema.format, 40)}`,
              name: issueName,
              kind: "invalid",
            }),
          );
        } else if (matches === undefined) {
          outcomes.push(
            indeterminateOutcome(
              `format ${truncate(schema.format, 40)} at ${label} is not evaluated locally`,
            ),
          );
        }
      }
    }
  }

  if (Array.isArray(value)) {
    for (const [keyword, isMin] of [
      ["minItems", true],
      ["maxItems", false],
    ] as const) {
      if (!hasOwn(schema, keyword)) continue;
      if (!isNonNegativeInteger(schema[keyword])) {
        malformed(keyword);
        continue;
      }
      const limit = schema[keyword] as number;
      if (isMin ? value.length < limit : value.length > limit) {
        outcomes.push(
          invalidOutcome({
            message: `${label} must contain ${isMin ? "at least" : "at most"} ${limit} items`,
            name: issueName,
            kind: "invalid",
          }),
        );
      }
    }
    if (hasOwn(schema, "uniqueItems")) {
      if (typeof schema.uniqueItems !== "boolean") {
        malformed("uniqueItems");
      } else if (schema.uniqueItems) {
        const seen = new Set<string>();
        let duplicate = false;
        let undecided = false;
        for (const item of value) {
          if (ctx.budget-- <= 0) {
            undecided = true;
            break;
          }
          const key = canonicalKey(item, 0, { nodes: MAX_SCAN });
          if (key === undefined) {
            undecided = true;
            break;
          }
          if (seen.has(key)) {
            duplicate = true;
            break;
          }
          seen.add(key);
        }
        if (duplicate) {
          outcomes.push(
            invalidOutcome({
              message: `${label} must contain unique items`,
              name: issueName,
              kind: "invalid",
            }),
          );
        } else if (undecided) {
          outcomes.push(
            indeterminateOutcome(
              `uniqueItems at ${label} exceeded local bounds`,
            ),
          );
        }
      }
    }
    const prefixItems = Array.isArray(schema.prefixItems)
      ? schema.prefixItems.slice(0, MAX_SCAN)
      : undefined;
    if (hasOwn(schema, "prefixItems") && !Array.isArray(schema.prefixItems)) {
      malformed("prefixItems");
    }
    const tupleItems = Array.isArray(schema.items)
      ? schema.items.slice(0, MAX_SCAN)
      : undefined;
    const positional = prefixItems ?? tupleItems;
    if (positional) {
      for (
        let index = 0;
        index < Math.min(positional.length, value.length);
        index++
      ) {
        outcomes.push(
          validateValue(
            positional[index],
            value[index],
            `${path}[${index}]`,
            depth + 1,
            ctx,
            [],
          ),
        );
        if (mergeOutcomes(outcomes).issues.length >= MAX_ERRORS) break;
      }
      const restSchema = prefixItems
        ? schema.items
        : hasOwn(schema, "additionalItems")
          ? schema.additionalItems
          : undefined;
      if (restSchema !== undefined && !Array.isArray(restSchema)) {
        for (let index = positional.length; index < value.length; index++) {
          outcomes.push(
            validateValue(
              restSchema,
              value[index],
              `${path}[${index}]`,
              depth + 1,
              ctx,
              [],
            ),
          );
          if (mergeOutcomes(outcomes).issues.length >= MAX_ERRORS) break;
        }
      }
    } else if (hasOwn(schema, "items")) {
      if (schema.items === false) {
        if (value.length > 0) {
          outcomes.push(
            invalidOutcome({
              message: `${label} must not contain items`,
              name: issueName,
              kind: "invalid",
            }),
          );
        }
      } else if (isRecord(schema.items) || schema.items === true) {
        for (let index = 0; index < value.length; index++) {
          outcomes.push(
            validateValue(
              schema.items,
              value[index],
              `${path}[${index}]`,
              depth + 1,
              ctx,
              [],
            ),
          );
          if (mergeOutcomes(outcomes).issues.length >= MAX_ERRORS) break;
        }
      } else {
        malformed("items");
      }
    }
    if (hasOwn(schema, "contains")) {
      const minContains = isNonNegativeInteger(schema.minContains)
        ? schema.minContains
        : hasOwn(schema, "minContains")
          ? (malformed("minContains"), 1)
          : 1;
      const maxContains = isNonNegativeInteger(schema.maxContains)
        ? schema.maxContains
        : hasOwn(schema, "maxContains")
          ? (malformed("maxContains"), undefined)
          : undefined;
      let definite = 0;
      let undecided = 0;
      let scannedAll = true;
      for (let index = 0; index < value.length; index++) {
        const part = validateValue(
          schema.contains,
          value[index],
          `${path}[${index}]`,
          depth + 1,
          ctx,
          [],
        );
        if (part.status === "valid") definite++;
        else if (part.status === "indeterminate") undecided++;
        if (maxContains !== undefined && definite > maxContains) break;
        if (maxContains === undefined && definite >= minContains) {
          scannedAll = index === value.length - 1;
          break;
        }
        if (ctx.budget <= 0 && index < value.length - 1) {
          scannedAll = false;
          break;
        }
      }
      if (maxContains !== undefined && definite > maxContains) {
        outcomes.push(
          invalidOutcome({
            message: `${label} must contain at most ${maxContains} matching items`,
            name: issueName,
            kind: "invalid",
          }),
        );
      } else if (definite >= minContains && scannedAll && undecided === 0) {
        // Satisfied within both bounds.
      } else if (definite >= minContains && maxContains === undefined) {
        // Minimum already met; the rest cannot change that.
      } else if (!scannedAll || undecided > 0) {
        outcomes.push(
          indeterminateOutcome(
            `contains at ${label} cannot be decided locally`,
          ),
        );
      } else {
        outcomes.push(
          invalidOutcome({
            message: `${label} must contain at least ${minContains} matching item${minContains === 1 ? "" : "s"}`,
            name: issueName,
            kind: "invalid",
          }),
        );
      }
    }
  }

  if (isRecord(value)) {
    const required = Array.isArray(schema.required)
      ? schema.required
      : undefined;
    if (hasOwn(schema, "required") && !required) malformed("required");
    if (required) {
      let scanned = 0;
      for (const name of required) {
        if (++scanned > MAX_SCAN) {
          outcomes.push(
            indeterminateOutcome(`required list at ${label} is too large`),
          );
          break;
        }
        if (typeof name !== "string") {
          malformed("required");
          break;
        }
        // Own-property presence only: Object.prototype members such
        // as "toString" never satisfy a required field.
        if (!hasOwn(value, name) || value[name] === undefined) {
          const fieldPath = path
            ? `${path}.${displayFieldName(name)}`
            : displayFieldName(name);
          outcomes.push(
            invalidOutcome({
              message: `missing required: ${fieldPath}`,
              name: fieldPath,
              kind: "missing",
            }),
          );
          if (mergeOutcomes(outcomes).issues.length >= MAX_ERRORS) break;
        }
      }
    }

    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (hasOwn(schema, "properties") && !isRecord(schema.properties)) {
      malformed("properties");
    }
    const patternProperties = isRecord(schema.patternProperties)
      ? boundedEntries(schema.patternProperties, MAX_VARIANT_BRANCHES)
      : [];
    if (
      hasOwn(schema, "patternProperties") &&
      !isRecord(schema.patternProperties)
    ) {
      malformed("patternProperties");
    }
    const additional = schema.additionalProperties;
    const hasAdditional = hasOwn(schema, "additionalProperties");
    if (
      hasAdditional &&
      additional !== true &&
      additional !== false &&
      !isRecord(additional)
    ) {
      malformed("additionalProperties");
    }
    const known =
      hasAdditional && additional !== true
        ? collectKnownProperties(schema, ctx.root)
        : undefined;

    let propertyCount = 0;
    let countedAll = true;
    for (const name in value) {
      if (!hasOwn(value, name)) continue;
      propertyCount++;
      if (ctx.budget-- <= 0) {
        countedAll = false;
        outcomes.push(indeterminateOutcome("validation work budget exceeded"));
        break;
      }
      const field = value[name];
      if (field === undefined) {
        propertyCount--;
        continue;
      }
      const fieldPath = path
        ? `${path}.${displayFieldName(name)}`
        : displayFieldName(name);
      const inProperties = hasOwn(properties, name);
      if (inProperties) {
        outcomes.push(
          validateValue(properties[name], field, fieldPath, depth + 1, ctx, []),
        );
      }
      let patternMatched = false;
      let patternUndecided = false;
      for (const [pattern, rule] of patternProperties) {
        const matches = safePatternMatches(pattern, name);
        if (matches === true) {
          patternMatched = true;
          outcomes.push(
            validateValue(rule, field, fieldPath, depth + 1, ctx, []),
          );
        } else if (matches === undefined) {
          patternUndecided = true;
        }
      }
      if (patternUndecided) {
        outcomes.push(
          indeterminateOutcome(
            `patternProperties at ${label} is not evaluated locally`,
          ),
        );
      }
      if (
        !inProperties &&
        !patternMatched &&
        hasAdditional &&
        additional !== true
      ) {
        const knownByName = known?.names.has(name) ?? false;
        let knownByPattern = false;
        let branchPatternUndecided = false;
        if (!knownByName && known) {
          for (const pattern of known.patterns) {
            const matches = safePatternMatches(pattern, name);
            if (matches === true) knownByPattern = true;
            else if (matches === undefined) branchPatternUndecided = true;
          }
        }
        if (knownByName || knownByPattern) {
          // Declared in a composed branch; that branch validates it.
        } else if (
          patternUndecided ||
          branchPatternUndecided ||
          known?.truncated
        ) {
          outcomes.push(
            indeterminateOutcome(
              `additionalProperties at ${label} cannot be decided locally`,
            ),
          );
        } else if (additional === false) {
          const safeName = redactUnknownFieldName(name);
          const unknownPath = path ? `${path}.${safeName}` : safeName;
          outcomes.push(
            invalidOutcome({
              message: `unknown field: ${unknownPath}`,
              name: unknownPath,
              kind: "unknown",
            }),
          );
        } else if (isRecord(additional)) {
          outcomes.push(
            validateValue(additional, field, fieldPath, depth + 1, ctx, []),
          );
        }
      }
      if (hasOwn(schema, "propertyNames")) {
        const part = validateValue(
          schema.propertyNames,
          name,
          label,
          depth + 1,
          ctx,
          [],
        );
        if (part.status === "invalid") {
          outcomes.push(
            invalidOutcome({
              message: `${label} has a property name that does not match the tool schema`,
              name: issueName,
              kind: "invalid",
            }),
          );
        } else if (part.status === "indeterminate") {
          outcomes.push(
            indeterminateOutcome(
              `propertyNames at ${label} cannot be decided locally`,
            ),
          );
        }
      }
      if (mergeOutcomes(outcomes).issues.length >= MAX_ERRORS) {
        countedAll = false;
        break;
      }
    }
    for (const [keyword, isMin] of [
      ["minProperties", true],
      ["maxProperties", false],
    ] as const) {
      if (!hasOwn(schema, keyword)) continue;
      if (!isNonNegativeInteger(schema[keyword])) {
        malformed(keyword);
        continue;
      }
      const limit = schema[keyword] as number;
      if (!isMin && propertyCount > limit) {
        outcomes.push(
          invalidOutcome({
            message: `${label} must have at most ${limit} properties`,
            name: issueName,
            kind: "invalid",
          }),
        );
      } else if (countedAll && isMin && propertyCount < limit) {
        outcomes.push(
          invalidOutcome({
            message: `${label} must have at least ${limit} properties`,
            name: issueName,
            kind: "invalid",
          }),
        );
      } else if (!countedAll) {
        outcomes.push(
          indeterminateOutcome(`${keyword} at ${label} exceeded local bounds`),
        );
      }
    }

    const dependentRequired: Record<string, unknown> = {};
    if (isRecord(schema.dependentRequired)) {
      Object.assign(dependentRequired, schema.dependentRequired);
    } else if (hasOwn(schema, "dependentRequired")) {
      malformed("dependentRequired");
    }
    if (isRecord(schema.dependencies)) {
      for (const [trigger, entry] of boundedEntries(
        schema.dependencies,
        MAX_SCAN,
      )) {
        if (Array.isArray(entry)) dependentRequired[trigger] = entry;
        else if (isRecord(entry) || entry === true || entry === false) {
          if (hasOwn(value, trigger) && value[trigger] !== undefined) {
            outcomes.push(
              validateValue(entry, value, path, depth + 1, ctx, refStack),
            );
          }
        }
      }
    }
    for (const [trigger, entry] of boundedEntries(
      dependentRequired,
      MAX_SCAN,
    )) {
      if (!hasOwn(value, trigger) || value[trigger] === undefined) continue;
      if (!Array.isArray(entry)) {
        malformed("dependentRequired");
        continue;
      }
      for (const name of entry.slice(0, MAX_SCAN)) {
        if (typeof name !== "string") continue;
        if (!hasOwn(value, name) || value[name] === undefined) {
          const fieldPath = path
            ? `${path}.${displayFieldName(name)}`
            : displayFieldName(name);
          outcomes.push(
            invalidOutcome({
              message: `missing required: ${fieldPath}`,
              name: fieldPath,
              kind: "missing",
            }),
          );
        }
      }
    }
    if (isRecord(schema.dependentSchemas)) {
      for (const [trigger, entry] of boundedEntries(
        schema.dependentSchemas,
        MAX_SCAN,
      )) {
        if (hasOwn(value, trigger) && value[trigger] !== undefined) {
          outcomes.push(
            validateValue(entry, value, path, depth + 1, ctx, refStack),
          );
        }
      }
    } else if (hasOwn(schema, "dependentSchemas")) {
      malformed("dependentSchemas");
    }
  }

  return mergeOutcomes(outcomes);
}

export interface McpArgumentValidation {
  error: string;
  /** Failing field paths only, never rejected values (issue #436). */
  fieldNames: string[];
  /** Structured failing fields for schema-aware guidance (issue 439). */
  failures: McpFailingFieldContext[];
  indeterminateReasons: string[];
}

/** Required fields that definitely apply: root plus allOf composition. */
function definiteRequiredFields(schema: any, root: unknown): Set<string> {
  const required = new Set<string>();
  let nodes = 0;
  const walk = (node: any, depth: number, refs: Set<string>): void => {
    if (!isRecord(node) || depth > MAX_VARIANT_DEPTH) return;
    if (++nodes > MAX_VARIANT_BRANCHES) return;
    if (Array.isArray(node.required)) {
      for (const name of node.required.slice(0, MAX_SCAN)) {
        if (typeof name === "string") required.add(name);
      }
    }
    if (typeof node.$ref === "string" && !refs.has(node.$ref)) {
      const target = resolveLocalRef(root, node.$ref);
      if (target !== undefined) {
        walk(target, depth + 1, new Set([...refs, node.$ref]));
      }
    }
    if (Array.isArray(node.allOf)) {
      for (const branch of node.allOf.slice(0, MAX_VARIANT_BRANCHES)) {
        walk(branch, depth + 1, refs);
      }
    }
  };
  walk(schema, 0, new Set());
  return required;
}

/** Property schemas by name across composed branches, for guidance. */
function composedProperties(schema: any, root: unknown): Map<string, any> {
  const properties = new Map<string, any>();
  let nodes = 0;
  const walk = (node: any, depth: number, refs: Set<string>): void => {
    if (!isRecord(node) || depth > MAX_VARIANT_DEPTH) return;
    if (++nodes > MAX_VARIANT_BRANCHES) return;
    if (isRecord(node.properties)) {
      for (const [name, prop] of boundedEntries(node.properties, MAX_SCAN)) {
        if (!properties.has(name) && properties.size < MAX_SCAN) {
          properties.set(name, prop);
        }
      }
    }
    if (typeof node.$ref === "string" && !refs.has(node.$ref)) {
      const target = resolveLocalRef(root, node.$ref);
      if (target !== undefined) {
        walk(target, depth + 1, new Set([...refs, node.$ref]));
      }
    }
    for (const { branch } of variantBranchEntries(node)) {
      walk(branch, depth + 1, refs);
    }
  };
  walk(schema, 0, new Set());
  return properties;
}

export function assessMcpToolArguments(
  schema: unknown,
  args: Record<string, unknown>,
): McpArgumentAssessment {
  if (!isRecord(args)) {
    const failures = [{ name: "arguments", kind: "invalid" as const }];
    return {
      status: "invalid",
      error:
        "Invalid MCP tool arguments (arguments must be a JSON object). Retry with corrected arguments as a JSON object matching the tool schema. Do not retry unchanged.",
      fieldNames: ["arguments"],
      failures,
      indeterminateReasons: [],
    };
  }
  if (schema === true) {
    return {
      status: "valid",
      fieldNames: [],
      failures: [],
      indeterminateReasons: [],
    };
  }
  if (schema === false) {
    const failures = [{ name: "arguments", kind: "invalid" as const }];
    return {
      status: "invalid",
      error:
        "Invalid MCP tool arguments (arguments is not allowed by the tool schema). Do not retry unchanged.",
      fieldNames: ["arguments"],
      failures,
      indeterminateReasons: [],
    };
  }
  const root = (isRecord(schema) ? schema : {}) as JsonSchema;
  if (!isRecord(schema)) {
    return {
      status: "indeterminate",
      fieldNames: [],
      failures: [],
      indeterminateReasons: ["tool input schema is not an object"],
    };
  }
  // MCP input schemas are objects. A non-object root type is a broken
  // or changed definition, not invalid arguments: indeterminate, so
  // approval is required and the server remains authoritative.
  const rootTypes =
    root.type === undefined
      ? undefined
      : Array.isArray(root.type)
        ? root.type
        : [root.type];
  if (rootTypes && !rootTypes.includes("object")) {
    return {
      status: "indeterminate",
      fieldNames: [],
      failures: [],
      indeterminateReasons: ["tool input schema root type is not object"],
    };
  }
  const outcome = validateValue(
    root,
    args,
    "",
    0,
    {
      root: schema,
      budget: MAX_WORK,
    },
    [],
  );
  if (outcome.status !== "invalid") {
    return {
      status: outcome.status,
      fieldNames: [],
      failures: [],
      indeterminateReasons: outcome.reasons,
    };
  }

  const summary = summarizeMcpInputSchema(root);
  const errors = outcome.issues.map((issue) => issue.message);
  const rootVariantFailed = outcome.issues.some(
    (issue) =>
      issue.name === "arguments" &&
      (issue.message ===
        "arguments does not match any allowed schema variant" ||
        issue.message ===
          "arguments matches more than one allowed schema variant"),
  );
  const variantRequired = rootVariantFailed ? variantRequiredFields(root) : [];
  let failures: McpFailingFieldContext[] = [];
  for (const issue of outcome.issues) {
    if (failures.some((item) => item.name === issue.name)) continue;
    failures.push({ name: issue.name, kind: issue.kind });
    if (failures.length >= MAX_ERRORS) break;
  }
  if (rootVariantFailed && variantRequired.length) {
    failures = failures.filter((item) => item.name !== "arguments");
    for (const name of variantRequired) {
      const display = displayFieldName(name);
      if (failures.some((item) => item.name === display)) continue;
      failures.push({
        name: display,
        kind:
          !hasOwn(args, name) || args[name] === undefined
            ? "missing"
            : "invalid",
      });
    }
    failures = failures.slice(0, MAX_ERRORS);
  }
  const fieldNames = failures.map((item) => item.name);
  const missing = outcome.issues
    .filter((issue) => issue.kind === "missing")
    .map((issue) => issue.name)
    .slice(0, MAX_ERRORS);
  let guidance = "Retry call_mcp_tool with corrected arguments.";
  const requiredTop = definiteRequiredFields(root, schema);
  for (const name of variantRequired) requiredTop.add(name);
  const omitGuidance = failures
    .filter(
      (failure) =>
        failure.name !== "arguments" &&
        (failure.name === "[redacted unknown field]" ||
          !/[.\[\]]/.test(failure.name)),
    )
    .flatMap((failure) => {
      if (failure.kind === "unknown") {
        return failure.name === "[redacted unknown field]"
          ? ["Omit the unknown field that is not listed in the tool schema."]
          : [
              `Omit field "${failure.name}": it is not listed in the tool schema.`,
            ];
      }
      if (failure.kind === "invalid" && !requiredTop.has(failure.name)) {
        return [
          `Field "${failure.name}" is optional: omit "${failure.name}" instead of inventing a value, or pass a value that matches exactly.`,
        ];
      }
      return [];
    })
    .slice(0, 6)
    .join(" ");
  if (omitGuidance && !missing.length) {
    guidance = `${omitGuidance} Then retry once with corrected arguments. Do not retry unchanged.`;
  }
  const composedProps = composedProperties(root, schema);
  // Generic required-field recovery (issue 446): an id-like missing
  // field is an exact value another tool returns, never a value to
  // invent or generate. The field name shape and its schema
  // description decide, never a specific tool or field name.
  const idLikeMissing = missing.filter((name) => {
    if (/(^|[_-])id$/i.test(name) || /Id$/.test(name) || /ID$/.test(name)) {
      return true;
    }
    const description = shortDescription(composedProps.get(name));
    return !!description && /\b(identifier|id)\b/i.test(description);
  });
  if (missing.length) {
    const props = composedProperties(root, schema);
    const details = missing
      .slice(0, 6)
      .map((name) => {
        const description = shortDescription(props.get(name));
        return description ? `${name}: ${description}` : name;
      })
      .join("; ");
    const generateMissing = missing.filter(
      (name) => !idLikeMissing.includes(name),
    );
    guidance =
      (generateMissing.length
        ? `Generate the full value for each missing required field (${truncate(details, 500)}), then retry once with corrected arguments. `
        : `Supply each missing required field (${truncate(details, 500)}) with an exact value, then retry once with corrected arguments. `) +
      "Do not retry unchanged or empty." +
      (omitGuidance ? ` ${omitGuidance}` : "");
  }
  if (rootVariantFailed) {
    const variantGuidance = variantRequired.length
      ? `Provide arguments matching one allowed schema variant, including its required field(s): ${variantRequired
          .slice(0, 6)
          .map((name) => `"${displayFieldName(name)}"`)
          .join(
            ", ",
          )}. Then retry once with corrected arguments. Do not retry unchanged.`
      : "Provide arguments matching one allowed schema variant, then retry once with corrected arguments. Do not retry unchanged.";
    guidance = missing.length
      ? `${guidance} ${variantGuidance}`
      : `${variantGuidance}${omitGuidance ? ` ${omitGuidance}` : ""}`;
  }
  const idRecovery = idLikeMissing.length
    ? ` Recovery: for ${idLikeMissing
        .slice(0, 6)
        .map((name) => `"${name}"`)
        .join(
          ", ",
        )}, first call the server list or discovery tool that returns exact values (via call_mcp_tool on the same server), or use a value from a prior tool result, and copy it exactly. Never guess ids.`
    : "";
  const error = truncate(
    `Invalid MCP tool arguments (${truncate(errors.join("; "), 900)}). Needed fields: ${truncate(JSON.stringify(summary), 700)}. ${truncate(guidance, 800)}${idRecovery}`,
    2600,
  );
  return {
    status: "invalid",
    error,
    fieldNames,
    failures,
    indeterminateReasons: outcome.reasons,
  };
}

/**
 * Definite-mismatch view used by backend execution: indeterminate
 * calls the user approved still execute, with the server as the
 * authority. The frontend uses assessMcpToolArguments so
 * indeterminate calls always ask instead of auto-executing.
 */
export function validateMcpToolArgumentsDetailed(
  schema: unknown,
  args: Record<string, unknown>,
): McpArgumentValidation | undefined {
  const assessment = assessMcpToolArguments(schema, args);
  if (assessment.status !== "invalid" || !assessment.error) return undefined;
  return {
    error: assessment.error,
    fieldNames: assessment.fieldNames,
    failures: assessment.failures,
    indeterminateReasons: assessment.indeterminateReasons,
  };
}

export function validateMcpToolArguments(
  schema: unknown,
  args: Record<string, unknown>,
): string | undefined {
  return validateMcpToolArgumentsDetailed(schema, args)?.error;
}

const MAX_CONTEXT_FIELDS = 48;

/**
 * Bounded schema context for failure guidance (issue 439): field names,
 * required flags, types, patterns and short descriptions from the tool
 * input schema. Never argument values.
 */

/** Enum values from a property schema or its anyOf/oneOf/allOf
 * branches (the common optional-enum shape is anyOf: [enum, null]).
 * Bounded, schema values only. */
function enumValuesOf(schemaProp: JsonSchema): string[] | undefined {
  const values: string[] = [];
  let seen = 0;
  const walk = (node: any, depth: number): void => {
    if (!isRecord(node) || depth > MAX_VARIANT_DEPTH || seen >= 64) return;
    seen++;
    if (Array.isArray(node.enum)) {
      for (const value of node.enum.slice(0, 12)) {
        const text = truncate(JSON.stringify(value) ?? "?", 40);
        if (!values.includes(text) && values.length < 12) values.push(text);
      }
    }
    for (const { branch } of variantBranchEntries(node)) {
      walk(branch, depth + 1);
    }
  };
  walk(schemaProp, 0);
  return values.length ? values : undefined;
}

export function mcpFailureSchemaContext(
  schema: unknown,
  failingFields?: readonly McpFailingFieldContext[],
  availableTools?: readonly string[],
): McpFailureSchemaContext {
  const fields: McpSchemaFieldContext[] = [];
  const byName = new Map<string, McpSchemaFieldContext>();
  let variantBranchesSeen = 0;
  let nodesSeen = 0;
  const walk = (
    node: any,
    prefix: string,
    depth: number,
    variantDepth: number,
  ): void => {
    if (!isRecord(node) || depth > 3) return;
    if (variantDepth > MAX_VARIANT_DEPTH) return;
    if (++nodesSeen > MAX_SCAN) return;
    const props = isRecord(node.properties) ? node.properties : {};
    const required = new Set(
      Array.isArray(node.required)
        ? node.required
            .slice(0, MAX_SCAN)
            .filter((v: any) => typeof v === "string")
        : [],
    );
    for (const [name, prop] of boundedEntries(props, MAX_SCAN)) {
      if (
        fields.length >= MAX_CONTEXT_FIELDS &&
        !byName.has(prefix ? `${prefix}.${name}` : name)
      ) {
        break;
      }
      const path = prefix ? `${prefix}.${name}` : name;
      const schemaProp = isRecord(prop) ? prop : {};
      const candidate: McpSchemaFieldContext = {
        name: displayFieldName(path),
        required: required.has(name),
        type:
          typeof schemaProp.type === "string"
            ? truncate(schemaProp.type, 40)
            : Array.isArray(schemaProp.type)
              ? schemaProp.type
                  .slice(0, 4)
                  .map((t: any) => truncate(String(t), 20))
                  .join("|")
              : undefined,
        pattern:
          typeof schemaProp.pattern === "string"
            ? schemaProp.pattern.slice(0, MAX_PATTERN_CHARS)
            : undefined,
        description: shortDescription(schemaProp),
        enumValues: enumValuesOf(schemaProp),
      };
      const existing = byName.get(path);
      if (existing) {
        existing.required = existing.required || candidate.required;
        existing.type = existing.type ?? candidate.type;
        existing.pattern = existing.pattern ?? candidate.pattern;
        existing.description = existing.description ?? candidate.description;
        existing.enumValues = existing.enumValues ?? candidate.enumValues;
      } else if (fields.length < MAX_CONTEXT_FIELDS) {
        fields.push(candidate);
        byName.set(path, candidate);
      }
      if (existing || fields.length <= MAX_CONTEXT_FIELDS) {
        walk(schemaProp, path, depth + 1, 0);
        if (isRecord(schemaProp.items)) {
          walk(schemaProp.items, `${path}[]`, depth + 1, 0);
        }
      }
    }
    for (const { branch } of variantBranchEntries(node)) {
      if (variantBranchesSeen >= MAX_VARIANT_BRANCHES * 2) return;
      variantBranchesSeen++;
      walk(branch, prefix, depth, variantDepth + 1);
    }
    if (typeof node.$ref === "string") {
      const target = resolveLocalRef(schema, node.$ref);
      if (isRecord(target) && variantBranchesSeen < MAX_VARIANT_BRANCHES * 2) {
        variantBranchesSeen++;
        walk(target, prefix, depth, variantDepth + 1);
      }
    }
  };
  walk(schema, "", 0, 0);
  return {
    fields,
    failingFields: failingFields?.slice(0, MAX_ERRORS),
    availableTools: availableTools?.slice(0, 64),
  };
}

/**
 * Failing field kinds from a server validation message, for fields the
 * schema actually lists. Kind only, never the rejected value.
 */
export function failingFieldsFromMessage(
  message: string,
  fieldNames: readonly string[] | undefined,
): McpFailingFieldContext[] {
  const boundedMessage = message.slice(0, 8000);
  return (fieldNames ?? [])
    .filter((name) => name.length <= 128)
    .slice(0, MAX_ERRORS)
    .map((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (
        new RegExp(
          `missing required: ${escaped}\\b|\`${escaped}\` argument is required|\\b${escaped} is required\\b|required field ${escaped}\\b`,
        ).test(boundedMessage)
      ) {
        return { name, kind: "missing" as const };
      }
      if (
        new RegExp(
          `unknown field: ${escaped}\\b|${escaped} is not a supported field|additional properties.*${escaped}`,
        ).test(boundedMessage)
      ) {
        return { name, kind: "unknown" as const };
      }
      return { name, kind: "invalid" as const };
    });
}

/**
 * Coerce parsed args to match the tool input schema types, exactly as
 * backend execution does. JSON.parse deeply parses all values, so
 * string-typed parameters that contain valid JSON get converted to
 * objects; this re-stringifies values that should be strings. Shared
 * so pre-approval validation and the approval card see the exact
 * arguments that will execute. Never mutates the input, and a
 * non-object argument value is returned untouched so validation can
 * reject it instead of coercion spreading it into an object.
 */
export function coerceMcpArgsToSchema(
  args: Record<string, unknown>,
  schema?: Record<string, any> | null,
): Record<string, unknown> {
  if (!isRecord(args) || !isRecord(schema)) return args;
  const properties = composedProperties(schema, schema);
  if (properties.size === 0) return args;
  const coerced = { ...args };
  for (const [key, propSchema] of properties) {
    if (!hasOwn(coerced, key)) continue;
    const value = coerced[key];
    if (
      isRecord(propSchema) &&
      propSchema.type === "string" &&
      typeof value === "object" &&
      value !== null
    ) {
      try {
        coerced[key] = JSON.stringify(value);
      } catch {
        // leave as-is if stringify fails
      }
    }
  }
  return coerced;
}
