import {
  ArrowsRightLeftIcon,
  CheckIcon,
  ChevronDownIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { canStop } from "../redux/sessionScope";
import { setMode } from "../redux/slices/sessionSlice";
import { hasComposerDraft } from "../redux/thunks/session";
import { updateSharedConfig } from "../redux/thunks/updateSharedConfig";
import {
  looksComplex,
  PlanSwitchPreference,
  resolvePlanSwitchPreference,
} from "../util/planSuggestion";

export const PLAN_COUNTDOWN_SECONDS = 10;

const PREFERENCE_LABELS: Record<PlanSwitchPreference, string> = {
  ask: "Always ask",
  never: "Never",
  always: "Always run",
};

/**
 * Complex request in Agent mode: offer Plan first, with a visible
 * countdown progress bar. The preference is global user config:
 * "ask" shows this card every time, "never" never offers or
 * switches, and "always" switches to Plan without asking. A legacy
 * suggestPlan false counts as "never" until the user picks again.
 * Skip stays in Agent for this draft only, Switch to Plan switches
 * now with the draft kept, and letting the timer run out switches.
 * Any interaction with the card, further typing, or sending the
 * request cancels the timer so it never fires under the user.
 */
export function PlanSuggestion() {
  const dispatch = useAppDispatch();
  const preference = useAppSelector((state) =>
    resolvePlanSwitchPreference(state.config.config.ui),
  );
  const sessionId = useAppSelector((state) => state.session.id);
  const draft = useAppSelector((state) => state.session.composerDraft);
  const hasDraft = hasComposerDraft(draft);
  const suggested = useAppSelector(
    ({ session }) =>
      session.mode === "agent" &&
      (!session.plan || session.plan.status === "completed") &&
      !session.interrupted &&
      !canStop(session) &&
      looksComplex(session.composerDraft),
  );
  const [declined, setDeclined] = useState(false);
  const [timerCancelled, setTimerCancelled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [remainingMs, setRemainingMs] = useState(PLAN_COUNTDOWN_SECONDS * 1000);
  const wasActive = useRef(false);
  const draftAtStart = useRef(draft);

  useEffect(() => {
    setDeclined(false);
    setMenuOpen(false);
  }, [sessionId, hasDraft]);

  const active = suggested && !declined && preference === "ask";

  // Always run: switch as soon as a complex draft is detected, with
  // no card and no countdown. The draft is kept in Plan mode.
  useEffect(() => {
    if (suggested && !declined && preference === "always") {
      dispatch(setMode("plan"));
    }
  }, [suggested, declined, preference, dispatch]);

  // Typing after the card appears cancels the timer. The draft that
  // first crossed the complexity threshold is the baseline, so the
  // keystroke that revealed the card does not cancel it at once.
  useEffect(() => {
    if (!active) {
      wasActive.current = false;
      return;
    }
    if (!wasActive.current) {
      wasActive.current = true;
      draftAtStart.current = draft;
      setTimerCancelled(false);
      setRemainingMs(PLAN_COUNTDOWN_SECONDS * 1000);
      return;
    }
    if (draft !== draftAtStart.current) {
      setTimerCancelled(true);
    }
  }, [active, draft]);

  useEffect(() => {
    if (!active || timerCancelled) return;
    const deadline = Date.now() + PLAN_COUNTDOWN_SECONDS * 1000;
    const timer = setInterval(() => {
      const left = deadline - Date.now();
      if (left <= 0) {
        clearInterval(timer);
        setRemainingMs(0);
        dispatch(setMode("plan"));
      } else {
        setRemainingMs(left);
      }
    }, 100);
    return () => clearInterval(timer);
  }, [active, timerCancelled, dispatch]);

  if (!active) return null;

  const remainingSeconds = Math.ceil(remainingMs / 1000);
  const choosePreference = (next: PlanSwitchPreference) => {
    setMenuOpen(false);
    setTimerCancelled(true);
    dispatch(
      updateSharedConfig({
        planSwitchPreference: next,
        suggestPlan: next !== "never",
      }),
    );
    if (next === "never") {
      setDeclined(true);
    } else if (next === "always") {
      dispatch(setMode("plan"));
    }
    // "ask" keeps the card open with the timer cancelled, so the
    // user still chooses Skip or Switch to Plan for this draft.
  };

  return (
    <div
      role="status"
      aria-label="Plan suggestion"
      className="relative m-2 rounded-lg border border-solid border-border"
      onPointerDownCapture={() => setTimerCancelled(true)}
      onFocusCapture={() => setTimerCancelled(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setMenuOpen(false);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") setMenuOpen(false);
      }}
    >
      <div className="px-3 pt-2.5">
        <div className="flex items-center gap-1.5 text-sm font-medium text-amber-600 dark:text-amber-400">
          <ArrowsRightLeftIcon aria-hidden="true" className="h-4 w-4" />
          Plan Mode
        </div>
        <p className="mt-1 text-sm">
          {timerCancelled
            ? "This request looks complex. Switch to Plan to review a plan before anything changes, or skip and stay in Agent. Nothing is sent yet."
            : `This request looks complex. Switching to Plan in ${remainingSeconds}s so you can review a plan before anything changes. Nothing is sent yet.`}
        </p>
        <div className="relative mt-2 flex items-center gap-2 pb-2.5">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            className="flex cursor-pointer items-center gap-1 rounded border-none bg-transparent px-1 py-0.5 text-xs text-foreground hover:underline"
            onClick={() => setMenuOpen((open) => !open)}
          >
            {PREFERENCE_LABELS[preference]}
            <ChevronDownIcon aria-hidden="true" className="h-3 w-3" />
          </button>
          {menuOpen && (
            <div
              role="menu"
              aria-label="Plan switch preference"
              className="absolute left-0 top-full z-10 mt-1 min-w-36 rounded-md border border-solid border-border bg-vsc-background py-1 shadow-lg"
            >
              {(Object.keys(PREFERENCE_LABELS) as PlanSwitchPreference[]).map(
                (value) => (
                  <button
                    key={value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={preference === value}
                    className="flex w-full cursor-pointer items-center justify-between gap-3 border-none bg-transparent px-2.5 py-1 text-left text-xs text-foreground hover:bg-amber-500/15"
                    onClick={() => choosePreference(value)}
                  >
                    {PREFERENCE_LABELS[value]}
                    {preference === value && (
                      <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
                    )}
                  </button>
                ),
              )}
            </div>
          )}
          <span className="flex-1" />
          <button
            type="button"
            className="cursor-pointer rounded border-none bg-transparent px-2 py-1 text-xs text-foreground hover:underline"
            onClick={() => setDeclined(true)}
          >
            Skip
          </button>
          <button
            type="button"
            className="cursor-pointer rounded bg-amber-400 px-3 py-1 text-xs font-semibold text-black hover:bg-amber-300"
            onClick={() => dispatch(setMode("plan"))}
          >
            Switch to Plan
          </button>
        </div>
      </div>
      <div
        role="progressbar"
        aria-label="Time until switching to Plan"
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
