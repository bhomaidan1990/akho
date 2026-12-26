import { expect, it, vi } from "vitest";
import { ContinueConfig } from "..";
import {
  rectifySelectedModelsFromGlobalContext,
  withChatModel,
} from "./selectedModels";

const selections = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock("../util/GlobalContext", () => ({
  GlobalContext: class {
    get = selections.get;
    update = selections.update;
  },
}));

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

it("does not bind an ambiguous legacy title to an unavailable SSH copy", () => {
  const sshDown = { ...remote, unavailable: true };
  selections.get.mockReturnValue({ desktop: { chat: "Same name" } });
  const result = rectifySelectedModelsFromGlobalContext(
    {
      modelsByRole: {
        chat: [sshDown, local],
        autocomplete: [],
        apply: [],
        edit: [],
        embed: [],
        rerank: [],
      },
      selectedModelByRole: {},
    } as unknown as ContinueConfig,
    "desktop",
  );
  expect(result.selectedModelByRole.chat).toBe(local);
});

it("keeps explicit SSH identity and uses the connected instance after activation", () => {
  const sshDown = { ...remote, unavailable: true };
  selections.get.mockReturnValue({ desktop: { chat: "ssh:gpu-box:qwen" } });
  const down = rectifySelectedModelsFromGlobalContext(
    {
      modelsByRole: {
        chat: [local, sshDown],
        autocomplete: [],
        apply: [],
        edit: [],
        embed: [],
        rerank: [],
      },
      selectedModelByRole: {},
    } as unknown as ContinueConfig,
    "desktop",
  );
  expect(down.selectedModelByRole.chat).toBe(sshDown);
  const sshUp = { ...remote, apiBase: "http://127.0.0.1:23456/" };
  const up = rectifySelectedModelsFromGlobalContext(
    {
      modelsByRole: {
        chat: [local, sshUp],
        autocomplete: [],
        apply: [],
        edit: [],
        embed: [],
        rerank: [],
      },
      selectedModelByRole: {},
    } as unknown as ContinueConfig,
    "desktop",
  );
  expect(up.selectedModelByRole.chat).toBe(sshUp);
  expect(up.selectedModelByRole.chat?.unavailable).toBeUndefined();
});

it("stale explicit SSH selection creates no placeholder when machine publishes zero models", () => {
  selections.get.mockReturnValue({ desktop: { chat: "ssh:gpu-box:qwen" } });
  selections.update.mockClear();
  const result = rectifySelectedModelsFromGlobalContext(
    {
      modelsByRole: {
        chat: [local],
        autocomplete: [],
        apply: [],
        edit: [],
        embed: [],
        rerank: [],
      },
      selectedModelByRole: {},
    } as unknown as ContinueConfig,
    "desktop",
  );
  expect(result.selectedModelByRole.chat).toBeNull();
  // Preference identity is preserved by not rewriting it to a local
  // fallback or a placeholder while the machine is disconnected.
  expect(selections.update).not.toHaveBeenCalled();
});
