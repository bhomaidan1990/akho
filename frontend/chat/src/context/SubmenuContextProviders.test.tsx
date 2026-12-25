import { act, renderHook, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { expect, it } from "vitest";
import { EMPTY_CONFIG, updateConfig } from "../redux/slices/configSlice";
import { setRuleSetting } from "../redux/slices/uiSlice";
import { setupStore } from "../redux/store";
import { IdeMessengerProvider } from "./IdeMessenger";
import { MockIdeMessenger } from "./MockIdeMessenger";
import {
  SubmenuContextProvidersProvider,
  useSubmenuContextProviders,
} from "./SubmenuContextProviders";

it("removes stale MCP results and filters cached rules in search and fallback", async () => {
  const ideMessenger = new MockIdeMessenger();
  const store = setupStore({ ideMessenger });
  ideMessenger.responses.getOpenFiles = [];
  const file = "file:///repo/AGENTS.md";
  ideMessenger.responseHandlers["context/loadSubmenuItems"] = async ({
    title,
  }) => {
    const item =
      title === "capabilities"
        ? {
            id: "rule",
            title: "Instructions",
            metadata: { kind: "rule", name: "Team", ruleFile: file },
          }
        : { id: "guide", title: "Manual" };
    return [{ description: "", ...item }];
  };
  const configure = (...titles: string[]) =>
    store.dispatch(
      updateConfig({
        ...EMPTY_CONFIG,
        contextProviders: titles.map((title) => ({
          title,
          type: "submenu",
          displayTitle: title,
          description: "",
        })),
      }),
    );
  configure("mcp-docs", "capabilities");
  const { result } = renderHook(useSubmenuContextProviders, {
    wrapper: ({ children }) => (
      <IdeMessengerProvider messenger={ideMessenger}>
        <Provider store={store}>
          <SubmenuContextProvidersProvider>
            {children}
          </SubmenuContextProvidersProvider>
        </Provider>
      </IdeMessengerProvider>
    ),
  });
  const search = (query: string, provider?: string) =>
    result.current
      .getSubmenuContextItems(provider, query)
      .map((item) => item.id);
  await waitFor(() => expect(search("Manual")).toEqual(["guide"]));
  expect(search("Instructions")).toEqual(["rule"]);
  act(() => {
    configure("capabilities");
    store.dispatch(setRuleSetting({ key: file, policy: "off" }));
  });
  expect(search("Manual")).toEqual([]);
  expect(search("Instructions")).toEqual([]);
  expect(search("", "capabilities")).toEqual([]);
  expect(search("", "mcp-docs")).toEqual([]);
});
