import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import {
  deriveSshLabel,
  providerKinds,
  providerSecretName,
  sanitizeModelOverrides,
  type AppConfigSettings,
  type ModelDetail,
  type ProviderSettingsEntry,
} from "./providerSettings.ts";
import { SecretStore, secretRef } from "./secretStore.ts";

/**
 * One-time importer for the deprecated global legacy config file.
 *
 * App settings are the source of truth. This module is the only
 * runtime code that reads the legacy file, and main calls it only
 * until a migration marker is stored in settings. After that the
 * legacy file is never read or written again: a malformed or later
 * changed legacy file is ignored, and the file is left untouched.
 *
 * Models, routes (apiBase, origin), roles, limits, capabilities,
 * docs, rules references and other top-level blocks move into app
 * settings. Secret references are preserved by name. Plaintext keys
 * move into the SecretStore when a keychain is available; otherwise
 * the key is skipped with a warning and never copied into settings.
 */

export interface LegacyMigrationMarker {
  version: 1;
  status: "done" | "absent" | "malformed";
  sourceHash?: string;
  warnings: string[];
  migratedAt: string;
}

export interface LegacyMigrationResult {
  marker: LegacyMigrationMarker;
  providers: ProviderSettingsEntry[];
  appConfig?: AppConfigSettings;
  changed: boolean;
}

const SECRET_REF = /^\$\{\{ secrets\.([A-Za-z0-9_./-]+) \}\}$/;
const ROLES = new Set([
  "chat",
  "autocomplete",
  "embed",
  "rerank",
  "edit",
  "apply",
  "summarize",
]);
const MODEL_EXTRA_KEYS = [
  "maxStopWords",
  "defaultCompletionOptions",
  "cacheBehavior",
  "requestOptions",
  "embedOptions",
  "chatOptions",
  "promptTemplates",
  "useLegacyCompletionsEndpoint",
  "useResponsesApi",
  "env",
  "autocompleteOptions",
  "modelOverrides",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedInt(value: unknown, max: number): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= max
    ? value
    : undefined;
}

/** Strip plaintext secret values anywhere in a migrated block. */
function sanitizeBlock(
  value: unknown,
  warnings: string[],
  path: string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item, i) =>
      sanitizeBlock(item, warnings, `${path}[${i}]`),
    );
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      typeof item === "string" &&
      item &&
      /^(apiKey|password|token|secret|accessKeyId|secretAccessKey)$/i.test(
        key,
      ) &&
      !SECRET_REF.test(item.trim())
    ) {
      warnings.push(
        `Skipped plaintext ${key} at ${path}; add it again in app settings so it is stored in the keychain.`,
      );
      continue;
    }
    out[key] = sanitizeBlock(item, warnings, `${path}.${key}`);
  }
  return out;
}

function modelDetail(
  entry: Record<string, unknown>,
  warnings: string[],
): ModelDetail {
  const extra: Record<string, unknown> = {};
  for (const key of MODEL_EXTRA_KEYS) {
    if (entry[key] !== undefined) {
      extra[key] = sanitizeBlock(entry[key], warnings, `model.${key}`);
    }
  }
  const roles = Array.isArray(entry.roles)
    ? entry.roles.filter(
        (r): r is string => typeof r === "string" && ROLES.has(r),
      )
    : undefined;
  const capabilities = Array.isArray(entry.capabilities)
    ? entry.capabilities.filter((c): c is string => typeof c === "string")
    : undefined;
  const completion = isRecord(entry.defaultCompletionOptions)
    ? entry.defaultCompletionOptions
    : undefined;
  return {
    ...(typeof entry.name === "string" ? { name: entry.name } : {}),
    ...(roles?.length ? { roles } : {}),
    ...(capabilities?.length ? { capabilities } : {}),
    ...(boundedInt(entry.contextLength ?? completion?.contextLength, 1048576)
      ? {
          contextLength: boundedInt(
            entry.contextLength ?? completion?.contextLength,
            1048576,
          ),
        }
      : {}),
    ...(boundedInt(completion?.maxTokens, 262144)
      ? { maxTokens: boundedInt(completion?.maxTokens, 262144) }
      : {}),
    ...(Object.keys(extra).length ? { extra } : {}),
  };
}

export async function migrateLegacyConfig(options: {
  /** Legacy file text, or undefined when the file is absent. */
  text: string | undefined;
  providers: ProviderSettingsEntry[];
  appConfig?: AppConfigSettings;
  store: SecretStore;
  makeId: () => string;
  now?: () => string;
}): Promise<LegacyMigrationResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const warnings: string[] = [];
  if (options.text === undefined) {
    return {
      marker: { version: 1, status: "absent", warnings, migratedAt: now() },
      providers: options.providers,
      appConfig: options.appConfig,
      changed: false,
    };
  }
  const sourceHash = createHash("sha256").update(options.text).digest("hex");
  let parsed: unknown;
  try {
    parsed = parseYaml(options.text);
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed)) {
    warnings.push(
      "Legacy global config was malformed and was ignored. App settings are the source of truth; add providers in Settings.",
    );
    return {
      marker: {
        version: 1,
        status: "malformed",
        sourceHash,
        warnings,
        migratedAt: now(),
      },
      providers: options.providers,
      appConfig: options.appConfig,
      changed: false,
    };
  }

  const providers = options.providers.map((p) => ({
    ...p,
    models: [...p.models],
    ...(p.modelDetails ? { modelDetails: { ...p.modelDetails } } : {}),
  }));
  const appConfig: AppConfigSettings = { ...(options.appConfig ?? {}) };
  if (typeof parsed.name === "string" && parsed.name !== "Continue Desktop") {
    appConfig.name ??= parsed.name;
  }
  for (const key of [
    "experimental",
    "requestOptions",
    "env",
    "metadata",
  ] as const) {
    if (isRecord(parsed[key]) && appConfig[key] === undefined) {
      appConfig[key] = sanitizeBlock(parsed[key], warnings, key) as Record<
        string,
        unknown
      >;
    }
  }
  for (const key of [
    "context",
    "data",
    "mcpServers",
    "rules",
    "prompts",
    "docs",
  ] as const) {
    if (
      Array.isArray(parsed[key]) &&
      parsed[key].length &&
      !appConfig[key]?.length
    ) {
      appConfig[key] = sanitizeBlock(parsed[key], warnings, key) as unknown[];
    }
  }

  const importedModels = [...(appConfig.importedModels ?? [])];
  const importedSeen = new Set(
    importedModels.map(
      (m) => `${m.provider}|${m.model}|${m.name}|${m.apiBase ?? ""}`,
    ),
  );
  const addImported = (entry: Record<string, unknown>) => {
    const identity = `${entry.provider}|${entry.model}|${entry.name}|${entry.apiBase ?? ""}`;
    if (importedSeen.has(identity)) return;
    importedSeen.add(identity);
    importedModels.push(entry);
  };

  const models = Array.isArray(parsed.models) ? parsed.models : [];
  for (const raw of models) {
    if (!isRecord(raw)) continue;
    if (typeof raw.uses === "string") {
      addImported(
        sanitizeBlock(raw, warnings, "model") as Record<string, unknown>,
      );
      continue;
    }
    const provider = typeof raw.provider === "string" ? raw.provider : "";
    const model = typeof raw.model === "string" ? raw.model : "";
    const name = typeof raw.name === "string" ? raw.name : model;
    if (!provider || !model) continue;
    const apiBase = typeof raw.apiBase === "string" ? raw.apiBase : undefined;
    const detail = modelDetail(raw, warnings);
    const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
    const refName = apiKey.match(SECRET_REF)?.[1];

    // Local Ollama autodetect is the built-in default route.
    if (
      provider === "ollama" &&
      model === "AUTODETECT" &&
      !apiBase &&
      raw.origin !== "ssh"
    ) {
      if (
        Object.keys(detail).length > 1 ||
        detail.roles ||
        detail.capabilities
      ) {
        appConfig.localModelDetail ??= detail;
      }
      continue;
    }

    // SSH routes belong to the SSH server saved in app settings.
    if (raw.origin === "ssh") {
      const originName =
        typeof raw.originName === "string" ? raw.originName : "";
      const sshProvider = providers.find(
        (p) =>
          p.ssh &&
          (deriveSshLabel(p) === originName || p.title.trim() === originName),
      );
      if (sshProvider) {
        if (model !== "AUTODETECT" && !sshProvider.models.includes(model)) {
          // Discovered names are data; keep them for disconnected listing
          // without pinning the route to explicit models.
          sshProvider.discoveredModels = [
            ...new Set([...(sshProvider.discoveredModels ?? []), model]),
          ];
        }
        if (model !== "AUTODETECT") {
          sshProvider.modelDetails = {
            ...(sshProvider.modelDetails ?? {}),
            [model]: detail,
          };
        } else if (isRecord(raw.modelOverrides)) {
          sshProvider.modelOverrides =
            sanitizeModelOverrides(
              raw.modelOverrides as ProviderSettingsEntry["modelOverrides"],
            ) ?? sshProvider.modelOverrides;
        }
        continue;
      }
      // No matching SSH server in settings: preserve the entry as
      // unavailable imported data instead of guessing a connection.
      addImported({
        ...(sanitizeBlock(raw, warnings, "model") as Record<string, unknown>),
        unavailable: true,
      });
      continue;
    }

    if (!providerKinds.has(provider)) {
      const entry = sanitizeBlock(raw, warnings, "model") as Record<
        string,
        unknown
      >;
      if (apiKey && !refName) {
        const secretName = `IMPORTED_${createHash("sha256")
          .update(`${provider}|${model}|${apiBase ?? ""}`)
          .digest("hex")
          .slice(0, 12)
          .toUpperCase()}_API_KEY`;
        if (options.store.canPersist) {
          const stored = await options.store.set(secretName, apiKey);
          entry.apiKey = stored.secretRef;
        } else {
          warnings.push(
            `Skipped plaintext key for ${name}: no system keychain is available. Add it again in app settings.`,
          );
          delete entry.apiKey;
        }
      }
      addImported(entry);
      continue;
    }

    // Group mappable models into a settings provider by route.
    let target = providers.find(
      (p) =>
        !p.ssh &&
        p.provider === provider &&
        (p.apiBase ?? undefined) === apiBase &&
        (refName
          ? p.secretRef === secretRef(refName) || p.secretRef === undefined
          : true),
    );
    if (!target) {
      target = {
        id: options.makeId(),
        provider,
        title:
          provider === "ollama"
            ? name.replace(/\s*\([^)]*\)\s*$/, "") || "Ollama"
            : name.replace(
                new RegExp(
                  `^${model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\((.*)\\)$`,
                ),
                "$1",
              ) || provider,
        models: [],
        ...(apiBase ? { apiBase } : {}),
      };
      providers.push(target);
    }
    if (model !== "AUTODETECT" && !target.models.includes(model)) {
      target.models.push(model);
    }
    if (model !== "AUTODETECT") {
      target.modelDetails = { ...(target.modelDetails ?? {}), [model]: detail };
    } else {
      target.modelDetails = {
        ...(target.modelDetails ?? {}),
        AUTODETECT: detail,
      };
      if (isRecord(raw.modelOverrides)) {
        target.modelOverrides =
          sanitizeModelOverrides(
            raw.modelOverrides as ProviderSettingsEntry["modelOverrides"],
          ) ?? target.modelOverrides;
      }
    }
    if (refName) {
      target.secretRef ??= secretRef(refName);
    } else if (apiKey) {
      if (options.store.canPersist) {
        const stored = await options.store.set(
          providerSecretName(target),
          apiKey,
        );
        target.secretRef = stored.secretRef;
      } else {
        warnings.push(
          `Skipped plaintext key for ${name}: no system keychain is available. Add it again in app settings.`,
        );
      }
    }
  }
  if (importedModels.length) appConfig.importedModels = importedModels;

  return {
    marker: {
      version: 1,
      status: "done",
      sourceHash,
      warnings,
      migratedAt: now(),
    },
    providers,
    appConfig,
    changed:
      JSON.stringify(providers) !== JSON.stringify(options.providers) ||
      JSON.stringify(appConfig) !== JSON.stringify(options.appConfig ?? {}),
  };
}
