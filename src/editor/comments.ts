// Dims %%comments%% in Live Preview, which shows them. A note holding a %% is scanned again on
// every edit, since a blank line or a fence elsewhere can change what it opens or closes. Any
// other note is scanned only when an edit touches a %.
import { StateField } from "@codemirror/state";
import type { Text } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { commentRanges } from "../lib/render";

const DIM = Decoration.mark({ class: "cm-comment" });

interface Comments {
  deco: DecorationSet;
  marked: boolean;
}

function scan(doc: Text): Comments {
  const text = doc.toString();
  return {
    deco: Decoration.set(commentRanges(text).map(([from, to]) => DIM.range(from, to))),
    marked: text.includes("%%"),
  };
}

export const comments = StateField.define<Comments>({
  create: (state) => scan(state.doc),
  update(value, tr) {
    if (!tr.docChanged) return value;
    let rescan = value.marked;
    const start = tr.startState.doc;
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (rescan) return;
      rescan = inserted.toString().includes("%") || start.lineAt(fromA).text.includes("%") || start.lineAt(toA).text.includes("%");
    });
    return rescan ? scan(tr.state.doc) : { deco: value.deco.map(tr.changes), marked: false };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});
