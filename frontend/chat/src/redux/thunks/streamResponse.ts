import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { JSONContent } from "@tiptap/core";
import { InputModifiers } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import type { InternalToolCallOptions } from "@continuedev/shared";

import { v4 as uuidv4 } from "uuid";
import { resolveEditorContent } from "../../components/mainInput/TipTapEditor/utils/resolveEditorContent";
import { selectSelectedChatModel } from "../slices/configSlice";
import {
  beginPlanAssessment,
  clearPlanAssessment,
  offerPlanAssessment,
  resetNextCodeBlockToApplyIndex,
  routePlanAssessment,
  setMode,
  setRunModelKey,
  setUserNotice,
  submitEditorAndInitAtIndex,
  updateHistoryItemAtIndex,
} from "../slices/sessionSlice";
import {
  assessmentPrompt,
  explainAgentRoute,
  parseComplexityAssessment,
  planDecisionGate,
  planOffered,
} from "../../util/planAssessment";
import { resolvePlanSwitchPreference } from "../../util/planSuggestion";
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
      /** Force one application-selected tool call through normal tool policy and approval. */
      directToolCall?: {
        name: BuiltInToolNames;
        arguments: string;
        internalOptions?: InternalToolCallOptions;
      };
      /** Internal task dispatch may consume its result without a parent-model continuation. */
      suppressToolContinuation?: boolean;
    },
    ThunkApiType
  >(
    "chat/streamResponse",
    async (
      {
        editorState,
        modifiers,
        index,
        hiddenFromDisplay,
        directToolCall,
        suppressToolContinuation,
      },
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

          const { selectedContextItems, selectedCode, content } =
            await resolveEditorContent({
              editorState,
              ideMessenger: extra.ideMessenger,
              availableSlashCommands: state.config.config.slashCommands,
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
                ...(hiddenFromDisplay !== undefined
                  ? { hiddenFromDisplay }
                  : {}),
              },
            }),
          );

          // After-send Plan assessment: prompt is in chat, execution
          // held before streamNormalInput, so zero tools run before
          // the decision. Explicit Plan/Edit mode is respected.
          const assessState = getState();
          const preference = resolvePlanSwitchPreference(
            assessState.config.config.ui,
          );
          if (
            index === undefined &&
            assessState.session.mode === "agent" &&
            preference !== "never" &&
            (!assessState.session.plan ||
              assessState.session.plan.status === "completed")
          ) {
            const turnId = uuidv4();
            dispatch(beginPlanAssessment({ turnId }));
            try {
              const promptText =
                typeof content === "string" ? content : JSON.stringify(content);
              let assessment;
              for (let attempt = 0; attempt < 2 && !assessment; attempt++) {
                const result = await extra.ideMessenger.request(
                  "llm/complete",
                  {
                    prompt:
                      assessmentPrompt(promptText) +
                      (attempt
                        ? "\nPrevious reply was not valid schema JSON. Reply with the JSON object only."
                        : ""),
                    completionOptions: { maxTokens: 400, temperature: 0 },
                    title: selectedChatModel.title,
                  },
                );
                if (result.status === "success") {
                  assessment = parseComplexityAssessment(result.content);
                }
              }
              if (assessment && planOffered(assessment)) {
                if (preference === "always") {
                  dispatch(routePlanAssessment({ turnId, decision: "plan" }));
                  dispatch(setMode("plan"));
                  dispatch(
                    setUserNotice({
                      level: "info",
                      message: `Plan selected automatically by your Always preference. ${assessment.rationale}`,
                    }),
                  );
                } else {
                  dispatch(
                    offerPlanAssessment({
                      turnId,
                      rationale: assessment.rationale,
                      estimatedSteps: assessment.estimatedSteps,
                      subtaskOutline: assessment.subtaskOutline,
                    }),
                  );
                  const decision = await planDecisionGate.wait(turnId, 10_000);
                  dispatch(routePlanAssessment({ turnId, decision }));
                  if (decision === "plan") {
                    dispatch(setMode("plan"));
                  } else {
                    dispatch(
                      setUserNotice({
                        level: "info",
                        message:
                          "Continuing in Agent: the Plan suggestion was skipped or the 10-second choice window expired. No plan workers were started.",
                      }),
                    );
                  }
                }
              } else {
                dispatch(routePlanAssessment({ turnId, decision: "agent" }));
                dispatch(
                  setUserNotice({
                    level: "info",
                    message: assessment
                      ? explainAgentRoute(assessment)
                      : "Continuing in Agent: the complexity assessment did not return valid structured output. The normal Agent tool and approval policy remains in effect.",
                  }),
                );
              }
            } catch {
              // Assessment failure never blocks chat or changes Agent permissions.
              dispatch(routePlanAssessment({ turnId, decision: "agent" }));
              dispatch(
                setUserNotice({
                  level: "info",
                  message:
                    "Continuing in Agent: the complexity assessment could not be completed. The normal Agent tool and approval policy remains in effect.",
                }),
              );
            } finally {
              dispatch(clearPlanAssessment({ turnId }));
            }
            if (getState().session.id !== state.session.id) return;
          }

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
                ...(directToolCall ? { directToolCall } : {}),
                ...(suppressToolContinuation
                  ? { suppressToolContinuation }
                  : {}),
              }),
            ),
          );
        }),
      );
    },
  ),
);
