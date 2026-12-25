/**
 * A chat session belongs to the workspace it was created in. Every desktop
 * project view loads the same GUI bundle and shares localStorage, so the
 * persisted active session id is global: without a guard, opening a second
 * workspace restores the first workspace's conversation into it, and the
 * next autosave reattributes that session to the new workspace. A small
 * local model then pattern-matches the foreign history (issue #145).
 *
 * The fix is prevention, not annotation: a session with history recorded
 * under a different workspace is never loaded into the current workspace.
 * A fresh empty session starts instead and the old session stays untouched
 * in history. Injecting a "workspace changed" note would not remove the
 * old turns from the prompt, so it cannot prevent the contamination.
 */

export type SessionWorkspaceDecision =
  | { action: "load" }
  | { action: "adopt"; workspaceDirectory: string }
  | {
      action: "fresh";
      reason: "different-workspace" | "unknown-workspace";
      fromWorkspace: string;
      toWorkspace: string;
    };

/**
 * Normalize a workspace reference for comparison and display. Session
 * records store whatever the GUI had at save time: a file URL from the
 * desktop shell (`file:///home/user/project`) or a plain path from older
 * hosts. Both forms of the same folder must compare equal.
 */
export function normalizeWorkspaceDirectory(
  value: string | undefined | null,
): string {
  if (!value) {
    return "";
  }
  let path = value.trim();
  if (path.startsWith("file://")) {
    try {
      path = decodeURIComponent(new URL(path).pathname);
    } catch {
      path = path.replace(/^file:\/\//, "");
    }
  }
  path = path.replace(/\\/g, "/");
  // Windows drive paths arrive as /c:/... from file URLs.
  if (/^\/[a-zA-Z]:\//.test(path)) {
    path = path.slice(1);
  }
  while (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  return path;
}

export function currentWorkspaceDirectory(): string {
  if (typeof window === "undefined") {
    return "";
  }
  return window.workspacePaths?.[0] || "";
}

export function isSessionInCurrentWorkspace(
  workspaceDirectory: string | undefined | null,
): boolean {
  const current = normalizeWorkspaceDirectory(currentWorkspaceDirectory());
  const recorded = normalizeWorkspaceDirectory(workspaceDirectory);
  return !current || !recorded || recorded === current;
}

export function decideSessionWorkspace(args: {
  sessionWorkspaceDirectory: string | undefined | null;
  currentWorkspaceDirectory: string | undefined | null;
  historyLength: number;
  /**
   * True when the user deliberately opened this session (history list, tab
   * click), false for automatic restore on boot or tab restore. Only an
   * explicit open may adopt a legacy session whose workspace was never
   * recorded; automatic restore must not guess.
   */
  explicitLoad: boolean;
}): SessionWorkspaceDecision {
  const current = normalizeWorkspaceDirectory(args.currentWorkspaceDirectory);
  const recorded = normalizeWorkspaceDirectory(args.sessionWorkspaceDirectory);

  if (!current || recorded === current) {
    return { action: "load" };
  }
  if (!recorded) {
    if (args.explicitLoad) {
      return { action: "adopt", workspaceDirectory: current };
    }
    return args.historyLength === 0
      ? { action: "load" }
      : {
          action: "fresh",
          reason: "unknown-workspace",
          fromWorkspace: "",
          toWorkspace: current,
        };
  }
  return {
    action: "fresh",
    reason: "different-workspace",
    fromWorkspace: recorded,
    toWorkspace: current,
  };
}
