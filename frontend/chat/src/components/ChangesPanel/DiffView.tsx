import { ChevronUpDownIcon } from "@heroicons/react/24/outline";
import { ApplyState } from "@continuedev/shared";
import { getMarkdownLanguageTagForFile } from "@continuedev/shared/util";
import { useContext, useMemo, useState } from "react";
import styled from "styled-components";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useVscTheme } from "../../context/VscTheme";
import { isDesktopShell } from "../../util";
import { generateThemeStyles } from "../StyledMarkdownPreview/SyntaxHighlightedPre";
import {
  DiffLine,
  DiffSegment,
  diffApplyState,
  foldContext,
  rejectSegment,
  segmentDiff,
} from "./changes";
import { changedWords, highlightLines, markRanges, Token } from "./highlight";

const DiffCode = styled.div<{ theme: Record<string, string> }>`
  ${(props) => generateThemeStyles(props.theme)}
`;

const signs = { added: "+", removed: "-", context: "" };

export function DiffView({ state }: { state: ApplyState }) {
  const ideMessenger = useContext(IdeMessengerContext);
  const { theme } = useVscTheme();
  const [expanded, setExpanded] = useState<number[]>([]);
  const [rejections, setRejections] = useState<
    { before: string; after: string }[]
  >([]);
  const [saving, setSaving] = useState(false);
  const { txId, filepath = "", originalFileContent, fileContent = "" } = state;

  const lines = useMemo(
    () => diffApplyState(state),
    [originalFileContent, state.fileContent],
  );
  const segments = useMemo(() => segmentDiff(lines ?? []), [lines]);
  const tokens = useMemo(() => {
    if (!lines) return undefined;
    const language = getMarkdownLanguageTagForFile(filepath);
    return {
      before: highlightLines(originalFileContent ?? "", language),
      after: highlightLines(fileContent, language),
    };
  }, [lines, filepath]);

  if (!lines || !tokens) return null;

  const canReject = isDesktopShell() && state.status === "done" && !!txId;
  const lastRejection = rejections.at(-1);
  const canUndo = canReject && lastRejection?.after === fileContent;
  const changes = segments.filter((segment) => segment.changed);

  const review = async (content: string) => {
    if (!txId) return false;
    setSaving(true);
    try {
      const response = await ideMessenger.request("editTx/review", {
        txId,
        content,
      });
      return response.status === "success";
    } finally {
      setSaving(false);
    }
  };

  const reject = async (segment: DiffSegment) => {
    const after = rejectSegment(lines, segment);
    if (await review(after)) {
      setRejections((items) => [...items, { before: fileContent, after }]);
    }
  };

  const undo = async () => {
    if (lastRejection && (await review(lastRejection.before))) {
      setRejections((items) => items.slice(0, -1));
    }
  };

  const renderLine = (line: DiffLine, words?: [number, number][]) => {
    const lineTokens: Token[] =
      (line.kind === "removed"
        ? tokens.before[line.oldLine! - 1]
        : tokens.after[line.newLine! - 1]) ?? [];
    return (
      <div
        key={`${line.oldLine}-${line.newLine}`}
        className="diff-line"
        data-kind={line.kind}
      >
        <span className="diff-number">{line.oldLine}</span>
        <span className="diff-number">{line.newLine}</span>
        <span className="diff-sign">{signs[line.kind]}</span>
        <span className="diff-text">
          {markRanges(lineTokens, words ?? []).map((token, index) => (
            <span
              key={index}
              className={token.className}
              data-changed={token.changed || undefined}
            >
              {token.text}
            </span>
          ))}
        </span>
      </div>
    );
  };

  const renderChange = (segment: DiffSegment) => {
    const words = changedWords(segment.lines);
    const position = `${changes.indexOf(segment) + 1} of ${changes.length}`;
    return (
      <div
        key={`change-${segment.start}`}
        role="group"
        aria-label={`Change ${position}`}
        className="diff-change"
      >
        {segment.lines.map((line, index) => renderLine(line, words[index]))}
        {canReject && (
          <button
            type="button"
            className="diff-reject"
            aria-label={`Reject change ${position}`}
            title="Reject only this change"
            disabled={saving}
            onClick={() => void reject(segment)}
          >
            Reject
          </button>
        )}
      </div>
    );
  };

  const renderContext = (segment: DiffSegment) => {
    const { head, hidden, tail } = foldContext(segment, lines.length);
    const key = segment.lines[0].oldLine!;
    if (!hidden.length || expanded.includes(key)) {
      return segment.lines.map((line) => renderLine(line));
    }
    return [
      ...head.map((line) => renderLine(line)),
      <button
        key={`fold-${key}`}
        type="button"
        className="diff-fold"
        onClick={() => setExpanded((keys) => [...keys, key])}
      >
        <ChevronUpDownIcon className="h-3.5 w-3.5" aria-hidden="true" />
        {hidden.length} unchanged lines
      </button>,
      ...tail.map((line) => renderLine(line)),
    ];
  };

  return (
    <DiffCode theme={theme} className="diff-view">
      {(canUndo || !changes.length) && (
        <div className="diff-status" role="status">
          <span>
            {changes.length ? "Change rejected." : "No changes left."}
          </span>
          {canUndo && (
            <button type="button" disabled={saving} onClick={() => void undo()}>
              Undo
            </button>
          )}
        </div>
      )}
      {segments.map((segment) =>
        segment.changed ? renderChange(segment) : renderContext(segment),
      )}
    </DiffCode>
  );
}
