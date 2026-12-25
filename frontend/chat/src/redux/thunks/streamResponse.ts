import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { JSONContent } from "@tiptap/core";
import { InputModifiers } from "@continuedev/shared";

import { v4 as uuidv4 } from "uuid";
import { resolveEditorContent } from "../../components/mainInput/TipTapEditor/utils/resolveEditorContent";
import { selectSelectedChatModel } from "../slices/configSlice";
import {
  resetNextCodeBlockToApplyIndex,
  setRunModelKey,
  submitEditorAndInitAtIndex,
  updateHistoryItemAtIndex,
} from "../slices/sessionSlice";
import { pinnedThunk } from "../sessionScope";
import { ThunkApiType } from "../store";
import {
  compactCurrentHistory,
  isCompactCommand,
  shouldAutoCompactBeforeSend,
} from "./compactBeforeSend";
import { streamNormalInput } from "./streamNormalInput";
import { streamThunkWrapper } from "./streamThunkWrapper";
import { updateFileSymbolsFromFiles } from "./updateFileSymbols";

export const streamResponseThunk = pinnedThunk(
  createAsyncThunk<
    void,
    {
      editorState: JSONContent;
      modifiers: InputModifiers;
      index?: number;
      hiddenFromDisplay?: boolean;
    },
    ThunkApiType
  >(
    "chat/streamResponse",
    async (
      { editorState, modifiers, index, hiddenFromDisplay },
      { dispatch, extra, getState },
    ) => {
      await dispatch(
        streamThunkWrapper(async () => {
          const state = getState();
          const selectedChatModel = selectSelectedChatModel(state);
          const inputIndex = index ?? state.session.history.length; // Either given index or concat to end

          if (!selectedChatModel) {
            throw new Error("No chat model selected");
          }

          // Built-in /compact and auto-compaction run before the new message
          // is appended, so the summary covers the previous conversation and
          // the new message continues from it. Only for fresh sends, not
          // edit/regenerate at an index.
          if (index === undefined) {
            const userSlashNames = (
              state.config.config.slashCommands ?? []
            ).map((cmd) => cmd.name);
            if (isCompactCommand(editorState, userSlashNames)) {
              await compactCurrentHistory({
                dispatch,
                ideMessenger: extra.ideMessenger,
                getState,
                trigger: "slash",
              });
              return;
            }
            if (shouldAutoCompactBeforeSend(state)) {
              // Failure is non-fatal: sending continues with pruning fallback.
              await compactCurrentHistory({
                dispatch,
                ideMessenger: extra.ideMessenger,
                getState,
                trigger: "auto",
              });
              if (getState().session.id !== state.session.id) return;
            }
          }

          dispatch(setRunModelKey(modelSelectionKey(selectedChatModel)));
          dispatch(
            submitEditorAndInitAtIndex({
              index: index ?? getState().session.history.length,
              editorState,
            }),
          );

          dispatch(resetNextCodeBlockToApplyIndex());

          const defaultContextProviders =
            state.config.config.experimental?.defaultContext ?? [];

          // Resolve context providers and construct new history
          const { selectedContextItems, selectedCode, content } =
            await resolveEditorContent({
              editorState,
              modifiers,
              ideMessenger: extra.ideMessenger,
              defaultContextProviders,
              availableSlashCommands: state.config.config.slashCommands,
              dispatch,
              getState,
            });

          // symbols for both context items AND selected codeblocks
          const filesForSymbols = [
            ...selectedContextItems
              .filter((item) => item.uri?.type === "file" && item?.uri?.value)
              .map((item) => item.uri!.value),
            ...selectedCode.map((rif) => rif.filepath),
          ];
          void dispatch(updateFileSymbolsFromFiles(filesForSymbols));

          dispatch(
            updateHistoryItemAtIndex({
              index: inputIndex,
              updates: {
                message: {
                  role: "user",
                  content,
                  id: uuidv4(),
                },
                contextItems: selectedContextItems,
                hiddenFromDisplay,
              },
            }),
          );

          const paragraph = editorState.content?.[0];
          const input = paragraph?.content?.[0];
          const composerText =
            state.ui.memoryEnabled &&
            modifiers.fromComposer &&
            editorState.content?.length === 1 &&
            paragraph?.type === "paragraph" &&
            paragraph.content?.length === 1 &&
            input?.type === "text" &&
            !input.marks?.length
              ? input.text?.trim()
              : undefined;
          unwrapResult(
            await dispatch(
              streamNormalInput({
                ...(composerText ? { composerText } : {}),
              }),
            ),
          );
        }),
      );
    },
  ),
);
