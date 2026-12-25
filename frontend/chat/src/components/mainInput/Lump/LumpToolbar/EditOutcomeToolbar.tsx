import { useAppSelector } from "../../../../redux/hooks";
import AcceptRejectDiffButtons from "../../../AcceptRejectDiffButtons";
import { useMainEditor } from "../../TipTapEditor/MainEditorProvider";

export function EditOutcomeToolbar() {
  const editApplyState = useAppSelector(
    (store) => store.editModeState.applyState,
  );
  const { mainEditor } = useMainEditor();

  return (
    <div className="flex items-center justify-between py-0.5 text-xs text-description-muted">
      <div className="rounded bg-badge px-1.5">
        <span>{`${editApplyState.numDiffs} diff${editApplyState.numDiffs !== 1 ? "s" : ""}`}</span>
      </div>
      <AcceptRejectDiffButtons
        applyStates={[editApplyState]}
        onAcceptOrReject={async (outcome) => {
          if (outcome === "rejectDiff") mainEditor?.commands.focus();
        }}
      />
    </div>
  );
}
