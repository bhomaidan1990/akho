import { useNavigate } from "react-router-dom";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { exitEdit } from "../../redux/thunks/edit";
import { loadSession } from "../../redux/thunks/session";
import { ROUTES } from "../../util/navigation";

export function SourceChatLink({
  sessionId,
  title,
  label: fixedLabel,
}: {
  sessionId: string;
  title?: string;
  label?: string;
}) {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const currentId = useAppSelector((state) => state.session.id);
  const knownTitle = useAppSelector(
    (state) =>
      state.session.allSessionMetadata.find(
        (session) => session.sessionId === sessionId,
      )?.title,
  );
  const chatTitle = knownTitle ?? title;

  const open = async () => {
    await dispatch(exitEdit({}));
    if (sessionId !== currentId)
      await dispatch(loadSession({ sessionId, saveCurrentSession: true }));
    navigate(ROUTES.HOME);
  };

  return (
    <button
      type="button"
      className="cursor-pointer border-none bg-transparent p-0 text-left text-xs text-description-muted underline [font-family:inherit] hover:text-link"
      onClick={() => void open()}
    >
      {fixedLabel ?? (chatTitle ? `From "${chatTitle}"` : "Open source chat")}
    </button>
  );
}
