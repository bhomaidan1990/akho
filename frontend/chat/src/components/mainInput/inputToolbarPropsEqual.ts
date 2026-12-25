import type { ToolbarOptions } from "./InputToolbar";

/**
 * Props compared by InputToolbar's memo(). Callbacks MUST be compared:
 * createEditorConfig recreates onEnter every render capturing fresh
 * props/isInEdit/codeToEdit, so ignoring onEnter left the submit button
 * ([data-testid="submit-input-button"]) invoking a stale closure while the
 * Enter-key path (which bypasses the toolbar) used the fresh one.
 */
export interface InputToolbarComparableProps {
  onEnter?: unknown;
  onAddContextItem?: unknown;
  onClick?: unknown;
  onImageFilesSelected?: unknown;
  hidden?: boolean;
  activeKey: string | null;
  toolbarOptions?: ToolbarOptions;
  disabled?: boolean;
  isMainInput?: boolean;
}

function shallowToolbarOptionsEqual(a?: ToolbarOptions, b?: ToolbarOptions) {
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

export function inputToolbarPropsEqual(
  prev: InputToolbarComparableProps,
  next: InputToolbarComparableProps,
): boolean {
  return (
    prev.hidden === next.hidden &&
    prev.disabled === next.disabled &&
    prev.isMainInput === next.isMainInput &&
    prev.activeKey === next.activeKey &&
    prev.onEnter === next.onEnter &&
    prev.onAddContextItem === next.onAddContextItem &&
    prev.onClick === next.onClick &&
    prev.onImageFilesSelected === next.onImageFilesSelected &&
    shallowToolbarOptionsEqual(prev.toolbarOptions, next.toolbarOptions)
  );
}
