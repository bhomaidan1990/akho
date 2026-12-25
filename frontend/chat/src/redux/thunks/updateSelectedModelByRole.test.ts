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
