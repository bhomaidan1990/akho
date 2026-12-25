import { ChevronDownIcon } from "@heroicons/react/24/outline";
import { inferResolvedUriFromRelativePath } from "@continuedev/shared/util/ideUtils";
import { renderContextItems } from "@continuedev/shared/util/messageContent";
import { useContext, useEffect, useMemo, useState } from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useIdeMessengerRequest } from "../../../hooks/useIdeMessengerRequest";
import { getStatusIcon } from "../../../pages/gui/ToolCallDiv/utils";
import { useAppSelector } from "../../../redux/hooks";
import { selectToolCallById } from "../../../redux/selectors/selectToolCalls";
import {
  selectApplyStateByStreamId,
  selectApplyStateByToolCallId,
} from "../../../redux/slices/sessionSlice";
import { getFontSize } from "../../../util";
import Spinner from "../../gui/Spinner";
import { isTerminalCodeBlock } from "../utils";
import { ApplyActions } from "./ApplyActions";
import { CollapsibleContainer } from "./CollapsibleContainer";
import { CopyButton } from "./CopyButton";
import { CreateFileButton } from "./CreateFileButton";
import { FileInfo } from "./FileInfo";
import { InsertButton } from "./InsertButton";
import { RunInTerminalButton } from "./RunInTerminalButton";

export type CodeBlockApplyAction = "apply" | "create" | "unresolved" | "none";

/**
 * Apply/Create-file is only for code blocks that name a workspace file.
 * A bare code block (for example code with no associated workspace file) has no
 * file to apply to, so it gets Copy/Insert only, never a dead Apply
 * button that fails with "Could not resolve filepath".
 */
export function codeBlockApplyAction(args: {
  relativeFilepath?: string;
  relativeFilepathUri: string | null;
  fileExists?: boolean | null;
  isLoadingFileExists?: boolean;
  resolutionAttempted?: boolean;
}): CodeBlockApplyAction {
  if (!args.relativeFilepath) return "none";
  if (!args.relativeFilepathUri) {
    return args.resolutionAttempted === false ? "none" : "unresolved";
  }
  if (args.isLoadingFileExists) return "none";
  return args.fileExists ? "apply" : "create";
}

export interface StepContainerPreToolbarProps {
  showToolCallStatusIcon?: boolean;
  codeBlockContent: string;
  language: string | null;
  relativeFilepath?: string;
  itemIndex?: number;
  codeBlockIndex: number; // To track which codeblock we are applying
  isLastCodeblock: boolean;
  codeBlockStreamId: string;
  forceToolCallId?: string; // If this is defined, we will use this streamId instead of the one from the codeBlock
  range?: string;
  children: any;
  expanded?: boolean;
  disableManualApply?: boolean;
  collapsible?: boolean;
}

export function StepContainerPreToolbar({
  showToolCallStatusIcon,
  codeBlockContent,
  language,
  relativeFilepath,
  itemIndex,
  codeBlockIndex,
  isLastCodeblock,
  codeBlockStreamId,
  forceToolCallId,
  range,
  children,
  expanded,
  disableManualApply,
  collapsible,
}: StepContainerPreToolbarProps) {
  const ideMessenger = useContext(IdeMessengerContext);
  const history = useAppSelector((state) => state.session.history);
  const [isExpanded, setIsExpanded] = useState(expanded ?? true);

  const [relativeFilepathUri, setRelativeFilepathUri] = useState<string | null>(
    null,
  );
  const [filepathResolutionAttempted, setFilepathResolutionAttempted] =
    useState(false);

  const fileExistsInput = useMemo(
    () => (relativeFilepathUri ? { filepath: relativeFilepathUri } : null),
    [relativeFilepathUri],
  );

  const {
    result: fileExists,
    refresh: refreshFileExists,
    isLoading: isLoadingFileExists,
  } = useIdeMessengerRequest("fileExists", fileExistsInput);

  const applyState = useAppSelector((state) =>
    selectApplyStateByStreamId(state, codeBlockStreamId),
  );
  const toolCallApplyState = useAppSelector((state) =>
    selectApplyStateByToolCallId(state, forceToolCallId),
  );

  const toolCallState = useAppSelector((state) =>
    forceToolCallId ? selectToolCallById(state, forceToolCallId) : undefined,
  );

  const toolCallStatusIcon =
    showToolCallStatusIcon &&
    (toolCallState?.status === "canceled" ||
      toolCallState?.status === "errored" ||
      toolCallState?.status === "done") ? (
      <div
        className={`mr-1 h-4 w-4 flex-shrink-0 ${toolCallState.output ? "cursor-pointer" : ""}`}
        onClick={() => {
          if (toolCallState.output) {
            ideMessenger.post("showVirtualFile", {
              name: "Edit output",
              content: renderContextItems(toolCallState.output),
            });
          }
        }}
      >
        {getStatusIcon(toolCallState.status)}
      </div>
    ) : null;

  /** URI selected when applying a code block with an explicit workspace filepath. */
  const [appliedFileUri, setAppliedFileUri] = useState<string | undefined>(
    undefined,
  );

  const hasFileExtension =
    relativeFilepath && /\.[0-9a-z]+$/i.test(relativeFilepath);

  const isStreaming = useAppSelector((store) => store.session.isStreaming);
  const sessionId = useAppSelector((store) => store.session.id);

  const isLastItem = useMemo(() => {
    return itemIndex === history.length - 1;
  }, [history.length, itemIndex]);

  const isGeneratingCodeBlock = isLastItem && isLastCodeblock && isStreaming;

  // If we are creating a file, we already render that in the button
  // so we don't want to dispaly it twice here
  const displayFilepath = relativeFilepath ?? appliedFileUri;

  useEffect(() => {
    const getRelativeFilepathUri = async () => {
      if (relativeFilepath) {
        const resolvedUri = await inferResolvedUriFromRelativePath(
          relativeFilepath,
          ideMessenger.ide,
        );
        setRelativeFilepathUri(resolvedUri);
        setFilepathResolutionAttempted(true);
      }
    };
    void getRelativeFilepathUri();
  }, [relativeFilepath, ideMessenger.ide]);

  async function getFileUriToApplyTo() {
    // If we've already resolved a file URI (from clicking apply), use that
    if (appliedFileUri) {
      return appliedFileUri;
    }

    // If we have the `relativeFilepathUri`, use that
    if (relativeFilepathUri) {
      return relativeFilepathUri;
    }

    return undefined;
  }

  async function onClickApply() {
    const fileUri = await getFileUriToApplyTo();
    if (!fileUri) {
      void ideMessenger.ide.showToast(
        "error",
        "Could not resolve filepath to apply changes",
      );
      return;
    }

    // applyToFile will create the file if it doesn't exist
    ideMessenger.post("applyToFile", {
      streamId: codeBlockStreamId,
      sessionId,
      filepath: fileUri,
      text: codeBlockContent,
    });

    setAppliedFileUri(fileUri);
    void refreshFileExists();
  }

  function onClickInsertAtCursor() {
    ideMessenger.post("insertAtCursor", { text: codeBlockContent });
  }

  async function handleDiffAction(action: "accept" | "reject") {
    const filepath = await getFileUriToApplyTo();
    if (!filepath) {
      void ideMessenger.ide.showToast(
        "error",
        `Could not resolve filepath to ${action} changes`,
      );
      return;
    }

    ideMessenger.post(`${action}Diff`, {
      filepath,
      streamId: codeBlockStreamId,
    });

    setAppliedFileUri(undefined);
  }

  async function onClickFilename() {
    if (appliedFileUri) {
      ideMessenger.post("showFile", {
        filepath: appliedFileUri,
      });
    }

    if (relativeFilepath) {
      const filepath = await inferResolvedUriFromRelativePath(
        relativeFilepath,
        ideMessenger.ide,
      );

      ideMessenger.post("showFile", {
        filepath,
      });
    }
  }

  const renderActionButtons = () => {
    const isPendingToolCall = toolCallApplyState?.status === "not-started";

    if (isGeneratingCodeBlock || isPendingToolCall) {
      const numLines = codeBlockContent.split("\n").length;
      const plural = numLines === 1 ? "" : "s";
      if (isGeneratingCodeBlock) {
        return (
          <span className="inline-flex items-center gap-2 text-right text-lightgray">
            <div>
              <Spinner />
            </div>
          </span>
        );
      } else {
        return (
          <span className="inline-flex items-center gap-2 text-right text-lightgray">
            {`${numLines} line${plural} pending`}
          </span>
        );
      }
    }

    if (isTerminalCodeBlock(language, codeBlockContent)) {
      return <RunInTerminalButton command={codeBlockContent} />;
    }

    const applyAction = codeBlockApplyAction({
      relativeFilepath,
      relativeFilepathUri,
      fileExists,
      isLoadingFileExists,
      resolutionAttempted: filepathResolutionAttempted,
    });
    if (applyAction === "none") {
      return null;
    }
    if (applyAction === "unresolved") {
      return (
        <span className="text-xs text-lightgray">
          No workspace file for this path
        </span>
      );
    }
    if (applyAction === "apply") {
      return (
        <ApplyActions
          disableManualApply={disableManualApply}
          applyState={toolCallApplyState ?? applyState}
          onClickApply={onClickApply}
          onClickAccept={() => handleDiffAction("accept")}
          onClickReject={() => handleDiffAction("reject")}
        />
      );
    }

    return <CreateFileButton onClick={onClickApply} />;
  };

  // We wait until there is an extension in the filepath to avoid rendering
  // an incomplete filepath
  if (relativeFilepath && !hasFileExtension) {
    return children;
  }

  return (
    <div className="!my-2 flex min-w-0 flex-col rounded-default border border-solid border-command-border bg-editor">
      <div
        className={`find-widget-skip sticky -top-2 z-10 m-0 flex items-center justify-between gap-3 bg-editor px-1.5 py-1 ${isExpanded ? "rounded-t-default border-b border-command-border" : "rounded-default"}`}
        style={{ fontSize: `${getFontSize() - 2}px` }}
      >
        <div className="flex max-w-[50%] flex-row items-center">
          {toolCallStatusIcon}
          <ChevronDownIcon
            data-testid="toggle-codeblock"
            onClick={() => setIsExpanded(!isExpanded)}
            className={`h-3.5 w-3.5 flex-shrink-0 cursor-pointer text-lightgray hover:brightness-125 ${
              isExpanded ? "rotate-0" : "-rotate-90"
            }`}
          />
          {displayFilepath ? (
            <FileInfo
              filepath={displayFilepath}
              range={range}
              onClick={fileExists ? onClickFilename : undefined}
            />
          ) : (
            <span className="ml-2 select-none capitalize text-lightgray">
              {language}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2.5">
          {!isGeneratingCodeBlock && (
            <div className="hidden items-center gap-2.5 xs:flex">
              <InsertButton onInsert={onClickInsertAtCursor} />
              <CopyButton text={codeBlockContent} />
            </div>
          )}

          {renderActionButtons()}
        </div>
      </div>
      {isExpanded && (
        <CollapsibleContainer collapsible={collapsible}>
          {children}
        </CollapsibleContainer>
      )}
    </div>
  );
}
