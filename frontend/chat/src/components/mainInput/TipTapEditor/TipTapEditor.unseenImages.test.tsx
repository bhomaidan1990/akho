import type { Editor } from "@tiptap/react";
import { act, screen } from "@testing-library/react";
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

it("warns when an attached image will not reach the model", async () => {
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
  await screen.findByTestId("editor-input-main");
  expect(screen.queryByTestId("unseen-images-notice")).toBeNull();

  act(() => {
    created.editors
      .at(-1)!
      .commands.insertContent({ type: "image", attrs: { src: "data:x" } });
  });

  expect(await screen.findByTestId("unseen-images-notice")).toHaveTextContent(
    "Attached images are not sent to this model",
  );
});
