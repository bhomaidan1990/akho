import { expect, it } from "vitest";
import { ContinueConfig } from "..";
import { withChatModel } from "./selectedModels";

const local = { title: "Same name", model: "qwen" };
const remote = { ...local, origin: "ssh", originName: "gpu-box" };
const config = {
  modelsByRole: { chat: [local, remote] },
  selectedModelByRole: { chat: local, embed: "embedder" },
} as unknown as ContinueConfig;

it("uses the requested model without changing the user's selection", () => {
  const pinned = withChatModel(config, "ssh:gpu-box:qwen");
  expect(pinned.selectedModelByRole).toEqual({
    chat: remote,
    embed: "embedder",
  });
  expect(config.selectedModelByRole.chat).toBe(local);
});

it("keeps the selection when no model is requested", () => {
  expect(withChatModel(config, undefined)).toBe(config);
});

it("fails instead of switching when the model is gone", () => {
  expect(() => withChatModel(config, "Removed")).toThrow(
    'The model "Removed" is no longer configured.',
  );
});
