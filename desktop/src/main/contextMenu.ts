export interface ContextMenuParams {
  isEditable: boolean;
  selectionText: string;
  editFlags: {
    canCopy: boolean;
    canCut: boolean;
    canPaste: boolean;
    canSelectAll: boolean;
  };
}

export interface ContextMenuItem {
  role?: "copy" | "cut" | "paste" | "selectAll";
  type?: "separator";
  enabled?: boolean;
}

/**
 * Native right-click menu for editable and selectable text.
 * Electron shows no context menu by default, so without this the
 * prompt composer and chat text have no Copy or Paste on right click.
 * Returns no items for plain non-text surfaces, so buttons and other
 * controls keep their existing behavior.
 */
export function contextMenuTemplate(
  params: ContextMenuParams,
): ContextMenuItem[] {
  const hasSelection = params.selectionText.length > 0;
  if (params.isEditable) {
    return [
      { role: "cut", enabled: hasSelection && params.editFlags.canCut },
      { role: "copy", enabled: hasSelection && params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { type: "separator" },
      { role: "selectAll", enabled: params.editFlags.canSelectAll },
    ];
  }
  if (hasSelection && params.editFlags.canCopy) {
    return [{ role: "copy", enabled: true }];
  }
  return [];
}
