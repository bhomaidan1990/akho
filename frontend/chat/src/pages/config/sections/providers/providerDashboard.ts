import type { ModelDescription } from "@continuedev/shared";
import type { ModelRole } from "@continuedev/shared/config/yaml-schema/browser";
import type {
  ProviderModelUsage,
  ProviderUsageDay,
} from "@continuedev/shared/contracts/providerUsage";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";
import {
  classifyModelLocation,
  ModelLocation,
} from "../../../../components/modelSelection/modelLocation";

/**
 * Pure view-model for the Providers dashboard (CCS-inspired provider
 * health/quota/usage visualization, adapted to what Continue actually
 * knows).
 *
 * Sources, and only these:
 * - Config: the serialized models already in the GUI store. They carry
 *   `hasKey` / `configurationStatus` only — never a secret value — and
 *   this module never reads `apiKey` even if a payload carried one.
 * - Usage: `stats/getProviderUsage`, aggregated from the local
 *   `tokens_generated` sqlite table. No second store.
 *
 * Health is configuration status, not a live probe: a "valid" config
 * is labelled "Configured — not probed", never "Healthy". Quota, cost
 * and last-error are not reported by providers to Continue, so they
 * are labelled unknown rather than estimated. Routing is the config
 * order of chat models, read-only; there is no OAuth proxy and no
 * automatic failover implied by this view.
 */

export const PROVIDER_DASHBOARD_ROLES: ModelRole[] = [
  "chat",
  "autocomplete",
  "edit",
  "apply",
  "embed",
  "rerank",
  "summarize",
];

export interface DashboardModel {
  title: string;
  provider: string;
  model: string;
  apiBase?: string;
  origin?: "ssh";
  originName?: string;
  roles: ModelRole[];
  /** True when this model is the selected chat model. */
  isSelectedChat: boolean;
  hasKey?: boolean;
  configurationStatus?: LLMConfigurationStatuses;
  location: ModelLocation;
  /** Recorded usage joined by provider+model; undefined = none recorded. */
  usage?: ProviderModelUsage;
}

export type ProviderHealth =
  { kind: "configured"; label: string } | { kind: "incomplete"; label: string };

export interface ProviderGroup {
  /** provider + apiBase: same provider on two endpoints = two cards. */
  key: string;
  provider: string;
  apiBase?: string;
  origin?: "ssh";
  originName?: string;
  location: ModelLocation;
  models: DashboardModel[];
  health: ProviderHealth;
  /** "stored" | "none" | "unknown" — presence only, never a value. */
  keyStatus: "stored" | "none" | "unknown";
  keyStatusLabel: string;
  /** Summed recorded usage; undefined when no model has any recorded. */
  usage?: {
    promptTokens: number;
    generatedTokens: number;
    totalTokens: number;
    requests: number;
    lastUsedAt?: string;
    daily: ProviderUsageDay[];
  };
  /** Share of all recorded tokens (0..1); undefined without usage. */
  usageShare?: number;
}

export interface ProviderDashboard {
  groups: ProviderGroup[];
  /** Chat models in config order — the read-only routing view. */
  routing: DashboardModel[];
  totals: {
    providers: number;
    models: number;
    requests: number;
    totalTokens: number;
    lastUsedAt?: string;
  };
  /** Recorded usage whose provider/model matches no configured model. */
  orphanUsage: ProviderModelUsage[];
  /**
   * True when one usage row matched the same provider+model on more
   * than one endpoint: usage is recorded without an endpoint, so it
   * cannot be attributed to a single card.
   */
  usageAmbiguous: boolean;
}

function modelKey(m: {
  provider: string;
  model: string;
  apiBase?: string;
  title: string;
}): string {
  return `${m.provider}\n${m.model}\n${m.apiBase ?? ""}\n${m.title}`;
}

function usageKey(provider: string, model: string): string {
  return `${provider}\n${model}`;
}

function healthFor(models: DashboardModel[]): ProviderHealth {
  const missingKey = models.some(
    (m) => m.configurationStatus === LLMConfigurationStatuses.MISSING_API_KEY,
  );
  const missingSecret = models.some(
    (m) =>
      m.configurationStatus === LLMConfigurationStatuses.MISSING_ENV_SECRET,
  );
  if (missingKey || missingSecret) {
    const parts = [
      missingKey ? "missing API key" : null,
      missingSecret ? "missing env secret" : null,
    ].filter(Boolean);
    return {
      kind: "incomplete",
      label: `Configuration incomplete — ${parts.join(", ")}`,
    };
  }
  return { kind: "configured", label: "Configured — not probed" };
}

function keyStatusFor(models: DashboardModel[]): {
  keyStatus: ProviderGroup["keyStatus"];
  keyStatusLabel: string;
} {
  if (models.some((m) => m.hasKey === true)) {
    return { keyStatus: "stored", keyStatusLabel: "Key stored" };
  }
  if (models.every((m) => m.hasKey === false)) {
    return { keyStatus: "none", keyStatusLabel: "No key configured" };
  }
  return {
    keyStatus: "unknown",
    keyStatusLabel: "Key status unknown / not applicable",
  };
}

export function buildProviderDashboard(input: {
  modelsByRole: Record<ModelRole, ModelDescription[]>;
  selectedChatModel?: ModelDescription | null;
  usage: ProviderModelUsage[];
}): ProviderDashboard {
  const usageByKey = new Map<string, ProviderModelUsage>();
  for (const row of input.usage) {
    usageByKey.set(usageKey(row.provider, row.model), row);
  }
  const matchedUsageKeys = new Set<string>();
  let usageAmbiguous = false;

  // Dedupe models across roles, preserving first-appearance order.
  // Chat is scanned first, so chat models keep exact config order and
  // models that only serve other roles are appended after them.
  const deduped = new Map<string, DashboardModel>();
  for (const role of PROVIDER_DASHBOARD_ROLES) {
    for (const m of input.modelsByRole[role] ?? []) {
      const key = modelKey(m);
      const existing = deduped.get(key);
      if (existing) {
        if (!existing.roles.includes(role)) {
          existing.roles.push(role);
        }
        continue;
      }
      // Usage is logged under providerName; config `provider` is that
      // same name, with underlyingProviderName as a fallback alias.
      let usage = usageByKey.get(usageKey(m.provider, m.model));
      if (!usage && m.underlyingProviderName !== m.provider) {
        usage = usageByKey.get(usageKey(m.underlyingProviderName, m.model));
      }
      if (usage) {
        const key = usageKey(usage.provider, usage.model);
        if (matchedUsageKeys.has(key)) {
          usageAmbiguous = true;
        }
        matchedUsageKeys.add(key);
      }
      deduped.set(key, {
        title: m.title,
        provider: m.provider,
        model: m.model,
        apiBase: m.apiBase,
        origin: m.origin,
        originName: m.originName,
        roles: [role],
        isSelectedChat:
          input.selectedChatModel != null &&
          modelKey(input.selectedChatModel) === key,
        hasKey: m.hasKey,
        configurationStatus: m.configurationStatus,
        location: classifyModelLocation(
          m.provider,
          m.apiBase,
          m.title,
          m.origin,
          m.originName,
        ),
        usage,
      });
    }
  }
  const models = [...deduped.values()];

  // Routing: chat models in config order (read-only).
  const routing = (input.modelsByRole.chat ?? [])
    .map((m) => deduped.get(modelKey(m)))
    .filter((m): m is DashboardModel => m !== undefined);

  // Group by provider + endpoint, preserving first-appearance order.
  const groupsByKey = new Map<string, ProviderGroup>();
  for (const model of models) {
    const key = `${model.provider}\n${model.apiBase ?? ""}\n${model.origin ?? ""}\n${model.originName ?? ""}`;
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        key,
        provider: model.provider,
        apiBase: model.apiBase,
        origin: model.origin,
        originName: model.originName,
        location: model.location,
        models: [],
        health: { kind: "configured", label: "" },
        keyStatus: "unknown",
        keyStatusLabel: "",
      };
      groupsByKey.set(key, group);
    }
    group.models.push(model);
  }

  const totalRecordedTokens = input.usage.reduce(
    (sum, row) => sum + row.totalTokens,
    0,
  );

  const groups = [...groupsByKey.values()];
  for (const group of groups) {
    group.health = healthFor(group.models);
    Object.assign(group, keyStatusFor(group.models));

    const withUsage = group.models.filter((m) => m.usage);
    if (withUsage.length > 0) {
      const dailyByDay = new Map<string, ProviderUsageDay>();
      let promptTokens = 0;
      let generatedTokens = 0;
      let requests = 0;
      let lastUsedAt: string | undefined;
      for (const m of withUsage) {
        const u = m.usage!;
        promptTokens += u.promptTokens;
        generatedTokens += u.generatedTokens;
        requests += u.requests;
        if (u.lastUsedAt && (!lastUsedAt || u.lastUsedAt > lastUsedAt)) {
          lastUsedAt = u.lastUsedAt;
        }
        for (const day of u.daily) {
          const existing = dailyByDay.get(day.day);
          if (existing) {
            existing.promptTokens += day.promptTokens;
            existing.generatedTokens += day.generatedTokens;
            existing.totalTokens += day.totalTokens;
          } else {
            dailyByDay.set(day.day, { ...day });
          }
        }
      }
      const totalTokens = promptTokens + generatedTokens;
      group.usage = {
        promptTokens,
        generatedTokens,
        totalTokens,
        requests,
        lastUsedAt,
        daily: [...dailyByDay.values()].sort((a, b) =>
          a.day.localeCompare(b.day),
        ),
      };
      group.usageShare =
        totalRecordedTokens > 0 ? totalTokens / totalRecordedTokens : 0;
    }
  }

  const orphanUsage = input.usage.filter(
    (row) => !matchedUsageKeys.has(usageKey(row.provider, row.model)),
  );

  const lastUsedAt = input.usage.reduce<string | undefined>(
    (latest, row) =>
      row.lastUsedAt && (!latest || row.lastUsedAt > latest)
        ? row.lastUsedAt
        : latest,
    undefined,
  );

  return {
    groups,
    routing,
    totals: {
      providers: groups.length,
      models: models.length,
      requests: input.usage.reduce((sum, row) => sum + row.requests, 0),
      totalTokens: totalRecordedTokens,
      lastUsedAt,
    },
    orphanUsage,
    usageAmbiguous,
  };
}

/** Honest unknowns: never estimated, never fetched from the provider. */
export const UNKNOWN_QUOTA_LABEL =
  "Quota: Unknown — providers do not report quota to Continue";
export const UNKNOWN_COST_LABEL =
  "Cost: Unknown — no pricing data; recorded tokens only";
export const UNKNOWN_LAST_ERROR_LABEL =
  "Last error: Not recorded — Continue does not persist provider errors";
