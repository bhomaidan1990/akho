import type {
  GitFileChange,
  GitRequest,
  GitResult,
  GitState,
} from "@continuedev/shared/editor";

export interface GitGroups {
  staged: GitFileChange[];
  changes: GitFileChange[];
  untracked: GitFileChange[];
  conflicts: GitFileChange[];
}

export function groupGitChanges(files: GitFileChange[]): GitGroups {
  const groups: GitGroups = {
    staged: [],
    changes: [],
    untracked: [],
    conflicts: [],
  };
  for (const file of files) {
    if (file.index === "?" && file.worktree === "?") {
      groups.untracked.push(file);
    } else if (
      file.index === "U" ||
      file.worktree === "U" ||
      (file.index === "A" && file.worktree === "A") ||
      (file.index === "D" && file.worktree === "D")
    ) {
      groups.conflicts.push(file);
    } else {
      if (file.index !== " " && file.index !== "?") groups.staged.push(file);
      if (file.worktree !== " " && file.worktree !== "?") {
        groups.changes.push(file);
      }
    }
  }
  return groups;
}

export function gitBadgeCount(state?: GitState): number {
  return state?.isRepo ? state.files.length : 0;
}

/** Keep the visible diff if a post-action refresh fails transiently. */
export function refreshedGitDiff(
  current: GitResult["diff"],
  refreshed: GitResult,
): GitResult["diff"] {
  return refreshed.ok ? refreshed.diff : current;
}

export interface GitPanelHandlers {
  action(request: GitRequest): Promise<void>;
  openDiff(file: GitFileChange, staged: boolean): Promise<void>;
  closeDiff(): void;
  refresh(): Promise<void>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(
  label: string,
  title: string,
  onClick: () => void,
  disabled = false,
): HTMLButtonElement {
  const node = el("button", "button secondary small git-btn", label);
  node.type = "button";
  node.title = title;
  node.disabled = disabled;
  node.onclick = onClick;
  return node;
}

export function renderGitPanel(
  container: HTMLElement,
  state: GitState | undefined,
  diff: GitResult["diff"],
  commitText: string | undefined,
  busy: boolean,
  message: string,
  handlers: GitPanelHandlers,
): void {
  container.replaceChildren();
  const head = el("div", "git-head");
  head.append(el("strong", undefined, "Source Control"));
  head.append(
    button(
      "Refresh",
      "Refresh git status",
      () => void handlers.refresh(),
      busy,
    ),
  );
  container.append(head);
  if (message) container.append(el("div", "git-message", message));
  if (!state) {
    container.append(
      el("p", "muted", busy ? "Loading git status..." : "No git state yet."),
    );
    return;
  }
  if (!state.isRepo) {
    container.append(
      el(
        "p",
        "muted",
        state.gitMissing
          ? "git binary not found on this machine."
          : "This workspace is not a git repository.",
      ),
    );
    return;
  }

  const branchRow = el("div", "git-row");
  const branchSelect = el("select", "git-branch-select");
  branchSelect.title = "Switch branch";
  branchSelect.disabled = busy;
  const current = state.detached
    ? `HEAD (${state.head ?? "detached"})`
    : state.branch;
  for (const name of state.branches) {
    const option = el("option", undefined, name);
    option.value = name;
    option.selected = name === state.branch && !state.detached;
    branchSelect.append(option);
  }
  if (state.detached) {
    const option = el("option", undefined, current);
    option.value = "";
    option.selected = true;
    branchSelect.prepend(option);
  }
  branchSelect.onchange = () => {
    if (branchSelect.value && branchSelect.value !== state.branch) {
      void handlers.action({
        action: "switchBranch",
        name: branchSelect.value,
      });
    }
  };
  branchRow.append(branchSelect);
  branchRow.append(
    button(
      "New branch",
      "Create and switch to a new branch",
      () => {
        const name = window.prompt("New branch name");
        if (name) {
          void handlers.action({ action: "switchBranch", name, create: true });
        }
      },
      busy,
    ),
  );
  container.append(branchRow);
  container.append(
    el(
      "div",
      "git-meta muted",
      `${current}${state.upstream ? ` -> ${state.upstream}` : " (no upstream)"}  ahead ${state.ahead}  behind ${state.behind}${state.truncated ? "  (file list truncated)" : ""}`,
    ),
  );

  const remoteRow = el("div", "git-row");
  remoteRow.append(
    button(
      "Fetch",
      "git fetch --prune",
      () => void handlers.action({ action: "fetch" }),
      busy,
    ),
    button(
      "Pull",
      "git pull --ff-only",
      () => void handlers.action({ action: "pull" }),
      busy,
    ),
    button(
      "Push",
      "git push, never force",
      () => {
        const protectedBranch = !!state.protectedBranch;
        if (
          protectedBranch &&
          !window.confirm(`Push to protected branch ${state.branch}?`)
        ) {
          return;
        }
        void handlers.action({
          action: "push",
          confirmProtected: protectedBranch,
        });
      },
      busy,
    ),
  );
  container.append(remoteRow);

  const commitBox = el("textarea", "git-commit-box");
  commitBox.placeholder = "Commit message";
  commitBox.rows = 2;
  commitBox.disabled = busy;
  const groups = groupGitChanges(state.files);
  container.append(
    commitBox,
    button(
      "Commit staged",
      "Commit staged changes",
      () => {
        void handlers.action({ action: "commit", message: commitBox.value });
      },
      busy || groups.staged.length === 0,
    ),
  );
  if (state.history[0]) {
    container.append(
      el(
        "div",
        "git-meta muted",
        `Last: ${state.history[0].shortHash} ${state.history[0].subject}`,
      ),
    );
  }

  const renderGroup = (
    title: string,
    files: GitFileChange[],
    staged: boolean,
  ) => {
    if (!files.length) return;
    container.append(el("h3", "git-group-title", `${title} (${files.length})`));
    for (const file of files) {
      const row = el("div", "git-file-row");
      const letter = staged ? file.index : file.worktree;
      const name = button(
        `${letter} ${file.path}`,
        "Open diff",
        () => void handlers.openDiff(file, staged),
        busy,
      );
      name.className = "git-file-name";
      row.append(name);
      if (file.additions !== undefined || file.deletions !== undefined) {
        row.append(
          el(
            "span",
            "git-counts muted",
            `+${file.additions ?? 0} -${file.deletions ?? 0}`,
          ),
        );
      }
      if (title === "Untracked") {
        row.append(
          button(
            "Stage",
            "Stage file",
            () => void handlers.action({ action: "stage", path: file.path }),
            busy,
          ),
          button(
            "Delete",
            "Delete untracked file",
            () => {
              if (window.confirm(`Delete untracked file ${file.path}?`)) {
                void handlers.action({
                  action: "deleteUntracked",
                  path: file.path,
                  confirm: true,
                });
              }
            },
            busy,
          ),
        );
      } else if (staged) {
        row.append(
          button(
            "Unstage",
            "Unstage file",
            () => void handlers.action({ action: "unstage", path: file.path }),
            busy,
          ),
        );
      } else {
        row.append(
          button(
            "Stage",
            "Stage file",
            () => void handlers.action({ action: "stage", path: file.path }),
            busy,
          ),
          button(
            "Discard",
            "Discard worktree changes",
            () => {
              if (window.confirm(`Discard changes in ${file.path}?`)) {
                void handlers.action({
                  action: "discard",
                  path: file.path,
                  confirm: true,
                });
              }
            },
            busy,
          ),
        );
      }
      container.append(row);
    }
  };
  renderGroup("Conflicts", groups.conflicts, false);
  renderGroup("Staged", groups.staged, true);
  renderGroup("Changes", groups.changes, false);
  renderGroup("Untracked", groups.untracked, false);
  if (!state.files.length) {
    container.append(el("p", "muted", "Working tree clean."));
  }

  if (diff) {
    container.append(
      el(
        "h3",
        "git-group-title",
        `Diff: ${diff.path}${diff.staged ? " (staged)" : ""}`,
      ),
    );
    if (diff.binary)
      container.append(el("p", "muted", "Binary file, no text diff."));
    diff.hunks.forEach((hunk, index) => {
      const row = el("div", "git-file-row");
      row.append(
        el(
          "span",
          "git-hunk-label",
          `Hunk ${index + 1} +${hunk.additions} -${hunk.deletions}`,
        ),
      );
      if (diff.staged) {
        row.append(
          button(
            "Unstage hunk",
            "Unstage this hunk",
            () =>
              void handlers.action({
                action: "unstageHunk",
                path: hunk.path,
                patch: hunk.patch,
              }),
            busy,
          ),
        );
      } else {
        row.append(
          button(
            "Stage hunk",
            "Stage this hunk",
            () =>
              void handlers.action({
                action: "stageHunk",
                path: hunk.path,
                patch: hunk.patch,
              }),
            busy,
          ),
          button(
            "Discard hunk",
            "Discard this hunk",
            () => {
              if (window.confirm("Discard this hunk?")) {
                void handlers.action({
                  action: "discardHunk",
                  path: hunk.path,
                  patch: hunk.patch,
                  confirm: true,
                });
              }
            },
            busy,
          ),
        );
      }
      container.append(row);
    });
    container.append(
      button("Close diff", "Close git diff", () => handlers.closeDiff(), busy),
    );
  }

  container.append(el("h3", "git-group-title", "History"));
  for (const commit of state.history) {
    const row = button(
      `${commit.shortHash} ${commit.subject}`,
      `${commit.author} ${commit.date}`,
      () => void handlers.action({ action: "commitDiff", hash: commit.hash }),
      busy,
    );
    row.className = "git-history-row";
    container.append(row);
  }
  if (commitText) {
    const pre = el("pre", "git-commit-diff", commitText);
    container.append(pre);
  }

  container.append(el("h3", "git-group-title", "Stash"));
  const stashBox = el("input", "git-stash-box");
  stashBox.placeholder = "Stash message";
  stashBox.disabled = busy;
  container.append(
    stashBox,
    button(
      "Stash changes",
      "Stash including untracked",
      () =>
        void handlers.action({
          action: "stashPush",
          message: stashBox.value || undefined,
        }),
      busy || !state.files.length,
    ),
  );
  for (const stash of state.stashes) {
    const row = el("div", "git-file-row");
    row.append(
      el("span", "git-hunk-label", `stash@{${stash.index}} ${stash.message}`),
    );
    row.append(
      button(
        "Apply",
        "Apply stash",
        () =>
          void handlers.action({ action: "stashApply", index: stash.index }),
        busy,
      ),
      button(
        "Pop",
        "Pop stash",
        () => {
          if (window.confirm(`Pop stash@{${stash.index}}?`)) {
            void handlers.action({
              action: "stashPop",
              index: stash.index,
              confirm: true,
            });
          }
        },
        busy,
      ),
      button(
        "Drop",
        "Drop stash",
        () => {
          if (window.confirm(`Drop stash@{${stash.index}} permanently?`)) {
            void handlers.action({
              action: "stashDrop",
              index: stash.index,
              confirm: true,
            });
          }
        },
        busy,
      ),
    );
    container.append(row);
  }
}
