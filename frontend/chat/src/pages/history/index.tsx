import { ArrowLeftIcon, PlusIcon } from "@heroicons/react/24/outline";
import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { History } from "../../components/History";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { newSession } from "../../redux/slices/sessionSlice";
import { saveCurrentSession } from "../../redux/thunks/session";
import { getFontSize } from "../../util";

export default function HistoryPage() {
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const showDialog = useAppSelector((state) => state.ui.showDialog);

  const goBack = () => navigate("/");

  const startNewChat = async () => {
    try {
      await dispatch(
        saveCurrentSession({ openNewSession: false, generateTitle: true }),
      ).unwrap();
    } catch (error) {
      console.error("Failed to save session before new chat", error);
    }
    dispatch(newSession());
    navigate("/");
  };

  // Escape leaves history (unless a modal is open — its own Escape closes
  // the modal first and must not also navigate away).
  useEffect(() => {
    if (showDialog) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        navigate("/");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate, showDialog]);

  return (
    <div
      className="flex flex-1 flex-col overflow-auto"
      style={{ fontSize: getFontSize() }}
    >
      <header className="sticky top-0 z-20 flex items-center gap-2 border border-x-0 border-b border-t-0 border-solid border-command-border bg-inherit px-3 py-3.5">
        <button
          type="button"
          data-testid="history-back"
          aria-label="Back to chat"
          title="Back to chat (Esc)"
          onClick={goBack}
          className="flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-foreground hover:brightness-125"
        >
          <ArrowLeftIcon aria-hidden="true" className="h-3.5 w-3.5" />
          <span>Back</span>
        </button>
        <h1 className="m-0 flex-1 text-sm font-bold">History</h1>
        <button
          type="button"
          data-testid="history-new-chat"
          aria-label="New chat"
          title="New chat"
          onClick={() => void startNewChat()}
          className="flex cursor-pointer items-center gap-1 rounded-md border border-solid border-vsc-input-border bg-transparent px-2 py-1 text-foreground hover:brightness-125"
        >
          <PlusIcon aria-hidden="true" className="h-3.5 w-3.5" />
          New chat
        </button>
      </header>
      <History />
    </div>
  );
}
