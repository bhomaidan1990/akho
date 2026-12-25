// src/components/ThinkingBlockPeek.tsx
import { ChevronDownIcon } from "@heroicons/react/24/outline";
import { ChevronUpIcon } from "@heroicons/react/24/solid";
import { ChatHistoryItem } from "@continuedev/shared";
import { useEffect, useState } from "react";
import styled from "styled-components";

import { AnimatedEllipsis } from "../../AnimatedEllipsis";
import { CopyIconButton } from "../../gui/CopyIconButton";
import { BrainIcon } from "../../svg/BrainIcon";
import StyledMarkdownPreview from "../../StyledMarkdownPreview";
import { Button } from "../../ui";
import { isDesktopShell } from "../../../util";

const MarkdownWrapper = styled.div`
  & > div > *:first-child {
    margin-top: 0 !important;
  }
`;

interface ThinkingBlockPeekProps {
  content: string;
  redactedThinking?: string;
  index: number;
  prevItem: ChatHistoryItem | null;
  inProgress?: boolean;
  signature?: string;
  tokens?: number;
}

function ThinkingBlockPeek({
  content,
  redactedThinking,
  index,
  prevItem,
  inProgress,
  tokens,
}: ThinkingBlockPeekProps) {
  const [open, setOpen] = useState(false);
  const [startTime, setStartTime] = useState<number | null>(null);
  const [elapsedTime, setElapsedTime] = useState<string>("");
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (!inProgress) return;
    const started = Date.now();
    setSeconds(0);
    const timer = setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [inProgress]);

  const duplicateRedactedThinkingBlock =
    prevItem &&
    prevItem.message.role === "thinking" &&
    redactedThinking &&
    prevItem.message.redactedThinking;

  useEffect(() => {
    if (inProgress) {
      setStartTime(Date.now());
      setElapsedTime("");
    } else if (startTime) {
      const endTime = Date.now();
      const diff = endTime - startTime;
      const diffString = `${(diff / 1000).toFixed(1)}s`;
      setElapsedTime(diffString);
    }
  }, [inProgress]);

  const desktop = isDesktopShell();
  if (duplicateRedactedThinkingBlock) {
    return null;
  }
  if (desktop) {
    const label = redactedThinking
      ? "Redacted thinking"
      : inProgress
        ? `Thinking ${seconds}s`
        : elapsedTime
          ? `Thought for ${elapsedTime.replace(/\.0s$/, "s")}`
          : "Thought";
    return (
      <div className="thinking-card">
        <button
          type="button"
          data-testid="thinking-block-peek"
          aria-expanded={open}
          aria-controls={`thinking-block-content-${index}`}
          onClick={() => setOpen(!open)}
        >
          <ChevronDownIcon aria-hidden="true" />
          <BrainIcon
            className={`text-violet-500 ${inProgress ? "animate-pulse" : ""}`}
          />
          <span className={inProgress ? "shimmer-text" : undefined}>
            {label}
          </span>
          {!open && !inProgress && !redactedThinking && (
            <span className="thinking-card-preview" aria-hidden="true">
              {content.trim()}
            </span>
          )}
        </button>
        {!open && inProgress && !redactedThinking && (
          <div className="thinking-card-live" data-testid="thinking-live">
            <div>{content.trimEnd().slice(-1200)}</div>
          </div>
        )}
        <div
          id={`thinking-block-content-${index}`}
          className="thinking-card-body"
          hidden={!open}
        >
          {open && !redactedThinking && (
            <span data-testid="thinking-copy">
              <CopyIconButton text={content} label="Copy thinking" />
            </span>
          )}
          {redactedThinking ? (
            "Thinking content redacted due to safety reasons."
          ) : (
            <StyledMarkdownPreview
              isRenderingInStepContainer
              useParentBackgroundColor
              source={content}
              itemIndex={index}
            />
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="thread-message">
      <div className="mt-1 flex flex-col px-4">
        <div>
          <Button
            variant="outline"
            className="flex-0 m-0 mb-2 flex min-w-0 cursor-pointer flex-row items-center gap-1.5 rounded-full border-[0.5px] border-solid border-border px-3 text-xs text-description transition-colors duration-200 ease-in-out hover:brightness-125"
            data-testid="thinking-block-peek"
            aria-expanded={open}
            aria-controls={`thinking-block-content-${index}`}
            onClick={() => setOpen(!open)}
          >
            <BrainIcon
              data-testid="thinking-brain-icon"
              className={`h-3.5 w-3.5 flex-shrink-0 text-[#7a4fd6] dark:text-[#c39bff] ${inProgress ? "animate-pulse" : ""}`}
            />
            {inProgress ? (
              <span>
                {redactedThinking ? "Redacted Thinking" : "Thinking"}
                {` ${seconds}s`}
                <AnimatedEllipsis />
              </span>
            ) : redactedThinking ? (
              "Redacted Thinking"
            ) : (
              "Thought" +
              (elapsedTime ? ` for ${elapsedTime.replace(/\.0s$/, "s")}` : "") +
              (tokens ? ` (${tokens} tokens)` : "")
            )}
            {open ? (
              <ChevronUpIcon className="h-3 w-3" />
            ) : (
              <ChevronDownIcon className="h-3 w-3" />
            )}
          </Button>
        </div>
        {inProgress && !open && !redactedThinking && content && (
          <div
            className="mb-2 line-clamp-3 border-0 border-l-2 border-solid border-[#c39bff66] pl-3 text-xs italic text-description"
            data-testid="thinking-live"
          >
            {content.slice(-400)}
            <span className="ml-0.5 animate-pulse not-italic">▍</span>
          </div>
        )}
        <div
          id={`thinking-block-content-${index}`}
          className={`overflow-y-auto transition-all duration-300 ease-in-out ${
            open ? "max-h-[50vh] opacity-100" : "max-h-0 opacity-0"
          }`}
          style={{ visibility: open ? "visible" : "hidden" }}
        >
          {open && !redactedThinking && (
            <div className="flex justify-end" data-testid="thinking-copy">
              <CopyIconButton text={content} label="Copy thinking" />
            </div>
          )}
          {redactedThinking ? (
            <div className="pl-5 text-xs italic text-description">
              Thinking content redacted due to safety reasons.
            </div>
          ) : (
            <MarkdownWrapper>
              <StyledMarkdownPreview
                isRenderingInStepContainer
                source={content}
                itemIndex={index}
              />
            </MarkdownWrapper>
          )}
        </div>
      </div>
    </div>
  );
}

export default ThinkingBlockPeek;
