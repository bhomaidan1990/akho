import * as fs from "fs";
import * as path from "path";
import * as YAML from "yaml";

import {
  editConfigFile,
  getConfigJsonPath,
  getConfigYamlPath,
  setConfigFilePermissions,
} from "../util/paths";
import type {
  CustomProviderError,
  CustomProviderTestResult,
  AddCustomProviderModelInput,
  AddCustomProviderModelResult,
  CustomProviderIdentity,
  CustomProviderModelInfo,
  UpdateCustomProviderModelInput,
  UpdateCustomProviderModelResult,
  RemoveCustomProviderModelResult,
} from "@continuedev/shared/contracts/customProvider";

/**
 * Custom OpenAI-compatible provider support for the Settings GUI.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0), specifically the
 * declarative/custom provider configuration GUI idea in
 * `ui/desktop/src/components/settings/providers/` (CustomProviderForm).
 * This is a clean-room TypeScript reimplementation in Continue's own
 * config/secrets model; no goose code or branding is used.
 *
 * Security invariant (PR-1.3 / ADR-06): a token entered in the GUI is
 * stored by the desktop main-process SecretStore (Electron safeStorage,
 * no plaintext fallback). This module only ever receives a
 * `${{ secrets.NAME }}` reference for config.yaml; a plaintext token
 * without a reference is refused rather than written to `.env`.
 * LocalPlatformClient resolves the reference from the engine env
 * injected by main (or an externally managed env var / legacy .env
 * entry awaiting explicit migration).
 */

export type * from "@continuedev/shared/contracts/customProvider";

const DEFAULT_TIMEOUT_MS = 10_000;

/** Normalize and validate an apiBase. Throws CustomProviderError-shaped. */
export function normalizeApiBase(apiBase: string): string {
  const trimmed = (apiBase ?? "").trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalidUrlError(apiBase);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalidUrlError(apiBase);
  }
  // Strip credentials/query/fragment: they must never land in config.yaml.
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

function invalidUrlError(apiBase: string): CustomProviderError {
  return {
    kind: "invalid_url",
    message: `Invalid API base URL: "${apiBase}". Expected an http(s) URL such as http://localhost:11434/v1`,
  };
}

/** GET endpoint for the OpenAI-compatible model list. */
export function modelsUrl(apiBase: string): string {
  const base = normalizeApiBase(apiBase);
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

function slugify(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

/** Small deterministic hash so same-named providers on different hosts
 * do not overwrite each other's secret. Not a security primitive. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).toUpperCase().padStart(8, "0").slice(0, 6);
}

/**
 * Deterministic secret (env var) name for a custom provider, e.g.
 * CUSTOM_MY_SERVER_A1B2C3_API_KEY. Derived from display name (falling
 * back to host) plus a hash of the normalized apiBase.
 */
export function secretNameForProvider(name: string, apiBase: string): string {
  const base = normalizeApiBase(apiBase);
  const slug = slugify(name) || slugify(new URL(base).hostname) || "PROVIDER";
  return `CUSTOM_${slug}_${shortHash(base)}_API_KEY`;
}

export function secretRefForName(secretName: string): string {
  return `\${{ secrets.${secretName} }}`;
}

export function classifyHttpStatus(status: number): CustomProviderError {
  if (status === 401 || status === 403) {
    return {
      kind: "auth",
      status,
      message: `Authentication failed (HTTP ${status}). Check the API token for this provider.`,
    };
  }
  if (status === 404) {
    return {
      kind: "not_found",
      status,
      message:
        "Model list endpoint not found (HTTP 404). Check the API base URL — it should point at an OpenAI-compatible API (usually ending in /v1).",
    };
  }
  return {
    kind: "http",
    status,
    message: `Provider returned HTTP ${status} when listing models.`,
  };
}

export function classifyFetchError(error: unknown): CustomProviderError {
  const err = error as { name?: string; message?: string; cause?: any };
  const causeCode = err?.cause?.code as string | undefined;
  if (
    err?.name === "AbortError" ||
    err?.name === "TimeoutError" ||
    causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
    causeCode === "ETIMEDOUT"
  ) {
    return {
      kind: "timeout",
      message:
        "Connection timed out. Check that the provider is running and the API base URL is reachable.",
    };
  }
  return {
    kind: "network",
    message: `Could not reach the provider${causeCode ? ` (${causeCode})` : ""}. Check the API base URL and that the server is running.`,
  };
}

/** Parse an OpenAI-compatible GET /v1/models payload into model ids. */
export function parseModelsResponse(payload: unknown): string[] {
  const list = (payload as any)?.data ?? (payload as any)?.models ?? payload;
  if (!Array.isArray(list)) {
    return [];
  }
  const ids = list
    .map((entry: any) =>
      typeof entry === "string" ? entry : (entry?.id ?? entry?.name),
    )
    .filter((id: unknown): id is string => typeof id === "string" && !!id);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

function redact(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

export async function testCustomProviderConnection(
  input: { apiBase: string; apiKey?: string; timeoutMs?: number },
  fetchFn: typeof fetch = fetch,
): Promise<CustomProviderTestResult> {
  let url: string;
  try {
    url = modelsUrl(input.apiBase);
  } catch (error) {
    return { ok: false, models: [], error: error as CustomProviderError };
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = classifyHttpStatus(response.status);
      // Best-effort body snippet for diagnosis, token redacted.
      try {
        const body = redact(
          (await response.text()).slice(0, 200),
          input.apiKey,
        );
        if (body.trim()) {
          error.message = `${error.message} Server said: ${body.trim()}`;
        }
      } catch {
        // ignore body read failures
      }
      return { ok: false, models: [], error };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        models: [],
        error: {
          kind: "invalid_response",
          message:
            "Provider responded but did not return JSON. Is this an OpenAI-compatible API base?",
        },
      };
    }
    return { ok: true, models: parseModelsResponse(payload) };
  } catch (error) {
    return { ok: false, models: [], error: classifyFetchError(error) };
  } finally {
    clearTimeout(timer);
  }
}

function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let i = 1;
  while (taken.has(`${base} (${i})`)) i++;
  return `${base} (${i})`;
}

/**
 * Add a custom OpenAI-compatible model to config.yaml (preferred,
 * comments/order preserved via the YAML document API) or config.json.
 * Config only ever receives the `${{ secrets.NAME }}` reference; the
 * token itself lives in the desktop SecretStore.
 */
export function addCustomProviderModel(
  input: AddCustomProviderModelInput,
): AddCustomProviderModelResult {
  const requestedName = input.name.trim() || input.model.trim();
  let apiBase: string;
  try {
    apiBase = normalizeApiBase(input.apiBase);
  } catch (error) {
    return {
      added: false,
      name: requestedName,
      hasKey: false,
      error: (error as CustomProviderError).message,
    };
  }
  if (!input.model.trim()) {
    return {
      added: false,
      name: requestedName,
      hasKey: false,
      error: "Model id is required",
    };
  }

  let secretName: string | undefined;
  let secretRef: string | undefined;
  if (input.secretRef) {
    // Desktop main already stored the token in SecretStore; config
    // receives only the reference (PR-A secret-ref behavior, kept).
    secretName =
      input.secretName ?? secretNameForProvider(requestedName, apiBase);
    if (input.secretRef !== secretRefForName(secretName)) {
      return {
        added: false,
        name: requestedName,
        hasKey: false,
        error: "secretRef does not match secretName; model not added",
      };
    }
    secretRef = input.secretRef;
  } else if (input.apiKey) {
    // Deny: no plaintext fallback to .env or config (ADR-06).
    return {
      added: false,
      name: requestedName,
      hasKey: false,
      error:
        "Refusing to store a plaintext API token. Add the provider from " +
        "the desktop app so the token goes to the system keychain, or " +
        "reference an environment variable with ${{ secrets.NAME }}.",
    };
  }

  const modelEntry: Record<string, unknown> = {
    name: requestedName,
    provider: "openai",
    model: input.model.trim(),
    apiBase,
    ...(secretRef ? { apiKey: secretRef } : {}),
    ...(input.contextLength && input.contextLength > 0
      ? { contextLength: Math.floor(input.contextLength) }
      : {}),
    roles: ["chat", "edit", "apply"],
  };

  // getConfigYamlPath() creates a default config.yaml when neither
  // config file exists, so this also covers first-run.
  const yamlPath = getConfigYamlPath();
  if (fs.existsSync(yamlPath)) {
    const doc = YAML.parseDocument(fs.readFileSync(yamlPath, "utf8"));
    const existing: any[] = doc.toJSON()?.models ?? [];
    const duplicate = existing.find(
      (m) =>
        m?.provider === "openai" &&
        m?.model === modelEntry.model &&
        m?.apiBase === apiBase,
    );
    if (duplicate) {
      return {
        added: false,
        name: duplicate.name ?? requestedName,
        hasKey: Boolean(secretRef || duplicate.apiKey),
        secretName,
        secretRef,
        error:
          "This model from this API base is already in config.yaml" +
          (secretName
            ? "; the stored token was updated in the keychain."
            : "."),
      };
    }
    modelEntry.name = uniqueName(
      requestedName,
      new Set(existing.map((m) => m?.name).filter(Boolean)),
    );
    if (!doc.has("models")) {
      doc.set("models", []);
    }
    doc.addIn(["models"], modelEntry);
    fs.writeFileSync(yamlPath, doc.toString());
    setConfigFilePermissions(yamlPath);
    return {
      added: true,
      name: modelEntry.name as string,
      hasKey: Boolean(secretRef),
      secretName,
      secretRef,
    };
  }

  // Legacy config.json: same secret-ref rule (never plaintext), even
  // though secret templating is a config.yaml feature.
  let finalName = requestedName;
  let added = false;
  editConfigFile(
    (config) => {
      const models = config.models ?? [];
      if (
        models.some(
          (m: any) =>
            m.provider === "openai" &&
            m.model === modelEntry.model &&
            m.apiBase === apiBase,
        )
      ) {
        return config;
      }
      finalName = uniqueName(
        requestedName,
        new Set(models.map((m: any) => m.title).filter(Boolean)),
      );
      added = true;
      return {
        ...config,
        models: [
          ...models,
          {
            title: finalName,
            provider: "openai",
            model: modelEntry.model as string,
            apiBase,
            ...(secretRef ? { apiKey: secretRef } : {}),
            ...(modelEntry.contextLength
              ? { contextLength: modelEntry.contextLength as number }
              : {}),
          } as any,
        ],
      };
    },
    (config) => config,
  );
  return {
    added,
    name: finalName,
    hasKey: Boolean(secretRef),
    secretName,
    secretRef,
    ...(added
      ? {}
      : { error: "This model from this API base is already in config." }),
  };
}

/* ------------------------------------------------------------------ */
/* Phase 3 slice 3A: list / edit / remove custom providers             */
/* ------------------------------------------------------------------ */

const SECRET_REF_NAME_RE = /^\$\{\{\s*secrets\.([A-Za-z0-9_./-]+)\s*\}\}$/;

/** Secret name inside a `${{ secrets.NAME }}` value, or undefined. */
export function parseSecretRefName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return SECRET_REF_NAME_RE.exec(value.trim())?.[1];
}

function isCustomEntry(entry: any): boolean {
  return (
    entry?.provider === "openai" &&
    typeof entry?.apiBase === "string" &&
    entry.apiBase.trim() !== "" &&
    typeof entry?.model === "string"
  );
}

function entryName(entry: any): string {
  return String(entry?.name ?? entry?.title ?? "");
}

function sameApiBase(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  try {
    return normalizeApiBase(a) === normalizeApiBase(b);
  } catch {
    return a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");
  }
}

function matchesIdentity(entry: any, identity: CustomProviderIdentity) {
  return (
    isCustomEntry(entry) &&
    entryName(entry) === identity.name &&
    entry.model === identity.model &&
    sameApiBase(entry.apiBase, identity.apiBase)
  );
}

function toInfo(entry: any): CustomProviderModelInfo {
  const apiKey = typeof entry.apiKey === "string" ? entry.apiKey.trim() : "";
  return {
    name: entryName(entry),
    model: entry.model,
    apiBase: entry.apiBase,
    ...(typeof entry.contextLength === "number" && entry.contextLength > 0
      ? { contextLength: entry.contextLength }
      : {}),
    hasKey: apiKey !== "",
    ...(apiKey !== "" && !parseSecretRefName(apiKey)
      ? { plaintextKey: true }
      : {}),
  };
}

interface LoadedConfig {
  kind: "yaml" | "json";
  path: string;
  /** YAML document (comments preserved) when kind is yaml. */
  doc?: ReturnType<typeof YAML.parseDocument>;
  /** Parsed config object when kind is json. */
  json?: any;
  models: any[];
}

function loadPrimaryConfig(): LoadedConfig {
  const yamlPath = getConfigYamlPath();
  if (fs.existsSync(yamlPath)) {
    const doc = YAML.parseDocument(fs.readFileSync(yamlPath, "utf8"));
    return {
      kind: "yaml",
      path: yamlPath,
      doc,
      models: doc.toJSON()?.models ?? [],
    };
  }
  const jsonPath = getConfigJsonPath();
  const json = fs.existsSync(jsonPath)
    ? JSON.parse(fs.readFileSync(jsonPath, "utf8"))
    : { models: [] };
  return { kind: "json", path: jsonPath, json, models: json.models ?? [] };
}

function writeLoadedConfig(loaded: LoadedConfig): string {
  const content =
    loaded.kind === "yaml"
      ? loaded.doc!.toString()
      : JSON.stringify(loaded.json, null, 2) + "\n";
  fs.writeFileSync(loaded.path, content);
  setConfigFilePermissions(loaded.path);
  return content;
}

/**
 * Secret names from `candidates` that the written config no longer
 * references anywhere (models, MCP, …), so main can delete exactly
 * those from the SecretStore. A secret shared with another entry is
 * kept. Only the primary config file is scanned.
 */
function unreferencedSecrets(
  candidates: (string | undefined)[],
  writtenContent: string,
): string[] {
  return [...new Set(candidates.filter(Boolean) as string[])].filter(
    (name) => !writtenContent.includes(`secrets.${name}`),
  );
}

/** Custom providers in the primary config, hasKey only (no values/refs). */
export function listCustomProviderModels(): CustomProviderModelInfo[] {
  return loadPrimaryConfig().models.filter(isCustomEntry).map(toInfo);
}

/**
 * Edit one custom-provider entry in place. Key semantics: omit apiKey
 * to keep the current key (secretRef or legacy plaintext, untouched —
 * migration stays explicit), pass secretName/secretRef (stored by
 * desktop main) to rotate, or clearKey to drop the key. A plaintext
 * apiKey without a reference is denied and nothing is written.
 */
export function updateCustomProviderModel(
  input: UpdateCustomProviderModelInput,
): UpdateCustomProviderModelResult {
  const fail = (error: string): UpdateCustomProviderModelResult => ({
    updated: false,
    name: input.original?.name ?? "",
    hasKey: false,
    error,
  });
  const name = input.name?.trim() || input.model?.trim() || "";
  let apiBase: string;
  try {
    apiBase = normalizeApiBase(input.apiBase);
  } catch (error) {
    return fail((error as CustomProviderError).message);
  }
  if (!input.model?.trim()) return fail("Model id is required");
  if (input.clearKey && (input.apiKey || input.secretRef)) {
    return fail("clearKey cannot be combined with a new API token");
  }
  let secretName: string | undefined;
  let secretRef: string | undefined;
  if (input.secretRef) {
    secretName = input.secretName ?? secretNameForProvider(name, apiBase);
    if (input.secretRef !== secretRefForName(secretName)) {
      return fail("secretRef does not match secretName; model not updated");
    }
    secretRef = input.secretRef;
  } else if (input.apiKey) {
    return fail(
      "Refusing to store a plaintext API token. Edit the provider from " +
        "the desktop app so the token goes to the system keychain, or " +
        "reference an environment variable with ${{ secrets.NAME }}.",
    );
  }

  const loaded = loadPrimaryConfig();
  const index = loaded.models.findIndex((m) =>
    matchesIdentity(m, input.original),
  );
  if (index < 0) {
    return fail("That custom provider is no longer in config; nothing changed");
  }
  const current = loaded.models[index];
  if (
    typeof current.apiKey === "string" &&
    current.apiKey.trim() &&
    typeof current.apiBase === "string" &&
    !secretRef &&
    !input.clearKey &&
    new URL(normalizeApiBase(current.apiBase)).origin !==
      new URL(apiBase).origin
  ) {
    return fail(
      "The server address changed. Enter the API token for the new server, or remove the stored key: it is not sent to a new address.",
    );
  }
  const model = input.model.trim();
  const clash = loaded.models.some(
    (m, i) =>
      i !== index &&
      ((isCustomEntry(m) &&
        m.model === model &&
        sameApiBase(m.apiBase, apiBase)) ||
        entryName(m) === name),
  );
  if (clash) {
    return fail(
      "Another model already uses that name, or that model from this API base; nothing changed",
    );
  }

  const previousSecretName = parseSecretRefName(current.apiKey);
  const next: Record<string, unknown> = { ...current };
  if (loaded.kind === "yaml") {
    next.name = name;
    delete next.title;
  } else {
    next.title = name;
    delete next.name;
  }
  next.provider = "openai";
  next.model = model;
  next.apiBase = apiBase;
  if (input.contextLength !== undefined) {
    if (input.contextLength && input.contextLength > 0) {
      next.contextLength = Math.floor(input.contextLength);
    } else {
      delete next.contextLength;
    }
  }
  if (input.clearKey) {
    delete next.apiKey;
  } else if (secretRef) {
    next.apiKey = secretRef;
  }
  // Otherwise apiKey is carried over byte-for-byte: a secretRef keeps
  // resolving after a rename, and a legacy plaintext key is neither
  // silently migrated nor dropped (explicit migration, ADR-06).

  if (loaded.kind === "yaml") {
    loaded.doc!.setIn(["models", index], next);
  } else {
    loaded.json.models[index] = next;
  }
  const written = writeLoadedConfig(loaded);
  const removedSecretNames = unreferencedSecrets(
    [previousSecretName === secretName ? undefined : previousSecretName],
    written,
  );
  return {
    updated: true,
    name,
    hasKey: typeof next.apiKey === "string" && next.apiKey.trim() !== "",
    secretName,
    secretRef,
    ...(removedSecretNames.length ? { removedSecretNames } : {}),
  };
}

/**
 * Remove one custom-provider entry. Returns the secret name main must
 * delete from the SecretStore when nothing else in config references
 * it. Unknown identity: removed=false, nothing written, no secret
 * named for deletion.
 */
export function removeCustomProviderModel(
  identity: CustomProviderIdentity,
): RemoveCustomProviderModelResult {
  const loaded = loadPrimaryConfig();
  const index = loaded.models.findIndex((m) => matchesIdentity(m, identity));
  if (index < 0) {
    return {
      removed: false,
      name: identity?.name ?? "",
      hasKey: false,
      error: "That custom provider is no longer in config; nothing changed",
    };
  }
  const previousSecretName = parseSecretRefName(loaded.models[index].apiKey);
  if (loaded.kind === "yaml") {
    loaded.doc!.deleteIn(["models", index]);
  } else {
    loaded.json.models.splice(index, 1);
  }
  const written = writeLoadedConfig(loaded);
  const removedSecretNames = unreferencedSecrets([previousSecretName], written);
  return {
    removed: true,
    name: identity.name,
    hasKey: false,
    ...(removedSecretNames.length ? { removedSecretNames } : {}),
  };
}
