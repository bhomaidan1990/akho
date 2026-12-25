import { Fragment, Slice } from "@tiptap/pm/model";
import { NodeSelection, Selection, TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { IIdeMessenger } from "../../../../context/IdeMessenger";
import { handleImageFile } from "./imageUtils";

export async function insertImageFiles(
  ideMessenger: IIdeMessenger,
  view: EditorView,
  files: File[],
) {
  const results = await Promise.all(
    files.map((file) => handleImageFile(ideMessenger, file)),
  );
  const nodes = results.flatMap((result) =>
    result ? [view.state.schema.nodes.image.create({ src: result[1] })] : [],
  );
  if (nodes.length && !view.isDestroyed) {
    const tr = view.state.tr.replaceSelection(
      new Slice(Fragment.from(nodes), 0, 0),
    );
    if (tr.selection instanceof NodeSelection) {
      const end = tr.selection.to;
      let after = Selection.findFrom(tr.doc.resolve(end), 1, true);
      if (!after) {
        tr.insert(end, view.state.schema.nodes.paragraph.create());
        after = TextSelection.create(tr.doc, end + 1);
      }
      tr.setSelection(after);
    }
    view.dispatch(tr);
  }
}
