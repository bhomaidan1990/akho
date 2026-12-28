import type {
  ApplyState,
  Desktop,
  ReviewState,
} from "@continuedev/shared/editor";
import type { editor } from "monaco-editor";

export interface Tab {
  path: string;
  model: editor.ITextModel;
  savedVersion: number | null;
  viewState?: editor.ICodeEditorViewState;
  /** Set for image tabs: preview data URL, model stays empty. */
  imageDataUrl?: string;
  pdfData?: Uint8Array;
  binary?: boolean;
  /** Continue-managed PLAN.md: protected preview, never raw editing. */
  planPreview?: boolean;
}

export function sessionReviews(queue: ApplyState[], scope?: ReviewState) {
  return queue.filter(
    (edit) =>
      edit.txId &&
      scope?.txIds.includes(edit.txId) &&
      (!edit.sessionId || edit.sessionId === scope.sessionId),
  );
}

export function selectReview(queue: ApplyState[], txId: string) {
  return queue.find((item) => item.txId === txId);
}

export function visibleReview(
  queue: ApplyState[],
  previous: ReviewState | undefined,
  scope: ReviewState | undefined,
  visible: ApplyState | undefined,
) {
  if (!scope || previous?.sessionId !== scope.sessionId) return;
  const pending = sessionReviews(queue, scope);
  if (visible?.txId) return selectReview(pending, visible.txId);
  // New proposals must not become navigation commands.
}

export const reviewKey = (state: ApplyState) => state.txId ?? state.streamId;

export function removeReview(
  queue: ApplyState[],
  settled: ApplyState,
  visible: ApplyState | undefined,
) {
  const key = reviewKey(settled);
  const index = queue.findIndex((item) => reviewKey(item) === key);
  if (index < 0) return;
  queue.splice(index, 1);
  return {
    visible: visible && reviewKey(visible) !== key ? visible : undefined,
  };
}

export function reconcileReview(tab: Tab, state: ApplyState) {
  const text =
    state.txOutcome === "applied"
      ? state.fileContent
      : state.txOutcome === "conflict"
        ? state.originalFileContent
        : undefined;
  if (text === undefined) return;
  const { model } = tab;
  if (model.getValue() !== text) {
    if (tab.savedVersion !== model.getAlternativeVersionId()) {
      tab.savedVersion = null;
      return;
    }
    model.pushStackElement();
    model.pushEditOperations(
      [],
      [{ range: model.getFullModelRange(), text }],
      () => null,
    );
    model.pushStackElement();
  }
  tab.savedVersion = model.getAlternativeVersionId();
}

export function changeAt(changes: editor.ILineChange[], line: number) {
  const index = changes.findIndex(
    (change) =>
      line <=
      Math.max(1, change.modifiedStartLineNumber, change.modifiedEndLineNumber),
  );
  return index < 0 ? changes.length - 1 : index;
}

function splitLines(content: string) {
  const lines = content.split(/(?<=\n|\r(?!\n))/);
  if (/[\r\n]$/.test(content)) lines.push("");
  return lines;
}

export function rejectChange(
  original: string,
  current: string,
  change: editor.ILineChange,
) {
  const lines = splitLines(current);
  const eol = /\r\n|\r|\n/.exec(current || original)?.[0] ?? "\n";
  const restored = change.originalEndLineNumber
    ? splitLines(original).slice(
        change.originalStartLineNumber - 1,
        change.originalEndLineNumber,
      )
    : [];
  if (change.modifiedEndLineNumber) {
    lines.splice(
      change.modifiedStartLineNumber - 1,
      change.modifiedEndLineNumber - change.modifiedStartLineNumber + 1,
      ...restored,
    );
  } else {
    lines.splice(change.modifiedStartLineNumber, 0, ...restored);
  }
  return lines
    .map((line, index) => {
      if (index === lines.length - 1) return line.replace(/[\r\n]+$/, "");
      return /[\r\n]$/.test(line) ? line : line + eol;
    })
    .join("");
}

export async function saveTab(
  tab: Tab,
  desktop: Pick<Desktop, "write">,
  confirmOverwrite: (message: string) => boolean,
) {
  if (tab.imageDataUrl || tab.pdfData || tab.binary || tab.planPreview) {
    return;
  }
  if (
    tab.savedVersion === null &&
    !confirmOverwrite(
      `${tab.path} changed on disk. Overwrite the disk version with your unsaved edits?`,
    )
  ) {
    return;
  }
  const version = tab.model.getAlternativeVersionId();
  await desktop.write(tab.path, tab.model.getValue());
  tab.savedVersion = version;
}

export interface ReviewTabState {
  txIds: string[];
  activeTxId?: string;
}

export function openReviewTab(
  state: ReviewTabState,
  txId: string,
): ReviewTabState {
  return {
    txIds: state.txIds.includes(txId) ? state.txIds : [...state.txIds, txId],
    activeTxId: txId,
  };
}

export function hideReview(state: ReviewTabState): ReviewTabState {
  return { ...state, activeTxId: undefined };
}

export function closeReviewTab(
  state: ReviewTabState,
  txId: string,
): ReviewTabState {
  return {
    txIds: state.txIds.filter((id) => id !== txId),
    activeTxId: state.activeTxId === txId ? undefined : state.activeTxId,
  };
}

export function closeAllReviewTabs(): ReviewTabState {
  return { txIds: [], activeTxId: undefined };
}

export interface ReviewModelPair<
  TModel extends { dispose(): void },
  TViewState = unknown,
> {
  original: TModel;
  modified: TModel;
  viewState?: TViewState;
}

export class ReviewModelStore<
  TModel extends { dispose(): void },
  TViewState = unknown,
> {
  private readonly models = new Map<
    string,
    ReviewModelPair<TModel, TViewState>
  >();

  get(key: string) {
    return this.models.get(key);
  }

  set(key: string, value: ReviewModelPair<TModel, TViewState>) {
    const current = this.models.get(key);
    if (current && current !== value) {
      this.dispose(key);
    }
    this.models.set(key, value);
  }

  dispose(key: string) {
    const value = this.models.get(key);
    if (!value) return false;
    this.models.delete(key);
    value.original.dispose();
    if (value.modified !== value.original) {
      value.modified.dispose();
    }
    return true;
  }

  keys() {
    return this.models.keys();
  }

  clear() {
    for (const key of [...this.models.keys()]) {
      this.dispose(key);
    }
  }
}

export function storeTabViewState(
  tab: Tab,
  viewState: editor.ICodeEditorViewState | null,
) {
  tab.viewState = viewState ?? undefined;
}

export function tabViewState(tab: Tab) {
  return tab.viewState ?? null;
}
