// Manual /compact and auto-compaction before sending the next message.
// Design adapted from aaif-goose/goose (Apache-2.0) smart context
// management; reimplemented for Continue.

import { JSONContent } from "@tiptap/react";
import {
  countMessagesSinceSummary,
  effectiveContextPercentage,
  resolveAutoCompactSettings,
  shouldAutoCompact,
} from "@continuedev/shared/util/compactionPolicy";
import { setCompactionLoading } from "../slices/sessionSlice";
import { AppDispatch, RootState } from "../store";
import { autosaveCurrentSession, loadSession } from "./session";

/** Plain text of the editor doc, plus any slash prompt-block name. */
export function editorTextAndSlash(editorState: JSONContent): {
  text: string;
  slashCommandName?: string;
} {
  let slashCommandName: string | undefined;
  const texts: string[] = [];
  const walk = (node: JSONContent) => {
    if (node.type === "prompt-block" || node.type === "slashCommand") {
      slashCommandName =
        node.attrs?.item?.name ?? node.attrs?.name ?? slashCommandName;
    }
    if (typeof node.text === "string") {
      texts.push(node.text);
    }
    node.content?.forEach(walk);
  };
  walk(editorState);
  return { text: texts.join("").trim(), slashCommandName };
}

export function isCompactCommand(
  editorState: JSONContent,
  userDefinedSlashNames: string[],
): boolean {
  // A user-defined /compact prompt wins over the built-in.
  if (userDefinedSlashNames.includes("compact")) {
    return false;
  }
  const { text, slashCommandName } = editorTextAndSlash(editorState);
  return slashCommandName === "compact" || text === "/compact";
}

/**
 * ideMessenger.request resolves with {status:"error"} instead of throwing.
 * Throw here so callers do not reload/continue as if compaction succeeded
 * (silent /compact no-op).
 */
export function assertCompactRequestSucceeded(result: any): void {
  if (result?.status === "error") {
    throw new Error(result.error ?? "Compaction failed");
  }
}

export function currentContextPercentage(state: RootState): number | undefined {
  const model = state.config.config.selectedModelByRole?.chat;
  return effectiveContextPercentage({
    storedPercentage: state.session.contextPercentage,
    breakdown: state.session.contextBreakdown,
    currentWindow: model?.effectiveContextLength ?? model?.contextLength,
  });
}

export function shouldAutoCompactBeforeSend(state: RootState): boolean {
  const history = state.session.history;
  return shouldAutoCompact({
    contextPercentage: currentContextPercentage(state),
    settings: resolveAutoCompactSettings(state.config.config.experimental),
    historyLength: history.length,
    messagesSinceSummary: countMessagesSinceSummary(history),
  });
}

/**
 * Compact the whole current history via core and reload the session so the
 * summary (and dimmed originals) are visible. Returns false on failure;
 * callers continue with normal sending (pruning is the fallback).
 */
export async function compactCurrentHistory(args: {
  dispatch: AppDispatch;
  ideMessenger: {
    request: (type: "conversation/compact", data: any) => Promise<any>;
  };
  getState: () => RootState;
  trigger: "auto" | "slash";
}): Promise<boolean> {
  const { dispatch, ideMessenger, getState, trigger } = args;
  const session = getState().session;
  const index = session.history.length - 1;
  if (index < 0) {
    return false;
  }
  dispatch(setCompactionLoading({ index, loading: true }));
  try {
    await dispatch(autosaveCurrentSession()).unwrap();
    const result = await ideMessenger.request("conversation/compact", {
      index,
      sessionId: session.id,
      trigger,
    });
    assertCompactRequestSucceeded(result);
    await dispatch(
      loadSession({ sessionId: session.id, saveCurrentSession: false }),
    );
    return true;
  } catch (error) {
    console.error(
      `Error ${trigger}-compacting conversation:`,
      error instanceof Error ? error.message : error,
    );
    return false;
  } finally {
    dispatch(setCompactionLoading({ index, loading: false }));
  }
}
