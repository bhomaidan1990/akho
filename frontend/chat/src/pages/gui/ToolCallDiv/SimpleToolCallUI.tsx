import { Tool, ToolCallState } from "@continuedev/shared";
import { ComponentType, useContext, useMemo, useState } from "react";
import {
  ContextItemsPeekItem,
  openContextItem,
} from "../../../components/mainInput/belowMainInput/ContextItemsPeek";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { CheckIcon } from "@heroicons/react/24/outline";
import { isDesktopShell } from "../../../util";
import Spinner from "../../../components/gui/Spinner";
import { ToggleWithIcon } from "./ToggleWithIcon";
import { ToolCallMeta } from "./ToolCallMeta";
import { ToolCallStatusMessage } from "./ToolCallStatusMessage";
import { ToolTruncateHistoryIcon } from "./ToolTruncateHistoryIcon";
import {
  getStatusIcon,
  getToolCallError,
  getToolIconColor,
  toolErrorSummary,
  toolCallStateToContextItems,
} from "./utils";

interface SimpleToolCallUIProps {
  toolCallState: ToolCallState;
  tool: Tool | undefined;
  icon?: ComponentType<React.SVGProps<SVGSVGElement>>;
  historyIndex: number;
}

export function SimpleToolCallUI({
  icon: Icon,
  toolCallState,
  tool,
  historyIndex,
}: SimpleToolCallUIProps) {
  const ideMessenger = useContext(IdeMessengerContext);
  const shownContextItems = useMemo(() => {
    const contextItems = toolCallStateToContextItems(toolCallState);
    return contextItems.filter(
      (item) =>
        !item.hidden && (!item.imageUrl || toolCallState.status === "done"),
    );
  }, [toolCallState]);

  const [open, setOpen] = useState<boolean>();
  const [lightbox, setLightbox] = useState<string>();
  const desktop = isDesktopShell();
  const error = getToolCallError(toolCallState);

  const hasImages = shownContextItems.some((item) => item.imageUrl);
  const isToggleable = shownContextItems.length > 1 || hasImages;
  const isSingleItem = shownContextItems.length === 1;
  const shouldShowContent = isToggleable ? (open ?? hasImages) : false;
  const isClickable = isToggleable || isSingleItem;
  const Header = hasImages ? "button" : "div";

  function handleClick() {
    if (isToggleable) {
      setOpen(!shouldShowContent);
    } else if (isSingleItem) {
      openContextItem(shownContextItems[0], ideMessenger);
    }
  }

  return (
    <div
      className={`tool-call-card flex flex-col ${toolCallState.status === "errored" ? "errored" : ""}`}
      data-testid="tool-call-card"
    >
      <div className="flex min-w-0 flex-row items-center justify-between gap-2">
        <Header
          className={`flex min-w-0 flex-row items-center gap-2 text-[13px] text-foreground transition-colors duration-200 ease-in-out ${
            isClickable ? "cursor-pointer hover:brightness-125" : ""
          } ${hasImages ? "border-0 bg-transparent p-0 text-left" : ""}`}
          type={hasImages ? "button" : undefined}
          aria-expanded={hasImages ? shouldShowContent : undefined}
          onClick={isClickable ? handleClick : undefined}
          data-testid="context-items-peek"
        >
          {desktop && toolCallState.status === "calling" ? (
            <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center">
              <Spinner />
            </span>
          ) : (
            <ToggleWithIcon
              icon={Icon}
              isToggleable={isToggleable}
              open={shouldShowContent}
              isClickable={isSingleItem}
              iconClassName={
                desktop ? getToolIconColor(tool?.toolCallIcon) : undefined
              }
            />
          )}
          <ToolCallStatusMessage tool={tool} toolCallState={toolCallState} />
        </Header>

        <div className="flex flex-shrink-0 items-center gap-1.5">
          <ToolCallMeta toolCallState={toolCallState} />
          {desktop && toolCallState.status === "done" && (
            <CheckIcon
              className="h-3.5 w-3.5 flex-shrink-0 text-success"
              aria-hidden="true"
            />
          )}
          {!desktop && !!toolCallState.output?.length && (
            <ToolTruncateHistoryIcon historyIndex={historyIndex} />
          )}
          {!desktop && (
            <div className="h-3.5 w-3.5" data-testid="tool-call-status">
              {getStatusIcon(toolCallState.status)}
            </div>
          )}
        </div>
      </div>
      {error && (
        <details className="tool-call-error" data-testid="tool-call-error">
          <summary>{toolErrorSummary(error)} · details</summary>
          <div>{error}</div>
        </details>
      )}

      {isToggleable && (
        <div
          hidden={hasImages && !shouldShowContent}
          className={`mt-2 overflow-y-auto transition-all duration-300 ease-in-out ${
            shouldShowContent ? "max-h-[50vh] opacity-100" : "max-h-0 opacity-0"
          }`}
        >
          {shownContextItems.length > 0 ? (
            shownContextItems.map((contextItem, idx) =>
              contextItem.imageUrl ? (
                <img
                  key={idx}
                  src={contextItem.imageUrl}
                  alt={contextItem.name}
                  title="Click to enlarge"
                  onClick={() => setLightbox(contextItem.imageUrl)}
                  className="ml-5 max-w-[90%] cursor-zoom-in rounded border border-solid border-command-border"
                />
              ) : (
                <ContextItemsPeekItem key={idx} contextItem={contextItem} />
              ),
            )
          ) : (
            <div className="pl-5 text-xs italic text-description">
              No tool call output
            </div>
          )}
        </div>
      )}
      {lightbox && (
        <div
          role="dialog"
          aria-label="Enlarged image"
          onClick={() => setLightbox(undefined)}
          className="fixed inset-0 z-50 grid cursor-zoom-out place-items-center bg-black/80 p-4"
        >
          <img
            src={lightbox}
            alt=""
            className="max-h-full max-w-full object-contain"
          />
        </div>
      )}
    </div>
  );
}
