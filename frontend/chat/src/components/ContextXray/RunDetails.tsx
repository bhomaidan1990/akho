import { ChatHistoryItem } from "@continuedev/shared";
import { SparklesIcon } from "@heroicons/react/24/outline";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import { ReactNode, useEffect, useMemo, useState } from "react";
import { shallowEqual } from "react-redux";
import { useAppSelector } from "../../redux/hooks";
import { formatTokens } from "./format";
import {
  buildModelCalls,
  buildTurnTrace,
  TraceSkill,
  TraceToolCall,
  truncateText,
  turnTraceToMarkdown,
} from "./turnTrace";

export function Chip({
  children,
  tone = "neutral",
  title,
}: {
  children: ReactNode;
  tone?: "neutral" | "good" | "bad" | "warn";
  title?: string;
}) {
  const toneClass =
    tone === "good"
      ? "border-green-600/40 text-green-700 dark:border-green-400/40 dark:text-green-300"
      : tone === "bad"
        ? "border-red-500/60 bg-red-500/10 text-red-700 dark:text-red-300"
        : tone === "warn"
          ? "border-amber-600/50 text-amber-700 dark:border-amber-400/40 dark:text-amber-300"
          : "border-border text-description";
  return (
    <span
      title={title}
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-solid px-1.5 py-px text-[10px] font-medium leading-4 ${toneClass}`}
    >
      {children}
    </span>
  );
}

function CapabilityChip({
  label,
  value,
}: {
  label: string;
  value: boolean | undefined;
}) {
  return (
    <Chip
      tone={value === undefined ? "neutral" : value ? "good" : "warn"}
      title={
        value === undefined
          ? `${label}: not declared in the model config, so this was not checked`
          : `${label}: ${value ? "declared supported" : "declared NOT supported"}`
      }
    >
      {label}: {value === undefined ? "unknown" : value ? "yes" : "no"}
    </Chip>
  );
}

function ExpandableText({
  label,
  text,
  emptyText,
}: {
  label: string;
  text: string;
  emptyText?: string;
}) {
  if (!text) {
    return emptyText ? (
      <div className="mt-1 text-[11px] text-description">
        {label}: {emptyText}
      </div>
    ) : null;
  }
  const preview = truncateText(text);
  const preClass =
    "m-0 mt-0.5 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-solid border-border bg-background p-2 font-mono text-[11px] leading-snug";
  return (
    <div className="mt-1.5">
      <div className="text-[11px] font-semibold text-description">{label}</div>
      <pre className={preClass}>
        {preview.truncated ? `${preview.text}...` : text}
      </pre>
      {preview.truncated && (
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] text-description hover:text-link">
            Show full {label.toLowerCase()} ({text.length.toLocaleString()}{" "}
            chars)
          </summary>
          <pre className={preClass}>{text}</pre>
        </details>
      )}
    </div>
  );
}

function RawText({ label, text }: { label: string; text: string }) {
  const [shown, setShown] = useState(false);
  if (!text) {
    return null;
  }
  return (
    <div className="mt-1">
      <button
        type="button"
        aria-expanded={shown}
        className="m-0 cursor-pointer border-none bg-transparent p-0 text-[11px] text-description underline hover:text-link"
        onClick={() => setShown(!shown)}
      >
        {shown ? "Hide" : "Show"} raw {label.toLowerCase()} (
        {text.length.toLocaleString()} chars)
      </button>
      {shown && <ExpandableText label={label} text={text} />}
    </div>
  );
}

function RawPayload({ history }: { history: ChatHistoryItem[] }) {
  const calls = useMemo(() => buildModelCalls(history), [history]);
  return calls.map((call, index) => (
    <div key={index}>
      <ExpandableText
        label={`Sent to ${call.model} (call ${index + 1})`}
        text={call.prompt}
        emptyText="not recorded"
      />
      <ExpandableText
        label={`Received (call ${index + 1})`}
        text={call.completion}
        emptyText="not recorded"
      />
    </div>
  ));
}

function Section({
  title,
  badges,
  children,
}: {
  title: string;
  badges?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-description">
          {title}
        </span>
        {badges}
      </div>
      {children}
    </section>
  );
}

function seconds(ms: number): string {
  return ms < 1000
    ? `${Math.round(ms)}ms`
    : `${(ms / 1000).toFixed(1).replace(/\.0$/, "")}s`;
}

type RunTab = "tools" | "skills" | "mcp" | "debug";

function ToolList({
  calls,
  running,
}: {
  calls: TraceToolCall[];
  running: boolean;
}) {
  if (calls.length === 0) {
    return (
      <div className="text-description">
        {running ? "Nothing called yet." : "Nothing called in this run."}
      </div>
    );
  }
  return (
    <ol className="m-0 flex list-none flex-col gap-1 p-0">
      {calls.map((tool, toolIndex) => (
        <li key={`${tool.id || tool.name}-${toolIndex}`}>
          <details className="rounded border border-solid border-border px-2 py-1">
            <summary className="flex cursor-pointer flex-wrap items-center gap-1.5">
              <span className="tabular-nums text-description">
                {toolIndex + 1}.
              </span>
              <span className="font-mono font-medium [overflow-wrap:anywhere]">
                {tool.mcp ?? tool.name}
              </span>
              <Chip
                tone={
                  tool.status === "errored"
                    ? "bad"
                    : tool.status === "done"
                      ? "good"
                      : "neutral"
                }
              >
                {tool.status}
              </Chip>
              {tool.hasImage && <Chip tone="warn">image output</Chip>}
              {tool.repairNote && (
                <Chip tone="warn" title={tool.repairNote}>
                  repaired
                </Chip>
              )}
              {tool.durationMs !== undefined && (
                <span className="tabular-nums text-description">
                  {seconds(tool.durationMs)}
                </span>
              )}
            </summary>
            {tool.repairNote && (
              <ExpandableText label="Repair" text={tool.repairNote} />
            )}
            <ExpandableText label="Arguments" text={tool.args} />
            <ExpandableText
              label="Result"
              text={tool.result}
              emptyText="no result recorded yet"
            />
          </details>
        </li>
      ))}
    </ol>
  );
}

function SkillList({ skills }: { skills: TraceSkill[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-description">
      {skills.length === 0 && "No skill used in this run."}
      {skills.map((skill) => (
        <Chip
          key={skill.name}
          title={
            skill.source === "preloaded"
              ? "Added to the system message because it matches the request"
              : "Read by the model with read_skill"
          }
        >
          {skill.name}: {skill.source}
        </Chip>
      ))}
    </div>
  );
}

function RunPanel({
  tab,
  index,
  isLast,
  picker,
  onTab,
}: {
  tab: RunTab | null;
  index: number;
  isLast: boolean;
  picker: ReactNode;
  onTab: (tab: RunTab | null) => void;
}) {
  const turnHistory = useAppSelector(
    (state) => state.session.history.slice(0, index + 1),
    shallowEqual,
  );
  const mode = useAppSelector((state) => state.session.mode);
  const breakdown = useAppSelector((state) => state.session.contextBreakdown);
  const inlineErrorMessage = useAppSelector(
    (state) => state.session.inlineErrorMessage,
  );
  const selectedModel = useAppSelector(
    (state) => state.config.config.selectedModelByRole.chat,
  );
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const open = tab !== null;
  const running = isLast && isStreaming;
  const [copyStatus, setCopyStatus] = useState("");
  const [payloadShown, setPayloadShown] = useState(false);

  const answeredBy = useMemo(() => {
    for (let i = turnHistory.length - 1; i >= 0; i--) {
      const item = turnHistory[i];
      if (item.message.role === "user") {
        break;
      }
      const log = item.promptLogs?.at(-1);
      if (log) {
        return { title: log.modelTitle, provider: log.modelProvider };
      }
    }
    return undefined;
  }, [turnHistory]);
  const sameModel =
    !!selectedModel &&
    (answeredBy ? answeredBy.title === selectedModel.title : isLast);

  const trace = useMemo(
    () =>
      buildTurnTrace({
        history: turnHistory,
        mode,
        contextBreakdown: isLast ? breakdown : undefined,
        model: sameModel ? selectedModel : null,
        inlineErrorMessage: isLast ? inlineErrorMessage : undefined,
        redact: open,
      }),
    [
      turnHistory,
      mode,
      breakdown,
      selectedModel,
      sameModel,
      inlineErrorMessage,
      isLast,
      open,
    ],
  );

  if (!trace) {
    return null;
  }
  const modelTitle = answeredBy?.title ?? trace.model?.title;
  const modelProvider = answeredBy?.provider ?? trace.model?.provider;
  const toolTime = trace.tools.reduce(
    (sum, tool) => sum + (tool.durationMs ?? 0),
    0,
  );
  const hasPayload = turnHistory
    .slice(trace.turnStartIndex)
    .some((item) => item.promptLogs?.length);

  const mcpCalls = trace.tools.filter((tool) => tool.mcp);
  const builtInCalls = trace.tools.filter((tool) => !tool.mcp);
  const tabs: [RunTab, string, number | undefined][] = [
    ["tools", "Tools used", builtInCalls.length],
    ["skills", "Skills used", trace.skills.length],
    ["mcp", "MCP", mcpCalls.length],
    ["debug", "Debug", undefined],
  ];

  const summary = [
    modelTitle,
    trace.tools.length
      ? `${trace.tools.length} tool${trace.tools.length === 1 ? "" : "s"}${toolTime ? ` in ${seconds(toolTime)}` : ""}`
      : undefined,
    trace.usage
      ? `${formatTokens(trace.usage.promptTokens)} in / ${formatTokens(trace.usage.completionTokens)} out`
      : undefined,
  ].filter(Boolean);

  const traceJson = () =>
    JSON.stringify(
      { ...trace, modelCalls: buildModelCalls(turnHistory) },
      null,
      2,
    );

  async function copyTrace(kind: "json" | "markdown") {
    try {
      await navigator.clipboard.writeText(
        kind === "json" ? traceJson() : turnTraceToMarkdown(trace!),
      );
      setCopyStatus(kind === "json" ? "JSON copied" : "Markdown copied");
    } catch {
      setCopyStatus("Clipboard unavailable");
    }
  }

  function saveTrace() {
    const url = URL.createObjectURL(
      new Blob([traceJson()], { type: "application/json" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "turn-trace.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setCopyStatus("Saved turn-trace.json");
  }

  return (
    <div className="run-dock" data-testid="run-details">
      <div className="flex items-center gap-1 px-2">
        {running && (
          <SparklesIcon
            className="h-4 w-4 shrink-0 animate-pulse text-violet-500"
            aria-label="Running"
          />
        )}
        <div role="tablist" aria-label="Run" className="flex min-w-0 flex-1">
          {tabs.map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className="run-dock-tab"
              onClick={() => onTab(tab === id ? null : id)}
            >
              {label}
              {count !== undefined && (
                <span className="run-dock-count">{count}</span>
              )}
              {id === "debug" && trace.warnings.length > 0 && (
                <Chip tone="warn">
                  {trace.warnings.length} warning
                  {trace.warnings.length === 1 ? "" : "s"}
                </Chip>
              )}
              {id === "debug" && trace.errors.length > 0 && (
                <Chip tone="bad">
                  {trace.errors.length} error
                  {trace.errors.length === 1 ? "" : "s"}
                </Chip>
              )}
            </button>
          ))}
        </div>
        {open && picker}
      </div>
      {open && (
        <div role="tabpanel" className="run-dock-panel thin-scrollbar">
          {tab === "tools" && (
            <ToolList calls={builtInCalls} running={running} />
          )}
          {tab === "mcp" && <ToolList calls={mcpCalls} running={running} />}
          {tab === "skills" && <SkillList skills={trace.skills} />}
          {tab === "debug" && (
            <>
              <div className="text-description">{summary.join(" · ")}</div>
              <Section
                title="Prompt"
                badges={
                  <>
                    <Chip title="Session mode">mode: {trace.mode}</Chip>
                    {trace.imageCount > 0 && (
                      <Chip tone="warn">
                        {trace.imageCount} image
                        {trace.imageCount === 1 ? "" : "s"}
                      </Chip>
                    )}
                    <Chip>
                      ~{trace.promptApproxTokens.toLocaleString()} tokens
                    </Chip>
                  </>
                }
              >
                <RawText label="Prompt" text={trace.prompt} />
              </Section>

              {modelTitle && (
                <Section
                  title="Model"
                  badges={
                    trace.warnings.length > 0 ? (
                      <Chip tone="warn">
                        {trace.warnings.length} mismatch
                        {trace.warnings.length === 1 ? "" : "es"}
                      </Chip>
                    ) : (
                      trace.model && <Chip tone="good">aligned</Chip>
                    )
                  }
                >
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{modelTitle}</span>
                    <span className="text-description">
                      {trace.model && trace.model.model !== modelTitle
                        ? `${trace.model.model} `
                        : ""}
                      {modelProvider && `via ${modelProvider}`}
                      {trace.model?.originName
                        ? `, SSH: ${trace.model.originName}`
                        : ""}
                    </span>
                  </div>
                  {trace.model && (
                    <>
                      <div className="mt-0.5 text-[11px] text-description">
                        {trace.model.originTooltip}
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        <CapabilityChip
                          label="vision"
                          value={trace.model.capabilities.vision}
                        />
                        <CapabilityChip
                          label="tools"
                          value={trace.model.capabilities.tools}
                        />
                        <CapabilityChip
                          label="thinking"
                          value={trace.model.capabilities.thinking}
                        />
                        {trace.model.contextLength !== undefined && (
                          <Chip title="Declared model context length">
                            context: {formatTokens(trace.model.contextLength)}
                          </Chip>
                        )}
                      </div>
                    </>
                  )}
                </Section>
              )}

              <Section
                title="Response"
                badges={
                  <>
                    {trace.usage && (
                      <Chip title="Provider-reported token usage">
                        {trace.usage.promptTokens.toLocaleString()} in /{" "}
                        {trace.usage.completionTokens.toLocaleString()} out
                      </Chip>
                    )}
                    {trace.durationMs !== undefined && (
                      <Chip title="Recorded reasoning time">
                        {seconds(trace.durationMs)} thinking
                      </Chip>
                    )}
                  </>
                }
              >
                {trace.response ? (
                  <RawText label="Response" text={trace.response} />
                ) : (
                  <div className="mt-1 text-[11px] text-description">
                    {running ? "Still running." : "No text response."}
                  </div>
                )}
                <RawText label="Thinking" text={trace.thinking} />
              </Section>

              {hasPayload && (
                <Section title="Raw payload">
                  <button
                    type="button"
                    aria-expanded={payloadShown}
                    className="m-0 mt-1 cursor-pointer border-none bg-transparent p-0 text-[11px] text-description underline hover:text-link"
                    onClick={() => setPayloadShown(!payloadShown)}
                  >
                    {payloadShown ? "Hide" : "Show"} raw payload (secrets
                    redacted)
                  </button>
                  {payloadShown && <RawPayload history={turnHistory} />}
                </Section>
              )}

              {trace.warnings.length + trace.errors.length > 0 && (
                <div
                  className="flex flex-col gap-2"
                  data-testid="run-details-issues"
                >
                  {trace.warnings.length > 0 && (
                    <ul className="m-0 list-none rounded border border-solid border-amber-600/50 bg-amber-500/10 p-2 text-amber-700 dark:text-amber-300">
                      {trace.warnings.map((warning) => (
                        <li key={warning.code}>{warning.message}</li>
                      ))}
                    </ul>
                  )}
                  {trace.errors.length > 0 && (
                    <ul className="m-0 list-none rounded border border-solid border-red-500/60 bg-red-500/10 p-2 text-red-700 dark:text-red-300">
                      {trace.errors.map((error) => (
                        <li key={error}>{error}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <div className="flex items-center gap-3 text-[11px] text-description">
                <button
                  type="button"
                  className="cursor-pointer border-none bg-transparent p-0 text-description underline hover:text-link"
                  onClick={() => void copyTrace("json")}
                >
                  Copy trace JSON
                </button>
                <button
                  type="button"
                  className="cursor-pointer border-none bg-transparent p-0 text-description underline hover:text-link"
                  onClick={() => void copyTrace("markdown")}
                >
                  Copy markdown
                </button>
                <button
                  type="button"
                  className="cursor-pointer border-none bg-transparent p-0 text-description underline hover:text-link"
                  onClick={saveTrace}
                >
                  Save trace
                </button>
                {copyStatus && <span role="status">{copyStatus}</span>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default function RunDetails() {
  const history = useAppSelector((state) => state.session.history);
  const sessionId = useAppSelector((state) => state.session.id);
  const [tab, setTab] = useState<RunTab | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  useEffect(() => setSelected(null), [sessionId]);

  const starts = history.flatMap((item, i) =>
    item.message.role === "user" ? [i] : [],
  );
  const list = starts
    .map((start, i) => ({
      start,
      end: (starts[i + 1] ?? history.length) - 1,
    }))
    .filter(({ start, end }) => end > start);
  if (list.length === 0) {
    return null;
  }
  const latest = list.length - 1;
  const current = Math.min(selected ?? latest, latest);

  return (
    <RunPanel
      tab={tab}
      onTab={setTab}
      index={list[current].end}
      isLast={current === latest}
      picker={
        list.length > 1 && (
          <select
            aria-label="Run shown"
            className="max-w-[40%] rounded border border-input bg-vsc-input-background text-xs text-foreground"
            value={current}
            onChange={(event) => {
              const value = Number(event.target.value);
              setSelected(value === latest ? null : value);
            }}
          >
            {list.map((run, i) => (
              <option key={i} value={i}>
                Run {i + 1}:{" "}
                {renderChatMessage(history[run.start].message).slice(0, 40)}
              </option>
            ))}
          </select>
        )
      }
    />
  );
}
