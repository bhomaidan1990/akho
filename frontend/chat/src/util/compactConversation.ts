import { useContext } from "react";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import {
  setCompactionLoading,
  deleteCompaction,
} from "../redux/slices/sessionSlice";
import { pinToSession } from "../redux/sessionScope";
import { AppThunkDispatch } from "../redux/store";
import { assertCompactRequestSucceeded } from "../redux/thunks/compactBeforeSend";
import {
  autosaveCurrentSession,
  loadSession,
  saveCurrentSession,
} from "../redux/thunks/session";

export const useCompactConversation = () => {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const currentSessionId = useAppSelector((state) => state.session.id);

  return async (
    index: number,
    trigger: "manual" | "auto" | "slash" = "manual",
  ) => {
    if (!currentSessionId) {
      return;
    }

    await dispatch(
      pinToSession(async (dispatch: AppThunkDispatch) => {
        try {
          // Set loading state
          dispatch(setCompactionLoading({ index, loading: true }));

          // Core compacts the persisted session; make sure it is current.
          await dispatch(autosaveCurrentSession()).unwrap();

          const result = await ideMessenger.request("conversation/compact", {
            index,
            sessionId: currentSessionId,
            trigger,
          });
          assertCompactRequestSucceeded(result);

          // Reload the current session to refresh the conversation state
          await dispatch(
            loadSession({
              sessionId: currentSessionId,
              saveCurrentSession: false,
            }),
          );
        } catch (error) {
          console.error("Error compacting conversation:", error);
        } finally {
          // Clear loading state
          dispatch(setCompactionLoading({ index, loading: false }));
        }
      }, currentSessionId),
    );
  };
};

export const useDeleteCompaction = () => {
  const dispatch = useAppDispatch();

  return (index: number) => {
    // Update local state and save to persistence
    dispatch(deleteCompaction(index));
    dispatch(
      saveCurrentSession({
        openNewSession: false,
        generateTitle: false,
      }),
    );
  };
};
