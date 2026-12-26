import { describe, expect, it, vi } from "vitest";
import { updateSelectedModelByRole } from "./updateSelectedModelByRole";

async function saveWith(status: "success" | "error") {
  const request = vi.fn().mockResolvedValue({ status });
  const onSave = vi.fn();
  const config = { modelsByRole: { chat: [{ title: "m" }] } };

  await updateSelectedModelByRole({
    role: "chat",
    modelTitle: "m",
    selectedProfile: { id: "p" } as any,
    onSave,
  })(vi.fn(), () => ({ config: { config } }) as any, {
    ideMessenger: { request },
  } as any);
  await Promise.resolve();

  return onSave.mock.calls.map(([save]) => save);
}

describe("updateSelectedModelByRole", () => {
  it("reports whether the selection was saved", async () => {
    expect(await saveWith("success")).toEqual(["saving", "saved"]);
    expect(await saveWith("error")).toEqual(["saving", "failed"]);
  });
});

describe("duplicate model titles", () => {
  it("selects and persists the explicit SSH identity, not the local copy", async () => {
    const local = { title: "same:latest", model: "same:latest" };
    const remote = {
      ...local,
      origin: "ssh",
      originName: "GPU box",
      unavailable: true,
    };
    const config = {
      modelsByRole: { chat: [local, remote] },
      selectedModelByRole: { chat: local },
    };
    const dispatch = vi.fn();
    const post = vi.fn();
    await updateSelectedModelByRole({
      role: "chat",
      modelTitle: "ssh:GPU box:same:latest",
      selectedProfile: { id: "p" } as any,
    })(dispatch, () => ({ config: { config } }) as any, {
      ideMessenger: { post },
    } as any);
    const update = dispatch.mock.calls
      .map(([action]) => action)
      .find((action) => action.payload?.selectedModelByRole);
    expect(update.payload.selectedModelByRole.chat).toBe(remote);
    expect(post).toHaveBeenCalledWith(
      "config/updateSelectedModel",
      expect.objectContaining({ title: "ssh:GPU box:same:latest" }),
    );
  });
});
