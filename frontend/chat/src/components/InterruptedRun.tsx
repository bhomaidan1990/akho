import { useEffect, useState } from "react";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { selectCurrentToolCalls } from "../redux/selectors/selectToolCalls";
import { stopBackgroundRun } from "../redux/thunks/backgroundRuns";
import { OutcomeDecision, resumeRun } from "../redux/thunks/resumeRun";
import { getTerminalCommand } from "../util/toolCallState";

const BUTTON = "cursor-pointer text-xs hover:underline";

export function InterruptedRun() {
  const dispatch = useAppDispatch();
  const { id, interrupted, unknownOutcomes } = useAppSelector(
    (state) => state.session,
  );
  const calls = useAppSelector(selectCurrentToolCalls);
  const [decisions, setDecisions] = useState<Record<string, OutcomeDecision>>(
    {},
  );
  const [resuming, setResuming] = useState(false);
  useEffect(() => {
    setDecisions({});
    setResuming(false);
  }, [id, interrupted]);
  if (!interrupted) return null;

  const resume = async (decided?: Record<string, OutcomeDecision>) => {
    setResuming(true);
    await dispatch(resumeRun(decided));
    setResuming(false);
  };
  const decide = (toolCallId: string, decision: OutcomeDecision) => {
    const decided = { ...decisions, [toolCallId]: decision };
    setDecisions(decided);
    if (unknownOutcomes?.every((unknown) => decided[unknown])) {
      void resume(decided);
    }
  };
  const unknown = calls.filter(
    ({ toolCallId }) =>
      unknownOutcomes?.includes(toolCallId) && !decisions[toolCallId],
  );

  return (
    <div
      role="status"
      aria-label="Interrupted run"
      className="border-warning/50 bg-warning/10 relative m-2 flex flex-col gap-1 rounded-md border border-solid p-3"
    >
      <p className="thread-message m-0 text-warning">
        {unknown.length > 0
          ? "These steps started, but it is not known whether they finished. Check their effect, then choose for each one."
          : "This run was interrupted before it finished."}
      </p>
      {unknown.map((call) => {
        const label =
          getTerminalCommand(call) ??
          `${call.toolCall.function.name} ${call.toolCall.function.arguments}`;
        return (
          <div key={call.toolCallId} className="flex items-center gap-3">
            <code className="min-w-0 flex-1 truncate text-xs" title={label}>
              {label}
            </code>
            <button
              type="button"
              className={BUTTON}
              aria-label={`Run again: ${label}`}
              onClick={() => decide(call.toolCallId, "repeat")}
            >
              Run again
            </button>
            <button
              type="button"
              className={BUTTON}
              aria-label={`Do not run again: ${label}`}
              onClick={() => decide(call.toolCallId, "skip")}
            >
              Do not run again
            </button>
          </div>
        );
      })}
      <div className="flex items-center gap-3">
        {!unknownOutcomes?.length && (
          <button
            type="button"
            className={BUTTON}
            disabled={resuming}
            onClick={() => void resume()}
          >
            {resuming ? "Resuming" : "Resume"}
          </button>
        )}
        <button
          type="button"
          className={BUTTON}
          onClick={() => void dispatch(stopBackgroundRun(id))}
        >
          Stop
        </button>
      </div>
    </div>
  );
}
