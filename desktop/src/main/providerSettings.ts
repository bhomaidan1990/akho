import type { SshConnection } from "@continuedev/shared/editor";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loopbackPort, validateSsh } from "./ollamaSsh.ts";
import { SecretStore, secretRef } from "./secretStore.ts";

/**
 * Workbench (desktop settings) provider edit/remove, Phase 3 slice 3A.
 * Pure helpers over the settings provider list + SecretStore so the
 * deny paths are unit-testable without Electron; main.ts owns file IO
 * and engine restarts.
 *
 * Invariants (ADR-06): settings/config hold only `${{ secrets.NAME }}`
 * references, UI payloads carry `hasKey` only, removing a provider or
 * clearing its key deletes the SecretStore entry, and editing with a
 * new key rotates it in place (same id-derived secret name). An
 * externally supplied env var of the same name is the user's to manage
 * and is never deleted or read here.
 */

/** Per-model limits, keyed by exact model name. Bounded on save. */
export interface ModelOverride {
  contextLength?: number;
  maxTokens?: number;
}

export interface ProviderSettingsEntry {
  id: string;
  provider: string;
  title: string;
  models: string[];
  modelOverrides?: Record<string, ModelOverride>;
  apiBase?: string;
  ssh?: SshConnection;
  /** Only a `${{ secrets.NAME }}` reference; value lives in SecretStore. */
  secretRef?: string;
  /** Legacy pre-SecretStore ciphertext; imported then stripped by main. */
  key?: string;
}

export interface SaveProviderInput {
  id?: string;
  provider: string;
  title: string;
  models: string[];
  modelOverrides?: Record<string, ModelOverride>;
  apiBase?: string;
  ssh?: SshConnection;
  connect?: boolean;
  /** New/rotated key. Omit or blank on edit to keep the current key. */
  apiKey?: string;
  /** Delete the stored key. Cannot be combined with apiKey. */
  clearKey?: boolean;
}

export interface SaveProviderResult {
  providers: ProviderSettingsEntry[];
  provider: ProviderSettingsEntry;
  hasKey: boolean;
  persisted: boolean;
  warning?: string;
}

export const providerKinds = new Set([
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "mistral",
  "deepseek",
  "groq",
  "ollama",
]);

export function providerSecretName(provider: { id: string }): string {
  return `DESKTOP_${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

function normalizeApiBase(apiBase: string): string {
  const trimmed = apiBase.trim().replace(/\/+$/, "");
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) &&
    !/^https?:\/\//i.test(trimmed)
  ) {
    throw new Error("Provider endpoint must be an http(s) URL");
  }
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Provider endpoint must be an http(s) URL");
  }
  if (url.username || url.password) {
    throw new Error("Provider endpoint must not contain credentials");
  }
  const host = url.hostname;
  const local =
    ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host) ||
    host.endsWith(".local") ||
    host.endsWith(".ts.net") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  if (url.protocol === "http:" && !local) {
    throw new Error(
      "Remote provider endpoints must use https (keys would travel in plaintext)",
    );
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

function endpointOrigin(entry: { provider: string; apiBase?: string }): string {
  return entry.apiBase ? new URL(entry.apiBase).origin : entry.provider;
}

/**
 * Add a provider, or edit the one named by `input.id`. Editing keeps
 * the id (and therefore the secret name): a supplied apiKey rotates
 * the stored secret, a blank one keeps it, clearKey deletes it.
 * Unknown id / kind, empty models, and clearKey+apiKey are denied and
 * change nothing.
 */
/**
 * Keep only bounded integer per-model limits. Anything else (negative,
 * fractional, absurd, non-numeric) is dropped, never persisted, so a
 * hand-edited settings file cannot inject arbitrary config values.
 */
export function sanitizeModelOverrides(
  input: Record<string, ModelOverride> | undefined,
): Record<string, ModelOverride> | undefined {
  if (!input || typeof input !== "object") return undefined;
  const bounded = (value: unknown, max: number) =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 256 &&
    value <= max
      ? value
      : undefined;
  const out: Record<string, ModelOverride> = {};
  for (const [model, override] of Object.entries(input)) {
    if (!model.trim() || !override || typeof override !== "object") continue;
    const contextLength = bounded(override.contextLength, 1048576);
    const maxTokens = bounded(override.maxTokens, 262144);
    if (contextLength || maxTokens) {
      out[model] = {
        ...(contextLength ? { contextLength } : {}),
        ...(maxTokens ? { maxTokens } : {}),
      };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export async function saveProviderSettings(
  providers: ProviderSettingsEntry[],
  input: SaveProviderInput,
  store: SecretStore,
  makeId: () => string,
  persist: (providers: ProviderSettingsEntry[]) => void,
): Promise<SaveProviderResult> {
  if (!providerKinds.has(input.provider)) {
    throw new Error(`Unknown provider: ${input.provider}`);
  }
  if (!Array.isArray(input.models)) {
    throw new Error("Add at least one model");
  }
  const models = input.models
    .map((m) => (typeof m === "string" ? m.trim() : ""))
    .filter(Boolean);
  const isOllama = input.provider === "ollama";
  if (!models.length && !isOllama) {
    throw new Error("Add at least one model");
  }
  const ssh = input.ssh && validateSsh(input.ssh);
  if (isOllama && !ssh && !input.apiBase?.trim()) {
    throw new Error("Enter the Ollama server address");
  }
  if (input.clearKey && input.apiKey?.trim()) {
    throw new Error("clearKey cannot be combined with a new API key");
  }
  const existing = input.id
    ? providers.find((p) => p.id === input.id)
    : undefined;
  if (input.id && !existing) {
    throw new Error("That provider no longer exists; nothing changed");
  }
  if (ssh && (!isOllama || input.apiKey || existing?.secretRef)) {
    throw new Error(
      "SSH connections use Ollama and system SSH authentication only.",
    );
  }
  if (
    ssh &&
    (!input.title?.trim() ||
      providers.some(
        (p) => p !== existing && p.ssh && p.title === input.title.trim(),
      ))
  ) {
    throw new Error("Choose a unique SSH connection name.");
  }
  const apiBase =
    !ssh && input.apiBase?.trim() ? normalizeApiBase(input.apiBase) : undefined;
  const localPort = ssh?.localPort ?? loopbackPort(apiBase);
  if (
    localPort &&
    providers.some(
      (p) =>
        p !== existing &&
        (ssh || p.ssh) &&
        (p.ssh?.localPort ?? loopbackPort(p.apiBase)) === localPort,
    )
  ) {
    throw new Error(`Port ${localPort} is already assigned to another server.`);
  }
  const provider: ProviderSettingsEntry = {
    id: existing?.id ?? makeId(),
    provider: input.provider,
    title:
      (typeof input.title === "string" ? input.title.trim() : "") ||
      input.provider,
    models,
    // Omitted on edit keeps stored overrides; supplied (even empty,
    // from the GUI clearing every row) replaces them.
    ...(sanitizeModelOverrides(
      "modelOverrides" in input
        ? input.modelOverrides
        : existing?.modelOverrides,
    )
      ? {
          modelOverrides: sanitizeModelOverrides(
            "modelOverrides" in input
              ? input.modelOverrides
              : existing?.modelOverrides,
          ),
        }
      : {}),
    apiBase,
    ...(ssh ? { ssh } : {}),
    secretRef: existing?.secretRef,
  };
  const name = providerSecretName(provider);
  if (
    existing &&
    !input.clearKey &&
    !input.apiKey?.trim() &&
    store.hasKey(name) &&
    endpointOrigin(existing) !== endpointOrigin(provider)
  ) {
    throw new Error(
      `The endpoint changed from ${endpointOrigin(existing)} to ${endpointOrigin(provider)}. Enter the API key for the new endpoint, or tick "Remove stored key": the stored key is not sent to a new address.`,
    );
  }
  const undoSecret = store.undoPoint(name);
  let warning: string | undefined;
  if (input.clearKey) {
    store.delete(name);
    provider.secretRef = undefined;
  } else if (input.apiKey?.trim()) {
    // No plaintext fallback: keychain, or session-only with a
    // user-visible warning (persistence disabled).
    const result = await store.set(name, input.apiKey.trim());
    provider.secretRef = result.secretRef;
    if (!result.persisted) {
      warning =
        "No system keychain is available, so persistence is disabled: " +
        "this key is kept for this session only (or set the " +
        `${name} environment variable). No plaintext fallback was written.`;
    }
  } else if (store.hasKey(name)) {
    provider.secretRef = secretRef(name);
  } else {
    provider.secretRef = undefined;
  }
  const next = existing
    ? providers.map((p) => (p === existing ? provider : p))
    : [...providers, provider];
  try {
    persist(next);
  } catch (error) {
    undoSecret();
    throw error;
  }
  return {
    providers: next,
    provider,
    hasKey: store.hasKey(name),
    persisted: store.hasPersisted(name),
    ...(warning ? { warning } : {}),
  };
}

/** Remove a provider and delete its stored secret. Unknown id: no-op. */
export function removeProviderSettings(
  providers: ProviderSettingsEntry[],
  id: string,
  store: SecretStore,
  persist: (providers: ProviderSettingsEntry[]) => void,
): { providers: ProviderSettingsEntry[]; removed: boolean; hasKey: false } {
  const removed = providers.find((p) => p.id === id);
  if (!removed) {
    return { providers, removed: false, hasKey: false };
  }
  const next = providers.filter((p) => p.id !== id);
  persist(next);
  store.delete(providerSecretName(removed));
  return {
    providers: next,
    removed: true,
    hasKey: false,
  };
}

/** UI payload: hasKey only, no key, no secretRef. */
export function toUiProviders(
  providers: ProviderSettingsEntry[],
  store: SecretStore,
) {
  return providers.map((provider) => {
    const { key: _key, secretRef: _ref, ...rest } = provider;
    return {
      ...rest,
      title: provider.ssh ? deriveSshLabel(provider) : provider.title,
      hasKey: store.hasKey(providerSecretName(provider)),
    };
  });
}

/**
 * Machine label for an SSH provider: never machine plus model.
 * Auto-generated combined machine-plus-model labels migrate to
 * the machine part only. A user-renamed
 * provider whose last word is not a model family of its own models
 * is preserved untouched.
 */
export function cleanSshTitle(title: string, models: string[] = []): string {
  let cleaned = title
    .trim()
    .replace(/^SSH:\s*/i, "")
    .replace(/\s*\(SSH\)$/i, "")
    .trim();
  const families = new Set(
    models.map((m) => m.split(/[-:]/)[0].toLowerCase()).filter(Boolean),
  );
  const parts = cleaned.split(/\s+/);
  if (parts.length > 1 && families.has(parts[parts.length - 1].toLowerCase())) {
    cleaned = parts.slice(0, -1).join(" ");
  }
  return cleaned;
}

/**
 * Single source for SSH machine label. Precedence: user alias
 * (provider title, editable in provider settings) wins; an
 * auto-generated combined machine-plus-model title is not an alias
 * and falls through to the SSH host alias, then user@host display
 * form, then "SSH". No machine or model name is hardcoded.
 */
export function deriveSshLabel(provider: ProviderSettingsEntry): string {
  const title = provider.title?.trim() ?? "";
  const cleaned = cleanSshTitle(title, provider.models);
  const wasCombined = cleaned !== cleanSshTitle(title);
  if (title && !wasCombined) return cleaned;
  const ssh = provider.ssh;
  if (ssh?.mode === "managed") {
    const host = ssh.host.trim();
    if (host && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
    if (host && ssh.user) return `${ssh.user}@${host}`;
    if (host) return host;
  }
  return cleaned || "SSH";
}

/** Overrides keyed by discovered model names (not the AUTODETECT blanket). */
function discoveredOverrides(
  overrides: Record<string, ModelOverride> | undefined,
): Record<string, ModelOverride> | undefined {
  if (!overrides) return undefined;
  const entries = Object.entries(overrides).filter(
    ([model]) => model !== "AUTODETECT",
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function sshModelsOverlayYaml(
  providers: ProviderSettingsEntry[],
): string {
  const models: Record<string, unknown>[] = [];
  for (const provider of providers) {
    if (!provider.ssh || !provider.apiBase) continue;
    const originName = deriveSshLabel(provider);
    const label = originName;
    const overrides = sanitizeModelOverrides(provider.modelOverrides);
    const withOverride = (model: string) => {
      const override = overrides?.[model] ?? overrides?.["AUTODETECT"];
      return {
        ...(override?.contextLength
          ? { contextLength: override.contextLength }
          : {}),
        ...(override?.maxTokens
          ? { defaultCompletionOptions: { maxTokens: override.maxTokens } }
          : {}),
      };
    };
    if (!provider.models.length) {
      // No blanket contextLength here: the engine caps SSH autodetect
      // per detected model (32768 generally, 131072 for huge-context
      // thinking models), and per-model overrides below win over both.
      models.push({
        name: label,
        provider: "ollama",
        model: "AUTODETECT",
        apiBase: provider.apiBase,
        origin: "ssh",
        originName,
        ...withOverride("AUTODETECT"),
        // Discovered-model limits ride on the AUTODETECT entry; the
        // engine applies them per discovered name, so routing stays
        // AUTODETECT with no duplicate explicit entries.
        ...(discoveredOverrides(overrides)
          ? { modelOverrides: discoveredOverrides(overrides) }
          : {}),
      });
      continue;
    }
    const sshModels = [
      ...provider.models,
      ...Object.keys(discoveredOverrides(overrides) ?? {}).filter(
        (model) => !provider.models.includes(model),
      ),
    ];
    for (const model of sshModels) {
      models.push({
        name: model,
        provider: "ollama",
        model,
        apiBase: provider.apiBase,
        origin: "ssh",
        originName,
        ...withOverride(model),
      });
    }
  }
  return stringifyYaml({ models });
}

const MANAGED_MODEL_MARKER = "# continue-desktop:managed";
const SECRET_REF_PATTERN = /^\$\{\{ secrets\.([A-Z0-9_]+) \}\}$/;

/**
 * Models already in a managed config.yaml that regeneration must not
 * silently drop: entries that no current GUI provider generates, such
 * as cloud models added by hand with legacy secret references
 * (`${{ secrets.GEMINI_API_KEY }}`) before providers lived in app
 * settings. Generated entries are recognised by the marker comment
 * written above them, by a DESKTOP_ secret reference, or by matching
 * a current provider, so removing a GUI provider still removes its
 * model. An SSH model is kept only while its provider still exists
 * but is temporarily disconnected (no apiBase yet); once connected
 * the generated entry replaces it, and once removed it is dropped.
 * Plaintext apiKey values are never carried over.
 */
export function preservedManagedModels(
  existingText: string,
  providers: ProviderSettingsEntry[],
): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(existingText);
  } catch {
    return [];
  }
  const models = (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  const marked = new Set<string>();
  const lines = existingText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== MANAGED_MODEL_MARKER) continue;
    const next = lines.slice(i + 1).find((line) => line.trim());
    const match = next?.match(/-\s+name:\s*(.+)$/);
    if (!match) continue;
    const raw = match[1].trim();
    try {
      marked.add(raw.startsWith('"') ? JSON.parse(raw) : raw);
    } catch {
      marked.add(raw);
    }
  }
  const generated = new Set<string>();
  for (const provider of providers) {
    for (const model of provider.models) {
      const name = provider.ssh ? model : `${model} (${provider.title})`;
      generated.add(`${provider.provider}|${model}|${name}`);
    }
  }
  const sshByTitle = new Map<string, ProviderSettingsEntry>();
  for (const provider of providers.filter((p) => p.ssh)) {
    // Old overlays carry the pre-migration combined label; accept both.
    sshByTitle.set(deriveSshLabel(provider), provider);
    sshByTitle.set(provider.title.trim(), provider);
    sshByTitle.set(cleanSshTitle(provider.title), provider);
  }
  const kept: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const model = entry as Record<string, unknown>;
    const { name, provider, model: modelName } = model;
    if (
      typeof name !== "string" ||
      typeof provider !== "string" ||
      typeof modelName !== "string"
    ) {
      continue;
    }
    const identity = `${provider}|${modelName}|${name}`;
    if (seen.has(identity) || marked.has(name)) continue;
    if (
      name === "Ollama" &&
      provider === "ollama" &&
      modelName === "AUTODETECT" &&
      !model.apiBase
    ) {
      continue;
    }
    const apiKey = typeof model.apiKey === "string" ? model.apiKey : undefined;
    const refName = apiKey?.match(SECRET_REF_PATTERN)?.[1];
    if (refName?.startsWith("DESKTOP_")) continue;
    if (model.origin === "ssh") {
      const sshProvider =
        typeof model.originName === "string"
          ? sshByTitle.get(model.originName)
          : undefined;
      if (!sshProvider || sshProvider.apiBase) continue;
    } else if (generated.has(identity)) {
      continue;
    }
    const clean = { ...model };
    delete clean.key;
    if (apiKey && !refName) delete clean.apiKey;
    seen.add(identity);
    kept.push(clean);
  }
  return kept;
}

function providerApiKeyRef(
  provider: ProviderSettingsEntry,
  store: SecretStore,
): string | undefined {
  const name = providerSecretName(provider);
  if (store.hasKey(name)) return secretRef(name);
  const existing = provider.secretRef?.match(SECRET_REF_PATTERN)?.[1];
  if (existing && store.hasKey(existing)) return provider.secretRef;
  return undefined;
}

/**
 * Managed config.yaml body. Only secret references are written, and
 * only for providers that currently have a key.
 */
export function managedConfigYaml(
  providers: ProviderSettingsEntry[],
  store: SecretStore,
  managedConfigName: string,
  ollamaUrl?: string,
  docs?: unknown[],
  experimental?: Record<string, unknown>,
  preservedModels?: Record<string, unknown>[],
): string {
  const normalize = (url?: string) =>
    url?.trim().replace(/\/+$/, "").toLowerCase();
  // An added Ollama server pointing at the default address replaces the
  // default AUTODETECT entry instead of duplicating every model.
  const hasDefaultOllama = providers.some(
    (provider) =>
      provider.provider === "ollama" &&
      !provider.ssh &&
      normalize(provider.apiBase) === normalize(ollamaUrl),
  );
  const lines = [
    `name: ${managedConfigName}`,
    "version: 1.0.0",
    "schema: v1",
    "models:",
    ...(hasDefaultOllama
      ? []
      : [
          `  ${MANAGED_MODEL_MARKER}`,
          "  - name: Ollama",
          "    provider: ollama",
          "    model: AUTODETECT",
        ]),
  ];
  for (const provider of providers) {
    if (provider.ssh && !provider.apiBase) continue;
    const label = provider.ssh ? deriveSshLabel(provider) : provider.title;
    const overrides = sanitizeModelOverrides(provider.modelOverrides);
    const overrideLines = (model: string) => {
      const override = overrides?.[model] ?? overrides?.["AUTODETECT"];
      return [
        ...(override?.contextLength
          ? [`    contextLength: ${override.contextLength}`]
          : []),
        ...(override?.maxTokens
          ? [
              "    defaultCompletionOptions:",
              `      maxTokens: ${override.maxTokens}`,
            ]
          : []),
      ];
    };
    if (provider.provider === "ollama" && !provider.models.length) {
      lines.push(
        `  ${MANAGED_MODEL_MARKER}`,
        `  - name: ${JSON.stringify(provider.ssh ? label : `${label} (${new URL(provider.apiBase!).host})`)}`,
        "    provider: ollama",
        "    model: AUTODETECT",
        `    apiBase: ${JSON.stringify(provider.apiBase)}`,
      );
      if (provider.ssh) {
        lines.push(
          "    origin: ssh",
          `    originName: ${JSON.stringify(deriveSshLabel(provider))}`,
        );
      }
      lines.push(...overrideLines("AUTODETECT"));
      const discovered = discoveredOverrides(overrides);
      if (discovered) {
        lines.push("    modelOverrides:");
        for (const [model, override] of Object.entries(discovered)) {
          lines.push(`      ${JSON.stringify(model)}:`);
          if (override.contextLength) {
            lines.push(`        contextLength: ${override.contextLength}`);
          }
          if (override.maxTokens) {
            lines.push(`        maxTokens: ${override.maxTokens}`);
          }
        }
      }
      const apiKeyRef = providerApiKeyRef(provider, store);
      if (apiKeyRef) {
        lines.push(`    apiKey: ${apiKeyRef}`);
      }
      continue;
    }
    const managedModels = [
      ...provider.models,
      ...Object.keys(discoveredOverrides(overrides) ?? {}).filter(
        (model) => !provider.models.includes(model),
      ),
    ];
    for (const model of managedModels) {
      lines.push(
        `  ${MANAGED_MODEL_MARKER}`,
        `  - name: ${JSON.stringify(provider.ssh ? model : `${model} (${label})`)}`,
        `    provider: ${provider.provider}`,
        `    model: ${JSON.stringify(model)}`,
      );
      if (provider.apiBase) {
        lines.push(`    apiBase: ${JSON.stringify(provider.apiBase)}`);
      }
      if (provider.ssh) {
        lines.push(
          "    origin: ssh",
          `    originName: ${JSON.stringify(deriveSshLabel(provider))}`,
        );
      }
      lines.push(...overrideLines(model));
      const apiKeyRef = providerApiKeyRef(provider, store);
      if (apiKeyRef) {
        lines.push(`    apiKey: ${apiKeyRef}`);
      }
    }
  }
  for (const preserved of preservedModels ?? []) {
    lines.push(
      ...stringifyYaml([preserved])
        .trimEnd()
        .split("\n")
        .map((line) => `  ${line}`),
    );
  }
  lines.push(
    "context:",
    "  - provider: folder",
    "  - provider: tree",
    "  - provider: web",
    "  - provider: docs",
  );
  if (docs?.length) {
    lines.push(stringifyYaml({ docs }).trimEnd());
  }
  if (experimental) {
    lines.push(stringifyYaml({ experimental }).trimEnd());
  }
  return lines.join("\n") + "\n";
}
