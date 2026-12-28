export type EditorSplitOrientation = "horizontal" | "vertical";

export interface EditorGroup {
  id: string;
  tabs: string[];
  activePath?: string;
}

export interface EditorSplit {
  id: string;
  orientation: EditorSplitOrientation;
  sizes: [number, number];
  children: [EditorLayoutNode, EditorLayoutNode];
}

export type EditorLayoutNode = EditorGroup | EditorSplit;

export interface EditorGroupsState {
  root: EditorLayoutNode;
  activeGroupId: string;
  nextId: number;
}

export function createEditorGroupsState(): EditorGroupsState {
  const first: EditorGroup = { id: "group-1", tabs: [] };
  return { root: first, activeGroupId: first.id, nextId: 2 };
}

export function isEditorSplit(node: EditorLayoutNode): node is EditorSplit {
  return "children" in node;
}

export function listEditorGroups(state: EditorGroupsState): EditorGroup[] {
  const result: EditorGroup[] = [];
  const visit = (node: EditorLayoutNode) => {
    if (isEditorSplit(node)) {
      visit(node.children[0]);
      visit(node.children[1]);
    } else {
      result.push(node);
    }
  };
  visit(state.root);
  return result;
}

export function getEditorGroup(
  state: EditorGroupsState,
  groupId: string,
): EditorGroup | undefined {
  return listEditorGroups(state).find((group) => group.id === groupId);
}

function mapNode(
  node: EditorLayoutNode,
  groupId: string,
  update: (group: EditorGroup) => EditorGroup,
): EditorLayoutNode {
  if (isEditorSplit(node)) {
    const left = mapNode(node.children[0], groupId, update);
    const right = mapNode(node.children[1], groupId, update);
    if (left === node.children[0] && right === node.children[1]) return node;
    return { ...node, children: [left, right] };
  }
  return node.id === groupId ? update(node) : node;
}

function replaceNode(
  node: EditorLayoutNode,
  targetId: string,
  replacement: EditorLayoutNode,
): EditorLayoutNode {
  if (node.id === targetId) return replacement;
  if (!isEditorSplit(node)) return node;
  const left = replaceNode(node.children[0], targetId, replacement);
  const right = replaceNode(node.children[1], targetId, replacement);
  if (left === node.children[0] && right === node.children[1]) return node;
  return { ...node, children: [left, right] };
}

function findParentSplit(
  node: EditorLayoutNode,
  groupId: string,
): { parent: EditorSplit; sibling: EditorLayoutNode } | undefined {
  if (!isEditorSplit(node)) return undefined;
  const [left, right] = node.children;
  if (left.id === groupId) return { parent: node, sibling: right };
  if (right.id === groupId) return { parent: node, sibling: left };
  return findParentSplit(left, groupId) ?? findParentSplit(right, groupId);
}

export function splitActiveEditorGroup(
  state: EditorGroupsState,
  orientation: EditorSplitOrientation,
): EditorGroupsState {
  const current = getEditorGroup(state, state.activeGroupId);
  if (!current) return state;
  const id = state.nextId;
  const nextGroup: EditorGroup = current.activePath
    ? {
        id: `group-${id}`,
        tabs: [current.activePath],
        activePath: current.activePath,
      }
    : { id: `group-${id}`, tabs: [] };
  const split: EditorSplit = {
    id: `split-${id}`,
    orientation,
    sizes: [0.5, 0.5],
    children: [current, nextGroup],
  };
  return {
    ...state,
    root: replaceNode(state.root, current.id, split),
    activeGroupId: nextGroup.id,
    nextId: id + 1,
  };
}

export function activateEditorGroup(
  state: EditorGroupsState,
  groupId: string,
): EditorGroupsState {
  return getEditorGroup(state, groupId)
    ? { ...state, activeGroupId: groupId }
    : state;
}

export function addEditorTab(
  state: EditorGroupsState,
  groupId: string,
  path: string,
): EditorGroupsState {
  if (!path || !getEditorGroup(state, groupId)) return state;
  return {
    ...state,
    root: mapNode(state.root, groupId, (group) => ({
      ...group,
      tabs: group.tabs.includes(path) ? group.tabs : [...group.tabs, path],
      activePath: path,
    })),
    activeGroupId: groupId,
  };
}

export function activateEditorTab(
  state: EditorGroupsState,
  groupId: string,
  path: string,
): EditorGroupsState {
  const group = getEditorGroup(state, groupId);
  if (!group || !group.tabs.includes(path)) return state;
  return {
    ...state,
    root: mapNode(state.root, groupId, (current) => ({
      ...current,
      activePath: path,
    })),
    activeGroupId: groupId,
  };
}

export function closeEditorTab(
  state: EditorGroupsState,
  groupId: string,
  path: string,
): EditorGroupsState {
  const group = getEditorGroup(state, groupId);
  if (!group || !group.tabs.includes(path)) return state;
  const index = group.tabs.indexOf(path);
  const tabs = group.tabs.filter((tab) => tab !== path);
  const activePath =
    group.activePath === path
      ? (tabs[Math.min(index, tabs.length - 1)] ?? tabs.at(-1))
      : group.activePath;
  return {
    ...state,
    root: mapNode(state.root, groupId, (current) => {
      const { activePath: _closed, ...rest } = current;
      return activePath === undefined
        ? { ...rest, tabs }
        : { ...rest, tabs, activePath };
    }),
  };
}

export function moveEditorTab(
  state: EditorGroupsState,
  sourceGroupId: string,
  targetGroupId: string,
  path: string,
): EditorGroupsState {
  const source = getEditorGroup(state, sourceGroupId);
  const target = getEditorGroup(state, targetGroupId);
  if (!source || !target || !source.tabs.includes(path)) return state;
  if (sourceGroupId === targetGroupId) {
    return activateEditorTab(state, sourceGroupId, path);
  }
  const withoutSource = closeEditorTab(state, sourceGroupId, path);
  const withTarget = addEditorTab(withoutSource, targetGroupId, path);
  return { ...withTarget, activeGroupId: targetGroupId };
}

export function closeEditorGroup(
  state: EditorGroupsState,
  groupId: string,
): EditorGroupsState {
  const groups = listEditorGroups(state);
  if (groups.length <= 1 || !groups.some((group) => group.id === groupId)) {
    return state;
  }
  const parent = findParentSplit(state.root, groupId);
  if (!parent) return state;

  const siblingGroups = listEditorGroups({ ...state, root: parent.sibling });
  const fallback = siblingGroups[0];
  const activeValid = groups.some(
    (group) => group.id === state.activeGroupId && group.id !== groupId,
  );

  return {
    ...state,
    root: replaceNode(state.root, parent.parent.id, parent.sibling),
    activeGroupId: activeValid ? state.activeGroupId : fallback.id,
  };
}

export function focusNextEditorGroup(
  state: EditorGroupsState,
  direction: 1 | -1 = 1,
): EditorGroupsState {
  const groups = listEditorGroups(state);
  if (groups.length <= 1) return state;
  const current = groups.findIndex((group) => group.id === state.activeGroupId);
  if (current < 0) {
    return {
      ...state,
      activeGroupId: direction === 1 ? groups[0].id : groups.at(-1)!.id,
    };
  }
  const next = (current + direction + groups.length) % groups.length;
  return { ...state, activeGroupId: groups[next].id };
}

export function groupsContainingTab(
  state: EditorGroupsState,
  path: string,
): string[] {
  return listEditorGroups(state)
    .filter((group) => group.tabs.includes(path))
    .map((group) => group.id);
}

function clampSizes(sizes: [number, number]): [number, number] | undefined {
  const [a, b] = sizes;
  if (!Number.isFinite(a) || !Number.isFinite(b) || a + b <= 0)
    return undefined;
  const first =
    Math.round(Math.min(0.9, Math.max(0.1, a / (a + b))) * 10000) / 10000;
  return [first, Math.round((1 - first) * 10000) / 10000];
}

export function resizeEditorSplit(
  state: EditorGroupsState,
  splitId: string,
  sizes: [number, number],
): EditorGroupsState {
  const clamped = clampSizes(sizes);
  if (!clamped) return state;
  const update = (node: EditorLayoutNode): EditorLayoutNode => {
    if (!isEditorSplit(node)) return node;
    if (node.id === splitId) return { ...node, sizes: clamped };
    const left = update(node.children[0]);
    const right = update(node.children[1]);
    return left === node.children[0] && right === node.children[1]
      ? node
      : { ...node, children: [left, right] };
  };
  const root = update(state.root);
  return root === state.root ? state : { ...state, root };
}

export function restoreEditorGroupsState(
  value: unknown,
): EditorGroupsState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const ids = new Set<string>();
  let maxId = 1;
  const node = (raw: unknown): EditorLayoutNode | undefined => {
    if (!raw || typeof raw !== "object") return undefined;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id || ids.has(item.id)) {
      return undefined;
    }
    ids.add(item.id);
    const suffix = Number(item.id.split("-").at(-1));
    if (Number.isInteger(suffix)) maxId = Math.max(maxId, suffix);
    if (Array.isArray(item.children)) {
      if (
        item.children.length !== 2 ||
        (item.orientation !== "horizontal" &&
          item.orientation !== "vertical") ||
        !Array.isArray(item.sizes) ||
        item.sizes.length !== 2
      ) {
        return undefined;
      }
      const sizes = clampSizes(item.sizes as [number, number]);
      const left = node(item.children[0]);
      const right = node(item.children[1]);
      if (!sizes || !left || !right) return undefined;
      return {
        id: item.id,
        orientation: item.orientation,
        sizes,
        children: [left, right],
      };
    }
    if (
      !Array.isArray(item.tabs) ||
      item.tabs.some((tab) => typeof tab !== "string" || !tab)
    ) {
      return undefined;
    }
    const tabs = [...new Set(item.tabs as string[])];
    const group: EditorGroup = { id: item.id, tabs };
    if (typeof item.activePath === "string" && tabs.includes(item.activePath)) {
      group.activePath = item.activePath;
    } else if (tabs.length > 0 && item.activePath !== undefined) {
      return undefined;
    }
    return group;
  };
  const raw = value as Record<string, unknown>;
  const root = node(raw.root);
  if (!root || typeof raw.activeGroupId !== "string") return undefined;
  const state: EditorGroupsState = {
    root,
    activeGroupId: raw.activeGroupId,
    nextId: maxId + 1,
  };
  if (!getEditorGroup(state, state.activeGroupId)) return undefined;
  if (
    typeof raw.nextId === "number" &&
    Number.isInteger(raw.nextId) &&
    raw.nextId > maxId
  ) {
    state.nextId = raw.nextId;
  }
  return state;
}
