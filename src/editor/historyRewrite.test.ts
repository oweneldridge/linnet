import { describe, expect, it } from "vitest";
import { EditorState, Transaction } from "@codemirror/state";
import { history, isolateHistory, undo, undoDepth } from "@codemirror/commands";
import { historyEditRanges } from "./setup";
import { textChanges } from "../lib/textDiff";

function applyRewrite(
  state: EditorState,
  fn: (text: string) => string,
): EditorState {
  let s = state;
  const current = s.doc.toString();
  const changes = textChanges(current, fn(current));
  if (!changes.length) return s;
  const hist = s.field(historyEditRanges);
  const outside = changes.filter((c) => !hist.all.some((sp) => c.from <= sp.to && c.to >= sp.from));
  const hasInside = outside.length < changes.length;
  if (outside.length) {
    s = s.update({ changes: outside, annotations: Transaction.addToHistory.of(false) }).state;
  }
  if (hasInside) {
    const afterOutside = s.doc.toString();
    const rem = textChanges(afterOutside, fn(afterOutside));
    if (rem.length) {
      const hist2 = s.field(historyEditRanges);
      if (
        undoDepth(s) > 0 &&
        rem.every((c) => hist2.last.some((sp) => c.from >= sp.from && c.to <= sp.to))
      ) {
        s = s.update({ changes: rem, userEvent: "input.type.compose" }).state;
      } else {
        s = s.update({ changes: rem, annotations: isolateHistory.of("full") }).state;
      }
    }
  }
  return s;
}

describe("historyEditRanges rename rewrite + undo", () => {
  it("undoes a user-typed link rewritten during a rename without leaving stray text, keeping pre-existing links renamed", () => {
    const initial = "# Src\n\nsee [[Target]]\n\nmid\n\nend\n";
    let s = EditorState.create({
      doc: initial,
      selection: { anchor: initial.indexOf("mid") + 3 },
      extensions: [history(), historyEditRanges],
    });

    const typed = " see [[Target]] ok";
    const t0 = 1000;
    for (let i = 0; i < typed.length; i++) {
      s = s.update({
        changes: { from: s.selection.main.head, insert: typed[i] },
        selection: { anchor: s.selection.main.head + 1 },
        userEvent: "input.type",
        annotations: Transaction.time.of(t0 + i * 20),
      }).state;
    }

    s = applyRewrite(s, (txt) => txt.replaceAll("[[Target]]", "[[Target Renamed]]"));
    expect(s.doc.toString()).toBe("# Src\n\nsee [[Target Renamed]]\n\nmid see [[Target Renamed]] ok\n\nend\n");

    const viewLike = {
      get state() {
        return s;
      },
      dispatch(tr: Transaction) {
        s = tr.state;
      },
    };
    expect(undo(viewLike)).toBe(true);
    expect(s.doc.toString()).toBe("# Src\n\nsee [[Target Renamed]]\n\nmid\n\nend\n");
    expect(undo(viewLike)).toBe(false);
  });

  it("isolates rewrites against older undo groups rather than corrupting history offsets", () => {
    const initial = "# Src\n\nmid\n\nend\n";
    let s = EditorState.create({
      doc: initial,
      selection: { anchor: initial.indexOf("mid") + 3 },
      extensions: [history(), historyEditRanges],
    });

    s = s.update({
      changes: { from: s.selection.main.head, insert: " [[Target]]" },
      selection: { anchor: s.selection.main.head + " [[Target]]".length },
      userEvent: "input.type",
      annotations: [isolateHistory.of("full"), Transaction.time.of(1000)],
    }).state;
    s = s.update({
      changes: { from: s.doc.toString().indexOf("end") + 3, insert: " tail" },
      userEvent: "input.type",
      annotations: Transaction.time.of(2000),
    }).state;

    s = applyRewrite(s, (txt) => txt.replaceAll("[[Target]]", "[[Target Renamed]]"));
    expect(s.doc.toString()).toBe("# Src\n\nmid [[Target Renamed]]\n\nend tail\n");

    const viewLike = {
      get state() {
        return s;
      },
      dispatch(tr: Transaction) {
        s = tr.state;
      },
    };
    expect(undo(viewLike)).toBe(true);
    expect(s.doc.toString()).toBe("# Src\n\nmid [[Target]]\n\nend tail\n");
    expect(undo(viewLike)).toBe(true);
    expect(s.doc.toString()).toBe("# Src\n\nmid [[Target]]\n\nend\n");
    expect(undo(viewLike)).toBe(true);
    expect(s.doc.toString()).toBe(initial);
  });
});
