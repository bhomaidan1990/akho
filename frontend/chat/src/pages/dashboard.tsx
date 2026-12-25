import {
  ArrowPathIcon,
  ChartBarIcon,
  ClockIcon,
  CpuChipIcon,
  ServerIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import { useContext, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "../components/ui";
import {
  DashboardMetricCard,
  DashboardPanel,
  DashboardStatusBadge,
} from "../components/dashboard/DashboardPrimitives";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { useAppSelector } from "../redux/hooks";
import { buildConfigRoute, ROUTES } from "../util/navigation";
import { buildDashboardMetrics } from "./dashboardMetrics";

function formatProgress(progress: number): number {
  return Math.round(Math.min(1, Math.max(0, progress)) * 100);
}

export default function Dashboard() {
  const navigate = useNavigate();
  const config = useAppSelector((state) => state.config.config);
  const indexingStatuses = useAppSelector(
    (state) => state.indexing.indexing.statuses,
  );
  const sessionTitle = useAppSelector((state) => state.session.title);
  const sessionHistory = useAppSelector((state) => state.session.history);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const selectedChatModel = config.selectedModelByRole.chat;

  const indexingItems = useMemo(
    () => Object.values(indexingStatuses),
    [indexingStatuses],
  );
  const metrics = useMemo(
    () =>
      buildDashboardMetrics({
        modelsByRole: config.modelsByRole,
        mcpServers: config.mcpServerStatuses,
        indexingStatuses: indexingItems,
      }),
    [config.modelsByRole, config.mcpServerStatuses, indexingItems],
  );

  const ideMessenger = useContext(IdeMessengerContext);
  const [diagnosticsAttention, setDiagnosticsAttention] = useState<
    number | undefined
  >(undefined);
  useEffect(() => {
    let cancelled = false;
    void ideMessenger
      .request("diagnostics/list", undefined)
      .then((response) => {
        if (!cancelled && response.status === "success") {
          setDiagnosticsAttention(response.content.attentionCount);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ideMessenger]);

  const visibleMessages = sessionHistory.filter(
    (item) => item.message.role !== "system",
  );
  const mcpServers = config.mcpServerStatuses;
  const hasMcpAttention = metrics.failedMcpServers > 0;
  const hasIndexingErrors = metrics.failedIndexing > 0;

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 p-4 sm:p-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-[0.16em] text-description-muted">
              <Squares2X2Icon className="h-4 w-4" aria-hidden="true" />
              Continue Workbench
            </div>
            <h1 className="m-0 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
              Dashboard
            </h1>
            <p className="mb-0 mt-2 max-w-2xl text-sm leading-relaxed text-description">
              A live overview of the configuration and activity already visible
              to this workbench.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(ROUTES.HOME)}
            >
              Open chat
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(ROUTES.STATS)}
            >
              Analytics
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => navigate(buildConfigRoute("providers"))}
            >
              Providers
            </Button>
          </div>
        </header>

        <section
          aria-label="Workbench overview"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
        >
          <DashboardMetricCard
            title="Configured models"
            value={metrics.configuredModels}
            detail="Unique provider, model and endpoint combinations across model roles."
            icon={<CpuChipIcon className="h-5 w-5" />}
            onClick={() => navigate(buildConfigRoute("models"))}
          />
          <DashboardMetricCard
            title="Providers"
            value={metrics.providers}
            detail="Distinct providers represented in the current model configuration."
            icon={<ChartBarIcon className="h-5 w-5" />}
            onClick={() => navigate(buildConfigRoute("providers"))}
          />
          <DashboardMetricCard
            title="MCP servers"
            value={metrics.mcpServers}
            detail={
              <>
                {metrics.connectedMcpServers} connected
                {metrics.pendingMcpServers > 0 &&
                  ` · ${metrics.pendingMcpServers} starting`}
                {metrics.failedMcpServers > 0 &&
                  ` · ${metrics.failedMcpServers} with errors`}
              </>
            }
            icon={<ServerIcon className="h-5 w-5" />}
            tone={hasMcpAttention ? "danger" : "default"}
            onClick={() => navigate(buildConfigRoute("tools"))}
          />
          <DashboardMetricCard
            title="Indexing"
            value={metrics.activeIndexing}
            detail={
              <>
                Active sources
                {metrics.failedIndexing > 0 &&
                  ` · ${metrics.failedIndexing} failed`}
                {metrics.completedIndexing > 0 &&
                  ` · ${metrics.completedIndexing} complete`}
              </>
            }
            icon={<ArrowPathIcon className="h-5 w-5" />}
            tone={hasIndexingErrors ? "danger" : "default"}
            onClick={() => navigate(buildConfigRoute("indexing"))}
          />
          <DashboardMetricCard
            title="Diagnostics"
            value={diagnosticsAttention ?? 0}
            detail="Recurring failures needing attention, remembered locally."
            icon={<ChartBarIcon className="h-5 w-5" />}
            onClick={() => navigate(buildConfigRoute("diagnostics"))}
          />
        </section>

        <div className="grid min-w-0 grid-cols-1 gap-4 xl:grid-cols-2">
          <DashboardPanel
            title="Current session"
            description="The active conversation in this workbench window."
            actions={
              <DashboardStatusBadge
                status={isStreaming ? "generating" : "idle"}
              />
            }
          >
            <div className="flex items-start gap-3">
              <div className="rounded-default bg-vsc-input-background p-2 text-description">
                <ClockIcon className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="m-0 break-words text-sm font-medium text-foreground">
                  {sessionTitle || "New chat"}
                </p>
                <p className="mb-0 mt-1 text-xs text-description-muted">
                  {visibleMessages.length} conversation messages in the current
                  session.
                </p>
              </div>
            </div>
            <div className="mt-4 border-t border-solid border-vsc-input-border pt-3">
              <p className="m-0 text-xs uppercase tracking-wide text-description-muted">
                Selected chat model
              </p>
              <p className="mb-0 mt-1 break-words text-sm text-foreground">
                {selectedChatModel
                  ? `${selectedChatModel.title} · ${selectedChatModel.provider}`
                  : "No chat model selected"}
              </p>
              {selectedChatModel && (
                <p className="mb-0 mt-1 break-all text-xs text-description-muted">
                  {selectedChatModel.model}
                </p>
              )}
            </div>
          </DashboardPanel>

          <DashboardPanel
            title="MCP connections"
            description="Connection states currently reported by Continue for the loaded MCP configuration."
            actions={
              <Button
                variant="ghost"
                size="sm"
                onClick={() => navigate(buildConfigRoute("tools"))}
              >
                Manage
              </Button>
            }
          >
            {mcpServers.length === 0 ? (
              <p className="m-0 text-sm text-description-muted">
                No MCP servers are currently reported in the loaded
                configuration.
              </p>
            ) : (
              <ul className="m-0 list-none space-y-2 p-0">
                {mcpServers.slice(0, 6).map((server, index) => (
                  <li
                    key={`${server.name}-${index}`}
                    className="flex min-w-0 items-center justify-between gap-3"
                  >
                    <span className="min-w-0 truncate text-sm text-foreground">
                      {server.name}
                    </span>
                    <DashboardStatusBadge status={server.status} />
                  </li>
                ))}
              </ul>
            )}
            {mcpServers.length > 6 && (
              <p className="mb-0 mt-3 text-xs text-description-muted">
                Showing 6 of {mcpServers.length} configured servers.
              </p>
            )}
          </DashboardPanel>
        </div>

        <DashboardPanel
          title="Indexing activity"
          description="Documentation indexing jobs and their most recently reported states."
          actions={
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate(buildConfigRoute("indexing"))}
            >
              Indexing settings
            </Button>
          }
        >
          {indexingItems.length === 0 ? (
            <p className="m-0 text-sm text-description-muted">
              No indexing status has been reported yet.
            </p>
          ) : (
            <ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 md:grid-cols-2">
              {indexingItems.slice(0, 6).map((item) => {
                const progress = formatProgress(item.progress);
                return (
                  <li
                    key={item.id}
                    className="min-w-0 rounded-default border border-solid border-vsc-input-border p-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="m-0 truncate text-sm font-medium text-foreground">
                          {item.title}
                        </p>
                        <p className="mb-0 mt-1 line-clamp-2 text-xs text-description-muted">
                          {item.description}
                        </p>
                      </div>
                      <DashboardStatusBadge status={item.status} />
                    </div>
                    {item.status === "indexing" && (
                      <div className="mt-3">
                        <div
                          className="h-1.5 overflow-hidden rounded-full bg-vsc-input-background"
                          role="progressbar"
                          aria-label={`${item.title} progress`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={progress}
                        >
                          <div
                            className="h-full rounded-full bg-primary transition-[width]"
                            style={{ width: `${progress}%` }}
                          />
                        </div>
                        <p className="mb-0 mt-1 text-right text-[11px] tabular-nums text-description-muted">
                          {progress}%
                        </p>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {indexingItems.length > 6 && (
            <p className="mb-0 mt-3 text-xs text-description-muted">
              Showing 6 of {indexingItems.length} indexing sources.
            </p>
          )}
          {hasIndexingErrors && (
            <p className="mb-0 mt-3 text-xs text-error" role="status">
              {metrics.failedIndexing} indexing{" "}
              {metrics.failedIndexing === 1 ? "source has" : "sources have"}{" "}
              reported a failure. Open Indexing settings to inspect them.
            </p>
          )}
        </DashboardPanel>
      </div>
    </div>
  );
}
