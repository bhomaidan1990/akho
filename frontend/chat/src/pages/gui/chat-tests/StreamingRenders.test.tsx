import { act } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { newSession, streamUpdate } from "../../../redux/slices/sessionSlice";
import { renderWithProviders } from "../../../util/test/render";
import { Chat } from "../Chat";

const renders = vi.hoisted(() => new Map<string, number>());

const count = vi.hoisted(() => (key: string) => {
  renders.set(key, (renders.get(key) ?? 0) + 1);
});

vi.mock("../../../components/StyledMarkdownPreview", () => ({
  default: ({ source }: { source: string }) => {
    count(source);
    return <div>{source}</div>;
  },
}));

vi.mock("../../../components/gui/CopyIconButton", () => ({
  CopyIconButton: ({ text }: { text: string }) => {
    count(`copy ${text}`);
    return null;
  },
}));

const item = (id: string, role: "user" | "assistant", content: string) => ({
  message: { id, role, content },
  contextItems: [],
});

test("streaming does not re-render earlier turns", async () => {
  const { store } = await renderWithProviders(<Chat />);
  await act(async () => {
    store.dispatch(
      newSession({
        sessionId: "s",
        title: "t",
        workspaceDirectory: "",
        history: [
          item("u1", "user", "first"),
          item("a1", "assistant", "old answer."),
          item("u2", "user", "second"),
          item("a2", "assistant", "new"),
        ],
      }),
    );
  });
  const before = new Map(renders);

  for (const content of [" one", " two"]) {
    await act(async () => {
      store.dispatch(streamUpdate([{ role: "assistant", content }]));
    });
  }

  expect(renders.get("new one two")).toBe(1);
  for (const key of ["old answer.", "copy first", "copy second"]) {
    expect(renders.get(key), key).toBe(before.get(key));
  }
});
