import { PayloadAction, createSlice } from "@reduxjs/toolkit";

export interface Tab {
  id: string;
  title: string;
  isActive: boolean;
  sessionId?: string;
  isCustomTitle?: boolean;
}

interface TabsState {
  tabs: Tab[];
}

export const INITIAL_TABS_STATE: TabsState = {
  tabs: [
    {
      id: Date.now().toString(36) + Math.random().toString(36).substring(2),
      title: "Chat 1",
      isActive: true,
    },
  ],
};

export const tabsSlice = createSlice({
  name: "tabs",
  initialState: INITIAL_TABS_STATE,
  reducers: {
    setTabs: (state, action: PayloadAction<Tab[]>) => {
      state.tabs = action.payload;
    },
    updateTab: (
      state,
      action: PayloadAction<{ id: string; updates: Partial<Tab> }>,
    ) => {
      const { id, updates } = action.payload;
      state.tabs = state.tabs.map((tab) =>
        tab.id === id ? { ...tab, ...updates } : tab,
      );
    },
    addTab: (state, action: PayloadAction<Tab>) => {
      state.tabs = state.tabs
        .map((tab) => ({
          ...tab,
          isActive: action.payload.isActive ? false : tab.isActive,
        }))
        .concat(action.payload);
    },
    removeTab: (state, action: PayloadAction<string>) => {
      state.tabs = state.tabs.filter((tab) => tab.id !== action.payload);
    },
    setActiveTab: (state, action: PayloadAction<string>) => {
      if (!state.tabs.some((tab) => tab.id === action.payload)) {
        return;
      }
      state.tabs = state.tabs.map((tab) => ({
        ...tab,
        isActive: tab.id === action.payload,
      }));
    },
    reorderTabs: (
      state,
      action: PayloadAction<{ sourceId: string; targetId: string }>,
    ) => {
      const { sourceId, targetId } = action.payload;
      const sourceIndex = state.tabs.findIndex((tab) => tab.id === sourceId);
      const targetIndex = state.tabs.findIndex((tab) => tab.id === targetId);
      if (
        sourceIndex === -1 ||
        targetIndex === -1 ||
        sourceIndex === targetIndex
      ) {
        return;
      }
      const [movedTab] = state.tabs.splice(sourceIndex, 1);
      state.tabs.splice(targetIndex, 0, movedTab);
    },
    handleSessionChange: (
      state,
      action: PayloadAction<{
        currentSessionId: string;
        currentSessionTitle: string;
        newTabId?: string;
      }>,
    ) => {
      const { currentSessionId, currentSessionTitle, newTabId } =
        action.payload;

      const activeTab = state.tabs.find((tab) => tab.isActive);
      if (!activeTab) return;

      // Current session matches the active tab. Keep custom tab names intact.
      if (activeTab.sessionId === currentSessionId) {
        state.tabs = state.tabs.map((tab) =>
          tab.id === activeTab.id
            ? {
                ...tab,
                title: tab.isCustomTitle ? tab.title : currentSessionTitle,
              }
            : tab,
        );
        return;
      }

      // Loading a session that already has a tab should activate that tab,
      // but must not discard other unsaved/draft tabs.
      const existingTabWithSession = state.tabs.find(
        (tab) => tab.sessionId === currentSessionId,
      );
      if (existingTabWithSession) {
        state.tabs = state.tabs.map((tab) => ({
          ...tab,
          isActive: tab.id === existingTabWithSession.id,
          title:
            tab.id === existingTabWithSession.id && !tab.isCustomTitle
              ? currentSessionTitle
              : tab.title,
        }));
        return;
      }

      // Assign the new session to the active draft tab where possible.
      if (!activeTab.sessionId) {
        state.tabs = state.tabs.map((tab) =>
          tab.id === activeTab.id
            ? {
                ...tab,
                sessionId: currentSessionId,
                title: tab.isCustomTitle ? tab.title : currentSessionTitle,
              }
            : tab,
        );
      } else {
        state.tabs = state.tabs
          .map((tab) => ({ ...tab, isActive: false }))
          .concat({
            id:
              newTabId ||
              Date.now().toString(36) + Math.random().toString(36).substring(2),
            title: currentSessionTitle,
            isActive: true,
            sessionId: currentSessionId,
          });
      }
    },
  },
});

export const {
  setTabs,
  updateTab,
  addTab,
  removeTab,
  setActiveTab,
  reorderTabs,
  handleSessionChange,
} = tabsSlice.actions;

export default tabsSlice.reducer;
