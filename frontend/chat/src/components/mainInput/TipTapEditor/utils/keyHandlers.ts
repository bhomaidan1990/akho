import { Editor } from "@tiptap/react";
import { KeyboardEvent, useRef } from "react";
import { isDesktopShell, isMetaEquivalentKeyPressed } from "../../../../util";
import { handleVSCMetaKeyIssues } from "../../util/handleMetaKeyIssues";

/**
 * Desktop Electron handles Ctrl+C, Ctrl+V, Ctrl+X, Ctrl+Z natively
 * through the Edit menu roles. Intercepting them here and calling
 * document.execCommand("paste") breaks paste, because Chromium
 * blocks scripted paste. Only the browser build needs the
 * manual workarounds below.
 */
export function shouldInterceptMetaKeys(): boolean {
  return !isDesktopShell();
}

export function useEditorEventHandlers(options: {
  editor: Editor | null;
  editorFocusedRef: React.MutableRefObject<boolean | undefined>;
  setActiveKey: (key: string | null) => void;
}) {
  const { editor, editorFocusedRef, setActiveKey } = options;
  const metaActiveRef = useRef(false);

  /**
   * This handles various issues with meta key actions
   * - In VS Code, while working with .ipynb files there is a problem where copy/paste/cut will affect
   *   the actual notebook cells, even when performing them in our GUI
   */
  const handleKeyDown = async (e: KeyboardEvent<HTMLDivElement>) => {
    if (!editor) {
      return;
    }

    if (!editorFocusedRef?.current || !isMetaEquivalentKeyPressed(e)) return;

    // Only set activeKey for Meta/Control/Alt to drive toolbar highlighting
    if (e.key === "Meta" || e.key === "Control" || e.key === "Alt") {
      setActiveKey(e.key);
      metaActiveRef.current = true;
    }

    if (!shouldInterceptMetaKeys()) {
      return;
    }
    await handleVSCMetaKeyIssues(e, editor);
  };

  const handleKeyUp = () => {
    if (metaActiveRef.current) {
      setActiveKey(null);
      metaActiveRef.current = false;
    }
  };

  return { handleKeyDown, handleKeyUp };
}
