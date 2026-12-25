import type { ProviderModelUsage } from "@continuedev/shared/contracts/providerUsage";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { ModelLocationBadge } from "../../../../components/modelSelection/ModelLocationBadge";
import { Button, Card } from "../../../../components/ui";
import { IdeMessengerContext } from "../../../../context/IdeMessenger";
import { useAppSelector } from "../../../../redux/hooks";
import { ConfigHeader } from "../../components/ConfigHeader";
import {
  buildProviderDashboard,
  ProviderGroup,
  UNKNOWN_COST_LABEL,
  UNKNOWN_LAST_ERROR_LABEL,
  UNKNOWN_QUOTA_LABEL,
} from "./providerDashboard";

/**
 * Providers dashboard: CCS-inspired provider health/quota/usage
 * visualization over data Continue already has — config (hasKey /
 * configurationStatus only, never secret values) and recorded usage
 * from the local tokens_generated table via stats/getProviderUsage.
 *
 * Honesty rules: health is configuration status, not a live probe;
 * quota, cost, and last-error are labelled unknown/not recorded
 * instead of estimated; routing is the read-only config order of
 * chat models. No OAuth proxy, no second store, no invented numbers.
 * A failed usage request shows usage as unknown, never as zero.
 */

function formatTokens(n: number): string {
  return n.toLocaleString();
}

function formatLastUsed(iso?: string): string {
  if (!iso) {
    return "Never recorded";
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function Sparkline({ group }: { group: ProviderGroup }) {
  const daily = group.usage?.daily ?? [];
  const max = Math.max(1, ...daily.map((d) => d.totalTokens));
  const width = 140;
  const height = 36;
  const barWidth = daily.length > 0 ? width / daily.length : width;
  const summary = daily
    .map((d) => `${d.day}: ${formatTokens(d.totalTokens)} tokens`)
    .join(", ");
  return (
    <svg
      data-testid="provider-sparkline"
      role="img"
      aria-label={`Recorded tokens per day, last ${daily.length} days. ${summary}`}
      width={width}
      height={height}
      className="shrink-0"
    >
      {daily.map((day, i) => {
        const barHeight =
          day.totalTokens === 0
            ? 1
            : Math.max(2, (day.totalTokens / max) * (height - 2));
        return (
          <rect
            key={day.day}
            x={i * barWidth + 1}
            y={height - barHeight}
            width={Math.max(1, barWidth - 2)}
            height={barHeight}
            rx={1}
            className={
              day.totalTokens === 0
                ? "fill-current opacity-20"
                : "fill-current opacity-70"
            }
          >
            <title>{`${day.day}: ${formatTokens(day.totalTokens)} tokens (${formatTokens(day.promptTokens)} prompt, ${formatTokens(day.generatedTokens)} generated)`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

function ProviderCard({
  group,
  usageKnown,
}: {
  group: ProviderGroup;
  usageKnown: boolean;
}) {
  const sharePercent =
    group.usageShare !== undefined
      ? Math.round(group.usageShare * 1000) / 10
      : undefined;
  return (
    <Card data-testid={`provider-card-${group.provider}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-sm font-semibold">
          {group.location.providerLabel}
        </h3>
        <ModelLocationBadge
          provider={group.provider}
          apiBase={group.apiBase}
          origin={group.origin}
          originName={group.originName}
        />
        <span
          data-testid="provider-health"
          className={
            group.health.kind === "incomplete"
              ? "text-xs font-medium text-warning"
              : "text-xs text-description-muted"
          }
        >
          {group.health.label}
        </span>
        <span className="ml-auto text-xs text-description-muted">
          {group.keyStatusLabel}
        </span>
      </div>

      {group.apiBase && (
        <p className="m-0 mt-1 break-all text-xs text-description-muted">
          {group.apiBase}
        </p>
      )}

      <ul className="m-0 mt-2 list-none space-y-1 p-0">
        {group.models.map((model) => (
          <li
            key={`${model.title}\n${model.model}`}
            className="flex flex-wrap items-center gap-2 text-xs"
          >
            <span className="font-medium">{model.title}</span>
            <span className="text-description-muted">{model.model}</span>
            <span className="text-description-muted">
              {model.roles.join(", ")}
            </span>
            {model.isSelectedChat && (
              <span className="rounded-full border border-solid border-description px-1.5 py-px text-[10px] font-medium">
                Selected chat model
              </span>
            )}
            <span className="ml-auto text-description-muted">
              {!usageKnown
                ? "Usage unknown"
                : model.usage
                  ? `${formatTokens(model.usage.totalTokens)} tokens · ${formatTokens(model.usage.requests)} requests`
                  : "No recorded usage"}
            </span>
          </li>
        ))}
      </ul>

      <div className="mt-3 flex flex-wrap items-end gap-4">
        <div className="min-w-0">
          {!usageKnown ? (
            <p className="m-0 text-xs text-warning">
              Recorded usage could not be loaded — shown as unknown, not zero.
            </p>
          ) : group.usage ? (
            <>
              <p className="m-0 text-xs">
                <span className="font-semibold">
                  {formatTokens(group.usage.totalTokens)} tokens
                </span>{" "}
                <span className="text-description-muted">
                  ({formatTokens(group.usage.promptTokens)} prompt ·{" "}
                  {formatTokens(group.usage.generatedTokens)} generated) ·{" "}
                  {formatTokens(group.usage.requests)} requests · last used{" "}
                  {formatLastUsed(group.usage.lastUsedAt)}
                </span>
              </p>
              {sharePercent !== undefined && (
                <div className="mt-1 flex items-center gap-2">
                  <div
                    className="h-1.5 w-36 overflow-hidden rounded-full border border-solid border-description"
                    role="img"
                    aria-label={`${sharePercent}% of all recorded tokens`}
                  >
                    <div
                      className="h-full rounded-full bg-current opacity-60"
                      style={{ width: `${Math.min(100, sharePercent)}%` }}
                    />
                  </div>
                  <span className="text-[11px] text-description-muted">
                    {sharePercent}% of recorded tokens
                  </span>
                </div>
              )}
            </>
          ) : (
            <p className="m-0 text-xs text-description-muted">
              No recorded usage for this provider yet.
            </p>
          )}
        </div>
        {usageKnown && group.usage && (
          <div className="ml-auto text-description">
            <Sparkline group={group} />
            <p className="m-0 text-right text-[10px] text-description-muted">
              Last {group.usage.daily.length} days (UTC)
            </p>
          </div>
        )}
      </div>

      <p className="m-0 mt-2 text-[11px] text-description-muted">
        {UNKNOWN_QUOTA_LABEL} · {UNKNOWN_COST_LABEL} ·{" "}
        {UNKNOWN_LAST_ERROR_LABEL}
      </p>
    </Card>
  );
}

export function ProvidersSection() {
  const ideMessenger = useContext(IdeMessengerContext);
  const config = useAppSelector((state) => state.config.config);
  // null = not loaded / failed: usage is unknown, never shown as zero.
  const [usage, setUsage] = useState<ProviderModelUsage[] | null>(null);
  const [usageError, setUsageError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const result = await ideMessenger.request(
        "stats/getProviderUsage",
        undefined,
      );
      if (result.status === "success") {
        setUsage(result.content);
        setUsageError(false);
      } else {
        setUsage(null);
        setUsageError(true);
      }
    } catch {
      setUsage(null);
      setUsageError(true);
    } finally {
      setRefreshing(false);
    }
  }, [ideMessenger]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const dashboard = useMemo(
    () =>
      buildProviderDashboard({
        modelsByRole: config.modelsByRole,
        selectedChatModel: config.selectedModelByRole.chat,
        usage: usage ?? [],
      }),
    [config.modelsByRole, config.selectedModelByRole.chat, usage],
  );
  const usageKnown = usage !== null;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <ConfigHeader
          title="Providers"
          subtext="Configured providers, recorded usage, and config-order routing. Health is configuration status (not a live probe); quota, cost, and last error are unknown unless a provider reports them — Continue does not estimate them."
          showAddButton={false}
          className="mb-0"
        />
        <Button
          type="button"
          variant="outline"
          disabled={refreshing}
          onClick={() => void refresh()}
          className="shrink-0 whitespace-nowrap"
        >
          {refreshing ? "Refreshing…" : "Refresh usage"}
        </Button>
      </div>

      {usageError && (
        <p className="m-0 text-xs text-warning" role="alert">
          Recorded usage could not be loaded from the local stats database.
          Provider configuration is still shown; usage is unknown, not zero.
        </p>
      )}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          { label: "Providers", value: String(dashboard.totals.providers) },
          { label: "Models", value: String(dashboard.totals.models) },
          {
            label: "Recorded requests",
            value: usageKnown
              ? formatTokens(dashboard.totals.requests)
              : "Unknown",
          },
          {
            label: "Recorded tokens",
            value: usageKnown
              ? formatTokens(dashboard.totals.totalTokens)
              : "Unknown",
          },
        ].map((stat) => (
          <Card key={stat.label}>
            <p className="m-0 text-lg font-semibold">{stat.value}</p>
            <p className="m-0 text-[11px] text-description-muted">
              {stat.label}
            </p>
          </Card>
        ))}
      </div>
      {usageKnown && dashboard.totals.lastUsedAt && (
        <p className="m-0 text-xs text-description-muted">
          Last recorded request: {formatLastUsed(dashboard.totals.lastUsedAt)}
        </p>
      )}
      {dashboard.usageAmbiguous && (
        <p className="m-0 text-xs text-description-muted">
          Note: usage is recorded by provider and model without an endpoint, so
          the same model configured on multiple endpoints shares one recorded
          usage total across its cards.
        </p>
      )}

      {dashboard.groups.length === 0 ? (
        <Card>
          <p className="m-0 text-sm text-description">
            No models configured yet. Add a model in the Models tab and it will
            appear here with its recorded usage.
          </p>
        </Card>
      ) : (
        dashboard.groups.map((group) => (
          <ProviderCard key={group.key} group={group} usageKnown={usageKnown} />
        ))
      )}

      {usageKnown && dashboard.orphanUsage.length > 0 && (
        <Card>
          <h3 className="m-0 text-sm font-semibold">
            Recorded usage without a matching configured model
          </h3>
          <p className="m-0 mt-1 text-xs text-description-muted">
            These provider/model pairs have recorded usage but are not in the
            current config (for example after removing or renaming a model).
          </p>
          <ul className="m-0 mt-2 list-none space-y-1 p-0">
            {dashboard.orphanUsage.map((row) => (
              <li
                key={`${row.provider}\n${row.model}`}
                className="flex flex-wrap items-center gap-2 text-xs"
              >
                <ModelLocationBadge provider={row.provider} />
                <span className="font-medium">{row.model}</span>
                <span className="ml-auto text-description-muted">
                  {formatTokens(row.totalTokens)} tokens ·{" "}
                  {formatTokens(row.requests)} requests · last used{" "}
                  {formatLastUsed(row.lastUsedAt)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <h3 className="m-0 text-sm font-semibold">Routing (read-only)</h3>
        <p className="m-0 mt-1 text-xs text-description-muted">
          Chat models in config order. This is display only: Continue does not
          fail over between providers automatically, and reordering is done by
          editing the config or picking the selected model in the Models tab.
        </p>
        {dashboard.routing.length === 0 ? (
          <p className="m-0 mt-2 text-xs text-description-muted">
            No chat models configured.
          </p>
        ) : (
          <ol className="m-0 mt-2 list-none space-y-1 p-0">
            {dashboard.routing.map((model, index) => (
              <li
                key={`${model.title}\n${model.model}\n${model.apiBase ?? ""}`}
                className="flex flex-wrap items-center gap-2 text-xs"
              >
                <span className="w-5 text-right text-description-muted">
                  {index + 1}.
                </span>
                <span className="font-medium">{model.title}</span>
                <ModelLocationBadge
                  provider={model.provider}
                  apiBase={model.apiBase}
                  modelTitle={model.title}
                  origin={model.origin}
                  originName={model.originName}
                />
                {model.isSelectedChat && (
                  <span className="rounded-full border border-solid border-description px-1.5 py-px text-[10px] font-medium">
                    Selected
                  </span>
                )}
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}
