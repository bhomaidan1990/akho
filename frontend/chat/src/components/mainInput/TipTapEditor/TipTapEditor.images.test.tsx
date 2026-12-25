import type { Editor } from "@tiptap/react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithProviders } from "../../../util/test/render";
import { TipTapEditor } from "./TipTapEditor";

const created = vi.hoisted(() => ({ editors: [] as Editor[] }));

vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  return {
    ...actual,
    useEditor: (...args: Parameters<typeof actual.useEditor>) => {
      const editor = actual.useEditor(...args);
      if (editor && !created.editors.includes(editor)) {
        created.editors.push(editor);
      }
      return editor;
    },
  };
});

vi.mock("../visionSupport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../visionSupport")>()),
  modelSeesImages: () => true,
  canAttachImages: () => true,
}));

vi.mock("./utils/imageUtils", () => ({
  handleImageFile: async (_: unknown, file: File) => {
    await new Promise((r) => setTimeout(r, file.name === "a.png" ? 30 : 0));
    return file.name === "bad.txt" ? undefined : [null, `data:${file.name}`];
  },
}));

it("inserts every dropped image at the cursor in order", async () => {
  document.elementFromPoint = () => null;
  await renderWithProviders(
    <TipTapEditor
      availableContextProviders={[]}
      availableSlashCommands={[]}
      isMainInput
      onEnter={() => {}}
      historyKey="chat"
      inputId="main"
    />,
  );
  const input = await screen.findByTestId("editor-input-main");
  const editor = created.editors.at(-1)!;
  act(() => {
    editor.commands.insertContent("look");
  });

  fireEvent.drop(input, {
    dataTransfer: {
      files: ["a.png", "bad.txt", "b.png"].map((name) => new File([], name)),
    },
  });

  const content = () =>
    editor
      .getJSON()
      .content!.map(
        (node) =>
          node.attrs?.src ?? (node.content?.[0] as { text?: string })?.text,
      )
      .filter(Boolean);
  await waitFor(() =>
    expect(content()).toEqual(["look", "data:a.png", "data:b.png"]),
  );

  act(() => {
    editor.commands.insertContent("after");
  });
  expect(content()).toEqual(["look", "data:a.png", "data:b.png", "after"]);
});
