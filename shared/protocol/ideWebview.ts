import type { ToIdeFromWebviewOrCoreProtocol } from "./ide";
import type { ToWebviewFromIdeOrCoreProtocol } from "./webview";
import type { PlanPanelState, ReviewState } from "../editor";
import type {
  ComputerControlActionClass,
  ComputerControlEnableResult,
  ComputerControlPublicState,
} from "../contracts/computerControl";

import type {
  AcceptOrRejectDiffPayload,
  ApplyState,
  ApplyToFilePayload,
  HighlightedCodePayload,
  MessageContent,
  RangeInFileWithContents,
  SetCodeToEditPayload,
  ShowFilePayload,
} from "../index";

export interface DesktopNoticeAction {
  id: string;
  label: string;
  style?: "primary" | "default" | "ghost" | "danger";
}

/**
 * One gentle in-app notification card. Rendered inside Continue only,
 * bottom right, stacked, non-modal. Actions reply through
 * desktop/noticeAction; dismissing always resolves to the safe choice.
 */
export interface DesktopNotice {
  id?: string;
  level: "info" | "success" | "warning" | "error" | "action";
  title?: string;
  message: string;
  meta?: string;
  details?: string;
  actions?: DesktopNoticeAction[];
  /** 0 to 1, or null for indeterminate connecting progress. */
  progress?: number | null;
  dedupeKey?: string;
  autoDismissMs?: number;
}

export type ToIdeFromWebviewProtocol = ToIdeFromWebviewOrCoreProtocol & {
  "desktop/noticeAction": [{ noticeId: string; actionId: string }, void];
  openUrl: [string, void];
  applyToFile: [ApplyToFilePayload, void];
  showFile: [ShowFilePayload, void];
  toggleDevTools: [undefined, void];
  "desktop/reviewState": [ReviewState, void];
  "desktop/planState": [PlanPanelState, void];
  "desktop/modeState": [{ mode: string }, void];
  "desktop/computerControlEnable": [
    {
      sessionId: string;
      sessionTitle?: string;
      grantedClasses?: ComputerControlActionClass[];
    },
    ComputerControlEnableResult,
  ];
  "desktop/computerControlStop": [
    { sessionId: string },
    ComputerControlPublicState,
  ];
  "desktop/computerControlState": [
    { sessionId: string },
    ComputerControlPublicState,
  ];
  "desktop/modelState": [
    {
      roles: Record<
        string,
        {
          models: {
            title: string;
            provider: string;
            apiBase?: string;
            origin?: "ssh";
            originName?: string;
          }[];
          selected: string | null;
        }
      >;
      autoCompact: { enabled: boolean; thresholdPercent: number };
      profiles: { id: string; title: string }[];
      selectedProfileId: string | null;
      save?: "saving" | "saved" | "failed";
    },
    void,
  ];
  insertAtCursor: [{ text: string }, void];
  copyText: [{ text: string }, void];
  acceptDiff: [AcceptOrRejectDiffPayload, void];
  rejectDiff: [AcceptOrRejectDiffPayload, void];
  "editTx/review": [{ txId: string; content: string }, void];
  "edit/sendPrompt": [
    {
      prompt: MessageContent;
      range: RangeInFileWithContents;
      sessionId: string;
    },
    void,
  ];
};

export type ToWebviewFromIdeProtocol = ToWebviewFromIdeOrCoreProtocol & {
  userInput: [{ input: string }, void];
  focusContinueInput: [undefined, void];
  "desktop/settleReview": [
    { sessionId: string; txId: string; workspaceId: string; accept: boolean },
    void,
  ];
  "desktop/selectModel": [{ role: string; title: string }, void];
  "desktop/planAction": [
    {
      sessionId: string;
      action: "start" | "acceptReview";
      taskId?: string;
      snapshot?: string;
    },
    void,
  ];
  "desktop/selectProfile": [{ id: string }, void];
  "desktop/setMode": [{ mode: string }, void];
  "desktop/updateSharedConfig": [Record<string, unknown>, void];
  "desktop/newConfig": [undefined, void];
  "desktop/computerControlStateChanged": [ComputerControlPublicState, void];
  "desktop/notice": [DesktopNotice, void];
  focusContinueInputWithoutClear: [undefined, void];
  highlightedCode: [HighlightedCodePayload, void];
  setCodeToEdit: [SetCodeToEditPayload, void];
  navigateTo: [{ path: string; toggle?: boolean }, void];

  focusContinueSessionId: [{ sessionId: string | undefined }, void];
  newSession: [undefined, void];
  updateApplyState: [ApplyState, void];
  exitEditMode: [undefined, void];
  focusEdit: [undefined, void];
};
