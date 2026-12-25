import type { RecurringFailureIssue } from "@continuedev/shared/contracts/diagnostics";
import { useCallback, useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { buildConfigRoute } from "../util/navigation";
import { Button } from "./ui";

/**
 * Calm recurring-failure card (issue #394). Shows the newest issue
 * that crossed its threshold and is not snoozed. No red crash
 * styling: these are recoverable, remembered failures.
 */
export function RecurringFailureBanner() {
  const ideMessenger = useContext(IdeMessengerContext);
  const navigate = useNavigate();
  const [issue, setIssue] = useState<RecurringFailureIssue | undefined>();

  const refresh = useCallback(() => {
    void ideMessenger
      .request("diagnostics/list", undefined)
      .then((response) => {
        if (response.status !== "success") return;
        setIssue(response.content.issues.find((item) => item.attention));
      })
      .catch(() => undefined);
  }, [ideMessenger]);

  useEffect(() => {
    refresh();
    // Failures can accumulate while the window is in the
    // background; refresh when the user returns to it.
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  if (!issue) return null;

  const dismiss = async () => {
    const response = await ideMessenger.request("diagnostics/dismiss", {
      fingerprint: issue.fingerprint,
    });
    if (response.status === "success") {
      setIssue(response.content.issues.find((item) => item.attention));
    }
  };

  const turnOff = async () => {
    const response = await ideMessenger.request("diagnostics/setMode", {
      mode: "off",
    });
    if (response.status === "success") setIssue(undefined);
  };

  return (
    <div
      role="status"
      aria-label="Recurring failure"
      className="border-warning/50 bg-warning/10 relative m-2 flex flex-col gap-1 rounded-md border border-solid p-3"
    >
      <p className="thread-message m-0">
        A failure keeps recurring: {issue.title} ({issue.count} times). It is
        remembered locally in Diagnostics.
      </p>
      <div className="flex items-center gap-3">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => navigate(buildConfigRoute("diagnostics"))}
        >
          Open Diagnostics
        </Button>
        <Button variant="ghost" size="sm" onClick={() => void dismiss()}>
          Dismiss for 30 days
        </Button>
        <Button variant="ghost" size="sm" onClick={() => void turnOff()}>
          Turn monitoring off
        </Button>
      </div>
    </div>
  );
}
