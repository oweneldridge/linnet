// Dims %%comments%% in Live Preview, which shows them. Tracks comment spans and skips
// full-document rescans on edits that cannot create, close, move, or split a comment.
import { StateField, type Text, type Transaction } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { commentRanges } from "../lib/render";

const DIM = Decoration.mark({ class: "cm-comment" });
const COMMENT_SPECIAL = /[%`~[\]\\>\n-]/;
const COMMENT_LINE = /[%`~[\\]/;

interface Comments {
  deco: DecorationSet;
  marked: boolean;
  spans: [number, number][];
  fmEnd: number;
}

function fmEndFor(doc: Text): number {
  const first = doc.line(1);
  if (!/^\uFEFF?---\r?$/.test(first.text)) return first.to;
  let lineNo = 2;
  const iter = doc.iterLines(2);
  while (!iter.next().done) {
    if (iter.value.startsWith("---")) return doc.line(lineNo).to;
    lineNo++;
  }
  return doc.length;
}

function scan(doc: Text): Comments {
  const text = doc.toString();
  const spans = commentRanges(text);
  return {
    deco: Decoration.set(spans.map(([from, to]) => DIM.range(from, to))),
    marked: text.includes("%%"),
    spans,
    fmEnd: fmEndFor(doc),
  };
}

function needsRescan(tr: Transaction, value: Comments): boolean {
  const start = tr.startState.doc;
  const next = tr.state.doc;
  let rescan = false;

  tr.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
    if (rescan) return;
    if (!value.marked) {
      rescan =
        inserted.toString().includes("%") ||
        start.lineAt(fromA).text.includes("%") ||
        start.lineAt(toA).text.includes("%");
      return;
    }

    if (fromA <= value.fmEnd) {
      rescan = true;
      return;
    }
    const del = start.sliceString(fromA, toA);
    const ins = inserted.toString();
    if (COMMENT_SPECIAL.test(del) || COMMENT_SPECIAL.test(ins)) {
      rescan = true;
      return;
    }

    const lineA = start.lineAt(fromA);
    const lineB = next.lineAt(fromB);
    if (lineA.text.trim() === "" || lineB.text.trim() === "") {
      rescan = true;
      return;
    }

    const prefixEnd = /^(?:[ \t>]|(?:[-*+]|\d{1,9}[.)])[ \t])*/.exec(lineA.text)![0].length;
    if (fromA <= lineA.from + Math.max(4, prefixEnd + 1)) {
      rescan = true;
      return;
    }

    if (COMMENT_LINE.test(lineA.text)) {
      rescan = true;
      return;
    }

    for (const [f, t] of value.spans) {
      if (fromA <= t && toA >= f && !(fromA >= f + 2 && toA <= t - 2)) {
        rescan = true;
        return;
      }
    }
  });

  return rescan;
}

export const comments = StateField.define<Comments>({
  create: (state) => scan(state.doc),
  update(value, tr) {
    if (!tr.docChanged) return value;
    if (needsRescan(tr, value)) return scan(tr.state.doc);
    return {
      deco: value.deco.map(tr.changes),
      marked: value.marked,
      spans: value.spans.map(([f, t]): [number, number] => [tr.changes.mapPos(f, 1), tr.changes.mapPos(t, -1)]),
      fmEnd: tr.changes.mapPos(value.fmEnd, 1),
    };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});
