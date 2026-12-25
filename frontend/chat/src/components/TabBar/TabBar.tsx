import { ClockIcon, PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import styled from "styled-components";
import { defaultBorderRadius } from "..";
import { newSession } from "../../redux/slices/sessionSlice";
import { toggleHistoryPanel } from "../../redux/slices/uiSlice";
import {
  addTab,
  handleSessionChange,
  removeTab,
  reorderTabs,
  setActiveTab,
  setTabs,
  updateTab,
} from "../../redux/slices/tabsSlice";
import { AppDispatch, RootState } from "../../redux/store";
import {
  hasComposerDraft,
  loadSession,
  saveCurrentSession,
} from "../../redux/thunks/session";
import { varWithFallback } from "../../styles/theme";

const tabBorderVar = varWithFallback("border");
const tabBackgroundVar = varWithFallback("background");
const tabForegroundVar = varWithFallback("foreground");
const tabHoverBackgroundVar = varWithFallback("list-hover");
const tabHoverForegroundVar = varWithFallback("foreground");
const tabSelectedBackgroundVar = varWithFallback("background");
const tabSelectedForegroundVar = varWithFallback("foreground");
const tabAccentVar = varWithFallback("accent");

const TabBarContainer = styled.div`
  display: flex;
  align-items: stretch;
  flex: 0 0 auto;
  min-width: 0;
  background-color: ${tabBackgroundVar};
  border-bottom: 1px solid ${tabBorderVar};
  position: relative;
  margin-top: 2px;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
  &::-webkit-scrollbar {
    height: 3px;
  }
`;

const Tab = styled.div<{ isActive: boolean; isDragging: boolean }>`
  display: flex;
  align-items: center;
  box-sizing: border-box;
  flex: 0 1 150px;
  min-width: 92px;
  max-width: 190px;
  height: 32px;
  padding: 0 6px 0 10px;
  background-color: ${(props) =>
    props.isActive ? tabSelectedBackgroundVar : tabBackgroundVar};
  color: ${(props) =>
    props.isActive ? tabSelectedForegroundVar : tabForegroundVar};
  cursor: pointer;
  border-right: 1px solid ${tabBorderVar};
  border-top: ${(props) =>
    props.isActive ? `2px solid ${tabAccentVar}` : "2px solid transparent"};
  opacity: ${(props) => (props.isDragging ? 0.45 : 1)};
  user-select: none;
  transition: background-color 0.15s;
  &:hover {
    background-color: ${(props) =>
      props.isActive ? tabSelectedBackgroundVar : tabHoverBackgroundVar};
    color: ${(props) =>
      props.isActive ? tabSelectedForegroundVar : tabHoverForegroundVar};
  }
`;

const TabTitle = styled.span`
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
`;

const TabTitleInput = styled.input`
  flex: 1;
  width: 100%;
  min-width: 0;
  border: 1px solid ${tabAccentVar};
  border-radius: 3px;
  outline: none;
  padding: 1px 3px;
  background: ${tabSelectedBackgroundVar};
  color: ${tabSelectedForegroundVar};
  font-size: 12px;
`;

const IconButton = styled.button`
  display: inline-flex;
  align-self: center;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: 3px;
  padding: 2px;
  flex: 0 0 auto;
  border: none;
  border-radius: ${defaultBorderRadius};
  background: transparent;
  color: inherit;
  opacity: 0.7;
  cursor: pointer;
  &:hover {
    opacity: 1;
    background: ${tabHoverBackgroundVar};
  }
  &:disabled {
    opacity: 0.25;
    cursor: not-allowed;
  }
  &.tab-close {
    opacity: 0.55;
  }
  ${Tab}:hover &.tab-close,
  &.tab-close:focus-visible {
    opacity: 1;
  }
`;

const TabBarSpace = styled.div`
  flex: 1 0 6px;
  border-left: none;
  background: ${tabBackgroundVar};
`;

function createTabId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2);
}

export const TabBar = React.forwardRef<HTMLDivElement>((_, ref) => {
  const dispatch = useDispatch<AppDispatch>();
  const currentSessionId = useSelector((state: RootState) => state.session.id);
  const currentSessionTitle = useSelector(
    (state: RootState) => state.session.title,
  );
  const tabs = useSelector((state: RootState) => state.tabs.tabs);
  const hasSessionContent = useSelector(
    (state: RootState) =>
      state.session.history.length > 0 ||
      hasComposerDraft(state.session.composerDraft),
  );

  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const didRestoreActiveTab = useRef(false);

  const generateId = useCallback(() => createTabId(), []);

  // The persisted tab list contains session IDs, while conversation history is
  // intentionally loaded from the extension's session store after webview boot.
  useEffect(() => {
    if (didRestoreActiveTab.current || tabs.length === 0) {
      return;
    }
    didRestoreActiveTab.current = true;
    const activeTab = tabs.find((tab) => tab.isActive);
    if (activeTab?.sessionId) {
      void dispatch(
        loadSession({
          sessionId: activeTab.sessionId,
          saveCurrentSession: false,
          restoreIfIdle: currentSessionId,
        }),
      )
        .unwrap()
        .catch((error) => {
          console.error("Failed to restore active chat tab", error);
        });
    }
  }, [currentSessionId, dispatch, tabs]);

  useEffect(() => {
    // Do not assign a persistent session ID to a brand-new empty tab. Once it
    // has history or an unsent composer draft, it can be linked and autosaved.
    if (!currentSessionId || !hasSessionContent) return;
    dispatch(
      handleSessionChange({
        currentSessionId,
        currentSessionTitle,
        newTabId: generateId(),
      }),
    );
  }, [
    currentSessionId,
    currentSessionTitle,
    dispatch,
    generateId,
    hasSessionContent,
  ]);

  useEffect(() => {
    if (renamingTabId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingTabId]);

  const saveOutgoingSession = useCallback(async () => {
    await dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: true }),
    ).unwrap();
  }, [dispatch]);

  const handleNewTab = useCallback(async () => {
    await saveOutgoingSession();
    dispatch(newSession());
    dispatch(
      addTab({
        id: generateId(),
        title: "New Chat",
        isActive: true,
        sessionId: undefined,
      }),
    );
  }, [dispatch, generateId, saveOutgoingSession]);

  const handleTabClick = useCallback(
    async (id: string) => {
      const targetTab = tabs.find((tab) => tab.id === id);
      if (!targetTab || targetTab.isActive) return;

      if (targetTab.sessionId) {
        await dispatch(
          loadSession({
            sessionId: targetTab.sessionId,
            saveCurrentSession: true,
          }),
        ).unwrap();
      } else {
        await saveOutgoingSession();
        dispatch(newSession());
      }
      dispatch(setActiveTab(id));
    },
    [dispatch, saveOutgoingSession, tabs],
  );

  const handleTabClose = useCallback(
    async (id: string) => {
      const closingIndex = tabs.findIndex((tab) => tab.id === id);
      if (closingIndex === -1) return;
      const closingTab = tabs[closingIndex];
      const remainingTabs = tabs.filter((tab) => tab.id !== id);

      if (!closingTab.isActive) {
        dispatch(removeTab(id));
        return;
      }

      await saveOutgoingSession();

      if (remainingTabs.length === 0) {
        dispatch(newSession());
        dispatch(
          setTabs([
            {
              id: generateId(),
              title: "New Chat",
              isActive: true,
            },
          ]),
        );
        return;
      }

      const nextTab =
        remainingTabs[Math.min(closingIndex, remainingTabs.length - 1)];
      if (nextTab.sessionId) {
        await dispatch(
          loadSession({
            sessionId: nextTab.sessionId,
            saveCurrentSession: false,
          }),
        ).unwrap();
      } else {
        dispatch(newSession());
      }
      dispatch(
        setTabs(
          remainingTabs.map((tab) => ({
            ...tab,
            isActive: tab.id === nextTab.id,
          })),
        ),
      );
    },
    [dispatch, generateId, saveOutgoingSession, tabs],
  );

  const beginRename = (tabId: string, title: string) => {
    setRenameValue(title);
    setRenamingTabId(tabId);
  };

  const commitRename = () => {
    if (!renamingTabId) return;
    const title = renameValue.trim();
    if (title) {
      dispatch(
        updateTab({
          id: renamingTabId,
          updates: { title, isCustomTitle: true },
        }),
      );
    }
    setRenamingTabId(null);
  };

  useEffect(() => {
    const handleShortcuts = (event: KeyboardEvent) => {
      const modifier = event.metaKey || event.ctrlKey;
      if (!modifier) return;

      if (event.key.toLowerCase() === "t") {
        event.preventDefault();
        void handleNewTab();
        return;
      }

      if (event.key.toLowerCase() === "w") {
        event.preventDefault();
        const activeTab = tabs.find((tab) => tab.isActive);
        if (activeTab) void handleTabClose(activeTab.id);
        return;
      }

      if (event.key === "PageDown" || event.key === "PageUp") {
        event.preventDefault();
        if (tabs.length < 2) return;
        const activeIndex = tabs.findIndex((tab) => tab.isActive);
        const delta = event.key === "PageDown" ? 1 : -1;
        const nextIndex = (activeIndex + delta + tabs.length) % tabs.length;
        void handleTabClick(tabs[nextIndex].id);
      }
    };
    window.addEventListener("keydown", handleShortcuts);
    return () => window.removeEventListener("keydown", handleShortcuts);
  }, [tabs, handleNewTab, handleTabClick, handleTabClose]);

  return (
    <TabBarContainer ref={ref} role="tablist" aria-label="Chat sessions">
      {tabs.map((tab) => (
        <Tab
          key={tab.id}
          role="tab"
          aria-selected={tab.isActive}
          title={tab.title}
          isActive={tab.isActive}
          isDragging={draggedTabId === tab.id}
          draggable={renamingTabId !== tab.id}
          onClick={() => void handleTabClick(tab.id)}
          onAuxClick={(event) => {
            if (event.button === 1) {
              event.preventDefault();
              void handleTabClose(tab.id);
            }
          }}
          onDoubleClick={() => beginRename(tab.id, tab.title)}
          onDragStart={(event) => {
            setDraggedTabId(tab.id);
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", tab.id);
          }}
          onDragOver={(event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
          }}
          onDrop={(event) => {
            event.preventDefault();
            const sourceId =
              event.dataTransfer.getData("text/plain") || draggedTabId;
            if (sourceId) {
              dispatch(reorderTabs({ sourceId, targetId: tab.id }));
            }
            setDraggedTabId(null);
          }}
          onDragEnd={() => setDraggedTabId(null)}
        >
          {renamingTabId === tab.id ? (
            <TabTitleInput
              ref={renameInputRef}
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              onClick={(event) => event.stopPropagation()}
              onBlur={commitRename}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setRenamingTabId(null);
                }
              }}
              aria-label="Rename chat tab"
            />
          ) : (
            <TabTitle>{tab.title}</TabTitle>
          )}
          <IconButton
            className="tab-close"
            type="button"
            aria-label={`Close ${tab.title}`}
            onClick={(event) => {
              event.stopPropagation();
              void handleTabClose(tab.id);
            }}
          >
            <XMarkIcon width={13} height={13} />
          </IconButton>
        </Tab>
      ))}
      <IconButton
        type="button"
        aria-label="New chat tab"
        title="New chat (Ctrl/Cmd+T)"
        onClick={() => void handleNewTab()}
      >
        <PlusIcon width={15} height={15} />
      </IconButton>
      <IconButton
        type="button"
        aria-label="History"
        title="History"
        data-testid="tab-bar-history"
        onClick={() => dispatch(toggleHistoryPanel())}
      >
        <ClockIcon width={15} height={15} />
      </IconButton>
      <TabBarSpace />
    </TabBarContainer>
  );
});
