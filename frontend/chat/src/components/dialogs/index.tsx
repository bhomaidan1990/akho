import { XMarkIcon } from "@heroicons/react/24/outline";
import React, { isValidElement, useEffect, useRef, type JSX } from "react";
import ReactMarkdown from "react-markdown";
import styled from "styled-components";
import {
  CloseButton,
  defaultBorderRadius,
  vscBackground,
  vscForeground,
} from "..";

interface TextDialogProps {
  showDialog: boolean;
  onEnter: () => void;
  onClose: () => void;
  message?: string | JSX.Element;
}

const ScreenCover = styled.div`
  position: fixed;
  width: 100%;
  height: 100%;
  background-color: rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(0.5px);
  z-index: 100000;
  flex-direction: column;
`;

const DialogContainer = styled.div`
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  color: ${vscForeground};
  background-color: ${vscBackground};
  border-radius: ${defaultBorderRadius};
  display: flex;
  flex-direction: column;
  box-shadow: 0 0 10px rgba(0, 0, 0, 0.5);
  word-wrap: break-word;
`;

const TextDialog = (props: TextDialogProps) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const { showDialog } = props;
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  // Escape must close the modal (e.g. Context X-Ray) no matter where focus
  // is — previously the handler sat on a never-focused cover div, so Escape
  // typed in the composer behind the modal did nothing.
  useEffect(() => {
    if (!showDialog) {
      return;
    }
    const opener = document.activeElement as HTMLElement | null;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab" && containerRef.current) {
        const focusable = containerRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        const inside =
          active !== containerRef.current &&
          containerRef.current.contains(active);
        if (!inside || active === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    containerRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      opener?.focus();
    };
  }, [showDialog]);

  useEffect(() => {
    const heading = containerRef.current?.querySelector("h1, h2, h3");
    containerRef.current?.setAttribute(
      "aria-label",
      heading?.textContent || "Dialog",
    );
  });

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      props.onClose();
    }
  };

  if (!isValidElement(props.message) && typeof props.message !== "string") {
    return null;
  }

  return (
    <ScreenCover
      onClick={props.onClose}
      hidden={!props.showDialog}
      onKeyDown={handleKeyDown}
      tabIndex={-1}
    >
      <DialogContainer
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        className="no-scrollbar max-h-[95%] w-[92%] max-w-[600px] overflow-auto outline-none xs:w-[90%] sm:w-[88%] md:w-[80%]"
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        <CloseButton
          type="button"
          aria-label="Close dialog"
          title="Close (Esc)"
          data-testid="dialog-close"
          onClick={props.onClose}
        >
          <XMarkIcon
            aria-hidden="true"
            className="z-50 h-5 w-5 hover:brightness-125"
          />
        </CloseButton>

        {typeof props.message === "string" ? (
          <ReactMarkdown>{props.message || ""}</ReactMarkdown>
        ) : !React.isValidElement(props.message) ? null : (
          props.message
        )}
      </DialogContainer>
    </ScreenCover>
  );
};

export default TextDialog;
