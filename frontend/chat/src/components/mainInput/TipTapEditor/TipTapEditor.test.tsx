import type { Editor } from "@tiptap/react";
import { screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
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

function DestroyFirstEditorBeforeEffects() {
  useLayoutEffect(() => {
    created.editors[0].destroy();
  }, []);
  return null;
}

it("recovers when the editor is destroyed before its effects run", async () => {
  await renderWithProviders(
    <>
      <TipTapEditor
        availableContextProviders={[]}
        availableSlashCommands={[]}
        isMainInput
        onEnter={() => {}}
        historyKey="chat"
        inputId="main"
      />
      <DestroyFirstEditorBeforeEffects />
    </>,
  );

  expect(created.editors[0].isDestroyed).toBe(true);
  const input = await screen.findByTestId("editor-input-main");
  expect(input).toHaveAttribute("contenteditable", "true");
  expect(created.editors.at(-1)?.isDestroyed).toBe(false);
});
