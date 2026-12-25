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

export function computerControlBannerText(
  state: ComputerControlPublicState | undefined,
  sessionId: string,
): string {
  if (!state) {
    return "Computer control is off.";
  }
  if (state.state === "active" && state.lease) {
    const minutes = Math.max(0, Math.ceil(state.lease.remainingMs / 60000));
    const owner =
      state.lease.sessionId === sessionId ? "this session" : "another session";
    return `Agent controlling mouse and keyboard in ${owner}. ${minutes} min left. Stop: ${state.stopShortcut}`;
  }
  if (state.lastError) {
    return state.lastError.message;
  }
  const unsupported = state.capability?.unsupportedReasons?.[0];
  if (unsupported) {
    return `Computer control is off. ${unsupported}`;
  }
  return "Computer control is off. Enable it for this session only, for 10 minutes.";
}

/**
 * Chat banner for computer control (issue #216, design sections 5 and 9).
 * Enabling is a user action here, never a tool call. Main owns the lease,
 * the native confirmation, the indicator, and the stop shortcut.
 */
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
      }
    } finally {
      setBusy(false);
    }
  };

  if (!state || unsupported) return null;

  return (
    <div
      data-testid="computer-control-banner"
      role="status"
      aria-live="polite"
      className={`mx-2 mb-2 flex flex-row items-center justify-between gap-3 rounded-default border border-solid px-3 py-2 text-xs ${
        active ? "border-warning/60 bg-warning/10" : "border-border"
      }`}
    >
      <div>
        <p className={`thread-message m-0 ${active ? "" : "text-description"}`}>
          {computerControlBannerText(state, sessionId)}
        </p>
        {!active && (
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
            {OPTIONAL_CLASSES.map(({ label, classes }) => (
              <label key={label} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  className="m-0 h-3.5 w-3.5"
                  disabled={busy}
                  checked={classes.every((cls) => extraClasses.includes(cls))}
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
            ))}
          </div>
        )}
      </div>
      {active ? (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          className="my-0 shrink-0"
          onClick={() => void stop()}
        >
          Stop computer control
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || state.state === "enabling"}
          title="Allow the agent to control mouse and keyboard in this session for 10 minutes"
          className="my-0 shrink-0"
          onClick={() => void enable()}
        >
          Allow computer control
        </Button>
      )}
    </div>
  );
}
