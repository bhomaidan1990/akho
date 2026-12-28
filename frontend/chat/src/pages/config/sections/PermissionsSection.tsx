// Design adapted from aaif-goose/goose (Apache-2.0) permission settings
// (ui/desktop/src/components/settings/{mode,permission}). Reimplemented in
// Continue's component style; no goose branding.
import type { AuditListResult } from "@continuedev/shared/contracts/audit";
import {
  PERMISSION_MODES,
  PermissionMode,
  sanitizePermissionMode,
  validatePermissionRule,
} from "@continuedev/shared/tools/permissions/permissionModes";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import Alert from "../../../components/gui/Alert";
import { Button, Card } from "../../../components/ui";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import {
  addPermissionRule,
  clearAutonomousOptIn,
  clearPermissionRules,
  optInAutonomous,
  removePermissionRule,
  setPermissionMode,
} from "../../../redux/slices/uiSlice";
import { ConfigHeader } from "../components/ConfigHeader";

const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  manual:
    "Ask before every tool call, including reads, unless a remembered rule applies.",
  smart:
    "Allow reads. Ask before writes, shell commands and network access. Respect individual tool settings.",
  autonomous:
    "Allow tools, MCP, writes, shell and network for this session without approval dialogs. Selecting it opts in this session.",
};

const field =
  "mt-1 block box-border min-h-9 w-full min-w-0 rounded-lg border border-solid border-description bg-input px-2.5 py-1.5 text-sm font-normal text-input-foreground placeholder:text-description [&:not([type])]:!border-description";
const primary =
  "bg-primary-hover font-semibold hover:enabled:underline hover:enabled:brightness-100";

export function PermissionsSection() {
  const dispatch = useAppDispatch();
  const mode = useAppSelector((store) =>
    sanitizePermissionMode(store.ui.permissionMode),
  );
  const rules = useAppSelector((store) => store.ui.permissionRules ?? []);
  const auditLog = useAppSelector((store) => store.ui.permissionAuditLog);
  const sessionId = useAppSelector((store) => store.session.id);
  const optedIn = useAppSelector(
    (store) =>
      store.ui.autonomousOptInSessionId !== null &&
      store.ui.autonomousOptInSessionId === store.session.id,
  );

  const ideMessenger = useContext(IdeMessengerContext);
  const [durableAudit, setDurableAudit] = useState<AuditListResult | null>(
    null,
  );
  const [auditError, setAuditError] = useState<string | undefined>();
  const auditRequest = useRef(0);
  const refreshAudit = useCallback(async () => {
    const current = ++auditRequest.current;
    try {
      const result = await ideMessenger.request("audit/list", { limit: 50 });
      if (current !== auditRequest.current) return;
      if (result.status === "success") {
        setDurableAudit(result.content);
        setAuditError(undefined);
      } else {
        setAuditError(result.error);
      }
    } catch (e) {
      if (current === auditRequest.current)
        setAuditError(e instanceof Error ? e.message : String(e));
    }
  }, [ideMessenger]);
  useEffect(() => {
    void refreshAudit();
  }, [refreshAudit, auditLog]);
  const entries = (durableAudit?.entries ?? auditLog ?? [])
    .slice(-50)
    .reverse();
  const auditVerified = !auditError && durableAudit?.verification.ok;

  const [toolName, setToolName] = useState("");
  const [decision, setDecision] = useState<"allow" | "deny">("allow");
  const [argPattern, setArgPattern] = useState("");
  const [formError, setFormError] = useState<string | undefined>();

  const addRule = () => {
    const candidate = {
      toolName: toolName.trim(),
      decision,
      argPattern: argPattern.trim() || undefined,
    };
    const error = validatePermissionRule(candidate);
    if (error) {
      setFormError(error);
      return;
    }
    setFormError(undefined);
    dispatch(
      addPermissionRule({
        ...candidate,
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
        createdAt: Date.now(),
      }),
    );
    setToolName("");
    setArgPattern("");
  };

  return (
    <div className="mb-4 flex min-w-0 flex-col gap-6 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere] [&_:focus-visible]:outline [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-border-focus [&_button]:my-0 [&_button]:min-h-8 [&_button]:px-3 [&_code]:text-sm">
      <ConfigHeader title="Permissions" className="mb-0" />
      <section>
        <h3 className="m-0 text-base font-semibold">Permission mode</h3>
        <div
          role="radiogroup"
          aria-label="Permission mode"
          className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2"
        >
          {PERMISSION_MODES.map((m) => (
            <label
              key={m}
              className={`cursor-pointer rounded-default border border-solid p-3 ${mode === m ? "border-accent bg-list-active text-list-active-foreground ring-1 ring-accent" : "border-border bg-input text-input-foreground hover:bg-list-hover"}`}
            >
              <span className="flex items-center gap-2 font-semibold">
                <input
                  className="m-0 h-4 w-4 shrink-0 accent-primary"
                  type="radio"
                  name="permission-mode"
                  checked={mode === m}
                  onChange={() =>
                    dispatch(
                      m === "autonomous"
                        ? optInAutonomous(sessionId)
                        : setPermissionMode(m),
                    )
                  }
                  aria-labelledby={`mode-name-${m}`}
                  aria-describedby={`mode-${m}`}
                />
                <span id={`mode-name-${m}`}>
                  {m[0].toUpperCase() + m.slice(1)}
                </span>
              </span>
              <span className="mt-1.5 block" id={`mode-${m}`}>
                {MODE_DESCRIPTIONS[m]}
              </span>
            </label>
          ))}
        </div>
        <p className="mb-0 mt-2 text-description">
          All modes respect disabled tools and remembered deny rules.
          Computer-control lease and desktop form-submit/JavaScript confirmation
          stay explicit.
        </p>
        {mode === "autonomous" && (
          <Alert type="warning" className="mt-3">
            <strong role="status">
              {optedIn
                ? "Autonomous is active for this session."
                : "Smart rules apply until you opt in."}
            </strong>
            <div>
              Autonomous mode runs writes and shell commands without asking.
            </div>
            {optedIn && (
              <ul className="mb-0 mt-2 list-disc pl-5">
                <li>
                  Auto-approved: tools, MCP, terminal, file edits, web, plan
                  execution, subagents.
                </li>
                <li>
                  Hard-denied, no prompt: disabled tools, remembered deny,
                  protected paths, audit unavailable.
                </li>
                <li>
                  Explicit gate stays: computer-control lease, desktop
                  form-submit/JavaScript confirmation, cross-origin or
                  JavaScript-link navigation, and Enter-key navigation.
                </li>
              </ul>
            )}
            <div className="mt-2">
              {optedIn ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    dispatch(clearAutonomousOptIn());
                    dispatch(setPermissionMode("smart"));
                  }}
                >
                  Revoke session access
                </Button>
              ) : (
                <Button
                  className={primary}
                  onClick={() => dispatch(optInAutonomous(sessionId))}
                >
                  Enable Autonomous for this session
                </Button>
              )}
            </div>
          </Alert>
        )}
      </section>

      <section>
        <h3 className="m-0 text-base font-semibold">Remembered rules</h3>
        <p className="mb-3 mt-1">
          <strong>Deny takes priority</strong> over matching allow rules and
          Autonomous mode. Rules persist across sessions. Adding the same tool
          and pattern replaces its rule.
        </p>
        {rules.length === 0 ? (
          <div className="text-description">
            No remembered rules. Add one here or remember a decision during a
            tool call.
          </div>
        ) : (
          <div className="flex flex-col items-start gap-2">
            {rules.map((rule) => (
              <div
                key={rule.id}
                className="box-border flex w-full flex-wrap items-center gap-3 rounded-default border border-solid border-border bg-input px-3 py-2"
              >
                <span
                  className={`rounded-md border-0 border-l-4 border-solid bg-badge px-2 py-1 font-semibold capitalize text-badge-foreground ${rule.decision === "allow" ? "border-success" : "border-error"}`}
                >
                  {rule.decision}
                </span>
                <div className="min-w-0 flex-[1_1_12rem]">
                  <code>{rule.toolName}</code>
                  {rule.argPattern && (
                    <div className="text-description">
                      Pattern:{" "}
                      <code className="whitespace-pre-wrap">
                        {rule.argPattern}
                      </code>
                    </div>
                  )}
                </div>
                <Button
                  variant="outline"
                  aria-label={`Remove ${rule.toolName} ${rule.argPattern ?? ""}`.trim()}
                  onClick={() => dispatch(removePermissionRule(rule.id))}
                >
                  Remove
                </Button>
              </div>
            ))}
            <Button
              variant="outline"
              onClick={() => dispatch(clearPermissionRules())}
            >
              Clear all rules
            </Button>
          </div>
        )}
        <Card className="mt-3 border border-solid border-border bg-input">
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              addRule();
            }}
            onChange={() => setFormError(undefined)}
          >
            <label className="min-w-0 flex-[2_1_12rem] font-medium">
              Tool name
              <input
                className={field}
                placeholder="run_terminal_command"
                value={toolName}
                onChange={(e) => setToolName(e.target.value)}
              />
            </label>
            <label className="min-w-0 flex-[1_1_6rem] font-medium">
              Decision
              <select
                className={field}
                value={decision}
                onChange={(e) =>
                  setDecision(e.target.value as "allow" | "deny")
                }
              >
                <option value="allow">Allow</option>
                <option value="deny">Deny</option>
              </select>
            </label>
            <label className="min-w-0 flex-[2_1_12rem] font-medium">
              Shell pattern (optional)
              <input
                className={field}
                placeholder="npm run *"
                value={argPattern}
                onChange={(e) => setArgPattern(e.target.value)}
              />
            </label>
            <Button type="submit" className={`${primary} min-h-9`}>
              Add rule
            </Button>
          </form>
          <p className="mb-0 mt-2 text-description">
            Only <code>run_terminal_command</code> accepts a command prefix or
            glob. Leave blank to match every call.
          </p>
          {formError && (
            <Alert role="alert" type="error" className="mt-2">
              {formError}
            </Alert>
          )}
        </Card>
      </section>

      <section>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-base font-semibold">Permission audit log</h3>
          <Button variant="outline" onClick={() => void refreshAudit()}>
            Refresh
          </Button>
        </div>
        <p className="mb-3 mt-1 text-description">
          Auto-approvals require a recorded decision. The append-only log stores
          redacted summaries in{" "}
          <code>~/.continue/audit/permission-audit.jsonl</code>.
        </p>
        {auditError && (
          <Alert role="alert" type="warning">
            Durable audit unavailable ({auditError}). Auto-approvals will ask
            first until it recovers.{" "}
            {durableAudit
              ? "Showing the last loaded entries."
              : "Showing local entries only."}
          </Alert>
        )}
        {durableAudit && !durableAudit.verification.ok && (
          <Alert role="alert" type="warning">
            Audit chain verification failed: {durableAudit.verification.error}.
            Auto-approvals will ask first; move the log file aside manually to
            recover.
          </Alert>
        )}
        {durableAudit &&
          !auditError &&
          (auditVerified || entries.length > 0) && (
            <p
              className="my-2 flex flex-wrap items-center gap-x-3 gap-y-1"
              role="status"
            >
              <strong>
                {durableAudit.verification.ok
                  ? "Chain verified"
                  : "Chain failed"}
              </strong>
              {durableAudit.verification.checked} checked · Showing{" "}
              {entries.length} of {durableAudit.total}, newest first
            </p>
          )}
        {!durableAudit && !auditError ? (
          <div role="status">Checking audit log...</div>
        ) : entries.length === 0 ? (
          <div className="text-description">
            {auditVerified
              ? "No permission decisions recorded yet."
              : "Permission history unavailable. Refresh after the audit log recovers."}
          </div>
        ) : (
          <Card className="mt-3 border border-solid border-border bg-input py-0">
            {entries.map((entry, i) => (
              <details
                key={
                  "seq" in entry
                    ? `audit-${entry.seq}`
                    : `local-${entry.timestamp}-${entries.length - i}`
                }
                className="border-0 border-b border-solid border-border py-2 last:border-b-0"
                data-testid="permission-audit-entry"
              >
                <summary className="cursor-pointer rounded-md py-1 marker:text-accent hover:bg-list-hover">
                  <span className="inline-flex w-[calc(100%-1.5rem)] flex-wrap items-center gap-x-3 gap-y-1 align-middle">
                    <span className="rounded bg-badge px-2 py-0.5 font-semibold capitalize text-badge-foreground">
                      {entry.outcome ?? "Unknown"}
                    </span>
                    <code className="min-w-0 flex-[1_1_10rem]">
                      {entry.toolName}
                    </code>
                    <span className="tabular-nums text-description">
                      {new Date(entry.timestamp).toLocaleString()}
                    </span>
                  </span>
                </summary>
                <div className="mt-1 rounded-md bg-editor px-3 py-2">
                  <div>
                    <strong>Reason:</strong> {entry.reason}
                  </div>
                  <div>
                    Risk: {entry.risk} · Mode: {entry.mode}
                  </div>
                  {entry.argSummary && (
                    <code className="whitespace-pre-wrap">
                      {entry.argSummary}
                    </code>
                  )}
                </div>
              </details>
            ))}
          </Card>
        )}
      </section>
    </div>
  );
}
