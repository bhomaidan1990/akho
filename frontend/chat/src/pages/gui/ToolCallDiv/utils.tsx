import {
  ArrowRightIcon,
  BookmarkIcon,
  CameraIcon,
  CheckIcon,
  ClipboardDocumentCheckIcon,
  ClipboardDocumentListIcon,
  CodeBracketIcon,
  CommandLineIcon,
  DocumentIcon,
  DocumentTextIcon,
  FolderIcon,
  FolderOpenIcon,
  GlobeAltIcon,
  MagnifyingGlassIcon,
  MapIcon,
  PencilIcon,
  PhotoIcon,
  TrashIcon,
  UserGroupIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import {
  ContextItem,
  ContextItemWithId,
  ToolCallState,
  ToolStatus,
} from "@continuedev/shared";
import { ComponentType, SVGProps } from "react";
import { vscButtonBackground } from "../../../components";
import Spinner from "../../../components/gui/Spinner";

// Helper function to determine the intro verb based on tool call status
export function getStatusIntro(
  status: ToolCallState["status"],
  isInstant?: boolean,
): string {
  if (status === "done" || (isInstant && status === "calling")) {
    return "";
  }

  switch (status) {
    case "generating":
      return "Preparing to";
    case "generated":
      return "Waiting for approval to";
    case "calling":
      return "";
    case "canceled":
      return "Canceled:";
    case "errored":
      return "Could not";
    default:
      return "";
  }
}

/** Calm one-line summary for a recoverable tool error. */
export function toolErrorSummary(error: string): string {
  if (/too large/i.test(error)) {
    return "File too large to read whole, reading in parts";
  }
  if (/not found|no such file/i.test(error)) {
    return "Not found, trying another path";
  }
  const cause = error.trim().split("\n")[0]?.trim();
  if (cause && cause.length > 8) {
    return cause.length > 160 ? `${cause.slice(0, 157)}...` : cause;
  }
  return "Tool did not complete, trying another approach";
}

export function getToolCallError(toolCallState: ToolCallState) {
  if (toolCallState.status !== "errored") {
    return undefined;
  }
  const error = toolCallState.output?.find(
    (item) => item.name === "Tool Call Error",
  );
  return error?.content.split("\n\n")[0];
}

// Helper function to get the appropriate verb for group actions
export function getGroupActionVerb(toolCallStates: ToolCallState[]): string {
  if (toolCallStates.length === 0) return "Performing";

  // Get the most "active" status from all tool calls
  const statuses = toolCallStates.map((state) => state.status);

  // Priority order: calling > generating > generated > done > errored/canceled
  if (statuses.includes("calling")) {
    return "Performing";
  } else if (statuses.includes("generating")) {
    return "Generating";
  } else if (statuses.includes("generated")) {
    return "Pending";
  } else if (statuses.some((s) => s === "done")) {
    return "Performed";
  } else if (statuses.some((s) => s === "errored" || s === "canceled")) {
    return "Attempted";
  }

  return "Performing";
}

type Icon = ComponentType<SVGProps<SVGSVGElement>> | undefined;

const toolCallIcons: Record<string, Icon> = {
  BookmarkIcon,
  CameraIcon,
  ClipboardDocumentCheckIcon,
  ClipboardDocumentListIcon,
  CodeBracketIcon,
  CommandLineIcon,
  DocumentIcon,
  DocumentTextIcon,
  FolderIcon,
  FolderOpenIcon,
  GlobeAltIcon,
  MagnifyingGlassIcon,
  MapIcon,
  PencilIcon,
  PhotoIcon,
  TrashIcon,
  UserGroupIcon,
};

const toolIconColors: Record<string, string> = {
  BookmarkIcon: "text-pink-500",
  CameraIcon: "text-pink-500",
  ClipboardDocumentCheckIcon: "text-violet-500",
  ClipboardDocumentListIcon: "text-violet-500",
  CodeBracketIcon: "text-emerald-500",
  CommandLineIcon: "text-emerald-500",
  FolderIcon: "text-amber-500",
  FolderOpenIcon: "text-amber-500",
  MagnifyingGlassIcon: "text-cyan-500",
  PencilIcon: "text-orange-500",
  PhotoIcon: "text-pink-500",
  TrashIcon: "text-red-500",
};

export function getToolIconColor(name: string | undefined) {
  return toolIconColors[name ?? ""] ?? "text-sky-500";
}

export function getIconByName(name: string): Icon | null {
  return Object.hasOwn(toolCallIcons, name) ? toolCallIcons[name] : null;
}

export function getStatusIcon(state: ToolStatus) {
  switch (state) {
    case "generating":
    case "calling":
      return <Spinner />;
    case "generated":
      return <ArrowRightIcon color={vscButtonBackground} />;
    case "done":
      return <CheckIcon className="text-success" />;
    case "canceled":
    case "errored":
      return <XMarkIcon className="text-warning" />;
  }
}

export function toolCallStateToContextItems(
  toolCallState: ToolCallState | undefined,
): ContextItemWithId[] {
  if (!toolCallState) {
    return [];
  }
  return (
    toolCallState.output?.map((ctxItem) =>
      toolCallCtxItemToCtxItemWithId(ctxItem, toolCallState.toolCallId),
    ) ?? []
  );
}

export function toolCallCtxItemToCtxItemWithId(
  ctxItem: ContextItem,
  toolCallId: string,
): ContextItemWithId {
  return {
    ...ctxItem,
    id: {
      providerTitle: "toolCall",
      itemId: toolCallId,
    },
  };
}
