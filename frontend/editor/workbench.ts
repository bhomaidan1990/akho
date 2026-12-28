import type {
  ApplyState,
  ChatModel,
  ChatModels,
  Desktop,
  GitFileChange,
  GitRequest,
  GitResult,
  GitState,
  ModelState,
  PlaintextSecretInfo,
  PlanPanelState,
  ProjectState,
  ProviderInfo,
  ReviewState,
  ShellOutcome,
  SshConnection,
  WorkspaceSearchResult,
} from "@continuedev/shared/editor";
import * as monaco from "monaco-editor/editor";
import "monaco-editor/features/register.all";
import {
  css,
  html,
  json,
  typescript,
} from "monaco-editor/languages/features/register.all";
import "monaco-editor/languages/definitions/css/register";
import "monaco-editor/languages/definitions/html/register";
import "monaco-editor/languages/definitions/javascript/register";
import "monaco-editor/languages/definitions/less/register";
import "monaco-editor/languages/definitions/scss/register";
import "monaco-editor/languages/definitions/typescript/register";

import "./workbench.css";
import { completionEndColumn } from "./autocomplete";
import {
  DEFAULT_EDITOR_PREFERENCES,
  readEditorPreferences,
  writeEditorPreferences,
  type EditorPreferences,
} from "./editorPreferences";
import { isLspLanguage, workerFileForLabel } from "./monacoWorkers";
import { registerLsp } from "./lsp";
import {
  activateEditorGroup,
  addEditorTab,
  closeEditorGroup,
  closeEditorTab,
  createEditorGroupsState,
  focusNextEditorGroup,
  getEditorGroup,
  groupsContainingTab,
  listEditorGroups,
  moveEditorTab,
  resizeEditorSplit,
  splitActiveEditorGroup,
  type EditorGroupsState,
} from "./editorGroups";
import { EditorGroupViewStateStore } from "./editorGroupViewState";
import {
  NavigationHistory,
  type NavigationLocation,
} from "./navigationHistory";
import { fileIcon, folderIcon } from "./icons";
import { sidebarModelLocation } from "./modelLocation";
import {
  sshApprovalNotice,
  sshStatusDetail,
  sshToggleLabel,
} from "./sshStatus";
import {
  collectModelOverrides,
  mergeOverrideRowValues,
  modelsForOverrideRows,
  type OverrideRowValues,
} from "./modelOverrides";
import { renderPdf } from "./pdfPreview";
import { isManagedPlanPath, renderPlanPreview } from "./planPreview";
import { renderPlanPanel } from "./planPanel";
import {
  changeAt,
  closeAllReviewTabs as closeAllReviewTabState,
  closeReviewTab as closeReviewTabState,
  hideReview as hideReviewTabState,
  openReviewTab as openReviewTabState,
  ReviewModelStore,
  type ReviewTabState,
  reconcileReview,
  rejectChange,
  removeReview,
  reviewKey,
  saveTab,
  selectReview,
  sessionReviews,
  type Tab,
  visibleReview,
} from "./review";
import {
  collectWorkspaceFiles,
  filterSettings,
  filterWorkspaceFiles,
} from "./searchSettings";
import { parseArgvInput } from "./shellPanelInput";
import { gitBadgeCount, refreshedGitDiff, renderGitPanel } from "./gitPanel";
import {
  mountEditorGroupLayout,
  mountWorkspaceSplit,
  type EditorGroupLayout,
  type WorkspaceSplit,
} from "./workspaceSplit";
import { savedLine } from "./settingsStatus";
import {
  explorerAncestorDirectories,
  explorerChildPath,
  explorerDirectoryForEntry,
  explorerParentDirectory,
  isSingleFileName,
} from "./explorerFileOperations";
import {
  McpNoticeStore,
  mcpNoticeAutoDismissMs,
  type McpNotice,
} from "./mcpNotices";

const desktop = (window as unknown as { desktop: Desktop }).desktop;
const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

void [css, html, json];
for (const defaults of [
  typescript.typescriptDefaults,
  typescript.javascriptDefaults,
]) {
  defaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: true,
  });
  defaults.setModeConfiguration({
    ...defaults.modeConfiguration,
    hovers: false,
    definitions: false,
    references: false,
    rename: false,
    codeActions: false,
    documentRangeFormattingEdits: false,
    diagnostics: false,
  });
}

self.MonacoEnvironment = {
  getWorker: (_moduleId: string, label: string) =>
    new Worker(new URL(`./${workerFileForLabel(label)}`, location.href)),
};

registerLsp(monaco, {
  request: (method, params) => desktop.lspRequest(method, params),
  notify: (method, params) => desktop.lspNotify(method, params),
  onDiagnostics: (handler) => desktop.onLspDiagnostics(handler as never),
});

monaco.editor.defineTheme("continue-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#0f1115",
    "editor.lineHighlightBackground": "#151920",
    "editorLineNumber.foreground": "#4a5163",
    "editorLineNumber.activeForeground": "#8b93a7",
    "editorGutter.background": "#0f1115",
    "diffEditor.insertedTextBackground": "#3ecf8e22",
    "diffEditor.removedTextBackground": "#f26d6d22",
    "diffEditor.insertedLineBackground": "#3ecf8e14",
    "diffEditor.removedLineBackground": "#f26d6d14",
    "scrollbarSlider.background": "#262c3880",
  },
});

monaco.editor.defineTheme("continue-light", {
  base: "vs",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#f6f7fb",
    "editor.lineHighlightBackground": "#eef0f6",
    "editorLineNumber.foreground": "#a0a7b8",
    "editorLineNumber.activeForeground": "#4a5163",
    "editorGutter.background": "#f6f7fb",
    "diffEditor.insertedTextBackground": "#1f9d6326",
    "diffEditor.removedTextBackground": "#d6454526",
    "diffEditor.insertedLineBackground": "#1f9d6314",
    "diffEditor.removedLineBackground": "#d6454514",
    "scrollbarSlider.background": "#c3c9d680",
  },
});

const lightScheme = window.matchMedia("(prefers-color-scheme: light)");
const monacoTheme = () =>
  lightScheme.matches ? "continue-light" : "continue-dark";
lightScheme.addEventListener("change", () =>
  monaco.editor.setTheme(monacoTheme()),
);

function editorPreferenceStorage() {
  try {
    return window.localStorage;
  } catch {
    return { getItem: () => null, setItem: () => undefined };
  }
}

let editorPreferences = readEditorPreferences(editorPreferenceStorage());

const editorOptions: monaco.editor.IStandaloneEditorConstructionOptions = {
  theme: monacoTheme(),
  automaticLayout: true,
  fontFamily:
    "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, monospace",
  fontSize: editorPreferences.fontSize,
  minimap: { enabled: editorPreferences.minimap },
  wordWrap: editorPreferences.wordWrap,
  tabSize: editorPreferences.tabSize,
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  padding: { top: 10 },
  renderLineHighlight: "line",
};

function persistEditorPreferences(update: Partial<EditorPreferences>) {
  editorPreferences = { ...editorPreferences, ...update };
  writeEditorPreferences(editorPreferenceStorage(), editorPreferences);
  const options = {
    fontSize: editorPreferences.fontSize,
    minimap: { enabled: editorPreferences.minimap },
    wordWrap: editorPreferences.wordWrap,
    tabSize: editorPreferences.tabSize,
  };
  for (const view of editorGroupViews.values())
    view.editor?.updateOptions(options);
  editor?.updateOptions(options);
  diffEditor?.updateOptions(options);
  monaco.editor.remeasureFonts();
}

void document.fonts
  .load("13px 'JetBrains Mono'")
  .then(() => monaco.editor.remeasureFonts());

const app = byId<HTMLDivElement>("app");
const chatSlot = byId("chat-slot");
const editorHost = byId<HTMLDivElement>("editor");
const diffHost = byId<HTMLDivElement>("diff-editor");
const tabsEl = byId<HTMLDivElement>("tabs");
const reviewBar = byId<HTMLDivElement>("review-bar");
const settings = byId("settings");
const settingsMain = byId("settings-main");
const settingsButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>("#settings-nav button"),
);
const panelTabs = Array.from(
  document.querySelectorAll<HTMLButtonElement>("[data-panel]"),
);
let settingsChannel: BroadcastChannel | undefined;
let mcpNoticeChannel: BroadcastChannel | undefined;
let settingsOpener: HTMLElement | null = null;
let tabs: Tab[] = [];
let workspacePath = "";
let activeTab: Tab | undefined;
let split: WorkspaceSplit;
let activeProjectId: string | null = null;
interface EditorGroupView {
  pane: HTMLElement;
  tabsEl: HTMLDivElement;
  editorHost: HTMLDivElement;
  imagePreview: HTMLDivElement;
  image: HTMLImageElement;
  imageMeta: HTMLElement;
  pdfPreview: HTMLDivElement;
  planPreview: HTMLDivElement;
  emptyEditor: HTMLDivElement;
  editor?: monaco.editor.IStandaloneCodeEditor;
  currentPath?: string;
  pdfTab?: Tab;
  pdfDispose?: () => void;
}
const editorGroupViews = new Map<string, EditorGroupView>();
const editorGroupViewStates =
  new EditorGroupViewStateStore<monaco.editor.ICodeEditorViewState>();
let editorGroupHost: HTMLDivElement;
let reviewTabsEl: HTMLDivElement;
let editorGroupLayout: EditorGroupLayout | undefined;
let editorGroupTemplates:
  | Record<
      "tabs" | "editor" | "image" | "pdf" | "plan" | "empty",
      HTMLDivElement
    >
  | undefined;
let editorGroupOriginalsUsed = false;
const projectTabs = new Map<
  string,
  { tabs: Tab[]; activeTab?: Tab; groups: EditorGroupsState }
>();
const navigationHistories = new Map<string, NavigationHistory>();
let navigationTimer: ReturnType<typeof setTimeout> | undefined;
let restoringNavigation = false;

function navigationHistory() {
  if (!activeProjectId) return undefined;
  let history = navigationHistories.get(activeProjectId);
  if (!history) {
    history = new NavigationHistory();
    navigationHistories.set(activeProjectId, history);
  }
  return history;
}

function recordCurrentNavigation() {
  if (
    restoringNavigation ||
    review ||
    !activeProjectId ||
    !activeTab ||
    !editor ||
    editor.getModel() !== activeTab.model
  ) {
    return;
  }
  const position = editor.getPosition();
  if (!position) return;
  navigationHistory()?.record({
    path: activeTab.path,
    groupId: editorGroupsState.activeGroupId,
    line: position.lineNumber,
    column: position.column,
  });
}

async function restoreNavigation(location: NavigationLocation | undefined) {
  const projectId = activeProjectId;
  if (!location || !projectId) return;
  if (navigationTimer) clearTimeout(navigationTimer);
  restoringNavigation = true;
  try {
    const groupId =
      location.groupId &&
      getEditorGroup(editorGroupsState, location.groupId)?.tabs.includes(
        location.path,
      )
        ? location.groupId
        : undefined;
    await openFile(location.path, undefined, groupId);
    if (projectId !== activeProjectId) return;
    const tab = tabs.find((candidate) => candidate.path === location.path);
    if (!tab || !editor || editor.getModel() !== tab.model) return;
    editor.setPosition({
      lineNumber: location.line,
      column: location.column,
    });
    editor.revealPositionInCenter({
      lineNumber: location.line,
      column: location.column,
    });
    editor.focus();
  } catch (error) {
    console.error("Failed to restore editor navigation", error);
  } finally {
    restoringNavigation = false;
  }
}

function navigateHistory(direction: "back" | "forward") {
  recordCurrentNavigation();
  const history = navigationHistory();
  if (!history) return;
  const location = direction === "back" ? history.back() : history.forward();
  void restoreNavigation(location);
}
/**
 * Pending edit reviews for the active project (PR-2.1): a queue, not
 * a single slot — a second proposed edit must not replace the first
 * in the UI while both transactions sit proposed in the DB.
 */
let reviewQueue: ApplyState[] = [];
let reviewScope: ReviewState | undefined;
let pendingOpenTxId: string | undefined;
let review: ApplyState | undefined;
let reviewChanges: monaco.editor.ILineChange[] | undefined;
let reviewTabState: ReviewTabState = { txIds: [] };
const reviewTabsByScope = new Map<string, ReviewTabState>();
const reviewUndo = new Map<string, string[]>();

function reviewTabScopeKey(
  projectId: string | null = activeProjectId,
  scope: ReviewState | undefined = reviewScope,
) {
  return projectId && scope?.sessionId
    ? `${projectId}::${scope.sessionId}`
    : undefined;
}

function rememberReviewTabs() {
  const key = reviewTabScopeKey();
  if (key) reviewTabsByScope.set(key, reviewTabState);
}

function restoreReviewTabs(
  projectId: string | null,
  scope: ReviewState | undefined,
): ReviewTabState {
  const key = reviewTabScopeKey(projectId, scope);
  return key ? (reviewTabsByScope.get(key) ?? { txIds: [] }) : { txIds: [] };
}
let editor: monaco.editor.IStandaloneCodeEditor | undefined;
let editorGroupsState: EditorGroupsState = createEditorGroupsState();
let diffEditor: monaco.editor.IStandaloneDiffEditor | undefined;
type DiffViewState = ReturnType<
  monaco.editor.IStandaloneDiffEditor["saveViewState"]
>;
const reviewModels = new ReviewModelStore<
  monaco.editor.ITextModel,
  DiffViewState
>();
let activeReviewModelKey: string | undefined;

function reviewModelKey(txId: string) {
  return [
    activeProjectId ?? "home",
    reviewScope?.sessionId ?? "unknown",
    txId,
  ].join("::");
}

function saveReviewViewState() {
  if (!review || !diffEditor || !activeReviewModelKey) return;
  const models = reviewModels.get(activeReviewModelKey);
  if (models) models.viewState = diffEditor.saveViewState() ?? undefined;
}

function disposeReviewModelKey(key: string) {
  const models = reviewModels.get(key);
  if (!models) return;
  const active = diffEditor?.getModel();
  if (
    active?.original === models.original ||
    active?.modified === models.modified
  ) {
    diffEditor?.setModel(null);
    activeReviewModelKey = undefined;
  }
  reviewModels.dispose(key);
}

function disposeReviewModels(txId: string) {
  disposeReviewModelKey(reviewModelKey(txId));
}

// Read buffers on demand, including unsaved changes. Never use the foreground
// workspace's editor when a background engine requests context.
desktop.onContextRequest((projectId, query) => {
  const state =
    projectId === activeProjectId
      ? { tabs, activeTab, groups: editorGroupsState }
      : projectTabs.get(projectId);
  if (!state) return {};
  if (query.kind === "open") {
    return { open: state.tabs.map((tab) => tab.model.uri.toString()) };
  }
  const group = getEditorGroup(state.groups, state.groups.activeGroupId);
  const model = state.tabs.find((tab) => tab.path === group?.activePath)?.model;
  if (query.kind === "current" && model) {
    return {
      current: {
        path: model.uri.toString(),
        contents: model.getValue(),
        isUntitled: false,
      },
    };
  }
  if (query.kind === "problems") {
    const resource = query.fileUri
      ? state.tabs.find((tab) => tab.model.uri.toString() === query.fileUri)
          ?.model.uri
      : model?.uri;
    if (!resource) return {};
    return {
      problems: monaco.editor
        .getModelMarkers({ resource, take: 100 })
        .filter((m) => m.severity >= monaco.MarkerSeverity.Warning)
        .map((m) => ({
          filepath: resource.toString(),
          message: m.message,
          range: {
            start: {
              line: m.startLineNumber - 1,
              character: m.startColumn - 1,
            },
            end: { line: m.endLineNumber - 1, character: m.endColumn - 1 },
          },
        })),
    };
  }
  return {};
});

monaco.languages.registerInlineCompletionsProvider(
  { scheme: "file" },
  {
    async provideInlineCompletions(model, position, context, token) {
      if (!activeProjectId || model !== activeTab?.model) return { items: [] };
      const suggestion = context.selectedSuggestionInfo;
      const [completion] = await desktop.complete(activeProjectId, {
        isUntitledFile: false,
        completionId: crypto.randomUUID(),
        filepath: model.uri.toString(),
        pos: { line: position.lineNumber - 1, character: position.column - 1 },
        recentlyVisitedRanges: [],
        recentlyEditedRanges: [],
        manuallyPassFileContents: model.getValue(
          monaco.editor.EndOfLinePreference.LF,
        ),
        selectedCompletionInfo: suggestion && {
          text: suggestion.text,
          range: {
            start: {
              line: suggestion.range.startLineNumber - 1,
              character: suggestion.range.startColumn - 1,
            },
            end: {
              line: suggestion.range.endLineNumber - 1,
              character: suggestion.range.endColumn - 1,
            },
          },
        },
      });
      if (!completion || token.isCancellationRequested) return { items: [] };
      const { text: insertText, replaces } = completion;
      if (replaces) {
        const endLine = replaces.startLine + replaces.text.split("\n").length;
        const range = model.validateRange(
          new monaco.Range(
            replaces.startLine + 1,
            1,
            endLine,
            Number.MAX_SAFE_INTEGER,
          ),
        );
        const current = model.getValueInRange(
          range,
          monaco.editor.EndOfLinePreference.LF,
        );
        if (current !== replaces.text || insertText === current) {
          return { items: [] };
        }
        return { items: [{ insertText, range, isInlineEdit: true }] };
      }
      if (!insertText) return { items: [] };
      return {
        items: [
          {
            insertText,
            range: new monaco.Range(
              position.lineNumber,
              position.column,
              position.lineNumber,
              completionEndColumn(
                insertText,
                model.getLineContent(position.lineNumber),
                position.column,
              ),
            ),
          },
        ],
      };
    },
    disposeInlineCompletions() {},
  },
);

function syncChatBounds() {
  for (const button of document.querySelectorAll(
    "[data-command][aria-controls]",
  )) {
    const panel = byId(button.getAttribute("aria-controls")!);
    const expanded = panel ? panel.checkVisibility() : false;
    button.setAttribute("aria-expanded", String(expanded));
    button.setAttribute("aria-pressed", String(expanded));
  }
  const slot = settingsMain.dataset.tab ? settingsMain : chatSlot;
  const rect = slot.getBoundingClientRect();
  if (!byId("palette").hidden) renderPalette();
  desktop.layout({
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  });
  if (!diffHost.hidden) diffEditor?.layout();
}

function languageFor(path: string) {
  const ext = "." + path.split(".").pop();
  return monaco.languages
    .getLanguages()
    .find((language) => language.extensions?.includes(ext))?.id;
}

function toRelative(path: string) {
  const plain = path.startsWith("file://")
    ? decodeURIComponent(new URL(path).pathname)
    : path;
  return plain.startsWith(workspacePath + "/")
    ? plain.slice(workspacePath.length + 1)
    : plain;
}

function cloneWithoutIds<T extends HTMLElement>(node: T): T {
  const clone = node.cloneNode(true) as T;
  clone.removeAttribute("id");
  clone.querySelectorAll("[id]").forEach((item) => item.removeAttribute("id"));
  return clone;
}

function groupTab(path: string | undefined) {
  return path ? tabs.find((tab) => tab.path === path) : undefined;
}

function saveGroupViewState(groupId: string) {
  if (!activeProjectId) return;
  const group = getEditorGroup(editorGroupsState, groupId);
  const view = editorGroupViews.get(groupId);
  if (!group?.activePath || !view?.editor) return;
  const tab = groupTab(group.activePath);
  if (!tab || view.editor.getModel() !== tab.model) return;
  editorGroupViewStates.set(
    activeProjectId,
    groupId,
    tab.path,
    view.editor.saveViewState() ?? undefined,
  );
}

function setActiveEditorGroup(groupId: string, render = true) {
  if (groupId === editorGroupsState.activeGroupId) return;
  recordCurrentNavigation();
  saveGroupViewState(editorGroupsState.activeGroupId);
  editorGroupsState = activateEditorGroup(editorGroupsState, groupId);
  const group = getEditorGroup(editorGroupsState, groupId);
  const view = editorGroupViews.get(groupId);
  if (!group || !view?.editor) return;
  activeTab = groupTab(group.activePath);
  editor = view.editor;
  for (const [id, item] of editorGroupViews) {
    item.pane.classList.toggle("active-group", id === groupId);
  }
  if (render) renderTabs();
  if (activeTab) reportTab(activeTab, "opened");
  if (openPanel === "problems") renderProblems();
}

function showGroupPreview(view: EditorGroupView, tab: Tab | undefined) {
  const showImage = Boolean(tab?.imageDataUrl) && !review;
  const pdf = !review && tab?.pdfData ? tab : undefined;
  if (view.pdfTab !== pdf) {
    view.pdfDispose?.();
    view.pdfTab = pdf;
    view.pdfDispose = pdf
      ? renderPdf(view.pdfPreview, pdf.pdfData!, pdf.path)
      : undefined;
  }
  view.imagePreview.hidden = !showImage;
  view.pdfPreview.hidden = !pdf;
  const plan = !review && tab?.planPreview ? tab : undefined;
  view.planPreview.hidden = !plan;
  if (plan && view.planPreview.dataset.path !== plan.path) {
    view.planPreview.dataset.path = plan.path;
    view.planPreview.innerHTML = renderPlanPreview(plan.model.getValue());
  }
  if (!plan) {
    delete view.planPreview.dataset.path;
    view.planPreview.replaceChildren();
  }
  view.editorHost.style.display = showImage || pdf || plan ? "none" : "";
  view.emptyEditor.hidden = Boolean(tab);
  if (!showImage) {
    view.image.removeAttribute("src");
    view.imagePreview.classList.remove("zoomed");
  }
  if (showImage && tab && view.image.dataset.path !== tab.path) {
    view.image.dataset.path = tab.path;
    view.imagePreview.classList.remove("zoomed");
    view.image.src = tab.imageDataUrl!;
    view.image.alt = tab.path;
    view.image.onclick = () => view.imagePreview.classList.toggle("zoomed");
    view.image.onload = () => {
      view.imageMeta.textContent =
        tab.path +
        " · " +
        view.image.naturalWidth +
        "×" +
        view.image.naturalHeight +
        " · click to zoom";
    };
  }
}

function syncGroupView(groupId: string) {
  const group = getEditorGroup(editorGroupsState, groupId);
  const view = editorGroupViews.get(groupId);
  if (!group || !view?.editor) return;
  if (
    view.currentPath &&
    view.editor.getModel() &&
    view.editor.getModel() === groupTab(view.currentPath)?.model &&
    activeProjectId
  ) {
    editorGroupViewStates.set(
      activeProjectId,
      groupId,
      view.currentPath,
      view.editor.saveViewState() ?? undefined,
    );
  }
  const tab = groupTab(group.activePath);
  if (!tab || tab.imageDataUrl || tab.pdfData || tab.planPreview) {
    if (view.editor.getModel()) view.editor.setModel(null);
  } else if (view.editor.getModel() !== tab.model) {
    view.editor.setModel(tab.model);
    view.editor.restoreViewState(
      activeProjectId
        ? (editorGroupViewStates.get(activeProjectId, groupId, tab.path) ??
            null)
        : null,
    );
  }
  view.currentPath = tab?.path;
  view.editor.updateOptions({ readOnly: Boolean(tab?.binary) });
  showGroupPreview(view, tab);
  if (groupId === editorGroupsState.activeGroupId) {
    activeTab = tab;
    editor = view.editor;
  }
}

function syncAllGroupViews() {
  for (const group of listEditorGroups(editorGroupsState)) {
    syncGroupView(group.id);
  }
  const group = getEditorGroup(
    editorGroupsState,
    editorGroupsState.activeGroupId,
  );
  const view = editorGroupViews.get(editorGroupsState.activeGroupId);
  activeTab = groupTab(group?.activePath);
  editor = view?.editor;
  renderTabs();
}

function createEditorGroupView(groupId: string): EditorGroupView {
  const isFirst = groupId === "group-1" && !editorGroupOriginalsUsed;
  if (!isFirst && !editorGroupTemplates) {
    throw new Error("The initial editor group is not mounted");
  }
  if (isFirst) editorGroupOriginalsUsed = true;
  const pane = document.createElement("section");
  pane.className = "editor-group-pane";
  pane.dataset.groupId = groupId;
  const header = element("div", "editor-group-header");
  const content = element("div", "editor-group-content");
  const templates = editorGroupTemplates!;
  const groupTabs = isFirst ? tabsEl : cloneWithoutIds(templates.tabs);
  const groupEditor = isFirst ? editorHost : cloneWithoutIds(templates.editor);
  const imagePreview = isFirst
    ? byId<HTMLDivElement>("image-preview")
    : cloneWithoutIds(templates.image);
  const pdfPreview = isFirst
    ? byId<HTMLDivElement>("pdf-preview")
    : cloneWithoutIds(templates.pdf);
  const planPreview = isFirst
    ? byId<HTMLDivElement>("plan-preview")
    : cloneWithoutIds(templates.plan);
  const emptyEditor = isFirst
    ? byId<HTMLDivElement>("empty-editor")
    : cloneWithoutIds(templates.empty);
  if (!isFirst) {
    groupTabs.replaceChildren();
    groupEditor.replaceChildren();
    pdfPreview.replaceChildren();
    planPreview.replaceChildren();
    imagePreview.classList.remove("zoomed");
  }
  groupTabs.classList.add("editor-group-tabs");
  groupEditor.classList.add("editor-group-monaco");
  imagePreview.classList.add("editor-group-image-preview");
  pdfPreview.classList.add("editor-group-pdf-preview");
  planPreview.classList.add("editor-group-plan-preview");
  emptyEditor.classList.add("editor-group-empty");
  const image = imagePreview.querySelector("img");
  const imageMeta = imagePreview.querySelector("p");
  if (
    !(image instanceof HTMLImageElement) ||
    !(imageMeta instanceof HTMLElement)
  ) {
    throw new Error("Editor preview template is missing its image elements");
  }
  const toolbar = element("div", "editor-group-toolbar");
  const addAction = (label: string, title: string, action: () => void) => {
    const button = document.createElement("button");
    button.className = "editor-group-action";
    button.type = "button";
    button.textContent = label;
    button.title = title;
    button.setAttribute("aria-label", title);
    button.onclick = (event) => {
      event.stopPropagation();
      action();
    };
    toolbar.append(button);
  };
  addAction("↔", "Split Editor Right", () =>
    splitEditorGroup("horizontal", groupId),
  );
  addAction("↕", "Split Editor Down", () =>
    splitEditorGroup("vertical", groupId),
  );
  addAction("⇥", "Move Tab to Next Group", () =>
    moveActiveTabToNextGroup(groupId),
  );
  addAction("⇢", "Focus Next Group", () =>
    focusEditorGroupRelative(1, groupId),
  );
  addAction("⇠", "Focus Previous Group", () =>
    focusEditorGroupRelative(-1, groupId),
  );
  addAction(
    "×",
    "Close Editor Group",
    () => void closeEditorGroupById(groupId),
  );
  header.append(groupTabs, toolbar);
  content.append(
    groupEditor,
    imagePreview,
    pdfPreview,
    planPreview,
    emptyEditor,
  );
  pane.append(header, content);

  const view: EditorGroupView = {
    pane,
    tabsEl: groupTabs,
    editorHost: groupEditor,
    imagePreview,
    image,
    imageMeta,
    pdfPreview,
    planPreview,
    emptyEditor,
  };
  view.editor = monaco.editor.create(groupEditor, editorOptions);
  view.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
    setActiveEditorGroup(groupId, false);
    void saveActive();
  });
  view.editor.addAction({
    id: "continue.editSelection." + groupId,
    label: "Edit Selection with AI",
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI],
    contextMenuGroupId: "1_modification",
    run: () => {
      setActiveEditorGroup(groupId, false);
      editSelection();
    },
  });
  view.editor.onDidChangeModelContent(() => queueMicrotask(renderTabs));
  view.editor.onDidChangeCursorPosition(() => {
    if (
      groupId !== editorGroupsState.activeGroupId ||
      restoringNavigation ||
      review ||
      !activeTab
    )
      return;
    if (navigationTimer) clearTimeout(navigationTimer);
    navigationTimer = setTimeout(recordCurrentNavigation, 350);
  });
  view.editor.onDidFocusEditorWidget(() =>
    setActiveEditorGroup(groupId, false),
  );
  pane.addEventListener("focusin", () => setActiveEditorGroup(groupId, false));
  pane.addEventListener("pointerdown", () =>
    setActiveEditorGroup(groupId, false),
  );
  groupTabs.onkeydown = (event) => {
    const group = getEditorGroup(editorGroupsState, groupId);
    if (!group?.tabs.length) return;
    const focusedPath = (event.target as HTMLElement).closest<HTMLElement>(
      ".tab",
    )?.dataset.path;
    const index = Math.max(
      0,
      group.tabs.indexOf(focusedPath ?? group.activePath ?? ""),
    );
    const targets: Record<string, number> = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: group.tabs.length - 1,
    };
    if (event.key in targets) {
      event.preventDefault();
      const path =
        group.tabs[
          (targets[event.key] + group.tabs.length) % group.tabs.length
        ];
      const tab = groupTab(path);
      if (tab) activate(tab, groupId);
    } else if (event.key === "Delete") {
      event.preventDefault();
      const tab = groupTab(focusedPath ?? group.activePath);
      if (tab) void closeTab(tab, groupId);
    }
  };
  if (!isFirst) {
    image.removeAttribute("src");
    imageMeta.textContent = "";
    for (const button of emptyEditor.querySelectorAll<HTMLButtonElement>(
      "[data-command]",
    )) {
      button.onclick = () => runShortcut(button.dataset.command!);
    }
  }
  editorGroupViews.set(groupId, view);
  return view;
}

function syncEditorGroupLayout() {
  const groups = listEditorGroups(editorGroupsState);
  const live = new Set(groups.map((group) => group.id));
  for (const [id, view] of editorGroupViews) {
    if (live.has(id)) continue;
    view.pdfDispose?.();
    view.editor?.setModel(null);
    view.editor?.dispose();
    editorGroupViews.delete(id);
  }
  for (const group of groups) {
    if (!editorGroupViews.has(group.id)) createEditorGroupView(group.id);
  }
  const projectKeyForLayout = activeProjectId ?? "home";
  editorGroupLayout?.update(
    editorGroupsState,
    new Map([...editorGroupViews].map(([id, view]) => [id, view.pane])),
    projectKeyForLayout,
    (splitId, sizes) => {
      if ((activeProjectId ?? "home") !== projectKeyForLayout) return;
      if (sizes.length < 2) return;
      const total = sizes[0] + sizes[1];
      if (!Number.isFinite(total) || total <= 0) return;
      editorGroupsState = resizeEditorSplit(editorGroupsState, splitId, [
        sizes[0] / total,
        sizes[1] / total,
      ]);
    },
  );
  for (const [id, view] of editorGroupViews) {
    view.pane.classList.toggle(
      "active-group",
      id === editorGroupsState.activeGroupId,
    );
  }
}

function initializeEditorGroupWorkbench() {
  if (editorGroupLayout) return;
  editorGroupHost = byId<HTMLDivElement>("editor-groups");
  editorGroupHost.classList.add("editor-group-layout");
  byId("split-editor-wrap").remove();

  reviewTabsEl = element("div", "review-tabs");
  reviewTabsEl.id = "review-tabs";
  byId("editor-pane").insertBefore(reviewTabsEl, editorGroupHost);

  editorGroupTemplates = {
    tabs: cloneWithoutIds(tabsEl),
    editor: cloneWithoutIds(editorHost),
    image: cloneWithoutIds(byId<HTMLDivElement>("image-preview")),
    pdf: cloneWithoutIds(byId<HTMLDivElement>("pdf-preview")),
    plan: cloneWithoutIds(byId<HTMLDivElement>("plan-preview")),
    empty: cloneWithoutIds(byId<HTMLDivElement>("empty-editor")),
  };
  createEditorGroupView("group-1");
  editorGroupLayout = mountEditorGroupLayout(editorGroupHost);
  syncEditorGroupLayout();
}

function focusGroupEditor(groupId: string) {
  const group = getEditorGroup(editorGroupsState, groupId);
  const tab = groupTab(group?.activePath);
  if (!tab || tab.imageDataUrl || tab.pdfData || tab.planPreview) return;
  editorGroupViews.get(groupId)?.editor?.focus();
}

function splitEditorGroup(
  orientation: "horizontal" | "vertical",
  groupId = editorGroupsState.activeGroupId,
) {
  if (!activeProjectId) return;
  saveGroupViewState(editorGroupsState.activeGroupId);
  editorGroupsState = activateEditorGroup(editorGroupsState, groupId);
  const next = splitActiveEditorGroup(editorGroupsState, orientation);
  if (next === editorGroupsState) {
    syncAllGroupViews();
    return;
  }
  editorGroupsState = next;
  const seeded = getEditorGroup(next, next.activeGroupId)?.activePath;
  if (activeProjectId && seeded) {
    editorGroupViewStates.set(
      activeProjectId,
      next.activeGroupId,
      seeded,
      editorGroupViewStates.get(activeProjectId, groupId, seeded),
    );
  }
  syncEditorGroupLayout();
  syncAllGroupViews();
  const seededTab = groupTab(seeded);
  if (seededTab) reportTab(seededTab, "opened");
  focusGroupEditor(editorGroupsState.activeGroupId);
}

function focusEditorGroupRelative(
  direction: 1 | -1,
  fromGroupId = editorGroupsState.activeGroupId,
) {
  if (fromGroupId !== editorGroupsState.activeGroupId)
    setActiveEditorGroup(fromGroupId);
  const next = focusNextEditorGroup(editorGroupsState, direction);
  if (next === editorGroupsState) {
    focusGroupEditor(editorGroupsState.activeGroupId);
    return;
  }
  saveGroupViewState(editorGroupsState.activeGroupId);
  editorGroupsState = next;
  const group = getEditorGroup(editorGroupsState, next.activeGroupId);
  const view = editorGroupViews.get(next.activeGroupId);
  activeTab = groupTab(group?.activePath);
  editor = view?.editor;
  renderTabs();
  if (activeTab) reportTab(activeTab, "opened");
  if (openPanel === "problems") renderProblems();
  focusGroupEditor(next.activeGroupId);
}

function moveActiveTabToNextGroup(
  sourceGroupId = editorGroupsState.activeGroupId,
) {
  if (sourceGroupId !== editorGroupsState.activeGroupId)
    setActiveEditorGroup(sourceGroupId);
  const source = getEditorGroup(editorGroupsState, sourceGroupId);
  const path = source?.activePath;
  if (!path) {
    noticeGentle("Open a file in this group before moving a tab.");
    return;
  }
  if (listEditorGroups(editorGroupsState).length < 2) {
    noticeGentle("Split the editor before moving a tab to another group.");
    return;
  }
  saveGroupViewState(sourceGroupId);
  const targetGroupId = focusNextEditorGroup(
    editorGroupsState,
    1,
  ).activeGroupId;
  if (activeProjectId) {
    editorGroupViewStates.set(
      activeProjectId,
      targetGroupId,
      path,
      editorGroupViewStates.get(activeProjectId, sourceGroupId, path),
    );
  }
  const tab = groupTab(path);
  if (!tab) return;
  editorGroupsState = moveEditorTab(
    editorGroupsState,
    sourceGroupId,
    targetGroupId,
    path,
  );
  syncGroupView(sourceGroupId);
  syncGroupView(targetGroupId);
  setActiveEditorGroup(targetGroupId);
  focusGroupEditor(targetGroupId);
  reportTab(tab, "opened");
  renderTabs();
}

async function closeEditorGroupById(groupId: string) {
  if (!activeProjectId) return;
  const group = getEditorGroup(editorGroupsState, groupId);
  if (!group) return;
  if (listEditorGroups(editorGroupsState).length <= 1) {
    noticeGentle("The last editor group cannot be closed.");
    return;
  }
  const finalMemberships = group.tabs
    .filter((path) => groupsContainingTab(editorGroupsState, path).length === 1)
    .map((path) => groupTab(path))
    .filter((tab): tab is Tab => Boolean(tab));
  const dirty = finalMemberships.filter(
    (tab) =>
      !tab.planPreview &&
      tab.model.getAlternativeVersionId() !== tab.savedVersion,
  );
  if (dirty.length) {
    const choice = await askGentle(
      "Close editor group",
      "Closing this group will discard unsaved changes in: " +
        dirty.map((tab) => tab.path).join(", ") +
        ". Continue?",
      [
        { id: "keep", label: "Keep group open" },
        { id: "close", label: "Close group", primary: true },
      ],
    );
    if (choice !== "close") return;
    const current = getEditorGroup(editorGroupsState, groupId);
    if (
      !current ||
      finalMemberships.some(
        (tab) =>
          groupsContainingTab(editorGroupsState, tab.path).length > 1 ||
          !current.tabs.includes(tab.path),
      )
    ) {
      return;
    }
  }
  const wasActive = groupId === editorGroupsState.activeGroupId;
  saveGroupViewState(groupId);
  const next = closeEditorGroup(editorGroupsState, groupId);
  if (next === editorGroupsState) return;
  editorGroupsState = next;
  if (activeProjectId)
    editorGroupViewStates.deleteGroup(activeProjectId, groupId);
  syncEditorGroupLayout();
  syncAllGroupViews();
  for (const tab of finalMemberships) {
    tabs = tabs.filter((candidate) => candidate !== tab);
    reportTab(tab, "closed");
    editorGroupViewStates.deleteFile(activeProjectId ?? "", tab.path);
    tab.model.dispose();
  }
  renderTabs();
  if (wasActive && activeTab) reportTab(activeTab, "opened");
  if (wasActive) focusGroupEditor(editorGroupsState.activeGroupId);
}

function showEditor() {
  const view = editorGroupViews.get(editorGroupsState.activeGroupId);
  if (!view?.editor) throw new Error("The active editor group is not mounted");
  editor = view.editor;
  return view.editor;
}

function renderTabs() {
  let focusedTabs: HTMLDivElement | undefined;
  for (const group of listEditorGroups(editorGroupsState)) {
    const view = editorGroupViews.get(group.id);
    if (!view) continue;
    view.pane.classList.toggle(
      "active-group",
      group.id === editorGroupsState.activeGroupId,
    );
    if (view.tabsEl.contains(document.activeElement)) focusedTabs = view.tabsEl;
    const fileTabs = group.tabs.flatMap((path) => {
      const tab = groupTab(path);
      if (!tab) return [];
      const dirty =
        !tab.planPreview &&
        tab.model.getAlternativeVersionId() !== tab.savedVersion;
      const selected = group.activePath === tab.path && !review;
      const item = document.createElement("div");
      item.className =
        "tab" + (selected ? " active" : "") + (dirty ? " dirty" : "");
      item.title = tab.path;
      item.dataset.path = tab.path;
      item.setAttribute("role", "tab");
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
      const name = element("span", "name", tab.path.split("/").pop()!);
      const icon = element("span", "icon");
      icon.innerHTML = fileIcon(name.textContent ?? "");
      if (tab.savedVersion === null) {
        name.textContent = "Conflict: " + name.textContent;
        item.title =
          tab.path + " changed on disk. Saving will ask before overwriting.";
      }
      const close = element("button", "close", "×");
      close.type = "button";
      close.tabIndex = -1;
      close.setAttribute("aria-label", "Close " + name.textContent);
      close.onclick = (event) => {
        event.stopPropagation();
        void closeTab(tab, group.id);
      };
      item.append(icon, name, close);
      item.onclick = () => activate(tab, group.id);
      item.onauxclick = (event) => {
        if (event.button === 1) {
          event.preventDefault();
          void closeTab(tab, group.id);
        }
      };
      return [item];
    });
    view.tabsEl.replaceChildren(...fileTabs);
  }

  const pending = sessionReviews(reviewQueue, reviewScope);
  const reviewTabEls = reviewTabState.txIds.flatMap((txId, index) => {
    const state = pending.find((item) => reviewKey(item) === txId);
    if (!state) return [];
    const selected = review?.txId === txId;
    const path = toRelative(state.filepath ?? "");
    const item = document.createElement("div");
    item.className = "tab review-tab" + (selected ? " active" : "");
    item.title = path + " · transaction " + txId;
    item.setAttribute("role", "tab");
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
    const name = element(
      "span",
      "name",
      (path.split("/").pop() ?? path) + " · " + txId.slice(0, 6),
    );
    const close = element("button", "close", "×");
    close.type = "button";
    close.tabIndex = -1;
    close.setAttribute(
      "aria-label",
      "Close review " + path + " " + (index + 1),
    );
    close.onclick = (event) => {
      event.stopPropagation();
      closeReviewTab(txId);
    };
    item.append(name, close);
    item.onclick = () => openReviewTab(state);
    item.onauxclick = (event) => {
      if (event.button === 1) {
        event.preventDefault();
        closeReviewTab(txId);
      }
    };
    return [item];
  });
  const closeAll = element("button", "review-close-all", "Close all");
  closeAll.type = "button";
  closeAll.tabIndex = -1;
  closeAll.setAttribute("aria-label", "Close all review tabs");
  closeAll.title = "Close all review tabs; pending edits stay open";
  closeAll.onclick = closeAllReviewTabs;
  if (reviewTabsEl) {
    reviewTabsEl.onkeydown = (event) => {
      const items = [...reviewTabsEl.querySelectorAll<HTMLElement>(".tab")];
      const index = items.indexOf(
        (event.target as HTMLElement).closest(".tab") as HTMLElement,
      );
      if (index < 0) return;
      const targets: Record<string, number> = {
        ArrowLeft: index - 1,
        ArrowRight: index + 1,
        Home: 0,
        End: items.length - 1,
      };
      if (event.key in targets) {
        event.preventDefault();
        items[(targets[event.key] + items.length) % items.length]?.focus();
      } else if (event.key === "Delete") {
        event.preventDefault();
        const txId = reviewTabState.txIds[index];
        if (txId) closeReviewTab(txId);
      }
    };
  }
  reviewTabsEl?.replaceChildren(
    ...reviewTabEls,
    ...(reviewTabEls.length ? [closeAll] : []),
  );
  if (focusedTabs)
    focusedTabs.querySelector<HTMLElement>(".tab.active")?.focus();
  app.classList.toggle(
    "has-file",
    tabs.length > 0 || reviewTabState.txIds.length > 0,
  );
  const selectedPath = review?.filepath
    ? toRelative(review.filepath)
    : activeTab?.path;
  document
    .querySelectorAll(".node[data-path]")
    .forEach((node) =>
      node.classList.toggle(
        "active",
        (node as HTMLElement).dataset.path === selectedPath,
      ),
    );
}

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "avif",
  "ico",
]);
const BINARY_EXTENSIONS = new Set([
  "zip",
  "gz",
  "tar",
  "exe",
  "dll",
  "so",
  "dylib",
  "bin",
  "mp3",
  "mp4",
  "mov",
  "wav",
  "ogg",
  "woff",
  "woff2",
  "ttf",
  "otf",
]);
const extensionOf = (path: string) =>
  path.split(".").pop()?.toLowerCase() ?? "";

function showPreview(tab: Tab | undefined) {
  const view = editorGroupViews.get(editorGroupsState.activeGroupId);
  if (view) showGroupPreview(view, tab);
}

function reportTab(tab: Tab, change: "opened" | "closed") {
  if (activeProjectId) {
    desktop.tabChanged(activeProjectId, change, tab.model.uri.toString());
  }
}

function reportEdits(model: monaco.editor.ITextModel) {
  let before = model.getValue();
  model.onDidChangeContent(({ changes, isFlush }) => {
    const fileContentsBefore = before;
    before = model.getValue();
    const edit = changes.at(-1);
    if (!activeProjectId || !edit || isFlush) return;
    const { startLineNumber, startColumn, endLineNumber, endColumn } =
      edit.range;
    const start = { line: startLineNumber - 1, character: startColumn - 1 };
    const cursor = model.getPositionAt(edit.rangeOffset + edit.text.length);
    desktop.fileEdited(activeProjectId, {
      filepath: model.uri.toString(),
      range: {
        start,
        end: { line: endLineNumber - 1, character: endColumn - 1 },
      },
      fileContents: before,
      fileContentsBefore,
      editText: edit.text,
      beforeCursorPos: start,
      afterCursorPos: {
        line: cursor.lineNumber - 1,
        character: cursor.column - 1,
      },
      workspaceDir: monaco.Uri.file(workspacePath).toString(),
    });
  });
}

function activate(tab: Tab, groupId = editorGroupsState.activeGroupId) {
  if (!review) recordCurrentNavigation();
  saveGroupViewState(editorGroupsState.activeGroupId);
  editorGroupsState = addEditorTab(editorGroupsState, groupId, tab.path);
  activeTab = tab;
  const view = editorGroupViews.get(groupId);
  if (view?.editor) editor = view.editor;
  reportTab(tab, "opened");
  syncGroupView(groupId);
  if (review) {
    renderTabs();
    hideReview();
    return;
  }
  renderTabs();
  if (openPanel === "problems") renderProblems();
  recordCurrentNavigation();
}

type GentleChoice = { id: string; label: string; primary?: boolean };

/** Small elegant in-app card. Never a native modal, never steals focus. */
function askGentle(
  title: string,
  message: string,
  choices: GentleChoice[],
): Promise<string> {
  return new Promise((resolve) => {
    document.querySelector(".gentle-card")?.remove();
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : undefined;
    const card = element("div", "gentle-card");
    card.setAttribute("role", "alertdialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", title);
    const head = element("div", "gentle-card-head");
    const icon = element("span", "gentle-card-icon", "!");
    const text = element("div", "gentle-card-text");
    text.append(
      element("div", "gentle-card-title", title),
      element("div", "gentle-card-message", message),
    );
    const dismiss = element("button", "gentle-card-dismiss", "\u00d7");
    dismiss.setAttribute("aria-label", "Dismiss");
    head.append(icon, text, dismiss);
    const actions = element("div", "gentle-card-actions");
    const settle = (id: string) => {
      card.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(id);
    };
    dismiss.onclick = () => settle("dismiss");
    for (const choice of choices) {
      const button = element(
        "button",
        choice.primary ? "button primary small" : "button secondary small",
        choice.label,
      );
      button.onclick = () => settle(choice.id);
      actions.append(button);
    }
    card.append(head, actions);
    document.body.append(card);
    actions.querySelector<HTMLButtonElement>("button")?.focus();
    card.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        settle("dismiss");
      }
    });
  });
}

function askGentleInput(
  title: string,
  initial: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    document.querySelector(".gentle-card")?.remove();
    const card = element("div", "gentle-card");
    card.setAttribute("role", "alertdialog");
    card.setAttribute("aria-label", title);
    const head = element("div", "gentle-card-head");
    const text = element("div", "gentle-card-text");
    text.append(element("div", "gentle-card-title", title));
    const dismiss = element("button", "gentle-card-dismiss", "\u00d7");
    dismiss.setAttribute("aria-label", "Dismiss");
    head.append(text, dismiss);
    const input = element("input", "gentle-card-input");
    input.value = initial;
    const actions = element("div", "gentle-card-actions");
    const settle = (value: string | null) => {
      card.remove();
      resolve(value);
    };
    dismiss.onclick = () => settle(null);
    const cancel = element("button", "button secondary small", "Cancel");
    cancel.onclick = () => settle(null);
    const ok = element("button", "button primary small", "OK");
    ok.onclick = () => settle(input.value);
    input.onkeydown = (event) => {
      if (event.key === "Enter") settle(input.value);
      else if (event.key === "Escape") settle(null);
    };
    actions.append(cancel, ok);
    card.append(head, input, actions);
    document.body.append(card);
    input.focus();
    input.select();
  });
}

function noticeGentle(message: string) {
  void askGentle("Continue", message, [
    { id: "ok", label: "OK", primary: true },
  ]);
}

async function closeTab(tab: Tab, groupId = editorGroupsState.activeGroupId) {
  const group = getEditorGroup(editorGroupsState, groupId);
  if (!group?.tabs.includes(tab.path)) return;
  const remaining = groupsContainingTab(editorGroupsState, tab.path).filter(
    (id) => id !== groupId,
  );
  if (
    remaining.length === 0 &&
    !tab.planPreview &&
    tab.model.getAlternativeVersionId() !== tab.savedVersion
  ) {
    const choice = await askGentle(
      "Unsaved changes",
      tab.path + " has unsaved changes. Close it anyway? History is preserved.",
      [
        { id: "keep", label: "Keep open" },
        { id: "close", label: "Close anyway", primary: true },
      ],
    );
    if (choice !== "close") return;
    if (
      !getEditorGroup(editorGroupsState, groupId)?.tabs.includes(tab.path) ||
      groupsContainingTab(editorGroupsState, tab.path).length > 1
    ) {
      return;
    }
  }
  editorGroupsState = closeEditorTab(editorGroupsState, groupId, tab.path);
  if (activeProjectId) {
    editorGroupViewStates.set(activeProjectId, groupId, tab.path, undefined);
  }
  syncGroupView(groupId);
  if (remaining.length === 0) {
    tabs = tabs.filter((candidate) => candidate !== tab);
    reportTab(tab, "closed");
    editorGroupViewStates.deleteFile(activeProjectId ?? "", tab.path);
    tab.model.dispose();
  }
  if (groupId === editorGroupsState.activeGroupId) {
    const activeGroup = getEditorGroup(editorGroupsState, groupId);
    activeTab = groupTab(activeGroup?.activePath);
    editor = editorGroupViews.get(groupId)?.editor;
    if (!activeTab) editor?.setModel(null);
  }
  renderTabs();
  if (groupId === editorGroupsState.activeGroupId && activeTab) {
    reportTab(activeTab, "opened");
    const view = editorGroupViews.get(groupId);
    if (!view?.tabsEl.contains(document.activeElement)) {
      focusGroupEditor(groupId);
    }
  }
}

async function openFile(path: string, txId?: string, targetGroupId?: string) {
  const pending = txId
    ? (selectReview(sessionReviews(reviewQueue, reviewScope), txId) ??
      reviewQueue.find(
        (item) =>
          item.txId === txId && item.sessionId === reviewScope?.sessionId,
      ))
    : undefined;
  if (pending) {
    openReviewTab(pending);
    desktop.sendToChat("desktop/focusSettings", "navigation");
    diffEditor?.focus();
    if (pending.kind === "create") return;
  } else {
    if (txId) {
      pendingOpenTxId = txId;
      return;
    }
    if (review) hideReview();
  }
  const relative = toRelative(pending?.filepath ?? path);
  const projectId = activeProjectId;
  let groupId = targetGroupId ?? editorGroupsState.activeGroupId;
  let tab = groupTab(relative);
  if (tab?.planPreview && !pending) {
    const content = await desktop.read(relative);
    if (projectId !== activeProjectId) return;
    if (content !== tab.model.getValue()) {
      tab.model.setValue(content);
      tab.savedVersion = tab.model.getAlternativeVersionId();
    }
    activate(tab, groupId);
    return;
  }
  if (!tab) {
    const ext = extensionOf(relative);
    let imageDataUrl: string | undefined;
    let pdfData: Uint8Array | undefined;
    let content: string;
    const binary = !pending && BINARY_EXTENSIONS.has(ext);
    if (!pending && IMAGE_EXTENSIONS.has(ext)) {
      imageDataUrl = (await desktop.readImage(relative)).dataUrl;
      content = "";
    } else if (!pending && ext === "pdf") {
      pdfData = await desktop.readPdf(relative);
      content = "";
    } else if (binary) {
      content = relative + " is a binary file and cannot be shown as text.";
    } else {
      content = pending?.originalFileContent ?? (await desktop.read(relative));
    }
    if (projectId !== activeProjectId) return;
    if (!getEditorGroup(editorGroupsState, groupId)) {
      groupId = editorGroupsState.activeGroupId;
    }
    tab = groupTab(relative);
    if (!tab) {
      const model = monaco.editor.createModel(
        content,
        imageDataUrl || pdfData ? undefined : languageFor(relative),
        monaco.Uri.file(workspacePath + "/" + relative),
      );
      tab = {
        path: relative,
        model,
        savedVersion: model.getAlternativeVersionId(),
        imageDataUrl,
        pdfData,
        binary,
        planPreview: !pending && isManagedPlanPath(relative),
      };
      if (!tab.planPreview) reportEdits(model);
      tabs.push(tab);
    }
  }
  if (pending) {
    editorGroupsState = addEditorTab(editorGroupsState, groupId, tab.path);
    activeTab = tab;
    editor = editorGroupViews.get(groupId)?.editor;
    syncGroupView(groupId);
    renderTabs();
  } else {
    activate(tab, groupId);
  }
}

function insertText(text: string) {
  const selection =
    review ||
    activeTab?.imageDataUrl ||
    activeTab?.pdfData ||
    activeTab?.planPreview
      ? undefined
      : editor?.getSelection();
  if (
    !editor ||
    !selection ||
    !editor.executeEdits("chat", [
      { range: selection, text, forceMoveMarkers: true },
    ])
  ) {
    noticeGentle("Open a text file in the editor to insert code.");
    return;
  }
  editor.pushUndoStop();
  editor.focus();
}

function editSelection() {
  const selection = editor?.getSelection();
  if (!activeTab || !selection || activeTab.binary || activeTab.planPreview)
    return;
  const { model, savedVersion } = activeTab;
  if (model.getAlternativeVersionId() !== savedVersion) {
    noticeGentle("Save the file before editing it with AI.");
    return;
  }
  const { startLineNumber, endColumn } = selection;
  const endLineNumber =
    endColumn === 1 && selection.endLineNumber > startLineNumber
      ? selection.endLineNumber - 1
      : selection.endLineNumber;
  const range = new monaco.Range(
    startLineNumber,
    1,
    endLineNumber,
    model.getLineMaxColumn(endLineNumber),
  );
  chatCommand("setCodeToEdit", {
    filepath: model.uri.toString(),
    range: {
      start: { line: startLineNumber - 1, character: 0 },
      end: { line: endLineNumber - 1, character: range.endColumn - 1 },
    },
    contents: model.getValueInRange(range),
  });
  desktop.sendToChat("desktop/focusSettings", "content");
  desktop.sendToChat("focusEdit", undefined);
}

async function saveActive() {
  if (!activeTab || review) {
    return;
  }
  await saveTab(activeTab, desktop, confirm);
  if (isLspLanguage(activeTab.model.getLanguageId())) {
    await desktop
      .lspNotify("textDocument/didSave", {
        textDocument: { uri: activeTab.model.uri.toString() },
      })
      .catch(() => undefined);
  }
  renderTabs();
}

function renderStats(changes: monaco.editor.ILineChange[]) {
  const count = (start: number, end: number) => (end > 0 ? end - start + 1 : 0);
  const added = changes.reduce(
    (sum, c) => sum + count(c.modifiedStartLineNumber, c.modifiedEndLineNumber),
    0,
  );
  const removed = changes.reduce(
    (sum, c) => sum + count(c.originalStartLineNumber, c.originalEndLineNumber),
    0,
  );
  byId("review-stats").innerHTML =
    `<span class="added">+${added}</span><span class="removed">-${removed}</span>`;
}

function renderChanges() {
  if (!diffEditor || !review) return;
  const changes = reviewChanges ?? [];
  if (reviewChanges) {
    const line = diffEditor.getModifiedEditor().getPosition()?.lineNumber ?? 1;
    byId("review-change").textContent = changes.length
      ? `Change ${changeAt(changes, line) + 1} of ${changes.length}`
      : "No changes left";
    renderStats(changes);
  }
  for (const id of ["previous-change", "next-change", "reject-change"]) {
    byId<HTMLButtonElement>(id).disabled = reviewChanges?.length === 0;
  }
  byId<HTMLButtonElement>("undo-change").disabled = !reviewUndo.get(
    reviewKey(review),
  )?.length;
}

function goToChange(step: number) {
  if (!diffEditor || !reviewChanges?.length) return;
  const view = diffEditor.getModifiedEditor();
  const count = reviewChanges.length;
  const index = changeAt(reviewChanges, view.getPosition()?.lineNumber ?? 1);
  const { modifiedStartLineNumber } =
    reviewChanges[(index + step + count) % count];
  const lineNumber = Math.max(1, modifiedStartLineNumber);
  view.setPosition({ lineNumber, column: 1 });
  view.revealLineInCenter(lineNumber);
}

function sendReviewedContent(content: string) {
  if (!review?.txId || !reviewScope || !activeProjectId) return;
  reviewChanges = undefined;
  desktop.reviewDiff({
    sessionId: reviewScope.sessionId,
    txId: review.txId,
    workspaceId: activeProjectId,
    content,
  });
}

function rejectCurrentChange() {
  if (!diffEditor || !review || !reviewChanges?.length) return;
  const line = diffEditor.getModifiedEditor().getPosition()?.lineNumber ?? 1;
  const current = review.fileContent ?? "";
  const key = reviewKey(review);
  reviewUndo.set(key, [...(reviewUndo.get(key) ?? []), current]);
  sendReviewedContent(
    rejectChange(
      review.originalFileContent ?? "",
      current,
      reviewChanges[changeAt(reviewChanges, line)],
    ),
  );
}

function undoRejectedChange() {
  if (!review || !reviewChanges) return;
  const content = reviewUndo.get(reviewKey(review))?.pop();
  if (content !== undefined) sendReviewedContent(content);
}

function renderReviewTitle(state: ApplyState, path: string) {
  byId("review-file").title = path;
  const pending = sessionReviews(reviewQueue, reviewScope);
  const pendingFiles = new Set(pending.map((item) => item.filepath)).size;
  const pendingLabel =
    pending.length > 1
      ? ` (${pending.length} edits, ${pendingFiles} ${pendingFiles === 1 ? "file" : "files"})`
      : "";
  byId("review-file").textContent =
    path + (state.kind === "create" ? " (new file)" : "") + pendingLabel;
}

function renderReview(selected?: ApplyState) {
  const previous = review;
  const focused =
    editorGroupHost.contains(document.activeElement) ||
    diffHost.contains(document.activeElement) ||
    reviewBar.contains(document.activeElement);
  if (
    previous &&
    (previous.txId !== selected?.txId ||
      previous.sessionId !== selected?.sessionId)
  ) {
    saveReviewViewState();
  }
  if (selected) saveGroupViewState(editorGroupsState.activeGroupId);
  review = selected;

  if (!review) {
    activeReviewModelKey = undefined;
    diffHost.hidden = true;
    reviewBar.hidden = true;
    editorGroupHost.hidden = false;
    syncAllGroupViews();
    if (focused) editor?.focus();
    renderTabs();
    return;
  }

  const state = review;
  const txId = reviewKey(state);
  const modelKey = reviewModelKey(txId);
  activeReviewModelKey = modelKey;
  const path = toRelative(state.filepath ?? "");
  renderReviewTitle(state, path);
  editorGroupHost.hidden = true;
  diffHost.hidden = false;

  if (!diffEditor) {
    diffEditor = monaco.editor.createDiffEditor(diffHost, {
      ...editorOptions,
      readOnly: true,
      ignoreTrimWhitespace: false,
      renderSideBySide: diffHost.clientWidth > 900,
    });
    diffEditor.onDidUpdateDiff(() => {
      if (!review || !diffEditor) return;
      reviewChanges = diffEditor.getLineChanges() ?? undefined;
      renderChanges();
    });
    diffEditor.getModifiedEditor().onDidChangeCursorPosition(renderChanges);
  }

  let models = reviewModels.get(modelKey);
  if (!models) {
    const language = languageFor(path);
    models = {
      original: monaco.editor.createModel(
        state.originalFileContent ?? "",
        language,
      ),
      modified: monaco.editor.createModel(state.fileContent ?? "", language),
    };
    reviewModels.set(modelKey, models);
  } else {
    const viewState = diffEditor.saveViewState();
    const position = diffEditor.getModifiedEditor().getPosition();
    if (models.original.getValue() !== (state.originalFileContent ?? "")) {
      models.original.setValue(state.originalFileContent ?? "");
    }
    if (models.modified.getValue() !== (state.fileContent ?? "")) {
      models.modified.setValue(state.fileContent ?? "");
    }
    diffEditor.restoreViewState(viewState);
    if (position) diffEditor.getModifiedEditor().setPosition(position);
  }

  const current = diffEditor.getModel();
  if (
    !current ||
    current.original !== models.original ||
    current.modified !== models.modified
  ) {
    diffEditor.setModel({
      original: models.original,
      modified: models.modified,
    });
    diffEditor.restoreViewState(models.viewState ?? null);
  }
  byId("review-stats").replaceChildren();
  byId("review-change").textContent = "";
  reviewChanges = diffEditor.getLineChanges() ?? undefined;
  renderChanges();
  if (focused) diffEditor.focus();
  reviewBar.hidden = false;
  diffEditor.layout();
  renderTabs();
}

function openReviewTab(state: ApplyState) {
  const txId = reviewKey(state);
  reviewTabState = openReviewTabState(reviewTabState, txId);
  rememberReviewTabs();
  renderReview(state);
}

function hideReview() {
  if (!review) return;
  reviewTabState = hideReviewTabState(reviewTabState);
  rememberReviewTabs();
  renderReview();
}

function closeReviewTab(txId: string) {
  const wasActive = review?.txId === txId;
  reviewTabState = closeReviewTabState(reviewTabState, txId);
  rememberReviewTabs();
  disposeReviewModels(txId);
  if (wasActive) renderReview();
  else renderTabs();
}

function closeAllReviewTabs() {
  const closed = [...reviewTabState.txIds];
  reviewTabState = closeAllReviewTabState();
  rememberReviewTabs();
  closed.forEach(disposeReviewModels);
  if (review) renderReview();
  else renderTabs();
}

function syncReviews(scope?: ReviewState) {
  if (reviewScope?.sessionId !== scope?.sessionId) {
    saveReviewViewState();
    rememberReviewTabs();
    reviewScope = scope;
    reviewTabState = restoreReviewTabs(activeProjectId, scope);
    renderReview();
    return;
  }
  const next = visibleReview(reviewQueue, reviewScope, scope, review);
  reviewScope = scope;
  if (review) renderReview(next);
  else renderTabs();
}

function showReview(state: ApplyState) {
  // Replay (restore/activate) re-emits pending states; dedupe by tx.
  const key = reviewKey(state);
  const existing = reviewQueue.findIndex((s) => reviewKey(s) === key);
  if (existing >= 0) reviewQueue[existing] = state;
  else reviewQueue.push(state);

  if (pendingOpenTxId === key) {
    pendingOpenTxId = undefined;
    openReviewTab(state);
    return;
  }
  // Restore only an explicit selection; new proposals never steal focus.
  if (review?.txId === key || reviewTabState.activeTxId === key) {
    renderReview(state);
  } else {
    renderTabs();
  }
}

function closeReview(state: ApplyState) {
  const txId = reviewKey(state);
  disposeReviewModels(txId);
  reviewUndo.delete(txId);
  reviewTabState = closeReviewTabState(reviewTabState, txId);
  for (const [key, state] of reviewTabsByScope) {
    reviewTabsByScope.set(key, closeReviewTabState(state, txId));
  }
  rememberReviewTabs();
  const remaining = removeReview(reviewQueue, state, review);
  const path = toRelative(state.filepath ?? "");
  const open = tabs.find((tab) => tab.path === path);
  if (open) reconcileReview(open, state);
  if (review) renderReview(remaining?.visible);
  else renderTabs();
}

const chevronIcon =
  '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="M6 4l4 4-4 4" /></svg>';

const openDirs = new Set<string>();
let selectedExplorerDirectory = ".";

function watchOpenDirs() {
  desktop.watchDirs([
    ".",
    ...[...openDirs].filter((dir) =>
      dir
        .split("/")
        .slice(0, -1)
        .every((_, index, parts) =>
          openDirs.has(parts.slice(0, index + 1).join("/")),
        ),
    ),
  ]);
}

function openTabForPath(path: string) {
  return tabs.find((tab) => tab.path === path);
}

async function closeTabEverywhere(tab: Tab) {
  for (const groupId of groupsContainingTab(editorGroupsState, tab.path)) {
    await closeTab(tab, groupId);
  }
}

async function renameExplorerFile(path: string) {
  const name = await askGentleInput(
    "Rename file",
    path.split("/").pop() ?? path,
  );
  if (name === null) return;
  const nextName = name.trim();
  if (!isSingleFileName(nextName)) {
    noticeGentle("Enter a valid file name without path separators.");
    return;
  }
  const nextPath = explorerChildPath(explorerParentDirectory(path), nextName);
  if (nextPath === path) return;

  const tab = openTabForPath(path);
  if (tab && tab.model.getAlternativeVersionId() !== tab.savedVersion) {
    noticeGentle("Save or close the modified tab before renaming this file.");
    return;
  }

  try {
    await desktop.renameFile(path, nextPath);
    if (tab) await closeTabEverywhere(tab);
    await openFile(nextPath);
    await renderDir(".", tree, 0);
    void refreshGit();
    watchOpenDirs();
  } catch (error) {
    noticeGentle(
      error instanceof Error ? error.message : "Could not rename file.",
    );
  }
}

async function deleteExplorerFile(path: string) {
  const tab = openTabForPath(path);
  if (tab && tab.model.getAlternativeVersionId() !== tab.savedVersion) {
    noticeGentle("Save or close the modified tab before deleting this file.");
    return;
  }
  const choice = await askGentle(
    "Delete file?",
    `Delete ${path}? This cannot be undone.`,
    [
      { id: "cancel", label: "Cancel" },
      { id: "delete", label: "Delete", primary: true },
    ],
  );
  if (choice !== "delete") return;

  try {
    await desktop.deleteFile(path);
    if (tab) await closeTabEverywhere(tab);
    await renderDir(".", tree, 0);
    watchOpenDirs();
  } catch (error) {
    noticeGentle(
      error instanceof Error ? error.message : "Could not delete file.",
    );
  }
}

async function createExplorerFile(directory: string) {
  const name = await askGentleInput("New file name", "");
  if (name === null) return;
  const filename = name.trim();
  if (!isSingleFileName(filename)) {
    noticeGentle("Enter a valid file name without path separators.");
    return;
  }

  const target = explorerChildPath(directory, filename);
  try {
    for (const ancestor of explorerAncestorDirectories(directory)) {
      openDirs.add(ancestor);
    }
    await desktop.createFile(target, "");
    watchOpenDirs();
    await renderDir(".", tree, 0);
    await openFile(target);
  } catch (error) {
    noticeGentle(
      error instanceof Error ? error.message : "Could not create file.",
    );
  }
}

function openExplorerContextActions(path: string, isDirectory: boolean) {
  selectedExplorerDirectory = explorerDirectoryForEntry(path, isDirectory);
  const choices = isDirectory
    ? [
        { id: "create", label: "New File" },
        { id: "cancel", label: "Cancel" },
      ]
    : [
        { id: "create", label: "New File in Folder" },
        { id: "rename", label: "Rename" },
        { id: "delete", label: "Delete", primary: true },
        { id: "cancel", label: "Cancel" },
      ];
  void askGentle(
    isDirectory ? "Folder actions" : "File actions",
    path,
    choices,
  ).then((action) => {
    if (action === "create") {
      void createExplorerFile(selectedExplorerDirectory);
    } else if (action === "rename" && !isDirectory) {
      void renameExplorerFile(path);
    } else if (action === "delete" && !isDirectory) {
      void deleteExplorerFile(path);
    }
  });
}

function wireExplorerOperations() {
  byId<HTMLButtonElement>("explorer-new-file").onclick = () =>
    void createExplorerFile(selectedExplorerDirectory);
}

async function renderDir(dir: string, container: HTMLElement, depth: number) {
  const projectId = activeProjectId;
  const entries = await desktop.list(dir);
  if (projectId !== activeProjectId) return;
  const focusedPath =
    document.activeElement instanceof HTMLElement &&
    container.contains(document.activeElement)
      ? document.activeElement.dataset.path
      : undefined;
  container.dataset.dir = dir;
  container.dataset.depth = String(depth);
  container.replaceChildren(
    ...entries.map((entry) => {
      const path = dir && dir !== "." ? `${dir}/${entry.name}` : entry.name;
      const wrapper = document.createElement("div");
      const node = document.createElement("div");
      node.className = "node";
      node.style.paddingLeft = `${14 + depth * 14}px`;
      node.dataset.path = path;
      node.setAttribute("role", "treeitem");
      node.tabIndex = 0;
      if (entry.isDir) {
        node.setAttribute("aria-expanded", "false");
      }
      const twisty = document.createElement("span");
      twisty.className = "twisty";
      twisty.innerHTML = entry.isDir ? chevronIcon : "";
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = entry.name;
      const icon = element("span", "icon");
      icon.innerHTML = entry.isDir
        ? folderIcon(entry.name, false)
        : fileIcon(entry.name);
      node.append(twisty, icon, label);
      node.title = entry.name;
      node.onfocus = () => {
        selectedExplorerDirectory = explorerDirectoryForEntry(
          path,
          entry.isDir,
        );
      };
      node.oncontextmenu = (event) => {
        event.preventDefault();
        openExplorerContextActions(path, entry.isDir);
      };
      wrapper.append(node);
      if (entry.isDir) {
        const children = document.createElement("div");
        children.hidden = true;
        wrapper.append(children);
        const show = async (opening: boolean) => {
          icon.innerHTML = folderIcon(entry.name, opening);
          node.classList.toggle("open", opening);
          node.setAttribute("aria-expanded", String(opening));
          children.hidden = !opening;
          if (opening) {
            await renderDir(path, children, depth + 1);
          }
        };
        if (openDirs.has(path)) void show(true);
        node.onclick = async () => {
          const opening = Boolean(children.hidden);
          if (opening) openDirs.add(path);
          else openDirs.delete(path);
          watchOpenDirs();
          await show(opening);
        };
      } else {
        node.onclick = () => void openFile(path);
      }
      node.onkeydown = (event) => {
        if (
          event.key === "ContextMenu" ||
          (event.shiftKey && event.key === "F10")
        ) {
          event.preventDefault();
          openExplorerContextActions(path, entry.isDir);
          return;
        }
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          node.click();
        }
        const expanded = node.getAttribute("aria-expanded");
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const nodes = [...tree.querySelectorAll<HTMLElement>(".node")].filter(
            (item) => item.checkVisibility(),
          );
          const step = event.key === "ArrowDown" ? 1 : -1;
          nodes[nodes.indexOf(node) + step]?.focus();
        } else if (event.key === "ArrowRight" && expanded === "false") {
          event.preventDefault();
          node.click();
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          if (expanded === "true") node.click();
          else
            (container.previousElementSibling as HTMLElement | null)?.focus();
        }
      };
      return wrapper;
    }),
  );
  if (focusedPath !== undefined) {
    container
      .querySelector<HTMLElement>(
        `.node[data-path="${CSS.escape(focusedPath)}"]`,
      )
      ?.focus();
  }
  // Re-apply the open-file highlight: refresh/project switch rebuild nodes.
  renderTabs();
}

const providerLabels: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  groq: "Groq",
  "openai-compatible": "OpenAI-compatible",
  ollama: "Ollama",
};

// Marked examples only: placeholder text, never defaults or logic.
const modelPlaceholders: Record<string, string> = {
  openai: "Example: model-id-from-provider-docs",
  anthropic: "Example: model-id-from-provider-docs",
  gemini: "Example: model-id-from-provider-docs",
  openrouter: "Example: provider/model-id",
  mistral: "Example: model-id-from-provider-docs",
  deepseek: "Example: model-id-from-provider-docs",
  groq: "Example: model-id-from-provider-docs",
  "openai-compatible": "Example: my-model",
  ollama: "Leave empty to use every model on the server",
};

const tree = byId("tree");
const overlays = ["settings", "palette"].map((id) => byId(id));

let modelState: ModelState | undefined;

const selectSignatures = new WeakMap<HTMLSelectElement, string>();
function setSelectOptions(
  select: HTMLSelectElement,
  options: HTMLOptionElement[],
) {
  const signature = options
    .map(
      (o) =>
        `${o.value}\u0000${o.textContent}\u0000${o.selected}\u0000${o.disabled}`,
    )
    .join("\u0001");
  if (selectSignatures.get(select) === signature) return;
  // Never rebuild the focused select: that closes its open dropdown.
  if (document.activeElement === select) return;
  selectSignatures.set(select, signature);
  select.replaceChildren(...options);
}

function renderSettingsState() {
  // Settings can open before a workspace is ready, or from Home after
  // leaving a workspace. Only an active workspace can receive changes.
  const ready = Boolean(activeProjectId && modelState);
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    ".task-models select, #config-profile",
  )) {
    select.disabled = !ready;
    select.title = ready ? "" : "Open a folder to choose models";
  }
  byId<HTMLButtonElement>("auto-compact").disabled = !ready;
  if (!activeProjectId || !modelState) {
    byId<HTMLInputElement>("compact-threshold").disabled = true;
    return;
  }
  const profile = byId<HTMLSelectElement>("config-profile");
  setSelectOptions(profile, [
    ...modelState.profiles.map((p) =>
      Object.assign(element("option", "", p.title), {
        value: p.id,
        selected: p.id === modelState!.selectedProfileId,
      }),
    ),
    Object.assign(element("option", "", "+ New config..."), {
      value: "__new__",
    }),
  ]);
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    ".task-models select",
  )) {
    const role = modelState.roles[select.dataset.role!];
    const canOff = ["autocomplete", "embed", "imageDescription"].includes(
      select.dataset.role!,
    );
    const qualify = (m: ChatModel) => {
      // SSH models: clean name only, yellow grouping/icon elsewhere.
      if (m.origin === "ssh")
        return `${m.title.replace(/ \(SSH: .+\)$/, "")} · ${m.originName ?? "SSH"}`;
      const { kind } = modelLocation(
        m.provider,
        m.apiBase,
        "",
        [],
        m.origin,
        m.originName,
      );
      const where =
        m.provider === "transformers.js"
          ? "built in"
          : kind === "ssh"
            ? ""
            : kind === "local"
              ? "local"
              : (providerLabels[m.provider] ?? m.provider).toLowerCase();
      const clean = m.title.replace(/ \([^)]*\)$/, "");
      return where ? `${clean} · ${where}` : clean;
    };
    setSelectOptions(select, [
      ...(canOff || (!role?.selected && role?.models.length)
        ? [
            Object.assign(
              element("option", "", canOff ? "Off" : "Choose a model"),
              {
                value: "",
                selected: !role?.selected,
                disabled: !canOff,
              },
            ),
          ]
        : []),
      ...(role?.models.length
        ? role.models.map((m) =>
            Object.assign(element("option", "", qualify(m)), {
              value:
                select.dataset.role === "imageDescription"
                  ? m.title
                  : (m.key ?? m.title),
              selected:
                (select.dataset.role === "imageDescription"
                  ? m.title
                  : (m.key ?? m.title)) === role.selected,
            }),
          )
        : canOff
          ? []
          : [Object.assign(element("option", "", "Off"), { value: "" })]),
    ]);
    select.disabled = !role?.models.length && !canOff;
  }
  const { enabled, thresholdPercent } = modelState.autoCompact;
  byId("auto-compact").setAttribute("aria-checked", String(enabled));
  byId<HTMLInputElement>("compact-threshold").value = String(thresholdPercent);
  byId<HTMLInputElement>("compact-threshold").disabled = !enabled;
  byId("compact-threshold-value").textContent = `${thresholdPercent}%`;
}

async function renderOllamaRow() {
  const status = await desktop.ollamaStatus();
  const { kind } = modelLocation("ollama", undefined, status.url);
  const online = status.models !== null;
  const row = byId("ollama-row");
  const text = element("span", "provider-text");
  text.append(
    element(
      "span",
      "provider-name",
      kind === "local" ? "Ollama" : `Ollama on ${new URL(status.url).host}`,
    ),
    element(
      "span",
      "muted server-subline",
      online
        ? `${status.url} · ${status.models!.length} model${status.models!.length === 1 ? "" : "s"}`
        : status.url,
    ),
  );
  const state = element("span", `server-status ${online ? "" : "off"}`);
  state.append(
    element("span", "dot"),
    element("span", "", online ? "Connected" : "Offline"),
  );
  const test = element("button", "button secondary small", "Test");
  test.onclick = () => void renderOllamaRow();
  const edit = element("button", "button secondary small", "Edit");
  edit.onclick = () => {
    const box = byId("ollama-edit");
    box.hidden = !box.hidden;
  };
  row.replaceChildren(
    element(
      "span",
      `server-badge ${kind}`,
      kind === "local" ? "Local" : "Remote",
    ),
    text,
    state,
    test,
    edit,
  );
}

function applySettingsSearch(query: string) {
  const q = query.trim().toLowerCase();
  const section = document.querySelector<HTMLElement>(
    '#settings-nav [aria-current="true"]',
  )?.dataset.section;
  const blocks = document.querySelectorAll<HTMLElement>(
    "#settings-form .setting-block",
  );
  for (const block of blocks) {
    if (section) block.hidden = !q && block.dataset.section !== section;
  }
  byId("settings-search-status").textContent = filterSettings(blocks, q);
  byId("settings-main").scrollTop = 0;
}

function leaveConfigTab() {
  if (!settingsMain.dataset.tab) return;
  desktop.setChatVisible(false);
  delete settingsMain.dataset.tab;
  desktop.sendToChat("navigateTo", { path: "/" });
}

function showSettingsSection(button: HTMLButtonElement, fromChat = false) {
  const { section, configTab } = button.dataset;
  for (const other of settingsButtons) {
    other.removeAttribute("aria-current");
    other.tabIndex = other === button ? 0 : -1;
  }
  button.setAttribute("aria-current", "true");
  button.scrollIntoView({ block: "nearest" });
  const search = byId<HTMLInputElement>("settings-search");
  if (search.value) {
    search.value = "";
    applySettingsSearch("");
  }
  search.disabled = !!configTab;
  settingsMain.scrollTop = 0;
  if (configTab) {
    settingsMain.dataset.tab = configTab;
    syncChatBounds();
    if (!fromChat) {
      desktop.sendToChat("navigateTo", { path: `/config?tab=${configTab}` });
    }
    return;
  }
  leaveConfigTab();
  for (const block of document.querySelectorAll<HTMLElement>(
    "#settings-form .setting-block",
  )) {
    block.hidden = block.dataset.section !== section;
  }
}

function connectSettings(projectId: string) {
  const channel = new BroadcastChannel(`settings:${projectId}`);
  channel.onmessage = ({ data }) => {
    if (data === "back") {
      if (settingsMain.dataset.tab) {
        delete settingsMain.dataset.tab;
        closeOverlays();
      }
      return;
    }
    if (data === "navigation" && settingsMain.dataset.tab) {
      desktop.sendToChat("desktop/focusSettings", "navigation");
      byId("settings-nav")
        .querySelector<HTMLElement>("[aria-current]")
        ?.focus();
      return;
    }
    const button =
      settingsButtons.find(
        (item) =>
          item.dataset.configTab && item.dataset.configTab === data?.tab,
      ) ??
      (data?.tab === "models"
        ? settingsButtons.find((item) => item.dataset.section === "models")
        : undefined);
    if (!button) return;
    if (!data.fromWorkbench) {
      if (settings.hidden) void openSettings(button, true);
      else showSettingsSection(button, true);
      if (!button.dataset.configTab) channel.postMessage("dismiss");
    }
    if (settingsMain.dataset.tab === data.tab) {
      desktop.setChatVisible(true);
      if (!data.fromWorkbench)
        desktop.sendToChat("desktop/focusSettings", "content");
    }
  };
  return channel;
}

// MCP info cards live here, centered at center bottom, outside
// the chat section. Chat forwards them over BroadcastChannel, the
// same mechanism as settings. Cards and behavior are unchanged.
const mcpNoticeStore = new McpNoticeStore();
const mcpNoticeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function renderMcpNotices() {
  const container = byId("mcp-notices");
  container.replaceChildren(
    ...mcpNoticeStore.visible().map((notice) => {
      const card = element("div", "mcp-notice");
      card.dataset.level = notice.level;
      card.setAttribute("role", "status");
      const dismiss = () => {
        mcpNoticeStore.remove(notice.dedupeKey);
        renderMcpNotices();
      };
      const head = element("div", "mcp-notice-head");
      const icon = element(
        "span",
        "mcp-notice-icon",
        notice.level === "success"
          ? "\u2713"
          : notice.level === "error"
            ? "\u00d7"
            : "i",
      );
      icon.setAttribute("aria-hidden", "true");
      const body = element("div");
      if (notice.title) {
        body.append(element("div", "mcp-notice-title", notice.title));
      }
      if (notice.progress !== null) {
        body.append(
          element(
            "div",
            "mcp-notice-message",
            notice.message.replace(" tools available.", " tools"),
          ),
        );
      }
      const close = element("button", "mcp-notice-close", "\u00d7");
      close.setAttribute("aria-label", "Dismiss");
      close.onclick = dismiss;
      head.append(icon, body, close);
      card.append(head);
      if (notice.progress !== undefined) {
        const bar = element("div", "mcp-notice-progress");
        const fill = element("div");
        if (notice.progress === null) fill.className = "connecting";
        else fill.style.width = `${Math.round(notice.progress * 100)}%`;
        bar.append(fill);
        card.append(bar);
      }
      const actions = element("div", "mcp-notice-actions");
      if (notice.details) {
        const details = element("code", "mcp-notice-details", notice.details);
        details.hidden = true;
        const toggle = element("button", "", "Details");
        toggle.onclick = () => {
          details.hidden = !details.hidden;
          toggle.textContent = details.hidden ? "Details" : "Hide details";
        };
        card.append(details);
        actions.append(toggle);
      }
      if (notice.level === "error") {
        const copy = element("button", "", "Copy details");
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(
              [notice.title, notice.message, notice.details]
                .filter(Boolean)
                .join("\n\n"),
            );
          } catch {
            copy.textContent = "Copy failed";
          }
        };
        const logs = element("button", "", "View logs");
        logs.onclick = showLogs;
        actions.append(copy, logs);
      }
      for (const action of notice.actions ?? []) {
        if (action.href) {
          // Approval link: opens in the system browser via the
          // window-open handler. Card stays until auth resolves.
          const link = element(
            "a",
            action.style === "primary" ? "primary" : "",
            action.label,
          );
          link.href = action.href;
          link.target = "_blank";
          link.rel = "noreferrer";
          actions.append(link);
          continue;
        }
        const button = element(
          "button",
          action.style === "primary" ? "primary" : "",
          action.label,
        );
        button.onclick = () => {
          if (action.id.startsWith("mcp-retry:")) {
            mcpNoticeChannel?.postMessage({
              retry: action.id.slice("mcp-retry:".length),
            });
          }
          dismiss();
        };
        actions.append(button);
      }
      if (actions.childElementCount) card.append(actions);
      return card;
    }),
  );
}

// SSH approval requests surface in the same compact cards, outside
// the chat write section, never only in terminal logs or Settings.
async function syncSshApprovalNotices() {
  const info = await desktop.settings();
  for (const provider of info.providers) {
    if (!provider.ssh) continue;
    const notice = sshApprovalNotice(
      provider.id,
      provider.title,
      provider.sshStatus,
    );
    if (notice) mcpNoticeStore.upsert(notice);
    else mcpNoticeStore.remove(`ssh-approval:${provider.id}`);
  }
  renderMcpNotices();
}

function connectMcpNotices(projectId: string) {
  const channel = new BroadcastChannel(`mcp-notices:${projectId}`);
  channel.onmessage = ({ data }) => {
    if (typeof data?.dismiss === "string") {
      mcpNoticeStore.remove(data.dismiss);
      renderMcpNotices();
      return;
    }
    const notice = data?.notice as McpNotice | undefined;
    if (!notice?.dedupeKey || !notice.message) return;
    mcpNoticeStore.upsert(notice);
    renderMcpNotices();
    clearTimeout(mcpNoticeTimers.get(notice.dedupeKey));
    const auto = mcpNoticeAutoDismissMs(notice);
    if (auto > 0) {
      mcpNoticeTimers.set(
        notice.dedupeKey,
        setTimeout(() => {
          mcpNoticeStore.remove(notice.dedupeKey);
          renderMcpNotices();
        }, auto),
      );
    }
  };
  return channel;
}

function wireSettingsPage() {
  byId<HTMLSelectElement>("config-profile").onchange = (event) => {
    const value = (event.target as HTMLSelectElement).value;
    if (value === "__new__") {
      desktop.sendToChat("desktop/newConfig", undefined);
      renderSettingsState();
      return;
    }
    desktop.sendToChat("desktop/selectProfile", { id: value });
  };
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    ".task-models select",
  )) {
    select.onchange = () => {
      if (select.dataset.role === "imageDescription") {
        desktop.sendToChat("desktop/updateSharedConfig", {
          imageDescriptionModel: select.value,
        });
        return;
      }
      const roles =
        select.dataset.role === "edit"
          ? ["edit", "apply"]
          : [select.dataset.role!];
      for (const role of roles) {
        desktop.sendToChat("desktop/selectModel", {
          role,
          title: select.value,
        });
      }
    };
  }
  byId("auto-compact").onclick = () => {
    const enabled =
      byId("auto-compact").getAttribute("aria-checked") !== "true";
    byId("auto-compact").setAttribute("aria-checked", String(enabled));
    byId<HTMLInputElement>("compact-threshold").disabled = !enabled;
    desktop.sendToChat("desktop/updateSharedConfig", {
      autoCompactEnabled: enabled,
    });
  };
  const threshold = byId<HTMLInputElement>("compact-threshold");
  threshold.oninput = () => {
    byId("compact-threshold-value").textContent = `${threshold.value}%`;
  };
  threshold.onchange = () =>
    desktop.sendToChat("desktop/updateSharedConfig", {
      autoCompactThresholdPercent: Number(threshold.value),
    });
  byId("server-add").onclick = byId("server-ssh").onclick = (event) => {
    const add = byId<HTMLDetailsElement>("provider-add");
    resetProviderForm();
    add.open = true;
    if (event.currentTarget === byId("server-ssh")) {
      add.querySelector<HTMLButtonElement>('[data-connection="ssh"]')!.click();
      byId("ssh-host").focus();
    }
    add.scrollIntoView({ block: "nearest" });
  };
  for (const button of settingsButtons) {
    button.onclick = () => showSettingsSection(button);
  }
  byId("settings-nav").onkeydown = (event) => {
    const buttons = settingsButtons.filter((button) => !button.disabled);
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (event.key === "Tab" && !event.shiftKey && settingsMain.dataset.tab) {
      event.preventDefault();
      desktop.sendToChat("desktop/focusSettings", "content");
      settingsChannel?.postMessage("content");
      return;
    }
    const next = {
      ArrowDown: (index + 1) % buttons.length,
      ArrowUp: (index + buttons.length - 1) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    buttons[next].focus();
    buttons[next].click();
  };
  byId<HTMLInputElement>("settings-search").oninput = (event) =>
    applySettingsSearch((event.target as HTMLInputElement).value);
  byId("settings-show-logs").onclick = showLogs;
  byId("settings-copy-logs").onclick = () => void desktop.copyLogs();
  byId("settings-save-logs").onclick = () => void desktop.saveLogs();
}

const modelIcons = {
  local:
    '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  ssh: '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M7 9l2 2-2 2M11 13h4M8 20h8M12 16v4"/></svg>',
  remote:
    '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  cloud:
    '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M7 18h10a4 4 0 0 0 .5-8A6 6 0 0 0 6 9.5 4.3 4.3 0 0 0 7 18z"/></svg>',
};

function modelLocation(
  provider: string,
  apiBase: string | undefined,
  ollamaUrl: string,
  providers: ProviderInfo[] = [],
  origin?: string,
  originName?: string,
) {
  return sidebarModelLocation(
    provider,
    apiBase,
    ollamaUrl,
    providerLabels,
    providers,
    origin,
    originName,
  );
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = "",
) {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function setOverlay(
  overlay: HTMLElement | undefined,
  switchingProject = false,
) {
  const leavingSettings = !settings.hidden && overlay !== settings;
  if (switchingProject && settingsMain.dataset.tab) {
    settingsChannel?.postMessage("dismiss");
    delete settingsMain.dataset.tab;
  } else if (leavingSettings) {
    leaveConfigTab();
  }
  for (const el of overlays) {
    el.hidden = el !== overlay;
  }
  // Settings is a page below the topbar, not a modal over it: keep the
  // topbar (theme toggle, search, menus, project tabs) controllable while
  // Settings is open, and inert only the workspace regions it covers.
  for (const child of app.children) {
    if (child instanceof HTMLElement && child.id !== "topbar") {
      child.inert = overlay === settings;
    }
  }
  if (leavingSettings) syncChatBounds();
  desktop.setChatVisible(!overlay);
  if (leavingSettings && !overlay && !switchingProject) {
    if (settingsOpener) {
      desktop.sendToChat("desktop/focusSettings", "navigation");
      settingsOpener.focus({ preventScroll: true });
    } else {
      desktop.sendToChat("desktop/focusSettings", "content");
      desktop.sendToChat("focusContinueInputWithoutClear", undefined);
    }
  }
}

function closeOverlays() {
  resetWorkspaceSearch();
  setOverlay(undefined);
}

async function refreshOllama() {
  const status = await desktop.ollamaStatus();
  const online = status.models !== null;
  const host = new URL(status.url).host;
  const box = byId("welcome-models");
  if (!online) {
    box.replaceChildren(
      element("p", "muted", `No Ollama server answers at ${status.url}.`),
      Object.assign(
        element("button", "button secondary", "Set server address"),
        {
          onclick: () => void openSettings(),
        },
      ),
    );
    return;
  }
  const list = element("ul", "model-list");
  list.append(
    ...status.models!.map((name) => {
      const item = element("li");
      item.append(element("span", "dot ok"), element("span", "", name));
      return item;
    }),
  );
  box.replaceChildren(
    element(
      "p",
      "muted",
      `Connected to ${host}. Pick a model in the chat composer.`,
    ),
    list,
  );
}

async function renderRecent() {
  const recent = await desktop.recent();
  const list = byId("recent");
  if (!recent.length) {
    list.replaceChildren(
      element("li", "muted empty", "Folders you open appear here."),
    );
    return;
  }
  list.replaceChildren(
    ...recent.map((entry) => {
      const item = element("li", entry.exists ? "" : "missing");
      const open = element("button", "recent-open");
      const icon = element("span", "icon");
      icon.innerHTML = folderIcon(entry.name, false);
      const text = element("span", "recent-text");
      text.append(
        element("span", "recent-name", entry.name),
        element("span", "recent-path", entry.path),
      );
      open.append(icon, text);
      open.disabled = !entry.exists;
      open.onclick = () => void desktop.openRecent(entry.path);
      const forget = element("button", "icon-button small forget");
      forget.title = "Remove from list";
      forget.innerHTML =
        '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" /></svg>';
      forget.onclick = async () => {
        await desktop.forgetRecent(entry.path);
        await renderRecent();
      };
      item.append(open, forget);
      return item;
    }),
  );
}

async function closeFolder(project: { id: string; name: string }) {
  const dirty = (
    projectTabs.get(project.id)?.tabs ??
    (project.id === activeProjectId ? tabs : [])
  ).some((t) => t.model.getAlternativeVersionId() !== t.savedVersion);
  const running =
    project.id === activeProjectId && planPanelState?.running === true;
  if (running) {
    const choice = await askGentle(
      "Run in progress",
      `A run is active in ${project.name}. Keep it running in the background, or stop it and close the folder? Chat history is preserved either way.`,
      [
        { id: "background", label: "Keep running in background" },
        { id: "stop-close", label: "Stop and close", primary: true },
        { id: "cancel", label: "Cancel" },
      ],
    );
    if (choice !== "stop-close") {
      return;
    }
  } else if (dirty) {
    const choice = await askGentle(
      "Unsaved files",
      `${project.name} has unsaved files. Close it anyway? Chat history is preserved.`,
      [
        { id: "keep", label: "Keep open" },
        { id: "close", label: "Close anyway", primary: true },
      ],
    );
    if (choice !== "close") {
      return;
    }
  }
  void desktop.closeProject(project.id);
}

function renderProjectTabs(state: ProjectState) {
  const tabStrip = byId("project-tabs");
  tabStrip.hidden = state.projects.length < 1;
  tabStrip.replaceChildren(
    ...state.projects.map((project) => {
      const tab = element(
        "div",
        `project-tab${project.id === state.activeId ? " active" : ""}`,
      );
      tab.setAttribute("role", "tab");
      tab.title = project.path;
      const icon = element("span", "icon");
      icon.innerHTML = folderIcon(project.name, project.id === state.activeId);
      const close = element("button", "close");
      close.title = "Close folder";
      close.innerHTML =
        '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>';
      close.onclick = (event) => {
        event.stopPropagation();
        closeFolder(project);
      };
      tab.append(icon, element("span", "name", project.name), close);
      tab.onclick = () => void desktop.activate(project.id);
      tab.onauxclick = (event) => {
        if (event.button === 1) {
          event.preventDefault();
          closeFolder(project);
        }
      };
      return tab;
    }),
  );
  byId("home").classList.toggle("active", !state.activeId);
}

function syncModeSegmented(mode: string | undefined) {
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "#mode-segmented button",
  )) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.mode === (mode ?? "agent")),
    );
  }
}

async function switchProject(state: ProjectState) {
  syncModeSegmented(state.mode);
  if (state.activeId !== activeProjectId) {
    if (navigationTimer) clearTimeout(navigationTimer);
    recordCurrentNavigation();
    saveReviewViewState();
    for (const group of listEditorGroups(editorGroupsState)) {
      saveGroupViewState(group.id);
    }
    if (!settings.hidden) setOverlay(undefined, true);
    if (activeProjectId) {
      rememberReviewTabs();
      projectTabs.set(activeProjectId, {
        tabs,
        activeTab,
        groups: editorGroupsState,
      });
    }
    for (const view of editorGroupViews.values()) {
      view.editor?.setModel(null);
      view.currentPath = undefined;
    }
  }
  const live = new Set(state.projects.map((p) => p.id));
  for (const [id, saved] of projectTabs) {
    if (!live.has(id)) {
      saved.tabs.forEach((tab) => tab.model.dispose());
      editorGroupViewStates.deleteProject(id);
      const prefix = id + "::";
      for (const key of [...reviewModels.keys()]) {
        if (key.startsWith(prefix)) disposeReviewModelKey(key);
      }
      for (const [key] of reviewTabsByScope) {
        if (key.startsWith(prefix)) reviewTabsByScope.delete(key);
      }
      projectTabs.delete(id);
      navigationHistories.delete(id);
    }
  }
  if (state.activeId === activeProjectId) {
    syncReviews(state.reviewState);
    syncPlanPanel(state.planState);
    return;
  }
  activeProjectId = state.activeId;
  openDirs.clear();
  settingsChannel?.close();
  settingsChannel = activeProjectId
    ? connectSettings(activeProjectId)
    : undefined;
  mcpNoticeChannel?.close();
  mcpNoticeStore.clear();
  renderMcpNotices();
  mcpNoticeChannel = activeProjectId
    ? connectMcpNotices(activeProjectId)
    : undefined;
  reviewQueue = [];
  reviewScope = state.reviewState;
  reviewTabState = restoreReviewTabs(activeProjectId, reviewScope);
  syncPlanPanel(state.planState);
  const restored = activeProjectId
    ? projectTabs.get(activeProjectId)
    : undefined;
  tabs = restored?.tabs ?? [];
  editorGroupsState = restored?.groups ?? createEditorGroupsState();
  activeTab = groupTab(
    getEditorGroup(editorGroupsState, editorGroupsState.activeGroupId)
      ?.activePath,
  );
  app.classList.toggle("home", !activeProjectId);
  syncEditorGroupLayout();
  syncAllGroupViews();
  renderReview();
  if (!activeProjectId) {
    if (openPanel === "terminal") showPanel(null);
    workspacePath = "";
    document.title = "Continue";
    tree.replaceChildren();
    desktop.watchDirs([]);
    await Promise.all([renderRecent(), refreshOllama()]);
    return;
  }
  const info = await desktop.info();
  if (state.activeId !== activeProjectId) return;
  workspacePath = info.path;
  document.title = info.name + " - Continue";
  byId("workspace-name").textContent = info.name;
  const branch = byId("branch");
  branch.hidden = !info.branch;
  branch.textContent = info.branch;
  await renderDir(".", tree, 0);
  watchOpenDirs();
  syncChatBounds();
}

// Provider being edited in the connect form (3A), or null when adding.
// The form is write-only for keys: blank keeps, a value rotates,
// "Remove stored key" deletes. UI payloads carry hasKey only.
let editingProvider: ProviderInfo | null = null;

// Per-model context/output override rows, one per listed model.
// Blank means engine defaults. Values round-trip through
// modelOverrides helpers and are bounded again in main on save.
// Values typed in the current form session, preserved only across
// model-input changes. Cleared on every form reset so limits never
// leak from one provider into another with the same model name.
let preservedOverrideRows: Record<string, OverrideRowValues> = {};

function clearModelOverrideRows() {
  preservedOverrideRows = {};
  byId("provider-model-overrides").replaceChildren();
}

function renderModelOverrideRows(overrides?: ProviderInfo["modelOverrides"]) {
  const container = byId("provider-model-overrides");
  const listed = byId<HTMLInputElement>("provider-models")
    .value.split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  if (overrides) {
    // Editing a provider: its stored limits are the whole state.
    preservedOverrideRows = {};
  } else {
    container
      .querySelectorAll<HTMLElement>("[data-override-model]")
      .forEach((row) => {
        preservedOverrideRows[row.dataset.overrideModel!] = {
          contextLength: row.querySelector<HTMLInputElement>(
            "[data-override-context]",
          )!.value,
          maxTokens: row.querySelector<HTMLInputElement>("[data-override-max]")!
            .value,
        };
      });
  }
  const models = modelsForOverrideRows(listed, overrides);
  const values = mergeOverrideRowValues(
    models,
    overrides,
    preservedOverrideRows,
  );
  container.replaceChildren(
    ...models.map((model) => {
      const row = element("div", "provider-model-override");
      row.dataset.overrideModel = model;
      const label = element(
        "span",
        "muted",
        model === "AUTODETECT"
          ? "Discovered models (AUTODETECT) limits (optional)"
          : `${model} limits (optional)`,
      );
      const context = document.createElement("input");
      context.type = "number";
      context.min = "256";
      context.max = String(Number.MAX_SAFE_INTEGER);
      context.placeholder = "Context, e.g. 131072";
      context.dataset.overrideContext = "";
      context.value = values[model].contextLength;
      context.setAttribute("aria-label", `${model} context length`);
      const max = document.createElement("input");
      max.type = "number";
      max.min = "256";
      max.max = "262144";
      max.placeholder = "Max output, e.g. 32768";
      max.dataset.overrideMax = "";
      max.value = values[model].maxTokens;
      max.setAttribute("aria-label", `${model} max output tokens`);
      row.append(label, context, max);
      return row;
    }),
  );
}

function readModelOverrides() {
  const rows: Record<string, OverrideRowValues> = {};
  byId("provider-model-overrides")
    .querySelectorAll<HTMLElement>("[data-override-model]")
    .forEach((row) => {
      rows[row.dataset.overrideModel!] = {
        contextLength: row.querySelector<HTMLInputElement>(
          "[data-override-context]",
        )!.value,
        maxTokens: row.querySelector<HTMLInputElement>("[data-override-max]")!
          .value,
      };
    });
  return collectModelOverrides(rows);
}

function resetProviderForm() {
  editingProvider = null;
  byId<HTMLFormElement>("provider-form").reset();
  clearModelOverrideRows();
  renderModelOverrideRows();
  byId("provider-error").textContent = "";
  byId("provider-add-summary").textContent = "Connect a provider";
  byId("provider-submit").textContent = "Connect";
  byId<HTMLInputElement>("provider-key").placeholder = "sk-...";
  byId<HTMLInputElement>("provider-key").disabled = false;
  byId("provider-clear-key-label").hidden = true;
  const kind = byId<HTMLSelectElement>("provider-kind");
  kind.value = "ollama";
  kind.dispatchEvent(new Event("change"));
}

function startEditProvider(provider: ProviderInfo) {
  resetProviderForm();
  editingProvider = provider;
  const kind = byId<HTMLSelectElement>("provider-kind");
  const ssh = provider.ssh;
  if (ssh) {
    byId<HTMLInputElement>("ssh-name").value = provider.title;
    byId<HTMLSelectElement>("ssh-mode").value =
      ssh.mode === "managed" && ssh.startOllama ? "start" : ssh.mode;
    byId<HTMLInputElement>("ssh-local").value = String(ssh.localPort ?? "");
    if (ssh.mode === "managed") {
      byId<HTMLInputElement>("ssh-host").value = ssh.user
        ? `${ssh.user}@${ssh.host}`
        : ssh.host;
      byId<HTMLInputElement>("ssh-port").value = String(ssh.sshPort ?? "");
      byId<HTMLInputElement>("ssh-remote").value = String(ssh.remotePort);
      byId<HTMLSelectElement>("ssh-port-mode").value = ssh.localPort
        ? "manual"
        : "auto";
    }
  }
  kind.value = ssh
    ? "ssh"
    : provider.apiBase && provider.provider === "openai"
      ? "openai-compatible"
      : provider.provider;
  kind.dispatchEvent(new Event("change"));
  byId<HTMLInputElement>("provider-models").value = ssh
    ? ""
    : provider.models.join(", ");
  renderModelOverrideRows(provider.modelOverrides);
  byId<HTMLInputElement>("provider-base").value = provider.apiBase ?? "";
  const key = byId<HTMLInputElement>("provider-key");
  key.value = "";
  key.placeholder = provider.hasKey
    ? "Leave blank to keep current key"
    : "sk-...";
  byId<HTMLInputElement>("provider-clear-key").checked = false;
  byId("provider-clear-key-label").hidden = !provider.hasKey;
  byId("provider-add-summary").textContent = `Edit ${provider.title}`;
  byId<HTMLDetailsElement>("provider-add").open = true;
  byId("provider-add").scrollIntoView({ block: "nearest" });
}

async function renderProviders() {
  const info = await desktop.settings();
  const list = byId("provider-list");
  list.replaceChildren(
    ...info.providers.map((provider) => {
      const { ssh, sshStatus } = provider;
      const row = element("div", ssh ? "provider ssh-server" : "provider");
      const text = element("div", "provider-text");
      text.append(
        element(
          "span",
          "provider-name",
          ssh
            ? provider.title
            : (providerLabels[
                provider.apiBase && provider.provider === "openai"
                  ? "openai-compatible"
                  : provider.provider
              ] ?? provider.title),
        ),
        element("span", "muted", provider.models.join(", ")),
      );
      const key = element("span", "", "");
      const edit = element("button", "button secondary small", "Edit");
      edit.onclick = () => startEditProvider(provider);
      const test = element("button", "button secondary small", "Test");
      const remove = element("button", "button secondary small", "Remove");
      remove.onclick = async () => {
        // Removing deletes the stored key from the keychain (main).
        await desktop.removeProvider(provider.id);
        if (editingProvider?.id === provider.id) {
          resetProviderForm();
          byId<HTMLDetailsElement>("provider-add").open = false;
        }
        await renderProviders();
      };
      let host = providerLabels[provider.provider] ?? provider.provider;
      try {
        if (provider.apiBase) {
          host = new URL(provider.apiBase).host;
        }
      } catch {
        host = provider.apiBase ?? host;
      }
      const subline = text.lastElementChild as HTMLElement;
      subline.className = "muted server-subline";
      subline.textContent =
        provider.provider === "ollama"
          ? `${provider.apiBase ?? host} · ${provider.models.join(", ") || "autodetect models"}`
          : `${host} · ${
              provider.hasKey
                ? info.canStoreKeys
                  ? "key in system keychain"
                  : "key this session only"
                : "no key"
            }`;
      const status = element("span", "server-status");
      const dot = element("span", "dot");
      // Cloud rows are not probed until Test is pressed: no fake green.
      dot.style.background = "var(--faint)";
      key.textContent =
        provider.provider === "ollama"
          ? "Checking…"
          : provider.hasKey
            ? "Not tested"
            : "No key";
      status.append(dot, key);
      test.onclick = async () => {
        test.disabled = true;
        key.textContent = "Testing…";
        try {
          const result = await desktop.testProvider(provider.id);
          dot.style.background = result.ok ? "var(--success)" : "var(--error)";
          key.textContent = result.detail;
        } catch (error) {
          dot.style.background = "var(--error)";
          key.textContent = String(error);
        } finally {
          test.disabled = false;
        }
      };
      const kind = ssh
        ? "ssh"
        : modelLocation(provider.provider, provider.apiBase, info.ollamaUrl)
            .kind;
      if (ssh) {
        const port = sshStatus?.port ?? ssh.localPort;
        subline.textContent =
          ssh.mode === "existing"
            ? `Existing tunnel · 127.0.0.1:${port}`
            : `${ssh.startOllama ? "Start Ollama" : "Tunnel only"} · ${port ? `127.0.0.1:${port}` : "Automatic"} → ${ssh.host}:${ssh.remotePort}`;
        key.textContent = sshStatusDetail(sshStatus);
        status.setAttribute("role", "status");
        dot.style.background =
          sshStatus?.state === "connected"
            ? "var(--success)"
            : sshStatus?.state === "connecting"
              ? "var(--warning)"
              : sshStatus
                ? "var(--error)"
                : "var(--faint)";
        test.disabled = !sshStatus?.port || sshStatus.state === "connecting";
      } else if (provider.provider === "ollama") {
        void desktop.ollamaStatus(provider.apiBase).then((result) => {
          status.classList.toggle("off", result.models === null);
          dot.style.background =
            result.models === null ? "var(--error)" : "var(--success)";
          key.textContent =
            result.models === null
              ? "Offline"
              : `Connected · ${result.models.length} model${result.models.length === 1 ? "" : "s"}`;
        });
      }
      subline.title = subline.textContent ?? "";
      row.append(
        element(
          "span",
          `server-badge ${kind}`,
          {
            local: "Local",
            ssh: "SSH",
            remote: "Remote",
            cloud: "Cloud",
          }[kind],
        ),
        text,
      );
      if (!ssh) row.append(status);
      if (ssh) {
        const running = sshToggleLabel(sshStatus) === "Disconnect";
        const toggle = element(
          "button",
          "button secondary small",
          sshToggleLabel(sshStatus),
        );
        toggle.onclick = async () => {
          toggle.disabled = true;
          await desktop.setSshConnected(provider.id, !running);
          await renderProviders();
        };
        row.append(toggle);
      }
      row.append(test, edit, remove);
      if (ssh) row.append(status);
      return row;
    }),
  );
  const note = byId("config-note");
  note.hidden = info.canStoreKeys;
  note.classList.remove("note-info");
  note.replaceChildren();
  if (!info.canStoreKeys) {
    note.append(
      element(
        "span",
        "",
        "No system keychain is available, so persistence is disabled: " +
          "keys are kept for this session only, or supplied via " +
          "environment variables. No plaintext fallback is written.",
      ),
    );
  }
  await renderPlaintextSecrets(info.canStoreKeys);
  // Providers persist in app settings, the source of truth.
  byId<HTMLDetailsElement>("provider-add").hidden = false;
  byId("ollama-row").hidden = info.providers.some(
    (provider) =>
      provider.provider === "ollama" &&
      !provider.ssh &&
      provider.apiBase?.toLowerCase() ===
        info.ollamaUrl.replace(/\/+$/, "").toLowerCase(),
  );
  const addServer = byId<HTMLButtonElement>("server-add");
  addServer.disabled = false;
  addServer.title = "";
  const addSsh = byId<HTMLButtonElement>("server-ssh");
  addSsh.disabled = false;
  addSsh.title = "SSH servers are stored in app settings";
  return info;
}

/**
 * Legacy plaintext secrets (.env), listed per
 * item with hasKey only. Migration is explicit per item and never
 * automatic; declining leaves the item listed with this warning.
 */
async function renderPlaintextSecrets(canStoreKeys: boolean) {
  const box = byId("plaintext-secrets");
  let items: PlaintextSecretInfo[] = [];
  try {
    items = await desktop.listPlaintextSecrets();
  } catch {
    items = [];
  }
  box.hidden = items.length === 0;
  box.replaceChildren();
  if (!items.length) {
    return;
  }
  box.append(
    element("span", "note-title", "Plaintext API keys found"),
    element(
      "span",
      "note-body",
      canStoreKeys
        ? "Migrate each one into the system keychain; app settings keep " +
            "only a secret reference and the plaintext will be removed. " +
            "Nothing is migrated automatically."
        : "OS encryption is unavailable, so migration is disabled and " +
            "the keys stay where they are. Unlock or enable your system " +
            "keychain (GNOME Keyring or KWallet), restart Continue, and " +
            "migrate from here. No plaintext fallback is written.",
    ),
  );
  const status = element("span", "error-text");
  status.hidden = true;
  for (const item of items) {
    const row = element("div", "provider");
    const text = element("div", "provider-text");
    const name = element("span", "provider-name", item.label);
    name.title = item.label;
    const ref = element(
      "span",
      "muted",
      item.secretRef + (item.replacesExisting ? " (replaces stored key)" : ""),
    );
    ref.title = ref.textContent ?? "";
    text.append(name, ref);
    const migrate = element(
      "button",
      "button secondary small",
      "Migrate to keychain",
    );
    migrate.disabled = !canStoreKeys;
    if (!canStoreKeys) {
      migrate.title = "OS encryption is unavailable";
    }
    migrate.onclick = async () => {
      migrate.disabled = true;
      migrate.textContent = "Migrating...";
      status.hidden = true;
      try {
        const result = await desktop.migratePlaintextSecret(item.id);
        if (result.ok) {
          await renderProviders();
          return;
        }
        // One clear message, reused on retry, never stacked.
        status.textContent = result.message;
        status.hidden = false;
      } catch {
        status.textContent =
          "Migration failed unexpectedly; the key was left where it " +
          "is. Retrying is safe.";
        status.hidden = false;
      }
      migrate.disabled = !canStoreKeys;
      migrate.textContent = "Migrate to keychain";
    };
    row.append(text, migrate);
    box.append(row);
  }
  box.append(status);
}

async function openSettings(
  button = settingsButtons.find((item) => item.dataset.section === "models")!,
  fromChat = false,
) {
  if (settings.hidden) {
    settingsOpener =
      !fromChat &&
      document.hasFocus() &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setOverlay(settings);
  }
  // Chat-dependent controls are dead without an open folder; say so
  // instead of silently dropping the change.
  const chatReady = Boolean(modelState);
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "#settings-nav [data-config-tab]",
  )) {
    button.disabled = !activeProjectId;
    button.title = activeProjectId
      ? ""
      : "Open a folder to configure this feature";
  }
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    ".task-models select, #config-profile",
  )) {
    select.disabled = !chatReady;
    select.title = chatReady ? "" : "Open a folder to choose models";
  }
  byId<HTMLButtonElement>("auto-compact").disabled = !chatReady;
  byId<HTMLInputElement>("compact-threshold").disabled = !chatReady;
  showSettingsSection(button, fromChat);
  if (!fromChat) {
    desktop.sendToChat("desktop/focusSettings", "navigation");
    button.focus();
  }
  renderSettingsState();
  const info = await renderProviders();
  byId<HTMLInputElement>("ollama-url").value = info.ollamaUrl;
  byId("ollama-result").replaceChildren();
  byId("settings-config-path").textContent = info.configPath;
  renderSavedLine();
  await renderOllamaRow();
}

function renderSavedLine() {
  const configPath = byId("settings-config-path").textContent!;
  byId("settings-saved").dataset.state = modelState?.save ?? "saved";
  byId("settings-saved-text").textContent = savedLine(
    modelState?.save,
    configPath,
  );
}

function showOllamaResult(result: { url: string; models: string[] | null }) {
  const box = byId("ollama-result");
  box.className = `result ${result.models ? "ok" : "off"}`;
  box.textContent = result.models
    ? `Reached ${result.url}: ${result.models.length} model${result.models.length === 1 ? "" : "s"} (${result.models.slice(0, 4).join(", ")}${result.models.length > 4 ? ", ..." : ""})`
    : `Nothing answers at ${result.url}.`;
}

function wireSettings() {
  desktop.onSshStatus(() => {
    void syncSshApprovalNotices();
    if (!byId("settings").hidden) void renderProviders();
  });
  const urlInput = byId<HTMLInputElement>("ollama-url");
  byId("ollama-test").onclick = async () =>
    showOllamaResult(await desktop.ollamaStatus(urlInput.value));
  byId<HTMLFormElement>("ollama-form").onsubmit = async (event) => {
    event.preventDefault();
    const result = await desktop.ollamaStatus(urlInput.value);
    showOllamaResult(result);
    try {
      await desktop.setOllama(urlInput.value);
    } catch (error) {
      byId("ollama-result").className = "result off";
      byId("ollama-result").textContent = String(error);
      return;
    }
    await refreshOllama();
    await renderOllamaRow();
    await renderProviders();
  };
  const kind = byId<HTMLSelectElement>("provider-kind");
  const base = byId<HTMLInputElement>("provider-base");
  const models = byId<HTMLInputElement>("provider-models");
  const form = byId<HTMLFormElement>("provider-form");
  const fields = byId<HTMLFieldSetElement>("ssh-fields");
  const managed = byId<HTMLFieldSetElement>("ssh-managed");
  const mode = byId<HTMLSelectElement>("ssh-mode");
  const portMode = byId<HTMLSelectElement>("ssh-port-mode");
  const local = byId<HTMLInputElement>("ssh-local");
  const remote = byId<HTMLInputElement>("ssh-remote");
  const host = byId<HTMLInputElement>("ssh-host");
  const sshPort = byId<HTMLInputElement>("ssh-port");
  const saveOnly = byId<HTMLButtonElement>("ssh-save");
  const buttons = form.querySelectorAll<HTMLButtonElement>("[data-connection]");
  const syncSsh = () => {
    const existing = mode.value === "existing";
    const start = mode.value === "start";
    const auto = !existing && portMode.value === "auto";
    managed.disabled = managed.hidden = existing;
    byId("ssh-auth").hidden = existing;
    local.disabled = byId("ssh-local-label").hidden = auto;
    saveOnly.hidden = existing || fields.disabled;
    byId<HTMLInputElement>("ssh-name").placeholder = existing
      ? "Defaults to local port"
      : "Defaults to SSH host";
    if (!fields.disabled) {
      byId("provider-submit").textContent = start
        ? "Save & start Ollama"
        : "Save & connect";
    }
    const localRoute = auto
      ? "Automatic · free local port"
      : `127.0.0.1:${local.value || "port"}`;
    const conflict = !auto && local.valueAsNumber === 11434;
    local.setCustomValidity(
      conflict ? "Port 11434 is reserved for local Ollama." : "",
    );
    byId("ssh-route").textContent = conflict
      ? "Port 11434 is reserved for local Ollama. Choose another port."
      : existing
        ? `${localRoute} · Start and stop this tunnel yourself.`
        : `${localRoute} → ${host.value.trim() || "SSH host"}:${remote.value || "port"}` +
          (start
            ? " · Runs ollama serve on the remote machine for this SSH session."
            : "");
  };
  fields.oninput = syncSsh;
  saveOnly.onclick = () => form.requestSubmit();
  const readSsh = (): SshConnection => {
    if (mode.value === "existing")
      return { mode: "existing", localPort: local.valueAsNumber };
    const target = host.value.trim();
    const at = target.indexOf("@");
    return {
      mode: "managed",
      host: target.slice(at + 1),
      user: at < 0 ? undefined : target.slice(0, at),
      sshPort: sshPort.value ? sshPort.valueAsNumber : undefined,
      remotePort: remote.valueAsNumber,
      localPort: local.disabled ? undefined : local.valueAsNumber,
      autoConnect: false,
      startOllama: mode.value === "start",
    };
  };
  const syncKind = () => {
    const ssh = kind.value === "ssh";
    const ollama = kind.value === "ollama" || ssh;
    const connection = ssh ? "ssh" : ollama ? "local" : "cloud";
    for (const button of buttons) {
      const selected = button.dataset.connection === connection;
      button.setAttribute("aria-pressed", String(selected));
      button.disabled = Boolean(editingProvider) && !selected;
    }
    byId("provider-kind-label").hidden = ollama;
    byId("provider-key-label").hidden = byId("provider-base-label").hidden =
      ssh;
    // SSH names are discovered only after connect, never typed or
    // stored in Settings. Override rows still allow explicit limits.
    byId("provider-models-label").hidden = ssh;
    if (ssh) models.value = "";
    fields.disabled = fields.hidden = !ssh;
    syncSsh();
    if (!ssh)
      byId("provider-submit").textContent = editingProvider
        ? "Save changes"
        : "Connect";
    models.placeholder = modelPlaceholders[ollama ? "ollama" : kind.value];
    base.required =
      kind.value === "ollama" || kind.value === "openai-compatible";
    base.placeholder = ollama
      ? "http://localhost:11435"
      : "https://api.example.com/v1";
    byId("provider-base-label").querySelector(".muted")!.textContent =
      base.required ? "required" : "optional";
    byId("provider-models-label").querySelector(".muted")!.textContent = ollama
      ? "optional, comma separated"
      : "comma separated";
  };
  for (const button of buttons) {
    const connection = button.dataset.connection as keyof typeof modelIcons;
    button.insertAdjacentHTML("afterbegin", modelIcons[connection]);
    button.onclick = () => {
      if (button.getAttribute("aria-pressed") === "true") return;
      kind.value =
        connection === "local"
          ? "ollama"
          : connection === "ssh"
            ? "ssh"
            : "openai";
      base.value =
        models.value =
        byId<HTMLInputElement>("provider-key").value =
          "";
      byId("provider-error").textContent = "";
      clearModelOverrideRows();
      renderModelOverrideRows();
      syncKind();
    };
  }
  kind.onchange = syncKind;
  models.oninput = () => renderModelOverrideRows();
  resetProviderForm();
  byId("provider-cancel-edit").onclick = () => {
    resetProviderForm();
    byId<HTMLDetailsElement>("provider-add").open = false;
  };
  byId<HTMLInputElement>("provider-clear-key").onchange = (event) => {
    const clear = (event.target as HTMLInputElement).checked;
    const keyInput = byId<HTMLInputElement>("provider-key");
    keyInput.disabled = clear;
    if (clear) keyInput.value = "";
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const error = byId("provider-error");
    error.textContent = "";
    let saveResult: { warning?: string } = {};
    try {
      const ssh = kind.value === "ssh" ? readSsh() : undefined;
      saveResult = await desktop.saveProvider({
        ...(editingProvider ? { id: editingProvider.id } : {}),
        provider: ssh
          ? "ollama"
          : kind.value === "openai-compatible"
            ? "openai"
            : kind.value,
        title: ssh
          ? byId<HTMLInputElement>("ssh-name").value.trim() ||
            (ssh.mode === "managed" ? ssh.host : `Tunnel ${ssh.localPort}`)
          : (editingProvider?.title ?? providerLabels[kind.value]),
        ssh,
        connect: event.submitter !== null,
        models: ssh ? [] : models.value.split(","),
        modelOverrides: readModelOverrides() ?? {},
        apiKey: ssh ? undefined : byId<HTMLInputElement>("provider-key").value,
        apiBase: ssh ? undefined : base.value,
        clearKey: byId<HTMLInputElement>("provider-clear-key").checked,
      });
    } catch (e) {
      error.textContent = String(e).replace(
        /^Error: (Error invoking remote method '[^']+': )?(Error: )?/,
        "",
      );
      return;
    }
    resetProviderForm();
    byId<HTMLDetailsElement>("provider-add").open = false;
    await renderProviders();
    if (saveResult.warning) {
      error.textContent = saveResult.warning;
    }
  };
}

interface Command {
  label: string;
  hint?: string;
  run: () => unknown;
}

let paletteCommands: Command[] = [];
let paletteIndex = 0;
let paletteMode: "commands" | "files" | "search" = "commands";
let quickOpenFiles: string[] = [];
let workspaceSearchResults: WorkspaceSearchResult[] = [];
let workspaceSearchStatus = "Enter a search term";
let workspaceSearchRequest = 0;
let workspaceSearchTimer: ReturnType<typeof setTimeout> | undefined;

function resetWorkspaceSearch() {
  workspaceSearchRequest++;
  if (workspaceSearchTimer) clearTimeout(workspaceSearchTimer);
  workspaceSearchTimer = undefined;
}

let gitState: GitState | undefined;
let gitDiff: GitResult["diff"];
let gitCommitText: string | undefined;
let gitBusy = false;
let gitMessage = "";
let gitVisible = false;
let gitModels:
  | { original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel }
  | undefined;
let gitRefreshTimer: ReturnType<typeof setTimeout> | undefined;

function renderGit() {
  const badge = byId("git-badge");
  const count = gitBadgeCount(gitState);
  badge.hidden = count === 0;
  badge.textContent = String(count);
  if (gitState?.isRepo) {
    const branch = byId("branch");
    branch.hidden = false;
    branch.textContent = gitState.detached
      ? `HEAD ${gitState.head ?? ""}`.trim()
      : gitState.branch;
    branch.title = "Open source control";
  }
  renderGitPanel(
    byId("git-panel"),
    gitState,
    gitDiff,
    gitCommitText,
    gitBusy,
    gitMessage,
    {
      action: runGitAction,
      openDiff: openGitDiff,
      closeDiff: closeGitDiff,
      refresh: refreshGit,
    },
  );
  syncChatBounds();
}

async function refreshGit() {
  if (!activeProjectId || gitBusy) return;
  gitBusy = true;
  renderGit();
  try {
    const result = await desktop.git({ action: "state" });
    gitState = result.state;
    gitMessage = result.ok ? "" : (result.message ?? "");
  } catch (error) {
    gitMessage = error instanceof Error ? error.message : String(error);
  } finally {
    gitBusy = false;
    renderGit();
  }
}

function scheduleGitRefresh() {
  clearTimeout(gitRefreshTimer);
  gitRefreshTimer = setTimeout(() => void refreshGit(), 400);
}

async function runGitAction(request: GitRequest) {
  if (gitBusy) return;
  gitBusy = true;
  gitMessage = "Running git...";
  renderGit();
  try {
    const result = await desktop.git(request);
    if (result.state) gitState = result.state;
    if (result.commitDiff) gitCommitText = result.commitDiff.text;
    gitMessage = result.ok
      ? (result.message ?? "")
      : (result.message ?? "git command failed");
    if (result.ok && gitDiff && request.action !== "commitDiff") {
      const refreshed = await desktop.git({
        action: "diff",
        path: gitDiff.path,
        staged: gitDiff.staged,
      });
      gitDiff = refreshedGitDiff(gitDiff, refreshed);
      if (refreshed.ok) {
        if (gitDiff) showGitDiffModels();
        else closeGitDiff();
      } else {
        gitMessage =
          refreshed.message ??
          "Could not refresh the diff; showing the previous version.";
      }
    }
  } catch (error) {
    gitMessage = error instanceof Error ? error.message : String(error);
  } finally {
    gitBusy = false;
    renderGit();
  }
}

function showGitDiffModels() {
  if (!gitDiff) return;
  if (!diffEditor) {
    diffEditor = monaco.editor.createDiffEditor(diffHost, {
      ...editorOptions,
      readOnly: true,
      ignoreTrimWhitespace: false,
      renderSideBySide: diffHost.clientWidth > 900,
    });
  }
  gitModels?.original.dispose();
  gitModels?.modified.dispose();
  const language = languageFor(gitDiff.path);
  gitModels = {
    original: monaco.editor.createModel(gitDiff.original, language),
    modified: monaco.editor.createModel(gitDiff.modified, language),
  };
  editorGroupHost.hidden = true;
  reviewBar.hidden = true;
  diffHost.hidden = false;
  diffEditor.setModel(gitModels);
  diffEditor.layout();
}

async function openGitDiff(file: GitFileChange, staged: boolean) {
  if (gitBusy) return;
  gitBusy = true;
  renderGit();
  try {
    const result = await desktop.git({
      action: "diff",
      path: file.path,
      staged,
    });
    gitDiff = result.diff;
    gitMessage = result.ok ? "" : (result.message ?? "");
    showGitDiffModels();
  } finally {
    gitBusy = false;
    renderGit();
  }
}

function closeGitDiff() {
  gitDiff = undefined;
  gitModels?.original.dispose();
  gitModels?.modified.dispose();
  gitModels = undefined;
  renderReview(review);
  renderGit();
}

function toggleGit(force?: boolean) {
  gitVisible = force ?? !gitVisible;
  byId("git-panel").hidden = !gitVisible;
  byId("tree").hidden = gitVisible;
  if (gitVisible && app.classList.contains("no-explorer")) toggleExplorer();
  if (gitVisible) void refreshGit();
  renderGit();
}

function toggleExplorer() {
  split.setExplorerVisible(!app.classList.toggle("no-explorer"));
  syncChatBounds();
}

/**
 * Terminal panel (3E). The renderer only sends requests; main
 * (ShellRunManager -> processExecution) validates, confines cwd,
 * caps output/time, and — for raw shell — asks for explicit per-run
 * confirmation natively. Nothing here can grant or remember approval.
 */
let shellRunId: string | undefined;

const SHELL_HINTS: Record<string, { placeholder: string; hint: string }> = {
  argv: {
    placeholder: "git status --short",
    hint: "Argv execution, no shell: quotes group words; ; | && $(...) * are literal argument text. Output and time are capped; Cancel kills the process tree.",
  },
  "raw-shell": {
    placeholder: "npm test 2>&1 | tail -20",
    hint: "Raw shell: full shell syntax with your privileges. The main process asks for explicit confirmation of the exact command on every run — never auto-approved, never remembered.",
  },
};

function showTerminalNeedsProjectHint() {
  const hint = document.getElementById("welcome-terminal-hint");
  if (hint) {
    hint.textContent =
      "Terminal needs an open folder: open one first, then use the Terminal tab at the bottom or Ctrl ` to run commands in that workspace.";
    hint.classList.add("attention");
  }
  byId<HTMLButtonElement>("welcome-open")?.focus();
}

type PanelTab = "terminal" | "logs" | "problems" | "plan" | "plan-execution";
let openPanel: PanelTab | null = null;

function showPanel(next: PanelTab | null) {
  if (next === "terminal" && !activeProjectId) {
    // Visible-but-gated: never a silent no-op. The panel is confined to a
    // workspace cwd in main, so without a project we explain instead of
    // pretending to open (and keep aria-expanded/pressed false).
    showTerminalNeedsProjectHint();
    return;
  }
  openPanel = next;
  for (const tab of panelTabs) {
    const selected = tab.dataset.panel === next;
    tab.setAttribute("aria-selected", String(selected));
    byId(`panel-${tab.dataset.panel}`).hidden = !selected;
  }
  app.classList.toggle("panel-open", next !== null);
  syncChatBounds();
  if (next === "terminal") {
    byId<HTMLInputElement>("shell-input").focus();
  } else if (next === "logs") {
    void refreshLogs(true);
  } else if (next === "problems") {
    renderProblems();
  }
}

function togglePanel(tab: PanelTab) {
  showPanel(openPanel === tab ? null : tab);
}

function showLogs() {
  closeOverlays();
  showPanel("logs");
}

async function refreshLogs(scrollToEnd = false) {
  const output = byId<HTMLPreElement>("logs-output");
  const text = (await desktop.readLogs()) || "No log entries yet.";
  const atEnd =
    scrollToEnd ||
    output.scrollTop + output.clientHeight >= output.scrollHeight - 40;
  if (output.textContent !== text) {
    output.textContent = text;
  }
  if (atEnd) {
    output.scrollTop = output.scrollHeight;
  }
}

let planPanelState: PlanPanelState | undefined;

function syncPlanPanel(state: PlanPanelState | undefined) {
  planPanelState = state;
  for (const bodyId of ["plan-execution-panel-body"]) {
    wirePlanPanelBody(byId(bodyId), state);
  }
}

function wirePlanPanelBody(
  body: HTMLElement,
  state: PlanPanelState | undefined,
) {
  body.innerHTML = renderPlanPanel(state);
  const open = body.querySelector<HTMLButtonElement>("[data-plan-open]");
  if (open) {
    open.onclick = () => void openFile(open.dataset.planOpen ?? "");
  }
  const start = body.querySelector<HTMLButtonElement>("[data-plan-start]");
  if (start && state) {
    start.onclick = () =>
      desktop.sendToChat("desktop/planAction", {
        sessionId: state.sessionId,
        action: "start",
      });
  }
  for (const accept of body.querySelectorAll<HTMLButtonElement>(
    "[data-plan-accept]",
  )) {
    accept.onclick = () => {
      if (!state) return;
      desktop.sendToChat("desktop/planAction", {
        sessionId: state.sessionId,
        action: "acceptReview",
        taskId: accept.dataset.planAccept,
        snapshot: accept.dataset.planSnapshot || undefined,
      });
    };
  }
}

function renderProblems() {
  const list = byId("problems-list");
  const summary = byId("problems-summary");
  const markers = tabs.flatMap((tab) =>
    monaco.editor
      .getModelMarkers({ resource: tab.model.uri })
      .map((marker) => ({
        path: tab.path,
        marker,
      })),
  );
  const severityRank = (severity: monaco.MarkerSeverity) =>
    severity === monaco.MarkerSeverity.Error
      ? 0
      : severity === monaco.MarkerSeverity.Warning
        ? 1
        : severity === monaco.MarkerSeverity.Info
          ? 2
          : 3;
  markers.sort(
    (a, b) => severityRank(a.marker.severity) - severityRank(b.marker.severity),
  );
  const counts = {
    errors: markers.filter(
      (item) => item.marker.severity === monaco.MarkerSeverity.Error,
    ).length,
    warnings: markers.filter(
      (item) => item.marker.severity === monaco.MarkerSeverity.Warning,
    ).length,
  };
  summary.textContent = markers.length
    ? `${markers.length} problems, ${counts.errors} errors, ${counts.warnings} warnings`
    : "No problems in open files";
  const rows = markers.slice(0, 200).map(({ path, marker }) => {
    const row = element("button", "problem-row");
    row.type = "button";
    const severity =
      marker.severity === monaco.MarkerSeverity.Error
        ? "error"
        : marker.severity === monaco.MarkerSeverity.Warning
          ? "warning"
          : "info";
    row.append(
      element("span", `problem-severity ${severity}`, severity),
      element("span", "problem-file", `${path}:${marker.startLineNumber}`),
      element("span", "problem-message", marker.message),
    );
    row.title = marker.message;
    row.onclick = () => {
      const tab = tabs.find((candidate) => candidate.path === path);
      if (!tab) return;
      activate(tab);
      editor?.setPosition({
        lineNumber: marker.startLineNumber,
        column: marker.startColumn,
      });
      editor?.revealLineInCenter(marker.startLineNumber);
      editor?.focus();
    };
    return row;
  });
  list.replaceChildren(...rows);
}

function wirePanel() {
  for (const tab of panelTabs) {
    tab.onclick = () => togglePanel(tab.dataset.panel as PanelTab);
  }
  byId("panel-close").onclick = () => showPanel(null);
  byId("logs-copy").onclick = () => void desktop.copyLogs();
  byId("logs-save").onclick = () => void desktop.saveLogs();
  setInterval(() => {
    if (openPanel === "logs") void refreshLogs();
  }, 3000);
}

function wireShellPanel() {
  const mode = byId<HTMLSelectElement>("shell-mode");
  const input = byId<HTMLInputElement>("shell-input");
  const hint = byId<HTMLElement>("shell-hint");
  const output = byId<HTMLPreElement>("shell-output");
  const status = byId<HTMLElement>("shell-status");
  const runButton = byId<HTMLButtonElement>("shell-run");
  const cancelButton = byId<HTMLButtonElement>("shell-cancel");

  const syncMode = () => {
    const spec = SHELL_HINTS[mode.value];
    input.placeholder = spec.placeholder;
    hint.textContent = spec.hint;
  };
  mode.onchange = syncMode;
  syncMode();

  desktop.onShellStarted(({ runId }) => {
    shellRunId = runId;
    cancelButton.disabled = false;
  });
  cancelButton.onclick = () => {
    if (shellRunId) {
      void desktop.shellCancel(shellRunId);
    }
  };

  const run = async () => {
    if (runButton.disabled) {
      return;
    }
    let request: () => Promise<ShellOutcome>;
    try {
      if (mode.value === "argv") {
        const parsed = parseArgvInput(input.value);
        request = () => desktop.shellRunArgv(parsed);
      } else {
        const command = input.value.trim();
        if (!command) {
          throw new Error("Enter a shell command.");
        }
        request = () => desktop.shellRunRawShell({ command });
      }
    } catch (error) {
      status.textContent =
        error instanceof Error ? error.message : String(error);
      return;
    }
    runButton.disabled = true;
    status.textContent =
      mode.value === "raw-shell"
        ? "Waiting for confirmation in the main process…"
        : "Running…";
    output.textContent = "";
    try {
      const outcome = await request();
      if (outcome.error) {
        status.textContent = outcome.errorCode
          ? `${outcome.errorCode}: ${outcome.error}`
          : outcome.error;
      } else {
        const parts = [
          outcome.killReason
            ? `killed (${outcome.killReason})`
            : `exit ${outcome.exitCode ?? outcome.signal ?? "?"}`,
          `${outcome.durationMs ?? 0} ms`,
        ];
        if (outcome.truncated?.stdout || outcome.truncated?.stderr) {
          parts.push("output truncated at cap");
        }
        status.textContent = parts.join(" · ");
        // Output arrives already byte-capped from main; render as text.
        output.textContent = [outcome.stdout, outcome.stderr]
          .filter(Boolean)
          .join("\n");
      }
    } finally {
      shellRunId = undefined;
      runButton.disabled = false;
      cancelButton.disabled = true;
    }
  };
  runButton.onclick = () => void run();
  input.onkeydown = (event) => {
    if (event.key === "Enter") {
      void run();
    }
  };
}

function chatCommand(messageType: string, data: unknown = undefined) {
  closeOverlays();
  desktop.sendToChat(messageType, data);
}

async function commandsFor(): Promise<Command[]> {
  const [state, recent] = await Promise.all([
    desktop.projects(),
    desktop.recent(),
  ]);
  const inProject = !!state.activeId;
  return [
    {
      label: "Open Folder...",
      hint: "Ctrl O",
      run: () => desktop.openFolder(),
    },
    ...state.projects
      .filter((p) => p.id === state.activeId)
      .map((p) => ({
        label: "Close Folder",
        hint: p.path,
        run: () => closeFolder(p),
      })),
    ...(inProject
      ? [
          {
            label: "New Chat",
            hint: "Ctrl N",
            run: () => chatCommand("newSession"),
          },
          {
            label: "Chat History",
            hint: "Ctrl H",
            run: () =>
              chatCommand("navigateTo", { path: "/history", toggle: true }),
          },
          ...settingsButtons
            .filter((button) => button.dataset.configTab)
            .map((button) => ({
              label: button.textContent!.trim(),
              run: () => openSettings(button),
            })),
          { label: "Toggle Explorer", hint: "Ctrl B", run: toggleExplorer },
        ]
      : []),
    ...(inProject
      ? [
          {
            label: "Search Workspace",
            hint: "Ctrl Shift F",
            run: openWorkspaceSearch,
          },
          {
            label: "Problems",
            hint: "Ctrl Shift M",
            run: () => showPanel("problems"),
          },
          {
            label: "Back",
            hint: "Alt Left",
            run: () => navigateHistory("back"),
          },
          {
            label: "Forward",
            hint: "Alt Right",
            run: () => navigateHistory("forward"),
          },
          {
            label: "Toggle Word Wrap",
            run: () =>
              persistEditorPreferences({
                wordWrap: editorPreferences.wordWrap === "on" ? "off" : "on",
              }),
          },
          {
            label: "Toggle Minimap",
            run: () =>
              persistEditorPreferences({ minimap: !editorPreferences.minimap }),
          },
          {
            label: "Toggle Tab Size",
            hint: "2 / 4 spaces",
            run: () =>
              persistEditorPreferences({
                tabSize: editorPreferences.tabSize === 2 ? 4 : 2,
              }),
          },
          {
            label: "Increase Font Size",
            run: () =>
              persistEditorPreferences({
                fontSize: Math.min(22, editorPreferences.fontSize + 1),
              }),
          },
          {
            label: "Decrease Font Size",
            run: () =>
              persistEditorPreferences({
                fontSize: Math.max(11, editorPreferences.fontSize - 1),
              }),
          },
          {
            label: "Reset Editor Settings",
            run: () => persistEditorPreferences(DEFAULT_EDITOR_PREFERENCES),
          },

          {
            label: "Split Editor Right",
            hint: "Ctrl \\",
            run: () => splitEditorGroup("horizontal"),
          },
          {
            label: "Split Editor Down",
            run: () => splitEditorGroup("vertical"),
          },
          {
            label: "Move Tab to Next Group",
            run: () => moveActiveTabToNextGroup(),
          },
          {
            label: "Focus Next Group",
            run: () => focusEditorGroupRelative(1),
          },
          {
            label: "Focus Previous Group",
            run: () => focusEditorGroupRelative(-1),
          },
          {
            label: "Close Editor Group",
            run: () =>
              void closeEditorGroupById(editorGroupsState.activeGroupId),
          },
          {
            label: "Quick Open",
            hint: "Ctrl P",
            run: openQuickOpen,
          },
          {
            label: "Find",
            hint: "Ctrl F",
            run: () => void editor?.getAction("actions.find")?.run(),
          },
          {
            label: "Replace",
            hint: "Ctrl H",
            run: () =>
              void editor
                ?.getAction("editor.action.startFindReplaceAction")
                ?.run(),
          },
          {
            label: "Go to Line",
            hint: "Ctrl G",
            run: () => void editor?.getAction("editor.action.gotoLine")?.run(),
          },
          {
            label: "Go to Symbol in File",
            hint: "Ctrl Shift O",
            run: () =>
              void editor?.getAction("editor.action.quickOutline")?.run(),
          },
          {
            label: "Go to Definition",
            hint: "F12",
            run: () =>
              void editor?.getAction("editor.action.revealDefinition")?.run(),
          },
          {
            label: "Peek Definition",
            hint: "Alt F12",
            run: () =>
              void editor?.getAction("editor.action.peekDefinition")?.run(),
          },
          {
            label: "Find References",
            hint: "Shift F12",
            run: () =>
              void editor?.getAction("editor.action.goToReferences")?.run(),
          },
          {
            label: "Rename Symbol",
            hint: "F2",
            run: () => void editor?.getAction("editor.action.rename")?.run(),
          },
          {
            label: "Code Actions",
            hint: "Ctrl .",
            run: () => void editor?.getAction("editor.action.quickFix")?.run(),
          },
          {
            label: "Format Document",
            hint: "Shift Alt F",
            run: () =>
              void editor?.getAction("editor.action.formatDocument")?.run(),
          },
        ]
      : []),
    {
      label: "Toggle Terminal",
      hint: inProject ? "Ctrl `" : "Open a folder first",
      run: () => togglePanel("terminal"),
    },
    { label: "Model Servers", hint: "Ctrl ,", run: openSettings },
    { label: "Show Logs", run: showLogs },
    { label: "Home", run: () => desktop.activate(null) },
    ...state.projects.map((p) => ({
      label: `Switch to ${p.name}`,
      hint: p.path,
      run: () => desktop.activate(p.id),
    })),
    ...recent
      .filter((r) => r.exists && !state.projects.some((p) => p.path === r.path))
      .map((r) => ({
        label: `Open ${r.name}`,
        hint: r.path,
        run: () => desktop.openRecent(r.path),
      })),
  ];
}

function renderPalette() {
  const query = byId<HTMLInputElement>("palette-input").value;
  const commands =
    paletteMode === "files"
      ? filterWorkspaceFiles(quickOpenFiles, query)
          .slice(0, 60)
          .map((path) => ({
            label: path,
            hint: "Open file",
            run: () => openFile(path),
          }))
      : paletteMode === "search"
        ? workspaceSearchResults.map((result) => ({
            label: `${result.filepath}:${result.lineNumber}`,
            hint: result.text.trim(),
            run: () => openSearchResult(result),
          }))
        : [...paletteCommands];
  if (paletteMode === "commands" && activeProjectId) {
    commands.push(
      { label: "Widen Chat", run: () => split.resizeChat(32) },
      { label: "Narrow Chat", run: () => split.resizeChat(-32) },
    );
  }
  const matches =
    paletteMode === "files" || paletteMode === "search"
      ? commands
      : commands.filter((c) =>
          `${c.label} ${c.hint ?? ""}`
            .toLowerCase()
            .includes(query.toLowerCase()),
        );
  paletteIndex = Math.min(paletteIndex, Math.max(0, matches.length - 1));
  const items = matches.map((command, index) => {
    const item = element("li", index === paletteIndex ? "selected" : "");
    item.setAttribute("role", "option");
    item.append(
      element("span", "", command.label),
      element("span", "hint", command.hint ?? ""),
    );
    item.onmousemove = () => {
      if (paletteIndex !== index) {
        paletteIndex = index;
        renderPalette();
      }
    };
    item.onclick = () => runCommand(command);
    return item;
  });
  if (!matches.length && paletteMode === "search") {
    items.push(element("li", "hint", workspaceSearchStatus));
  }
  byId("palette-list").replaceChildren(...items);
  byId("palette-list").children[paletteIndex]?.scrollIntoView({
    block: "nearest",
  });
  return matches;
}

function runCommand(command: Command) {
  closeOverlays();
  void command.run();
}

async function openPalette() {
  resetWorkspaceSearch();
  paletteMode = "commands";
  paletteCommands = await commandsFor();
  paletteIndex = 0;
  const input = byId<HTMLInputElement>("palette-input");
  input.placeholder = "Type a command or folder name";
  input.value = "";
  setOverlay(byId("palette"));
  renderPalette();
  input.focus();
}

function updateWorkspaceSearch(query: string) {
  resetWorkspaceSearch();
  const request = workspaceSearchRequest;
  const projectId = activeProjectId;
  const text = query.trim();
  workspaceSearchResults = [];
  workspaceSearchStatus = text
    ? "Searching workspace..."
    : "Enter a search term";
  renderPalette();
  if (!text || !projectId) return;

  workspaceSearchTimer = setTimeout(async () => {
    try {
      const results = await desktop.searchWorkspace(text, 200);
      if (
        request !== workspaceSearchRequest ||
        projectId !== activeProjectId ||
        paletteMode !== "search" ||
        byId("palette").hidden
      ) {
        return;
      }
      workspaceSearchResults = results;
      workspaceSearchStatus = results.length
        ? `${results.length} matches`
        : "No matches";
    } catch (error) {
      if (
        request !== workspaceSearchRequest ||
        projectId !== activeProjectId ||
        paletteMode !== "search" ||
        byId("palette").hidden
      ) {
        return;
      }
      workspaceSearchStatus =
        error instanceof Error ? error.message : "Workspace search failed";
    }
    renderPalette();
  }, 180);
}

function openWorkspaceSearch() {
  resetWorkspaceSearch();
  paletteMode = "search";
  workspaceSearchResults = [];
  workspaceSearchStatus = "Enter a search term";
  paletteIndex = 0;
  const input = byId<HTMLInputElement>("palette-input");
  input.placeholder = "Search text in workspace files";
  input.value = "";
  setOverlay(byId("palette"));
  renderPalette();
  input.focus();
}

async function openSearchResult(result: WorkspaceSearchResult) {
  await openFile(result.filepath);
  const position = { lineNumber: result.lineNumber, column: 1 };
  if (editor?.getModel()) {
    editor.setPosition(position);
    editor.revealLineInCenter(result.lineNumber);
    editor.focus();
  }
}

async function openQuickOpen() {
  if (!activeProjectId) return;
  resetWorkspaceSearch();
  const projectId = activeProjectId;
  paletteMode = "files";
  quickOpenFiles = [];
  paletteIndex = 0;
  const input = byId<HTMLInputElement>("palette-input");
  input.placeholder = "Type a file name or path";
  input.value = "";
  setOverlay(byId("palette"));
  byId("palette-list").replaceChildren(
    element("li", "hint", "Indexing workspace files..."),
  );
  input.focus();
  const files = await collectWorkspaceFiles((dir) => desktop.list(dir));
  if (projectId !== activeProjectId || byId("palette").hidden) return;
  quickOpenFiles = files;
  renderPalette();
}

function wirePalette() {
  const input = byId<HTMLInputElement>("palette-input");
  input.oninput = () => {
    paletteIndex = 0;
    if (paletteMode === "search") updateWorkspaceSearch(input.value);
    else renderPalette();
  };
  input.onkeydown = (event) => {
    const matches = renderPalette();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      paletteIndex =
        (paletteIndex + step + matches.length) % Math.max(1, matches.length);
      renderPalette();
    } else if (event.key === "Enter" && matches[paletteIndex]) {
      runCommand(matches[paletteIndex]);
    }
  };
}

function focusNextPane() {
  if (!activeProjectId || overlays.some((overlay) => !overlay.hidden)) return;
  const activeGroupTabs =
    editorGroupViews.get(editorGroupsState.activeGroupId)?.tabsEl ?? tabsEl;
  const panes = [
    { host: tree, target: tree.querySelector<HTMLElement>(".node") },
    {
      host: activeGroupTabs,
      target: activeGroupTabs.querySelector<HTMLElement>(".tab.active"),
    },
    {
      host: byId("editor-pane"),
      target: diffHost.checkVisibility()
        ? diffEditor
        : editorHost.checkVisibility()
          ? activeTab && editor
          : undefined,
    },
  ].filter(
    ({ host, target }) =>
      target &&
      host.checkVisibility() &&
      (!(target instanceof HTMLElement) || target.checkVisibility()),
  );
  const current = document.hasFocus()
    ? panes.findIndex(({ host }) => host.contains(document.activeElement))
    : -1;
  const next = panes[current + 1]?.target;
  desktop.sendToChat("desktop/focusSettings", next ? "navigation" : "content");
  if (next) next.focus();
  else desktop.sendToChat("focusContinueInputWithoutClear", undefined);
}

function runShortcut(command: string) {
  const inProject = !!activeProjectId;
  const actions: Record<string, () => unknown> = {
    "open-folder": () => {
      closeOverlays();
      return desktop.openFolder();
    },
    "close-folder": async () => {
      closeOverlays();
      const state = await desktop.projects();
      const project = state.projects.find((p) => p.id === state.activeId);
      if (project) void closeFolder(project);
    },
    "close-tab-or-folder": async () => {
      if (activeTab) {
        void closeTab(activeTab);
        return;
      }
      const state = await desktop.projects();
      const project = state.projects.find((p) => p.id === state.activeId);
      if (project) void closeFolder(project);
    },
    palette: openPalette,
    "quick-open": openQuickOpen,
    settings: openSettings,
    "ollama-ssh": () => {
      void openSettings();
      byId("server-ssh").click();
    },
    "toggle-theme": () => desktop.toggleTheme(),
    "new-chat": () => inProject && chatCommand("newSession"),
    history: () =>
      inProject &&
      chatCommand("navigateTo", { path: "/history", toggle: true }),
    "toggle-explorer": () => inProject && toggleExplorer(),
    "toggle-git": () => inProject && toggleGit(),
    "toggle-terminal": () => togglePanel("terminal"),
    "next-pane": focusNextPane,
    "show-logs": showLogs,
  };
  void actions[command]?.();
}

async function init() {
  const showExplorer = window.innerWidth >= 1100;
  app.classList.toggle("no-explorer", !showExplorer);
  split = mountWorkspaceSplit(
    byId("workspace-split"),
    { explorer: byId("explorer"), editor: byId("editor-pane"), chat: chatSlot },
    showExplorer,
  );
  initializeEditorGroupWorkbench();
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-command]",
  )) {
    button.onclick = () => runShortcut(button.dataset.command!);
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "#workspace-nav [data-config-tab]",
  )) {
    button.onclick = () =>
      void openSettings(
        settingsButtons.find(
          (item) => item.dataset.configTab === button.dataset.configTab,
        )!,
      );
  }
  wireSettings();
  wirePalette();
  wireShellPanel();
  wirePanel();
  wireExplorerOperations();
  monaco.editor.onDidChangeMarkers(() => {
    if (openPanel === "problems") renderProblems();
  });
  byId("home").onclick = () => void desktop.activate(null);
  byId("welcome-open").onclick = () => void desktop.openFolder();
  byId("welcome-settings").onclick = () => void openSettings();
  for (const overlay of overlays) {
    overlay.onclick = (event) => {
      if (event.target === overlay) {
        closeOverlays();
      }
    };
  }
  document
    .querySelectorAll<HTMLElement>(".close-overlay")
    .forEach((button) => (button.onclick = closeOverlays));
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && overlays.some((o) => !o.hidden)) {
      closeOverlays();
      return;
    }
    const target = event.target as Node;
    const inEditorNavigation =
      byId("editor-pane").contains(target) ||
      tree.contains(target) ||
      tabsEl.contains(target);
    if (
      activeProjectId &&
      !overlays.some((overlay) => !overlay.hidden) &&
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key === "\\" &&
      inEditorNavigation
    ) {
      event.preventDefault();
      event.stopPropagation();
      splitEditorGroup("horizontal");
      return;
    }
    if (
      activeProjectId &&
      !overlays.some((overlay) => !overlay.hidden) &&
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === "p" &&
      inEditorNavigation
    ) {
      event.preventDefault();
      event.stopPropagation();
      void openQuickOpen();
    }
    if (
      activeProjectId &&
      !overlays.some((overlay) => !overlay.hidden) &&
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === "f" &&
      inEditorNavigation
    ) {
      event.preventDefault();
      event.stopPropagation();
      openWorkspaceSearch();
      return;
    }
    if (
      activeProjectId &&
      !overlays.some((overlay) => !overlay.hidden) &&
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === "m" &&
      inEditorNavigation
    ) {
      event.preventDefault();
      event.stopPropagation();
      showPanel("problems");
    }
    if (
      activeProjectId &&
      !overlays.some((overlay) => !overlay.hidden) &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      inEditorNavigation &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      event.preventDefault();
      event.stopPropagation();
      navigateHistory(event.key === "ArrowLeft" ? "back" : "forward");
    }
  });

  const settleReview = (accept: boolean) => {
    if (
      !review?.txId ||
      !reviewScope?.txIds.includes(review.txId) ||
      !activeProjectId
    ) {
      return;
    }
    desktop.settleDiff(accept, {
      sessionId: reviewScope.sessionId,
      txId: review.txId,
      workspaceId: activeProjectId,
    });
  };
  byId("hide-review").onclick = hideReview;

  byId("accept").onclick = () => settleReview(true);
  byId("reject").onclick = () => settleReview(false);
  byId("previous-change").onclick = () => goToChange(-1);
  byId("next-change").onclick = () => goToChange(1);
  byId("reject-change").onclick = rejectCurrentChange;
  byId("undo-change").onclick = undoRejectedChange;

  const reviewShortcuts: Record<string, () => void> = {
    "Alt+ArrowUp": () => goToChange(-1),
    "Alt+ArrowDown": () => goToChange(1),
    "Alt+Backspace": rejectCurrentChange,
    "Ctrl+z": undoRejectedChange,
    "Ctrl+Shift+Backspace": () => settleReview(false),
    "Ctrl+Enter": () => settleReview(true),
  };
  window.addEventListener(
    "keydown",
    (event) => {
      const inReview =
        event.target === document.body ||
        byId("editor-pane").contains(event.target as Node);
      if (!review || !inReview || overlays.some((o) => !o.hidden)) return;
      const keys = [
        (event.ctrlKey || event.metaKey) && "Ctrl",
        event.altKey && "Alt",
        event.shiftKey && "Shift",
        event.key,
      ];
      const run = reviewShortcuts[keys.filter(Boolean).join("+")];
      if (!run) return;
      event.preventDefault();
      event.stopPropagation();
      run();
    },
    true,
  );

  desktop.onOpenFile(({ filepath, txId }) => void openFile(filepath, txId));
  setInterval(() => {
    const tab = activeTab;
    if (!tab?.planPreview || review) return;
    const projectId = activeProjectId;
    void desktop
      .read(tab.path)
      .then((content) => {
        if (
          projectId !== activeProjectId ||
          activeTab !== tab ||
          content === tab.model.getValue()
        ) {
          return;
        }
        tab.model.setValue(content);
        tab.savedVersion = tab.model.getAlternativeVersionId();
        showPreview(tab);
        renderTabs();
      })
      .catch(() => undefined);
  }, 1000);
  desktop.onInsertText(insertText);
  byId("branch").onclick = () => toggleGit(true);
  window.addEventListener("focus", scheduleGitRefresh);
  desktop.onFilesChanged((dir) => {
    scheduleGitRefresh();
    const container =
      dir === "."
        ? tree
        : tree.querySelector<HTMLElement>(`[data-dir="${CSS.escape(dir)}"]`);
    if (container && !container.hidden && container.dataset.depth) {
      void renderDir(dir, container, Number(container.dataset.depth));
    }
  });
  desktop.onPlanState((state) => {
    syncPlanPanel(state);
  });
  desktop.onModelState((state) => {
    modelState = state;
    renderSettingsState();
    renderSavedLine();
  });
  wireSettingsPage();
  const menubar = byId("menubar");
  if (desktop.platform === "darwin") {
    menubar.hidden = true;
  } else {
    document.body.classList.add("custom-titlebar");
    for (const button of menubar.querySelectorAll("button")) {
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.onclick = () => {
        for (const other of menubar.querySelectorAll("button")) {
          other.setAttribute("aria-expanded", String(other === button));
        }
        const rect = button.getBoundingClientRect();
        desktop.popupMenu(button.textContent ?? "", rect.left, rect.bottom);
        window.setTimeout(
          () => button.setAttribute("aria-expanded", "false"),
          300,
        );
      };
    }
  }
  desktop.onApplyState((state) => {
    if (state.workspaceId && state.workspaceId !== activeProjectId) {
      return; // another project's edit; it replays on activate
    }
    if (state.status === "done" || !state.status) {
      showReview(state);
    } else if (state.status === "closed") {
      closeReview(state);
    }
  });
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "#mode-segmented button",
  )) {
    button.onclick = () => {
      syncModeSegmented(button.dataset.mode);
      desktop.sendToChat("desktop/setMode", { mode: button.dataset.mode });
    };
  }
  desktop.onCommand(runShortcut);
  desktop.onProjects((state) => {
    renderProjectTabs(state);
    void switchProject(state);
  });

  const boundsObserver = new ResizeObserver(syncChatBounds);
  boundsObserver.observe(app);
  boundsObserver.observe(chatSlot);
  boundsObserver.observe(byId("editor-pane"));
  boundsObserver.observe(settingsMain);
  const state = await desktop.projects();
  renderProjectTabs(state);
  activeProjectId = "";
  await switchProject(state);
  syncChatBounds();
  setInterval(() => void refreshOllama(), 15000);
}

void init();
