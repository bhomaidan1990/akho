import { EditorContent } from "@tiptap/react";
import type { Editor, JSONContent } from "@tiptap/react";
import {
  ContextProviderDescription,
  InputModifiers,
} from "@continuedev/shared";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import useUpdatingRef from "../../../hooks/useUpdatingRef";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { selectSelectedChatModel } from "../../../redux/slices/configSlice";
import { setComposerDraft } from "../../../redux/slices/sessionSlice";
import InputToolbar, { ToolbarOptions } from "../InputToolbar";
import {
  imageDescriptionModel,
  canAttachImages,
  shouldRejectImageFile,
  visionNotice,
} from "../visionSupport";
import { ComboBoxItem } from "../types";
import { DragOverlay } from "./components/DragOverlay";
import { InputBoxDiv } from "./components/StyledComponents";
import { useMainEditor } from "./MainEditorProvider";
import { TIPPY_DIV_ID } from "./constants";
import "./TipTapEditor.css";
import { createEditorConfig, getPlaceholderText } from "./utils/editorConfig";
import { insertImageFiles } from "./utils/insertImageFiles";
import { useEditorEventHandlers } from "./utils/keyHandlers";

export interface TipTapEditorProps {
  availableContextProviders: ContextProviderDescription[];
  availableSlashCommands: ComboBoxItem[];
  isMainInput: boolean;
  onEnter: (
    editorState: JSONContent,
    modifiers: InputModifiers,
    editor: Editor,
  ) => void;
  editorState?: JSONContent;
  toolbarOptions?: ToolbarOptions;
  placeholder?: string;
  historyKey: string;

  // TODO: This isn't actually used anywhere in this component, but it appears
  // to be pulled into some of our TipTap extensions.
  inputId: string;
}

function TipTapEditorInner(props: TipTapEditorProps) {
  const dispatch = useAppDispatch();
  const mainEditorContext = useMainEditor();

  const ideMessenger = useContext(IdeMessengerContext);

  const defaultModel = useAppSelector(selectSelectedChatModel);
  const chatModels = useAppSelector(
    (state) => state.config.config.modelsByRole.chat,
  );
  const imageDescriptionTitle = useAppSelector(
    (state) => state.config.config.experimental?.modelRoles?.imageDescription,
  );
  const supportsImages = canAttachImages(
    defaultModel,
    imageDescriptionModel(chatModels, imageDescriptionTitle),
  );
  const notice = visionNotice(
    defaultModel,
    imageDescriptionModel(chatModels, imageDescriptionTitle),
  );
  const hasUnseenImages = useAppSelector(
    (state) =>
      !!props.isMainInput &&
      !supportsImages &&
      (!!state.session.composerDraft.content?.some(
        (node) => node.type === "image",
      ) ||
        state.session.history.some(
          ({ message }) =>
            Array.isArray(message.content) &&
            message.content.some((part) => part.type === "imageUrl"),
        )),
  );
  const [imageRejectedCount, setImageRejectedCount] = useState(0);
  const onImageRejected = useCallback(() => {
    setImageRejectedCount((count) => count + 1);
  }, []);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const historyLength = useAppSelector((store) => store.session.history.length);
  const isInEdit = useAppSelector((store) => store.session.isInEdit);

  const { editor, onEnter } = createEditorConfig({
    props,
    ideMessenger,
    dispatch,
    onImageRejected,
  });

  // Keep the unsent prompt and its context attachments scoped to the active chat.
  useEffect(() => {
    if (!props.isMainInput || !editor) {
      return;
    }
    const handleUpdate = ({ editor: updatedEditor }: { editor: Editor }) => {
      dispatch(setComposerDraft(updatedEditor.getJSON()));
    };
    editor.on("update", handleUpdate);
    return () => {
      editor.off("update", handleUpdate);
    };
  }, [dispatch, editor, props.isMainInput]);

  // Register the main editor with the provider
  useEffect(() => {
    if (props.isMainInput && editor && !editor.isDestroyed) {
      mainEditorContext.setMainEditor(editor);
      mainEditorContext.setInputId(props.inputId);
      mainEditorContext.onEnterRef.current = onEnter;
    }
  }, [
    editor,
    props.isMainInput,
    props.inputId,
    mainEditorContext,
    onEnter,
    isStreaming,
  ]);

  const [shouldHideToolbar, setShouldHideToolbar] = useState(true);
  // Composer height behavior: writing height while focused, a bit
  // smaller after send or when clicking outside. Draft text is kept;
  // the editor scrolls internally while shrunk.
  const [composerFocused, setComposerFocused] = useState(false);
  const composerFocusedRef = useRef(false);
  const setFocused = useCallback((focused: boolean) => {
    composerFocusedRef.current = focused;
    setComposerFocused(focused);
  }, []);
  useEffect(() => {
    if (isStreaming && props.isMainInput) {
      setFocused(false);
    }
  }, [isStreaming, props.isMainInput, setFocused]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    const placeholder = getPlaceholderText(props.placeholder, historyLength);
    const placeholderExt = editor.extensionManager.extensions.find(
      (e) => e.name === "placeholder",
    ) as any;
    if (placeholderExt) {
      placeholderExt.options["placeholder"] = placeholder;
      editor.view.dispatch(editor.state.tr);
    }
  }, [editor, props.placeholder, historyLength]);

  useEffect(() => {
    if (isInEdit) {
      setShouldHideToolbar(false);
    }
  }, [isInEdit]);

  const editorFocusedRef = useUpdatingRef(editor?.isFocused, [editor]);

  useEffect(() => {
    if (props.isMainInput && !editor?.isDestroyed) {
      /**
       * I have a strong suspicion that many of the other focus
       * commands are redundant, especially the ones inside
       * useTimeout.
       */
      editor?.commands.focus();
    }
  }, [props.isMainInput, editor]);

  // Re-focus main input after done generating
  useEffect(() => {
    if (
      editor &&
      !editor.isDestroyed &&
      !isStreaming &&
      props.isMainInput &&
      composerFocusedRef.current &&
      document.hasFocus()
    ) {
      editor.commands.focus(undefined, { scrollIntoView: false });
    }
  }, [props.isMainInput, isStreaming, editor]);

  // Recovery mechanism: ensure historical inputs regain editability when streaming ends
  useEffect(() => {
    if (!isStreaming && !props.isMainInput && editor) {
      // Small delay to ensure editor state has settled after streaming transition
      const timeoutId = setTimeout(() => {
        if (editor && !editor.isDestroyed) {
          // Force re-enable the editor
          editor.setOptions({ editable: true });
          // Trigger view update to refresh editor state
          editor.view.dispatch(editor.state.tr);
        }
      }, 100);

      return () => clearTimeout(timeoutId);
    }
  }, [isStreaming, props.isMainInput]);

  const [showDragOverMsg, setShowDragOverMsg] = useState(false);

  const [activeKey, setActiveKey] = useState<string | null>(null);

  const insertCharacterWithWhitespace = useCallback(
    (char: string) => {
      if (!editor) {
        return;
      }
      const text = editor.getText();
      if (!text.endsWith(char)) {
        if (text.length > 0 && !text.endsWith(" ")) {
          editor.commands.insertContent(` ${char}`);
        } else {
          editor.commands.insertContent(char);
        }
      }
    },
    [editor],
  );

  const { handleKeyUp, handleKeyDown } = useEditorEventHandlers({
    editor,
    editorFocusedRef,
    setActiveKey,
  });

  const blurTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelBlurTimeout = useCallback(() => {
    if (blurTimeout.current) {
      clearTimeout(blurTimeout.current);
      blurTimeout.current = null;
    }
  }, [blurTimeout]);

  const handleBlur = useCallback(
    (e: React.FocusEvent) => {
      if (isInEdit) {
        return;
      }
      // Check if the new focus target is within our InputBoxDiv
      const currentTarget = e.currentTarget;
      const relatedTarget = e.relatedTarget as Node | null;

      if (relatedTarget && currentTarget?.contains(relatedTarget)) {
        return;
      }
      // Otherwise give e.g. listboxes a chance to cancel the hiding
      blurTimeout.current = setTimeout(() => {
        setShouldHideToolbar(true);
        setFocused(false);
      }, 100);
    },
    [isInEdit, blurTimeout, setFocused],
  );

  const handleFocus = useCallback(() => {
    cancelBlurTimeout();
    setShouldHideToolbar(false);
    setFocused(true);
  }, [cancelBlurTimeout, setFocused]);

  return (
    <InputBoxDiv
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      className={
        !props.isMainInput && shouldHideToolbar
          ? "cursor-pointer"
          : "cursor-text"
      }
      onClick={() => {
        editor?.commands.focus();
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setShowDragOverMsg(true);
      }}
      onDragLeave={(e) => {
        if (e.relatedTarget === null) {
          if (e.shiftKey) {
            setShowDragOverMsg(false);
          } else {
            setTimeout(() => setShowDragOverMsg(false), 2000);
          }
        }
      }}
      onDragEnter={() => {
        setShowDragOverMsg(true);
      }}
      onDrop={(event) => {
        setShowDragOverMsg(false);
        event.preventDefault();
        const dropped = Array.from(event.dataTransfer.files ?? []);
        if (
          dropped.some((file) => shouldRejectImageFile(file, supportsImages))
        ) {
          onImageRejected();
          return;
        }
        if (!supportsImages) {
          return;
        }
        if (editor) {
          void insertImageFiles(ideMessenger, editor.view, dropped);
        }
      }}
    >
      <div className="px-2.5 pb-1 pt-2">
        {hasUnseenImages && (
          <div
            role="status"
            data-testid="unseen-images-notice"
            className="pb-1 text-xs text-warning"
          >
            Attached images are not sent to this model. {notice}
          </div>
        )}
        <EditorContent
          data-composer-focused={
            props.isMainInput ? composerFocused : undefined
          }
          style={
            props.isMainInput
              ? {
                  minHeight: composerFocused ? 56 : 28,
                  maxHeight: composerFocused ? "70vh" : 28,
                }
              : undefined
          }
          className={`scroll-container overflow-y-scroll transition-[min-height,max-height] duration-200 motion-reduce:transition-none ${props.isMainInput ? "max-h-[70vh]" : ""}`}
          spellCheck={false}
          editor={editor}
          onClick={(event) => {
            event.stopPropagation();
          }}
        />
        <InputToolbar
          isMainInput={props.isMainInput}
          toolbarOptions={props.toolbarOptions}
          activeKey={activeKey}
          hidden={shouldHideToolbar && !props.isMainInput}
          onAddContextItem={() => insertCharacterWithWhitespace("@")}
          onEnter={onEnter}
          onImageFilesSelected={(files) => {
            if (
              files.some((file) => shouldRejectImageFile(file, supportsImages))
            ) {
              onImageRejected();
              return;
            }
            if (editor) {
              void insertImageFiles(ideMessenger, editor.view, files);
            }
          }}
          disabled={isStreaming}
        />
      </div>

      {showDragOverMsg && supportsImages && (
        <DragOverlay show={showDragOverMsg} setShow={setShowDragOverMsg} />
      )}
      {showDragOverMsg && !supportsImages && notice && (
        <div
          role="status"
          className="pointer-events-none absolute inset-x-2 top-2 z-10 rounded border border-solid border-description bg-vsc-input-background px-2 py-1 text-xs text-description"
        >
          {notice}
        </div>
      )}
      {imageRejectedCount > 0 && notice && (
        <div
          key={imageRejectedCount}
          role="status"
          aria-live="assertive"
          data-testid="image-rejected-notice"
          className="sr-only"
        >
          Image was not attached. {notice}
        </div>
      )}
      <div id={TIPPY_DIV_ID} className="fixed z-50" />
    </InputBoxDiv>
  );
}

function toolbarOptionsEqual(a?: ToolbarOptions, b?: ToolbarOptions) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.hideAddContext === b.hideAddContext &&
    a.hideImageUpload === b.hideImageUpload &&
    a.hideUseCodebase === b.hideUseCodebase &&
    a.hideSelectModel === b.hideSelectModel &&
    a.enterText === b.enterText
  );
}

const MemoInner = memo(
  TipTapEditorInner,
  (prev, next) =>
    prev.isMainInput === next.isMainInput &&
    prev.placeholder === next.placeholder &&
    prev.historyKey === next.historyKey &&
    prev.inputId === next.inputId &&
    toolbarOptionsEqual(prev.toolbarOptions, next.toolbarOptions) &&
    (prev.availableContextProviders?.length || 0) ===
      (next.availableContextProviders?.length || 0) &&
    (prev.availableSlashCommands?.length || 0) ===
      (next.availableSlashCommands?.length || 0),
);

export function TipTapEditor(props: TipTapEditorProps) {
  return (
    <div className="relative w-full">
      <MemoInner {...props} />
    </div>
  );
}
