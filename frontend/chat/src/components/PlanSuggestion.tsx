import { ArrowsRightLeftIcon } from "@heroicons/react/24/outline";
import { useEffect, useState } from "react";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { routePlanAssessment, setMode } from "../redux/slices/sessionSlice";
import { planDecisionGate } from "../util/planAssessment";

export const PLAN_COUNTDOWN_SECONDS = 10;

/**
 * After-send Plan offer. The prompt is already in chat and execution
 * is held before any tool runs. Switch reroutes that same prompt to
 * Plan once. Skip or timeout continues in Agent once. Never shown
 * while typing.
 */
export function PlanSuggestion() {
  const dispatch = useAppDispatch();
  const assessment = useAppSelector((state) => state.session.planAssessment);
  const [remainingMs, setRemainingMs] = useState(PLAN_COUNTDOWN_SECONDS * 1000);
  const offered = assessment?.status === "offered" ? assessment : undefined;

  useEffect(() => {
    if (!offered) return;
    setRemainingMs(PLAN_COUNTDOWN_SECONDS * 1000);
    const deadline = Date.now() + PLAN_COUNTDOWN_SECONDS * 1000;
    const timer = setInterval(() => {
      setRemainingMs(Math.max(0, deadline - Date.now()));
    }, 100);
    return () => clearInterval(timer);
  }, [offered?.turnId]);

  if (!offered) return null;
  const remainingSeconds = Math.ceil(remainingMs / 1000);
  const choose = (decision: "plan" | "agent") => {
    if (!planDecisionGate.resolve(offered.turnId, decision)) return;
    dispatch(routePlanAssessment({ turnId: offered.turnId, decision }));
    if (decision === "plan") dispatch(setMode("plan"));
  };
  return (
    <div
      role="status"
      aria-label="Plan suggestion"
      className="relative m-2 rounded-lg border border-solid border-border"
    >
      <div className="px-3 pt-2.5">
        <div className="flex items-center gap-1.5 text-sm font-medium text-amber-600 dark:text-amber-400">
          <ArrowsRightLeftIcon aria-hidden="true" className="h-4 w-4" />
          Plan Mode
        </div>
        <p className="mt-1 text-sm">
          {offered.rationale || "This request has several dependent steps."}{" "}
          Switch to Plan to review a plan before anything changes, or continue
          in Agent in {remainingSeconds}s.
        </p>
        {!!offered.subtaskOutline?.length && (
          <ul className="mt-1 list-disc pl-5 text-xs text-description">
            {offered.subtaskOutline.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        )}
        <div className="flex items-center justify-end gap-2 pb-2.5 pt-2">
          <button
            type="button"
            className="cursor-pointer rounded border-none bg-transparent px-2 py-1 text-xs text-foreground hover:underline"
            onClick={() => choose("agent")}
          >
            Skip
          </button>
          <button
            type="button"
            className="cursor-pointer rounded bg-amber-400 px-3 py-1 text-xs font-semibold text-black hover:bg-amber-300"
            onClick={() => choose("plan")}
          >
            Switch to Plan
          </button>
        </div>
      </div>
      <div
        role="progressbar"
        aria-label="Time until continuing in Agent"
        aria-valuemin={0}
        aria-valuemax={PLAN_COUNTDOWN_SECONDS}
        aria-valuenow={remainingSeconds}
        className="h-[3px] w-full overflow-hidden rounded-b-lg bg-border"
      >
        <div
          className="h-full bg-amber-400 transition-[width] duration-100 ease-linear"
          style={{
            width: `${Math.max(0, Math.min(100, (remainingMs / (PLAN_COUNTDOWN_SECONDS * 1000)) * 100))}%`,
          }}
        />
      </div>
    </div>
  );
}
