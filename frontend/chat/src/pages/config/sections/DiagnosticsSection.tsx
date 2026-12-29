import type {
  DiagnosisReport,
  DiagnosticsHealthResult,
  DiagnosticsListResult,
  DiagnosticsMode,
  RepairApplyResult,
  RepairPreview,
} from "@continuedev/shared/contracts/diagnostics";
import { useCallback, useContext, useEffect, useState } from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { Button } from "../../../components/ui";
import { ConfigHeader } from "../components/ConfigHeader";
import { buildRunReport } from "../../../components/PlanPanel/runReport";
import { useAppSelector } from "../../../redux/hooks";
import { getSession } from "../../../redux/thunks/session";

// Mirrors the backend repair param validation. The backend stays
// the safety net, this only keeps an empty or invalid target from
// reaching it as a popup error.
const SAFE_REPAIR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SPEECH_BACKENDS = ["espeak", "espeak-ng", "spd-say"];

function repairTargetHint(id: string, value: string): string | null {
  const target = value.trim();
  if (id === "speech-backend-select") {
    return !target || SPEECH_BACKENDS.includes(target)
      ? null
      : "Enter a speech backend: espeak, espeak-ng, or spd-say.";
  }
  if (SAFE_REPAIR_ID_RE.test(target)) return null;
  return id === "corrupt-session-quarantine"
    ? "Enter a session id to preview this repair."
    : "Enter an MCP server id to preview this repair.";
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

export function DiagnosticsSection() {
  const ideMessenger = useContext(IdeMessengerContext);
  const plan = useAppSelector((state) => state.session.plan);
  const history = useAppSelector((state) => state.session.history);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const [planReportError, setPlanReportError] = useState<string | null>(null);

  const savePlanRunReport = async () => {
    if (!plan?.planningSessionId) return;
    let planning;
    try {
      planning = await getSession(ideMessenger, plan.planningSessionId);
    } catch (error) {
      setPlanReportError(
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    setPlanReportError(null);
    const url = URL.createObjectURL(
      new Blob([buildRunReport(plan, history, planning.history)], {
        type: "application/json",
      }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "run-report.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const [result, setResult] = useState<DiagnosticsListResult | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [expanded, setExpanded] = useState<string | undefined>();
  const [report, setReport] = useState<DiagnosisReport | null>(null);
  const [copied, setCopied] = useState<string | undefined>();
  const [health, setHealth] = useState<DiagnosticsHealthResult | null>(null);
  const [repairId, setRepairId] = useState("mcp-reconnect");
  const [repairParam, setRepairParam] = useState("");
  const [preview, setPreview] = useState<RepairPreview | null>(null);
  const [repairResult, setRepairResult] = useState<RepairApplyResult | null>(
    null,
  );
  // Model kind filter (issue #477): "all" or one coarse class.
  const [modelKindFilter, setModelKindFilter] = useState("all");

  const refresh = useCallback(async () => {
    try {
      const response = await ideMessenger.request(
        "diagnostics/list",
        undefined,
      );
      if (response.status === "success") {
        setResult(response.content);
        setError(undefined);
      } else {
        setError(response.error);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [ideMessenger]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const safeRepairsOn = result?.mode === "safe-repairs";

  const runHealth = async () => {
    const response = await ideMessenger.request(
      "diagnostics/health",
      undefined,
    );
    if (response.status === "success") setHealth(response.content);
    else setError(response.error);
  };

  const repairParams = (id: string, value: string): Record<string, string> =>
    id === "speech-backend-select"
      ? { backend: value.trim() || "espeak-ng" }
      : id === "corrupt-session-quarantine"
        ? { sessionId: value.trim() }
        : { serverId: value.trim() };

  const previewRepair = async (id: string, value: string) => {
    if (repairTargetHint(id, value)) return;
    setRepairResult(null);
    const response = await ideMessenger.request("diagnostics/repairPreview", {
      repairId: id,
      params: repairParams(id, value),
    });
    if (response.status === "success") setPreview(response.content);
    else setError(response.error);
  };

  const applyPreview = async () => {
    if (!preview || repairTargetHint(preview.repairId, repairParam)) return;
    const response = await ideMessenger.request("diagnostics/repairApply", {
      repairId: preview.repairId,
      params: repairParams(repairId, repairParam),
      approved: true,
      previewToken: preview.previewToken,
    });
    if (response.status === "success") {
      setRepairResult(response.content);
      setPreview(null);
      void runHealth();
      void refresh();
    } else setError(response.error);
  };

  const setMode = async (mode: DiagnosticsMode) => {
    const response = await ideMessenger.request("diagnostics/setMode", {
      mode,
    });
    if (response.status === "success") setResult(response.content);
    else setError(response.error);
  };

  const diagnose = async (fingerprint: string) => {
    const response = await ideMessenger.request("diagnostics/diagnose", {
      fingerprint,
    });
    if (response.status === "success") {
      setReport(response.content);
      setCopied(undefined);
      setError(undefined);
    } else setError(response.error);
  };

  const copyReport = async (format: "markdown" | "github-issue") => {
    if (!report) return;
    const response = await ideMessenger.request("diagnostics/exportReport", {
      fingerprint: report.fingerprint,
      format,
    });
    if (response.status === "success") {
      await navigator.clipboard.writeText(response.content.content);
      setCopied(
        format === "markdown" ? "Report copied." : "Issue draft copied.",
      );
    } else setError(response.error);
  };

  const dismiss = async (fingerprint: string) => {
    const response = await ideMessenger.request("diagnostics/dismiss", {
      fingerprint,
    });
    if (response.status === "success") setResult(response.content);
    else setError(response.error);
  };

  const modelKinds = [
    ...new Set(
      (result?.issues ?? []).flatMap((issue) =>
        Object.keys(issue.modelKinds ?? {}),
      ),
    ),
  ].sort();
  const visibleIssues = (result?.issues ?? []).filter(
    (issue) =>
      modelKindFilter === "all" ||
      (issue.modelKinds?.[modelKindFilter] ?? 0) > 0,
  );

  return (
    <div className="mb-4 flex min-w-0 flex-col gap-6 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">
      <ConfigHeader
        title="Diagnostics"
        subtext="Recurring failures remembered locally on this machine. Prompts, chat content, tool arguments, secrets, file contents, screenshots, and full private paths are never stored."
        className="mb-0"
      />

      <section>
        <h3 className="m-0 text-base font-semibold">Failure monitoring</h3>
        <div
          role="radiogroup"
          aria-label="Failure monitoring"
          className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2"
        >
          {(
            [
              [
                "monitor",
                "Monitor locally",
                "Record redacted failures and show recurring issues.",
              ],
              [
                "safe-repairs",
                "Allow safe repairs",
                "Record failures and allow allowlisted repairs, each with preview and specific approval.",
              ],
              [
                "off",
                "Off",
                "Stop recording failures. Existing local history stays visible.",
              ],
            ] as const
          ).map(([mode, label, description]) => (
            <label
              key={mode}
              className="block cursor-pointer rounded-lg border border-solid border-description p-3"
            >
              <input
                type="radio"
                name="diagnostics-mode"
                value={mode}
                checked={result?.mode === mode}
                onChange={() => void setMode(mode)}
              />{" "}
              <span className="font-semibold">{label}</span>
              <span className="mt-1 block text-description">{description}</span>
            </label>
          ))}
        </div>
      </section>

      <section>
        <div className="flex items-center justify-between gap-3">
          <h3 className="m-0 text-base font-semibold">Health checks</h3>
          <Button variant="outline" onClick={() => void runHealth()}>
            Run health checks
          </Button>
        </div>
        {health && (
          <ul className="m-0 mt-3 list-none space-y-2 p-0">
            {health.checks.map((check) => (
              <li
                key={check.id}
                data-testid="health-check"
                className="rounded-lg border border-solid border-description p-3"
              >
                <span className="font-semibold">{check.title}</span>{" "}
                <span data-testid="health-status">{check.status}</span>
                <span className="block text-description">{check.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h3 className="m-0 text-base font-semibold">Safe repairs</h3>
        {!safeRepairsOn && (
          <p className="mt-2 text-description">
            Safe repairs are off. Preview stays available, apply is disabled
            until Allow safe repairs is selected above.
          </p>
        )}
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label>
            Repair
            <select
              aria-label="Repair"
              value={repairId}
              onChange={(event) => {
                setRepairId(event.target.value);
                setPreview(null);
              }}
              className="ml-2 rounded border border-solid border-description bg-transparent p-1"
            >
              <option value="mcp-reconnect">Reconnect MCP server</option>
              <option value="mcp-disable">Disable MCP server</option>
              <option value="corrupt-session-quarantine">
                Quarantine corrupt session
              </option>
              <option value="speech-backend-select">
                Select speech backend
              </option>
            </select>
          </label>
          <label>
            {repairId === "speech-backend-select"
              ? "Backend (espeak, espeak-ng, spd-say)"
              : repairId === "corrupt-session-quarantine"
                ? "Session id"
                : "MCP server id"}
            <input
              aria-label="Repair target"
              value={repairParam}
              onChange={(event) => setRepairParam(event.target.value)}
              className="ml-2 rounded border border-solid border-description bg-transparent p-1"
            />
          </label>
          <Button
            variant="outline"
            disabled={repairTargetHint(repairId, repairParam) !== null}
            onClick={() => void previewRepair(repairId, repairParam)}
          >
            Preview repair
          </Button>
        </div>
        {repairTargetHint(repairId, repairParam) && (
          <p role="status" className="mb-0 mt-2 text-description">
            {repairTargetHint(repairId, repairParam)}
          </p>
        )}
        {preview && (
          <div
            data-testid="repair-preview"
            className="mt-3 rounded-lg border border-solid border-description p-3"
          >
            <p className="m-0 font-semibold">{preview.title}</p>
            <p className="mb-0 mt-1">{preview.preview}</p>
            <div className="mt-3 flex gap-2">
              <Button
                variant="outline"
                disabled={!safeRepairsOn}
                onClick={() => void applyPreview()}
              >
                Approve and apply
              </Button>
              <Button variant="outline" onClick={() => setPreview(null)}>
                Cancel
              </Button>
            </div>
            {!safeRepairsOn && (
              <p className="mb-0 mt-2 text-description">
                Apply disabled: safe repairs are off.
              </p>
            )}
          </div>
        )}
        {repairResult && (
          <p role="status" data-testid="repair-result" className="mt-3">
            Repair {repairResult.repairId}: {repairResult.outcome}.{" "}
            {repairResult.detail}
            {repairResult.outcome === "rolled-back"
              ? " Previous state was restored."
              : ""}
            {repairResult.outcome === "rollback-failed"
              ? " Rollback failed, backup preserved in the diagnostics backup folder."
              : ""}
          </p>
        )}
      </section>

      <section>
        <div className="flex items-center justify-between gap-3">
          <h3 className="m-0 text-base font-semibold">Recurring failures</h3>
          <Button variant="outline" onClick={() => void refresh()}>
            Refresh
          </Button>
        </div>
        {error && (
          <p role="alert" className="mt-3">
            Diagnostics unavailable ({error}).
          </p>
        )}
        {!result && !error && <p role="status">Checking diagnostics...</p>}
        {result && result.issues.length === 0 && (
          <p className="mt-3 text-description">
            No recurring failures recorded. Monitoring is local only, and
            prompts, secrets, tool arguments, and full private paths are never
            stored.
          </p>
        )}
        {result && result.corruptLines > 0 && (
          <p className="mt-3 text-description">
            {result.corruptLines} unreadable ledger line
            {result.corruptLines === 1 ? "" : "s"} skipped.
          </p>
        )}
        {modelKinds.length > 0 && (
          <label className="mt-3 block">
            Model kind
            <select
              aria-label="Model kind"
              value={modelKindFilter}
              onChange={(event) => setModelKindFilter(event.target.value)}
              className="ml-2 rounded border border-solid border-description bg-transparent p-1"
            >
              <option value="all">All model kinds</option>
              {modelKinds.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </label>
        )}
        {result && result.issues.length > 0 && visibleIssues.length === 0 && (
          <p className="mt-3 text-description">
            No recurring failures for model kind {modelKindFilter}.
          </p>
        )}
        <ul className="m-0 mt-3 list-none space-y-3 p-0">
          {visibleIssues.map((issue) => (
            <li
              key={issue.fingerprint}
              data-testid="diagnostics-issue"
              className="rounded-lg border border-solid border-description p-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="m-0 font-semibold">{issue.title}</p>
                  <p className="mb-0 mt-1 text-description">
                    {issue.count} time{issue.count === 1 ? "" : "s"} ·{" "}
                    {issue.sessionsAffected} session
                    {issue.sessionsAffected === 1 ? "" : "s"} · first{" "}
                    {formatTime(issue.firstSeen)} · last{" "}
                    {formatTime(issue.lastSeen)} · severity {issue.severity} ·
                    recovery {Math.round(issue.recoveryRate * 100)}%
                    {issue.attention ? " · needs attention" : ""}
                    {issue.snoozedUntil
                      ? ` · snoozed until ${formatTime(issue.snoozedUntil)}`
                      : ""}
                    {issue.modelKinds &&
                    Object.keys(issue.modelKinds).length > 0
                      ? ` · model kind ${Object.entries(issue.modelKinds)
                          .sort(([a], [b]) => a.localeCompare(b))
                          .map(([kind, count]) => `${kind} (${count})`)
                          .join(", ")}`
                      : ""}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    onClick={() => void diagnose(issue.fingerprint)}
                  >
                    Diagnose
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() =>
                      setExpanded(
                        expanded === issue.fingerprint
                          ? undefined
                          : issue.fingerprint,
                      )
                    }
                  >
                    {expanded === issue.fingerprint
                      ? "Hide evidence"
                      : "Evidence"}
                  </Button>
                  {issue.attention && (
                    <Button
                      variant="outline"
                      onClick={() => void dismiss(issue.fingerprint)}
                    >
                      Dismiss for 30 days
                    </Button>
                  )}
                </div>
              </div>
              {expanded === issue.fingerprint && (
                <ul className="mb-0 mt-3 list-none space-y-2 p-0">
                  {issue.evidence.map((event) => (
                    <li key={event.id} className="text-description">
                      {formatTime(event.timestamp)} · {event.source} ·{" "}
                      {event.message} · {event.recovery}
                      {event.mcpServerId
                        ? ` · server ${event.mcpServerId}`
                        : ""}
                      {event.toolName ? ` · tool ${event.toolName}` : ""}
                      {event.fieldNames?.length
                        ? ` · fields ${event.fieldNames.join(", ")}`
                        : ""}
                      {event.modelKind
                        ? ` · model kind ${event.modelKind}`
                        : ""}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      </section>

      {report && (
        <section
          data-testid="diagnosis-report"
          className="rounded-lg border border-solid border-description p-3"
        >
          <h3 className="m-0 text-base font-semibold">Diagnosis report</h3>
          <p className="mb-0 mt-2">
            Likely root: {report.likelyRoot ?? "none supported by evidence"}
          </p>
          <p className="mb-0 mt-1">
            Confidence: {report.confidence}
            {report.confidence === "low"
              ? " (low confidence, evidence is weak or conflicting)"
              : ""}
          </p>
          <ul className="mb-0 mt-2 list-disc pl-5">
            {report.confidenceReasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <h4 className="mb-0 mt-3 font-semibold">Unknowns</h4>
          <ul className="mb-0 mt-1 list-disc pl-5">
            {report.unknowns.map((unknown) => (
              <li key={unknown}>{unknown}</li>
            ))}
          </ul>
          <h4 className="mb-0 mt-3 font-semibold">Evidence</h4>
          <ul className="mb-0 mt-1 list-none space-y-1 p-0">
            {report.evidence.map((event) => (
              <li key={event.eventId} className="text-description">
                {formatTime(event.timestamp)} · {event.eventId} · {event.role} ·{" "}
                {event.summary}
              </li>
            ))}
          </ul>
          {report.downstreamSymptoms.length > 0 && (
            <>
              <h4 className="mb-0 mt-3 font-semibold">Downstream symptoms</h4>
              <ul className="mb-0 mt-1 list-disc pl-5">
                {report.downstreamSymptoms.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </>
          )}
          <p className="mb-0 mt-3">
            {report.suggestedRepairId
              ? `Suggested repair id: ${report.suggestedRepairId}`
              : `Suggested code-fix area: ${report.codeFixArea ?? "not established"}`}
          </p>
          <p className="mb-0 mt-1">
            Verification check: {report.verificationCheck}
          </p>
          {report.suggestedRepairId &&
            health?.implementedRepairIds.includes(report.suggestedRepairId) &&
            safeRepairsOn && (
              <div className="mt-3">
                <Button
                  variant="outline"
                  disabled={
                    repairTargetHint(report.suggestedRepairId, repairParam) !==
                    null
                  }
                  onClick={() => {
                    setRepairId(report.suggestedRepairId!);
                    void previewRepair(report.suggestedRepairId!, repairParam);
                  }}
                >
                  Preview suggested repair
                </Button>
                {repairTargetHint(report.suggestedRepairId, repairParam) && (
                  <p role="status" className="mb-0 mt-2 text-description">
                    {repairTargetHint(report.suggestedRepairId, repairParam)}
                  </p>
                )}
              </div>
            )}
          <p className="mb-0 mt-1 text-description">
            {report.sessionsAffected} session
            {report.sessionsAffected === 1 ? "" : "s"} affected · recovery{" "}
            {Math.round(report.recoveryRate * 100)}%
          </p>
          <div className="mt-3 flex gap-2">
            <Button
              variant="outline"
              onClick={() => void copyReport("markdown")}
            >
              Copy Markdown report
            </Button>
            <Button
              variant="outline"
              onClick={() => void copyReport("github-issue")}
            >
              Copy GitHub issue draft
            </Button>
          </div>
          {copied && (
            <p role="status" className="mb-0 mt-2">
              {copied}
            </p>
          )}
        </section>
      )}
      <section>
        <h3 className="m-0 text-base font-semibold">Plan run report</h3>
        <p className="mb-0 mt-1 text-description">
          {plan
            ? "Save the current plan run report as JSON. It stays out of the chat column."
            : "No plan in the current session."}
        </p>
        <div className="mt-3">
          <Button
            variant="outline"
            disabled={!plan?.planningSessionId || isStreaming}
            onClick={() => void savePlanRunReport()}
          >
            Save run report
          </Button>
        </div>
        {planReportError && (
          <p role="alert" className="mb-0 mt-2 text-error">
            {planReportError}
          </p>
        )}
      </section>
    </div>
  );
}
