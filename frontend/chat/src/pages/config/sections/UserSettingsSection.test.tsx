import { act, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { updateConfig } from "../../../redux/slices/configSlice";
import { renderWithProviders } from "../../../util/test/render";
import { UserSettingsSection } from "./UserSettingsSection";

it("keeps web search out of the user settings page", async () => {
  await renderWithProviders(<UserSettingsSection />);
  expect(screen.getByText("Show Session Tabs")).toBeInTheDocument();
  expect(screen.queryByText(/Web Search/i)).not.toBeInTheDocument();
  expect(
    screen.queryByRole("option", { name: /DDGS/ }),
  ).not.toBeInTheDocument();
});

it("tool output compression is on by default and saves turning it off and on", async () => {
  const { user, store, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  const toggle = screen.getByRole("switch", { name: "Compress Tool Outputs" });
  expect(toggle).toHaveAttribute("aria-checked", "true");
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(
    store.getState().config.config.experimental?.toolOutputCompression,
  ).toEqual({ enabled: false });
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableToolOutputCompression: false,
  });
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableToolOutputCompression: true,
  });
});

it("keeps the skill catalog off until the user turns it on", async () => {
  const { user, store, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  const toggle = screen.getByRole("switch", { name: "Search Skill Catalog" });
  expect(toggle).toHaveAttribute("aria-checked", "false");
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(store.getState().config.config.experimental?.enableSkillCatalog).toBe(
    true,
  );
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableSkillCatalog: true,
  });
});

it("turns auto-compact off and changes when it runs", async () => {
  const { user, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  await user.click(screen.getByRole("button", { name: "80%" }));
  await user.click(await screen.findByRole("option", { name: "90%" }));
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    autoCompactThresholdPercent: 90,
  });
  await user.click(screen.getByRole("switch", { name: "Auto-compact" }));
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    autoCompactEnabled: false,
  });
  expect(screen.getByRole("button", { name: "90%" })).toBeDisabled();
});

it("complex requests preference saves globally, legacy off defaults to Ask", async () => {
  const { user, store, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  await act(async () => {
    const config = store.getState().config.config;
    store.dispatch(
      updateConfig({ ...config, ui: { ...config.ui, suggestPlan: false } }),
    );
  });
  await user.click(screen.getByText("Show Experimental Settings"));
  await user.click(screen.getByRole("button", { name: "Ask" }));
  await user.click(await screen.findByRole("option", { name: "Always" }));
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    planSwitchPreference: "always",
    suggestPlan: true,
  });
  expect(store.getState().config.config.ui?.planSwitchPreference).toBe(
    "always",
  );
});
