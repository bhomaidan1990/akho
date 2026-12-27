import { useContext, useEffect, useState } from "react";
import type {
  ComputerControlActionClass,
  ComputerControlEnableResult,
  ComputerControlPublicState,
} from "@continuedev/shared/contracts/computerControl";

import { IdeMessengerContext } from "../context/IdeMessenger";
import { useWebviewListener } from "../hooks/useWebviewListener";
import { Button } from "./ui";

const BASE_CLASSES: ComputerControlActionClass[] = [
  "observe",
  "pointer-move",
  "click",
  "scroll",
];
const OPTIONAL_CLASSES: {
  label: string;
  classes: ComputerControlActionClass[];
}[] = [
  { label: "Type and press keys", classes: ["type-text", "key-chord"] },
  { label: "Drag", classes: ["drag"] },
  { label: "Focus windows", classes: ["focus-window"] },
  { label: "Raw key sequences", classes: ["raw-event"] },
];

export default function ComputerControlBanner({
  sessionId,
  sessionTitle,
}: {
  sessionId: string;
  sessionTitle?: string;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [state, setState] = useState<ComputerControlPublicState>();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [justStopped, setJustStopped] = useState(false);
  const [extraClasses, setExtraClasses] = useState<
    ComputerControlActionClass[]
  >([]);

  useWebviewListener(
    "desktop/computerControlStateChanged",
    async (next) => {
      setState(next);
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void ideMessenger
      .request("desktop/computerControlState", { sessionId })
      .then((result) => {
        if (!cancelled && result.status === "success") {
          setState(result.content as ComputerControlPublicState);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ideMessenger, sessionId]);

  const active = state?.state === "active";
  const unsupported =
    !active && (state?.capability?.unsupportedReasons?.length ?? 0) > 0;
  const workspaceName =
    (window as { workspacePaths?: string[] }).workspacePaths?.[0]
      ?.replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? "";

  const enable = async () => {
    setBusy(true);
    try {
      const result = await ideMessenger.request(
        "desktop/computerControlEnable",
        {
          sessionId,
          sessionTitle,
          grantedClasses: [...BASE_CLASSES, ...extraClasses],
        },
      );
      if (result.status === "success") {
        const content = result.content as ComputerControlEnableResult;
        setState(content.state);
        if (content.state.state === "active") {
          setConfirming(false);
          setJustStopped(false);
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      const result = await ideMessenger.request("desktop/computerControlStop", {
        sessionId,
      });
      if (result.status === "success") {
        setState(result.content as ComputerControlPublicState);
        setJustStopped(true);
      }
    } finally {
      setBusy(false);
    }
  };

  if (!state || unsupported) return null;

  const shell =
    "mx-2 mb-2 rounded-default border border-solid border-border px-3 py-2 text-xs";

  if (active && state.lease) {
    const totalSeconds = Math.max(0, Math.ceil(state.lease.remainingMs / 1000));
    const left = `${Math.floor(totalSeconds / 60)}:${String(
      totalSeconds % 60,
    ).padStart(2, "0")}`;
    const owner =
      state.lease.sessionId === sessionId ? "" : "another session · ";
    return (
      <div
        data-testid="computer-control-banner"
        role="status"
        className={shell}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="h-2 w-2 shrink-0 rounded-full bg-red-400" />
            <div className="min-w-0">
              <p className="thread-message m-0 font-medium">
                Computer control active
              </p>
              <p className="m-0 truncate text-description">
                {left} left · {owner}
                {workspaceName ? `workspace ${workspaceName} · ` : ""}
                screenshots go to the selected model · Stop:{" "}
                {state.stopShortcut}
              </p>
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            className="my-0 shrink-0 border-red-400/50 text-red-300"
            onClick={() => void stop()}
          >
            Stop
          </Button>
        </div>
      </div>
    );
  }

  if (confirming) {
    const safety: [string, string][] = [
      ["Expiry:", "10 minutes, or after 2 minutes idle"],
      ["Stop:", `${state.stopShortcut} anytime, or the Stop button`],
      ["Screenshots:", "sent to the selected model"],
      ...(state.capability?.displayServer === "x11"
        ? [
            ["X11 limit:", "no OS consent prompt, no per-app isolation"] as [
              string,
              string,
            ],
          ]
        : []),
    ];
    return (
      <div
        data-testid="computer-control-banner"
        role="status"
        className={`${shell} border-l-2 border-l-warning`}
      >
        <p className="thread-message m-0 text-sm font-semibold">
          Allow computer control for this session?
        </p>
        <p className="m-0 mt-0.5 text-description">
          {sessionTitle ?? "This session"}
          {workspaceName ? ` · workspace ${workspaceName}` : ""} · this session
          only, 10 minutes
        </p>
        <div className="mt-2.5 flex flex-wrap gap-2">
          {OPTIONAL_CLASSES.map(({ label, classes }) => {
            const selected = classes.every((cls) => extraClasses.includes(cls));
            return (
              <label
                key={label}
                className={`flex min-w-[150px] flex-1 cursor-pointer items-center gap-2 rounded-md border border-solid px-2.5 py-2 ${
                  selected
                    ? "border-[#159a72] bg-[#159a72]/15 text-foreground"
                    : "border-border text-description"
                }`}
              >
                <input
                  type="checkbox"
                  className="m-0 h-4 w-4 shrink-0 accent-[#159a72]"
                  disabled={busy}
                  checked={selected}
                  onChange={(event) =>
                    setExtraClasses((current) =>
                      event.target.checked
                        ? [...current, ...classes]
                        : current.filter((cls) => !classes.includes(cls)),
                    )
                  }
                />
                {label}
              </label>
            );
          })}
        </div>
        <p className="m-0 mt-2 text-description">
          Included: observe, pointer-move, click, scroll
        </p>
        <div className="mt-1.5 grid gap-x-6 gap-y-1 sm:grid-cols-2">
          {safety.map(([name, text]) => (
            <p key={name} className="m-0 text-description">
              <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-[#159a72] align-middle" />
              {name} {text}
            </p>
          ))}
        </div>
        {state.capability?.inputRoute?.includes("fake") && (
          <p className="m-0 mt-2 text-description">
            Test mode: fake adapter, no real mouse or keyboard input will
            happen.
          </p>
        )}
        {state.lastError && state.state !== "enabling" && (
          <p className="m-0 mt-2 text-warning">{state.lastError.message}</p>
        )}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-description">
            Nothing is enabled until you allow it.
          </span>
          <span className="flex gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              className="my-0"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy || state.state === "enabling"}
              className="my-0 bg-[#159a72] px-3 text-white hover:enabled:bg-[#0f7a5a]"
              onClick={() => void enable()}
            >
              Allow computer control
            </Button>
          </span>
        </div>
      </div>
    );
  }

  const expired = state.lastError?.error === "lease-expired";
  const stopped = expired || justStopped;
  return (
    <div data-testid="computer-control-banner" role="status" className={shell}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              stopped ? "bg-warning" : "bg-description"
            }`}
          />
          <div className="min-w-0">
            <p className="thread-message m-0 font-medium">
              {stopped ? "Computer control stopped" : "Computer control is off"}
            </p>
            <p className="m-0 truncate text-description">
              {expired
                ? "Lease ended after 10 minutes or 2 minutes idle. Enable again to start a new session lease."
                : justStopped
                  ? "Lease ended. The agent has no mouse or keyboard. Enable again to start a new session lease."
                  : state.lastError
                    ? state.lastError.message
                    : "Enable for this session only, 10 minutes. You choose the permissions next."}
            </p>
          </div>
        </div>
        <Button
          variant={stopped ? "outline" : "primary"}
          size="sm"
          disabled={busy || state.state === "enabling"}
          className={`my-0 shrink-0 px-3 ${stopped ? "" : "bg-[#159a72] text-white hover:enabled:bg-[#0f7a5a]"}`}
          onClick={() => {
            setJustStopped(false);
            setConfirming(true);
          }}
        >
          {stopped ? "Enable again" : "Enable"}
        </Button>
      </div>
    </div>
  );
}
