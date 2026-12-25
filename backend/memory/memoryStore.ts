// Design adapted from aaif-goose/goose (Apache-2.0), memory extension
// (crates/goose-mcp/src/memory). Reimplemented in TypeScript for Continue;
// no goose branding. Facts are stored locally in ~/.continue/memory.json.
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import { getMemoryFilePath } from "../util/paths.js";
import type { BaseSessionMetadata, IDE } from "../index";
import type {
  MemoryFact,
  MemoryScope,
  MemorySuggestion,
} from "@continuedev/shared/contracts/memory";

export type { MemoryFact };

export interface LearnedFact {
  text: string;
  replacesId?: string;
}

interface LearnedSession {
  summary: string;
  messageCount: number;
  dismissed: string[];
}

interface MemoryData {
  enabled: boolean;
  enabledAt: number;
  facts: MemoryFact[];
  sessions: Record<string, LearnedSession>;
  suggestions: MemorySuggestion[];
}

const emptyMemory = (): MemoryData => ({
  enabled: false,
  enabledAt: 0,
  facts: [],
  sessions: {},
  suggestions: [],
});

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const MAX_MEMORY_FACT_LENGTH = 2000;
export const MAX_MEMORY_FACTS = 500;

const SECRET_PATTERNS: { label: string; regex: RegExp }[] = [
  { label: "private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "API key", regex: /\bsk-(ant-)?[A-Za-z0-9_-]{16,}\b/ },
  {
    label: "GitHub token",
    regex: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  },
  { label: "GitHub token", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: "bearer token", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
  {
    label: "JWT",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  { label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "GitLab token", regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { label: "npm token", regex: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { label: "AWS access key", regex: /\bASIA[0-9A-Z]{16}\b/ },
  {
    label: "URL credentials",
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  },
  {
    label: "credential assignment",
    regex:
      /\b\w*(?:access[ _-]?key(?:[ _-]?id)?|(?:api|private|secret|signing)[ _-]?key|pass(?:word|phrase|code|wd)|pin(?:[ _-]?(?:code|number))?|otp|secret|token|authorization|cookie|credentials?)\b["']?(?:\s*[:=]\s*|\s+)\S+/i,
  },
];

/**
 * Returns a human-readable reason if the text looks like it contains a
 * secret, otherwise null. Memory is plain local JSON, so secrets must
 * never be stored in it by default.
 */
export function detectSecret(text: string): string | null {
  for (const { label, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) {
      return label;
    }
  }
  return null;
}

export class MemorySecretError extends Error {
  constructor(label: string) {
    super(
      `Refusing to store this in memory: it looks like it contains a ${label}. ` +
        `Memory is plain local JSON; keep secrets in ` +
        `~/.continue/.env or a secret manager instead.`,
    );
    this.name = "MemorySecretError";
  }
}

function validateFactText(text: string): string {
  const trimmed = (text ?? "").trim();
  if (!trimmed) {
    throw new Error("Memory fact must not be empty");
  }
  if (trimmed.length > MAX_MEMORY_FACT_LENGTH) {
    throw new Error(
      `Memory fact is too long (${trimmed.length} > ${MAX_MEMORY_FACT_LENGTH} characters)`,
    );
  }
  const secret = detectSecret(trimmed);
  if (secret) {
    throw new MemorySecretError(secret);
  }
  return trimmed;
}

function isValidFact(value: any): value is MemoryFact {
  return (
    value &&
    typeof value.id === "string" &&
    typeof value.text === "string" &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

function durableFact(input: string, stored = false) {
  if (
    input.length > MAX_MEMORY_FACT_LENGTH ||
    /[\r\n?`<>]|https?:\/\//i.test(input) ||
    detectSecret(input)
  )
    return;
  const statement = input
    .trim()
    .replace(/^(?:actually|correction|from now on)[,:]?\s+/i, "")
    .replace(/[.!]$/, "");
  const text = statement
    .replace(/^(?:please\s+)?remember(?:\s+that)?[:,]?\s+/i, "")
    .trim();
  if (
    !text ||
    /[.!]\s|\b(?:today|right now|temporarily|for now|this once)\b/i.test(text)
  )
    return;
  const subject = text.match(
    /^((?:my|our) [\w -]+?|(?:the |this )?(?:repo|repository|project|workspace|package manager|test command|build command|default branch)) (?:is|are|uses?|runs? on) (?:now )?(.+)$/i,
  );
  const preference = text.match(/^(i|we) (?:now )?(prefer|use|like) (.+)$/i);
  if (!stored && !subject && !preference && text === statement) return;
  const value = (subject?.[2] ?? preference?.[3] ?? text).toLowerCase();
  const categories = [
    ["package manager", /\b(?:pnpm|npm|yarn|bun)\b/],
    ["indentation", /\b(?:\d+ )?(?:tabs?|spaces?)\b/],
    [
      "programming language",
      /\b(?:typescript|javascript|python|ruby|rust|java|golang)\b/,
    ],
    [
      "response language",
      /\b(?:english|german|french|spanish|arabic|chinese|japanese|italian)\b/,
    ],
    ["response style", /\b(?:concise|brief|short|verbose|detailed|terse)\b/],
  ] as const;
  const field = subject?.[1].toLowerCase().replace(/^(?:our|the|this) /, "");
  if (field && !/^(?:repo|repository|project|workspace)$/.test(field)) {
    return { text, key: field };
  }
  const actor = preference
    ? `${preference[1]} ${preference[2]}`.toLowerCase()
    : field
      ? "we use"
      : "remember";
  const topic = categories.find(([, pattern]) => pattern.test(value));
  const qualifier = topic
    ? value.replace(topic[1], topic[0])
    : value.replace(/\s+v?\d[\d.]*$/, "");
  return { text, key: `${actor}:${qualifier}` };
}

export class MemoryStore {
  constructor(private filepath: string) {}

  get workspaceKey() {
    return path.basename(this.filepath, ".json");
  }

  private file(scope: MemoryScope) {
    if (scope === "workspace") return this.filepath;
    if (scope === "personal")
      return path.join(path.dirname(this.filepath), "personal.json");
    if (scope === "legacy")
      return path.join(path.dirname(this.filepath), "..", "memory.json");
    throw new Error("Unknown memory scope");
  }

  private read(scope: MemoryScope = "workspace"): MemoryData {
    const filepath = this.file(scope);
    const empty = emptyMemory();
    if (!fs.existsSync(filepath)) {
      return empty;
    }
    const raw = fs.readFileSync(filepath, "utf8");
    if (!raw.trim()) {
      return empty;
    }
    try {
      const parsed = JSON.parse(raw);
      const facts = Array.isArray(parsed) ? parsed : parsed?.facts;
      if (!Array.isArray(facts)) {
        throw new Error("memory file has no facts array");
      }
      return {
        enabled: parsed.enabled === true,
        enabledAt: parsed.enabledAt ?? 0,
        sessions: parsed.sessions ?? {},
        suggestions: parsed.suggestions ?? [],
        facts: facts.filter(isValidFact),
      };
    } catch (e) {
      // Never silently destroy user data: move the corrupt file aside.
      const backup = `${filepath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(filepath, backup);
        console.warn(
          `Memory file ${filepath} was unreadable (${e}); moved to ${backup}`,
        );
      } catch {
        console.warn(`Memory file ${filepath} was unreadable: ${e}`);
      }
      return empty;
    }
  }

  private write(scope: MemoryScope, data: MemoryData): void {
    const filepath = this.file(scope);
    fs.mkdirSync(path.dirname(filepath), { recursive: true });
    const tmp = `${filepath}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 1, ...data }, undefined, 2),
      {
        mode: 0o600,
      },
    );
    fs.renameSync(tmp, filepath);
    try {
      fs.chmodSync(filepath, 0o600);
    } catch {
      // best effort (e.g. Windows)
    }
  }

  get enabled() {
    return this.read().enabled;
  }

  setEnabled(enabled: boolean) {
    if (typeof enabled !== "boolean")
      throw new Error("Expected a memory switch value");
    const data = this.read();
    if (enabled && !data.enabled) data.enabledAt = Date.now();
    this.write("workspace", { ...data, enabled });
    return enabled;
  }

  requireEnabled() {
    if (!this.enabled) throw new Error("Memory is off for this workspace");
  }

  list(query?: string, scope: MemoryScope = "workspace"): MemoryFact[] {
    const facts = this.read(scope).facts.sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
    const q = query?.trim().toLowerCase();
    if (!q) {
      return facts;
    }
    const terms = q.split(/\s+/).filter(Boolean);
    return facts.filter((fact) => {
      const haystack = fact.text.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  recall(query?: string) {
    if (!this.enabled) return [];
    const seen = new Set<string>();
    return [...this.list(query), ...this.list(query, "personal")].filter(
      ({ text }) => {
        const key = text.trim().toLowerCase();
        if (seen.has(key) || detectSecret(text)) return false;
        seen.add(key);
        return true;
      },
    );
  }

  capture(input: string) {
    if (!this.enabled) return;
    const fact = durableFact(input);
    if (!fact) return;
    const previous = this.list().find(
      (item) =>
        item.source === "automatic" &&
        durableFact(item.text, true)?.key === fact.key,
    );
    if (previous) {
      if (previous.text.toLowerCase() !== fact.text.toLowerCase())
        this.update(previous.id, fact.text, "workspace", "automatic");
    } else {
      this.add(fact.text, "automatic");
    }
  }

  add(
    text: string,
    source: string = "gui",
    scope: MemoryScope = "workspace",
  ): MemoryFact {
    const trimmed = validateFactText(text);
    this.requireEnabled();
    if (scope === "legacy") throw new Error("Legacy memory is review only");
    const data = this.read(scope);
    const { facts } = data;
    const existing = facts.find(
      (fact) => fact.text.toLowerCase() === trimmed.toLowerCase(),
    );
    if (existing) {
      return existing;
    }
    if (facts.length >= MAX_MEMORY_FACTS) {
      throw new Error(
        `Memory is full (${MAX_MEMORY_FACTS} facts); delete some facts first`,
      );
    }
    const now = Date.now();
    const fact: MemoryFact = {
      id: crypto.randomUUID(),
      text: trimmed,
      createdAt: now,
      updatedAt: now,
      source,
    };
    facts.push(fact);
    this.write(scope, data);
    return fact;
  }

  update(
    id: string,
    text: string,
    scope: MemoryScope = "workspace",
    source = "gui",
  ): MemoryFact {
    const trimmed = validateFactText(text);
    this.requireEnabled();
    const data = this.read(scope);
    const { facts } = data;
    const fact = facts.find((f) => f.id === id);
    if (!fact) {
      throw new Error(`Memory fact ${id} not found`);
    }
    fact.text = trimmed;
    fact.source = source;
    fact.updatedAt = Date.now();
    this.write(scope, data);
    return fact;
  }

  delete(id: string, scope: MemoryScope = "workspace"): boolean {
    const data = this.read(scope);
    const { facts } = data;
    const remaining = facts.filter((f) => f.id !== id);
    if (remaining.length === facts.length) {
      return false;
    }
    this.write(scope, { ...data, facts: remaining });
    return true;
  }

  clear(): void {
    const data = this.read();
    for (const session of Object.values(data.sessions)) session.summary = "";
    this.write("workspace", { ...data, facts: [], suggestions: [] });
  }

  needsLearning({ sessionId, dateCreated, messageCount }: BaseSessionMetadata) {
    const { enabledAt, sessions } = this.read();
    return (
      !!messageCount &&
      Number(dateCreated) >= enabledAt &&
      sessions[sessionId]?.messageCount !== messageCount
    );
  }

  recordSession(
    { sessionId, title, messageCount = 0 }: BaseSessionMetadata,
    { summary, facts }: { summary: string; facts: LearnedFact[] },
  ) {
    const data = this.read();
    const dismissed = data.sessions[sessionId]?.dismissed ?? [];
    data.sessions[sessionId] = { summary, messageCount, dismissed };
    data.suggestions = data.suggestions.filter(
      (item) => item.sessionId !== sessionId,
    );
    const known = [
      ...this.recall().map(({ text }) => text),
      ...data.suggestions.map(({ text }) => text),
      ...dismissed,
    ];
    for (const { text, replacesId } of facts) {
      if (known.some((other) => sameText(other, text))) continue;
      known.push(text);
      const replaced = data.facts.find(({ id }) => id === replacesId);
      data.suggestions.push({
        id: crypto.randomUUID(),
        text,
        sessionId,
        sessionTitle: title,
        ...(replaced && {
          replaces: { id: replaced.id, text: replaced.text },
        }),
      });
    }
    this.write("workspace", data);
  }

  suggestions() {
    return this.read().suggestions;
  }

  sessionSummary(sessionId: string) {
    return this.read().sessions[sessionId]?.summary;
  }

  keepSuggestion(id: string, text?: string): MemoryFact {
    const suggestion = this.findSuggestion(id);
    const { replaces, sessionId } = suggestion;
    const kept = text ?? suggestion.text;
    const { id: factId } = this.list().some((fact) => fact.id === replaces?.id)
      ? this.update(replaces!.id, kept, "workspace", "session")
      : this.add(kept, "session");
    const data = this.read();
    const fact = data.facts.find((item) => item.id === factId)!;
    fact.sessionId = sessionId;
    data.suggestions = data.suggestions.filter((item) => item.id !== id);
    this.write("workspace", data);
    return fact;
  }

  dismissSuggestion(id: string) {
    const { sessionId, text } = this.findSuggestion(id);
    const data = this.read();
    data.sessions[sessionId]?.dismissed.push(text);
    data.suggestions = data.suggestions.filter((item) => item.id !== id);
    this.write("workspace", data);
  }

  forgetSession(sessionId?: string) {
    const data = this.read();
    const known = Object.keys(data.sessions);
    if (sessionId ? !known.includes(sessionId) : !known.length) return;
    if (sessionId) delete data.sessions[sessionId];
    else data.sessions = {};
    data.suggestions = data.suggestions.filter(
      (item) => sessionId && item.sessionId !== sessionId,
    );
    for (const fact of data.facts) {
      if (!sessionId || fact.sessionId === sessionId) delete fact.sessionId;
    }
    this.write("workspace", data);
  }

  private findSuggestion(id: string) {
    const suggestion = this.suggestions().find((item) => item.id === id);
    if (!suggestion) throw new Error(`Memory suggestion ${id} not found`);
    return suggestion;
  }
}

export function forgetSessionMemory(sessionId?: string) {
  const dir = path.join(path.dirname(getMemoryFilePath()), "memory");
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (/^[0-9a-f]{64}\.json$/.test(name))
      new MemoryStore(path.join(dir, name)).forgetSession(sessionId);
  }
}

export async function getMemoryStore(ide: Pick<IDE, "getWorkspaceDirs">) {
  const roots = (await ide.getWorkspaceDirs()).map((uri) => {
    const local = uri.startsWith("file:") ? fileURLToPath(uri) : uri;
    if (!path.isAbsolute(local))
      throw new Error("Memory requires a local workspace");
    return fs.realpathSync.native(local);
  });
  if (!roots.length) throw new Error("Open a workspace to use memory");
  const key = crypto
    .createHash("sha256")
    .update(JSON.stringify([...new Set(roots)].sort()))
    .digest("hex");
  return new MemoryStore(
    path.join(path.dirname(getMemoryFilePath()), "memory", `${key}.json`),
  );
}
