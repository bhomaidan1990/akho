import { screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { renderWithProviders } from "../../../util/test/render";
import { MemorySection } from "./MemorySection";

it("requires opt-in and a separate action to save or share a legacy fact", async () => {
  const mockIdeMessenger = new MockIdeMessenger();
  const fact = { id: "old", text: "We use yarn", createdAt: 1, updatedAt: 1 };
  mockIdeMessenger.responseHandlers["memory/list"] = async (data) =>
    data?.scope === "legacy" ? [fact] : [];
  mockIdeMessenger.responseHandlers["memory/setEnabled"] = async ({
    enabled,
  }) => enabled;
  const add = vi.fn(async () => fact);
  mockIdeMessenger.responseHandlers["memory/add"] = add;
  const { user } = await renderWithProviders(<MemorySection />, {
    mockIdeMessenger,
  });
  const toggle = screen.getByRole("button", { name: "Workspace memory" });
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(screen.queryByLabelText("New memory")).toBeNull();
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "true");
  const scope = screen.getByLabelText("Memory scope");
  await user.selectOptions(scope, "legacy");
  await user.click(await screen.findByText("Copy to workspace"));
  expect(screen.getByLabelText("New memory")).toHaveValue(fact.text);
  expect(add).not.toHaveBeenCalled();
  await user.click(screen.getByText("Add"));
  expect(add).toHaveBeenCalledWith({ scope: "workspace", text: fact.text });
  await user.selectOptions(scope, "personal");
  expect(screen.getByLabelText("New memory")).toHaveValue("");
  await user.type(screen.getByLabelText("New memory"), "Brief replies");
  await user.click(screen.getByText("Share preference"));
  expect(add).toHaveBeenCalledWith({
    scope: "personal",
    text: "Brief replies",
  });
});

it("keeps or dismisses suggested facts and shows where they came from", async () => {
  const mockIdeMessenger = new MockIdeMessenger();
  mockIdeMessenger.responses["memory/enabled"] = true;
  let facts = [{ id: "f1", text: "We use npm", createdAt: 1, updatedAt: 1 }];
  let suggestions = [
    {
      id: "s1",
      text: "We use pnpm",
      sessionId: "a",
      sessionTitle: "Fix install",
      replaces: { id: "f1", text: "We use npm" },
    },
    {
      id: "s2",
      text: "Wrong guess",
      sessionId: "a",
      sessionTitle: "Fix install",
    },
  ];
  const resolve = (id: string) => {
    suggestions = suggestions.filter((item) => item.id !== id);
  };
  mockIdeMessenger.responseHandlers["memory/list"] = async () => facts;
  mockIdeMessenger.responseHandlers["memory/suggestions"] = async () =>
    suggestions;
  mockIdeMessenger.responseHandlers["memory/keepSuggestion"] = async ({
    id,
  }) => {
    resolve(id);
    facts = [{ ...facts[0], text: "We use pnpm" }];
    return facts[0];
  };
  mockIdeMessenger.responseHandlers["memory/dismissSuggestion"] = async ({
    id,
  }) => resolve(id);
  const { user } = await renderWithProviders(<MemorySection />, {
    mockIdeMessenger,
  });
  const review = await screen.findByRole("region", {
    name: "Suggested memories",
  });
  expect(review).toHaveTextContent('From "Fix install" Replaces: We use npm');
  const keep = within(review).getAllByText("Keep")[0];
  await waitFor(() => expect(keep).toBeEnabled());
  await user.click(keep);
  await waitFor(() => expect(screen.queryByText("We use npm")).toBeNull());
  expect(screen.getByText("We use pnpm")).toBeInTheDocument();
  await user.click(await screen.findByText("Dismiss"));
  await waitFor(() =>
    expect(
      screen.queryByRole("region", { name: "Suggested memories" }),
    ).toBeNull(),
  );
});

it("searches, exports and clears workspace facts after confirmation", async () => {
  const mockIdeMessenger = new MockIdeMessenger();
  mockIdeMessenger.responses["memory/enabled"] = true;
  let facts = ["We use pnpm", "We ship on Fridays"].map((text, i) => ({
    id: `${i}`,
    text,
    createdAt: 1,
    updatedAt: 1,
  }));
  mockIdeMessenger.responseHandlers["memory/list"] = async () => facts;
  mockIdeMessenger.responseHandlers["memory/clear"] = async () => {
    facts = [];
  };
  const blobs: Blob[] = [];
  URL.createObjectURL = vi.fn((blob) => {
    blobs.push(blob as Blob);
    return "blob:memory";
  });
  URL.revokeObjectURL = vi.fn();
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => {});
  const { user, store } = await renderWithProviders(<MemorySection />, {
    mockIdeMessenger,
  });
  await user.type(await screen.findByLabelText("Search memory"), "PNPM");
  expect(screen.queryByText("We ship on Fridays")).toBeNull();
  await user.click(screen.getByText("Export"));
  expect(click).toHaveBeenCalledOnce();
  expect(blobs[0].size).toBe(JSON.stringify(facts, null, 2).length);
  await user.click(screen.getByText("Clear"));
  expect(facts).toHaveLength(2);
  const dialog = store.getState().ui.dialogMessage!;
  await dialog.props.onConfirm();
  await waitFor(() =>
    expect(screen.getByText("No facts in this scope.")).toBeInTheDocument(),
  );
  click.mockRestore();
});
