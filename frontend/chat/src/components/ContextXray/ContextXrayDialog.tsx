// Design adapted from aaif-goose/goose (Apache-2.0) Context X-Ray
// (ui/desktop/src/components/context_xray): capacity meter + per-category
// breakdown. Reimplemented in Continue's component style; no goose code or
// branding copied.

import { resolveAutoCompactSettings } from "@continuedev/shared/util/compactionPolicy";
import { ReactNode, useMemo } from "react";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { setShowDialog } from "../../redux/slices/uiSlice";
import { saveCurrentSession } from "../../redux/thunks/session";
import { useCompactConversation } from "../../util/compactConversation";
import { categoryRows, formatTokens } from "./format";
import { Chip } from "./RunDetails";
import { buildTurnTrace } from "./turnTrace";

function Step({
  number,
  title,
  badge,
  last,
  children,
}: {
  number: number;
  title: string;
  badge?: ReactNode;
  last?: boolean;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-2.5">
      <div className="flex flex-col items-center">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-solid border-command-border text-[10px] font-semibold tabular-nums">
          {number}
        </span>
        {!last && (
          <span className="bg-description/30 w-px flex-1" aria-hidden="true" />
        )}
      </div>
      <div className={`min-w-0 flex-1 ${last ? "" : "pb-4"}`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold">{title}</span>
          {badge}
        </div>
        <div className="mt-1">{children}</div>
      </div>
    </li>
  );
}

export default function ContextXrayDialog() {
  const dispatch = useAppDispatch();
  const config = useAppSelector((state) => state.config.config);
  const breakdown = useAppSelector((state) => state.session.contextBreakdown);
  const isPruned = useAppSelector((state) => state.session.isPruned);
  const history = useAppSelector((state) => state.session.history);
  const historyLength = history.length;
  const mode = useAppSelector((state) => state.session.mode);
  const isCompacting = useAppSelector((state) =>
    Object.values(state.session.compactionLoading).some(Boolean),
  );
  const compactConversation = useCompactConversation();

  const trace = useMemo(
    () => buildTurnTrace({ history, mode, contextBreakdown: breakdown }),
    [history, mode, breakdown],
  );

  const settings = resolveAutoCompactSettings(config.experimental);

  const percent = breakdown ? Math.round(breakdown.contextPercentage * 100) : 0;
  const rows = breakdown ? categoryRows(breakdown) : [];
  const maxContextApprox = trace
    ? Math.max(1, ...trace.contextItems.map((ctx) => ctx.approxTokens))
    : 1;

  return (
    <div className="box-border w-[560px] max-w-full px-4 py-3 text-left">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex-1 text-sm font-semibold">Context X-Ray</div>
      </div>

      {!trace && !breakdown ? (
        <div className="mt-1 text-xs text-description">
          No request breakdown available for this session. Send a message to see
          what was included.
        </div>
      ) : (
        <>
          <div className="mb-2 mt-1 text-xs font-semibold">Last request</div>
          <ol className="m-0 list-none p-0" data-testid="context-xray-sections">
            <Step
              number={1}
              title={`Context items (${trace?.contextItems.length ?? 0})`}
              badge={
                trace && trace.contextItems.length > 0 ? (
                  <Chip>
                    ~{trace.contextApproxTokens.toLocaleString()} tokens (text
                    estimate)
                  </Chip>
                ) : undefined
              }
            >
              {!trace || trace.contextItems.length === 0 ? (
                <div className="text-xs text-description">
                  No context items attached to this turn.
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {trace.contextItems.map((ctx, index) => (
                    <div
                      key={`${ctx.providerTitle}-${ctx.itemId ?? ctx.name}-${index}`}
                      className="text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="min-w-0 flex-1 truncate font-medium"
                          title={ctx.uri ?? ctx.name}
                        >
                          {ctx.name}
                        </span>
                        <Chip>{ctx.providerTitle}</Chip>
                        {ctx.hasImage && <Chip tone="warn">image</Chip>}
                        {ctx.hidden && <Chip>hidden</Chip>}
                        <span className="tabular-nums text-description">
                          ~{ctx.approxTokens.toLocaleString()} tokens
                        </span>
                      </div>
                      <div
                        className="bg-description/20 mt-0.5 h-1.5 overflow-hidden rounded"
                        role="img"
                        aria-label={`${ctx.name}: about ${ctx.approxTokens} tokens`}
                      >
                        <div
                          className="bg-link/70 h-full"
                          style={{
                            width: `${Math.max(2, (ctx.approxTokens / maxContextApprox) * 100)}%`,
                          }}
                        />
                      </div>
                      {(ctx.description || ctx.uri) && (
                        <div
                          className="mt-0.5 truncate text-[11px] text-description"
                          title={ctx.uri ?? ctx.description}
                        >
                          {ctx.description || ctx.uri}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </Step>

            <Step
              number={2}
              title="Context size vs limit"
              last
              badge={
                breakdown ? (
                  <Chip
                    tone={
                      percent > 100 ? "bad" : percent >= 80 ? "warn" : "good"
                    }
                  >
                    {percent}% of usable context
                  </Chip>
                ) : undefined
              }
            >
              {!breakdown ? (
                <div className="text-xs text-description">
                  No request breakdown available yet. Send a message to see what
                  was included.
                </div>
              ) : (
                <>
                  <div className="mb-2 text-xs text-description">
                    Estimated input: {breakdown.totalTokens.toLocaleString()} of{" "}
                    {breakdown.availableTokens.toLocaleString()} usable tokens (
                    {percent}%).{" "}
                    {Math.max(
                      0,
                      breakdown.availableTokens - breakdown.totalTokens,
                    ).toLocaleString()}{" "}
                    tokens remaining.
                    {breakdown.outputReserve === undefined &&
                    breakdown.contextLength &&
                    breakdown.contextLength > breakdown.availableTokens
                      ? ` ${formatTokens(breakdown.contextLength - breakdown.availableTokens)} reserved for output and safety.`
                      : ""}
                  </div>
                  {breakdown.demandTokens !== undefined && (
                    <dl className="mb-3 mt-0 grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 text-xs tabular-nums">
                      <dt>Estimated input before pruning</dt>
                      <dd className="m-0 text-right">
                        {breakdown.demandTokens.toLocaleString()}
                      </dd>
                      <dt>
                        Effective window
                        {breakdown.contextLengthSource
                          ? ` (${breakdown.contextLengthSource})`
                          : ""}
                      </dt>
                      <dd className="m-0 text-right">
                        {breakdown.contextLength?.toLocaleString() ?? "Unknown"}
                      </dd>
                      {breakdown.trainedContextLength !== undefined && (
                        <>
                          <dt>Trained maximum</dt>
                          <dd className="m-0 text-right">
                            {breakdown.trainedContextLength.toLocaleString()}
                          </dd>
                        </>
                      )}
                      <dt>Reserved for response / safety</dt>
                      <dd className="m-0 text-right">
                        {breakdown.outputReserve?.toLocaleString()} /{" "}
                        {breakdown.safetyTokens?.toLocaleString()}
                      </dd>
                      {breakdown.providerUsage && (
                        <>
                          <dt>Provider-reported input / output</dt>
                          <dd className="m-0 text-right">
                            {breakdown.providerUsage.promptTokens.toLocaleString()}{" "}
                            /{" "}
                            {breakdown.providerUsage.completionTokens.toLocaleString()}
                          </dd>
                        </>
                      )}
                    </dl>
                  )}
                  {/* Capacity meter: one segment per category */}
                  <div
                    className="flex h-3 w-full overflow-hidden rounded border border-solid border-command-border"
                    role="img"
                    aria-label={`Context ${percent}% full`}
                  >
                    {rows.map((row) => (
                      <div
                        key={row.category}
                        style={{
                          width: `${Math.min(100, row.percentOfAvailable)}%`,
                          backgroundColor: row.color,
                        }}
                        title={`${row.label}: ${row.tokens} tokens`}
                      />
                    ))}
                  </div>
                  <div className="mt-3 flex flex-col gap-1">
                    <div className="text-xs font-semibold">
                      Included in the last request
                    </div>
                    {rows.map((row) => (
                      <div
                        key={row.category}
                        className="flex items-center gap-2 text-xs"
                      >
                        <span
                          className="inline-block h-2 w-2 shrink-0 rounded-sm"
                          style={{ backgroundColor: row.color }}
                        />
                        <span className="flex-1">{row.label}</span>
                        <span className="text-description">
                          {row.tokens.toLocaleString()} tokens (
                          {row.percentOfTotal.toFixed(1)}%)
                        </span>
                      </div>
                    ))}
                  </div>
                  {!!breakdown.recalledMemory?.length && (
                    <details className="mt-3 text-xs">
                      <summary className="cursor-pointer">
                        Recalled memory ({breakdown.recalledMemory.length})
                      </summary>
                      <ul className="max-h-40 overflow-auto break-words pl-4">
                        {breakdown.recalledMemory.map((text) => (
                          <li key={text}>{text}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                  <div className="mt-3 text-xs font-semibold">
                    Omissions and summaries
                  </div>
                  {isPruned || breakdown.prunedTokens > 0 ? (
                    <div className="mt-1 text-xs text-description">
                      {breakdown.prunedTokens.toLocaleString()} tokens dropped
                      from history or optional evidence to fit the input budget.
                    </div>
                  ) : (
                    <div className="mt-1 text-xs text-description">
                      No messages pruned for space.
                    </div>
                  )}
                  {breakdown.summarizedToolOutputs > 0 && (
                    <div className="mt-2 text-xs text-description">
                      {breakdown.summarizedToolOutputs} older tool output
                      {breakdown.summarizedToolOutputs === 1 ? "" : "s"}{" "}
                      summarized in the request; originals remain in history.
                    </div>
                  )}
                </>
              )}
            </Step>
          </ol>
        </>
      )}

      <div className="mt-4 border-0 border-t border-solid border-border pt-3 text-xs text-description">
        {settings.enabled
          ? `Auto-compact runs at ${settings.thresholdPercent}% of usable context.`
          : "Auto-compact is off."}{" "}
        Change this in Settings.
      </div>

      {historyLength > 0 && (
        <div className="mt-3 flex gap-4 text-xs">
          <button
            type="button"
            data-testid="context-xray-compact-now"
            className="cursor-pointer border-none bg-transparent p-0 text-foreground underline hover:text-link disabled:cursor-not-allowed disabled:opacity-50"
            disabled={isCompacting}
            onClick={() => {
              dispatch(setShowDialog(false));
              void compactConversation(historyLength - 1);
            }}
          >
            Compact now (/compact)
          </button>
          <button
            type="button"
            data-testid="context-xray-new-session"
            className="cursor-pointer border-none bg-transparent p-0 text-foreground underline hover:text-link"
            onClick={() => {
              dispatch(setShowDialog(false));
              void dispatch(
                saveCurrentSession({
                  openNewSession: true,
                  generateTitle: false,
                }),
              );
            }}
          >
            Start a new session
          </button>
        </div>
      )}
    </div>
  );
}
