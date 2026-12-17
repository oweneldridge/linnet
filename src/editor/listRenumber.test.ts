// Replays the recorded list cases through the real commands and compares with the recorded files.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deleteCharBackward, deleteLine, history, insertNewlineAndIndent, isolateHistory, undo } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { markdown, commonmarkLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, StateEffect, Transaction, type StateCommand, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { indentListItem, outdentListItem } from "./listIndent";
import { continueListMarkup } from "./listContinue";
import { renumberLists } from "./listRenumber";
import { historyEditRanges } from "./setup";
import { editorMarkdown } from "./markdownExt";

type Step = { do: string; path?: string; at?: { line: number; ch: number }; text?: string; keys?: string };

const LINNET_CHOICES = new Set([
  "ln-18 sp4.md", // Linnet unindents 4 spaces on Shift-Tab even when indentUnit is tab.
  "ln-25 indented.md", // Linnet stops list renumbering across indented code blocks rather than merging lists across them.
  "ln-25 div.md", // Linnet stops list renumbering at HTML blocks (<div>) rather than merging across them.
  "ln-25 comment.md", // Linnet stops list renumbering at HTML comments (<!-- -->) rather than merging across them.
  "ln-25 math.md", // Linnet stops list renumbering at math blocks ($$) rather than merging across them.
  "ln-29 fence.md", // Linnet does not continue or renumber list-like lines inside fenced code blocks.
  "ln-29 indented.md", // Linnet does not continue or renumber list-like lines inside indented code blocks.
]);

const open = (doc: string, line: number, ch: number) => {
  const state = EditorState.create({
    doc,
    extensions: [
      history(),
      indentUnit.of("\t"),
      renumberLists,
      markdown({ base: commonmarkLanguage, extensions: editorMarkdown, addKeymap: false }),
    ],
  });
  const at = state.doc.line(line + 1).from + ch;
  return state.update({ selection: EditorSelection.cursor(at) }).state;
};

const asView = (state: EditorState) => ({
  state,
  dispatch(spec: Transaction | TransactionSpec) {
    this.state = ("startState" in spec ? spec : this.state.update(spec)).state;
  },
  moveVertically: (range: unknown) => range,
});

function press(view: ReturnType<typeof asView>, key: string) {
  const asState: Parameters<StateCommand>[0] = {
    state: view.state,
    dispatch: (tr) => view.dispatch(tr),
  };
  if (key === "Enter") return continueListMarkup(asState) || insertNewlineAndIndent(asState);
  if (key === "Tab") return indentListItem(view as unknown as EditorView);
  if (key === "Shift-Tab") return outdentListItem(view as unknown as EditorView);
  if (key === "Mod-Shift-k") return deleteLine(view as unknown as EditorView);
  if (key === "Backspace") return deleteCharBackward(view as unknown as EditorView);
  if (key === "Mod-z") return undo(asState);
  throw new Error(`no such key in this test: ${key}`);
}

function typeText(view: ReturnType<typeof asView>, text: string) {
  for (const c of text) {
    if (c === "\n") press(view, "Enter");
    else view.dispatch(view.state.update({ ...view.state.replaceSelection(c), userEvent: "input.type" }));
  }
}

function replay(doc: string, steps: Step[]) {
  const first = steps[0];
  const view = asView(open(doc, first.at!.line, first.at!.ch));
  for (const step of steps) {
    if (step.at) {
      const at = view.state.doc.line(step.at.line + 1).from + step.at.ch;
      view.dispatch(view.state.update({ selection: EditorSelection.cursor(at) }));
    }
    if (step.do === "type") typeText(view, step.text as string);
    else press(view, step.keys as string);
  }
  return view.state.doc.toString();
}

const ids = readdirSync("parity/cases")
  .filter((id) => id.startsWith("ln-") && existsSync(join("parity/goldens", id, "observations.json")))
  .sort();

describe("recorded list edits", () => {
  it("found the recordings", () => {
    expect(ids.length).toBeGreaterThanOrEqual(10);
  });

  for (const id of ids) {
    const steps: Step[] = JSON.parse(readFileSync(join("parity/cases", id, "steps.json"), "utf8"));
    const byPath = new Map<string, Step[]>();
    for (const step of steps) {
      if (step.do !== "type" && step.do !== "key") continue;
      const p = step.path as string;
      byPath.set(p, [...(byPath.get(p) ?? []), step]);
    }
    for (const [path, fileSteps] of byPath) {
      if (LINNET_CHOICES.has(`${id} ${path}`)) continue;
      it(`${id} ${path}`, () => {
        const doc = readFileSync(join("parity/cases", id, "vault", path), "utf8");
        const want = readFileSync(join("parity/goldens", id, "vault", path), "utf8");
        expect(replay(doc, fileSteps)).toBe(want);
      });
    }
  }
});

describe("renumbering", () => {
  const enterAt = (doc: string, line: number) => {
    const ch = doc.split("\n")[line].length;
    return replay(doc, [{ do: "key", keys: "Enter", at: { line, ch } }]);
  };

  it("renumbers wrong numbers below when typing in an item (ln-21)", () => {
    const view = asView(open("1. a\n3. b\n7. c", 0, 4));
    typeText(view, "x");
    expect(view.state.doc.toString()).toBe("1. ax\n2. b\n3. c");
  });

  it("doesn't touch a doc on a change that has no user event", () => {
    const state = open("1. a\n3. b\n7. c", 0, 4);
    const next = state.update({ changes: { from: 0, insert: "1. z\n" } }).state;
    expect(next.doc.toString()).toBe("1. z\n1. a\n3. b\n7. c");
  });

  it("keeps a run counting past nine and keeps the caret on its line", () => {
    const doc = Array.from({ length: 10 }, (_, i) => `${i + 1}. x`).join("\n");
    const view = asView(open(doc, 0, 4));
    press(view, "Enter");
    const lines = view.state.doc.toString().split("\n");
    expect(lines[9]).toBe("10. x");
    expect(lines[10]).toBe("11. x");
    expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
  });

  it("strips leading zeros on renumber (ln-27)", () => {
    expect(enterAt("01. a\n02. b\n03. c", 0)).toBe("1. a\n2. \n3. b\n4. c");
  });

  it("counts inside a quote and stops where the quote ends", () => {
    expect(enterAt("> 1. a\n> 2. b\n\n1. c", 0)).toBe("> 1. a\n> 2. \n> 3. b\n\n1. c");
  });

  it("skips deeper items and goes back up a level", () => {
    expect(enterAt("1. a\n\t1. b\n\t2. c\n2. d", 1)).toBe("1. a\n\t1. b\n\t2. \n\t3. c\n2. d");
  });

  it("stops at a bullet at the same level or above", () => {
    expect(enterAt("1. a\n2. b\n- c\n7. d", 0)).toBe("1. a\n2. \n3. b\n- c\n7. d");
  });

  it("Linnet choice: Shift-Tab unindents 4-space nested items and Enter in a fence leaves code untouched", () => {
    expect(replay("1. a\n    1. b\n    2. c\n2. d\n", [{ do: "key", keys: "Shift-Tab", at: { line: 1, ch: 7 } }])).toBe(
      "1. a\n2. b\n    1. c\n3. d\n",
    );
    expect(replay("```\n1. a\n1. b\n```\n", [{ do: "key", keys: "Enter", at: { line: 1, ch: 4 } }])).toBe(
      "```\n1. a\n\n1. b\n```\n",
    );
  });

  it("stops before and skips inside indented code, math, HTML, and multi-line comment blocks", () => {
    expect(enterAt("1. a\n\n    indented code\n\n1. b", 0)).toBe("1. a\n2. \n\n    indented code\n\n1. b");

    const indentedCode = asView(open("x\n\n    1. a\n    1. b", 2, 8));
    typeText(indentedCode, "z");
    expect(indentedCode.state.doc.toString()).toBe("x\n\n    1. az\n    1. b");
    press(indentedCode, "Enter");
    expect(indentedCode.state.doc.toString()).toBe("x\n\n    1. az\n\t\n    1. b");

    expect(enterAt("1. a\n$$\n1. x\n1. y\n$$", 0)).toBe("1. a\n2. \n$$\n1. x\n1. y\n$$");
    const insideMath = asView(open("1. a\n$$\n1. x\n1. y\n$$", 2, 4));
    typeText(insideMath, "z");
    expect(insideMath.state.doc.toString()).toBe("1. a\n$$\n1. xz\n1. y\n$$");

    expect(enterAt("1. a\n<div>\n1. x\n1. y\n</div>", 0)).toBe("1. a\n2. \n<div>\n1. x\n1. y\n</div>");
    const insideHtml = asView(open("1. a\n<div>\n1. x\n1. y\n</div>", 2, 4));
    typeText(insideHtml, "z");
    expect(insideHtml.state.doc.toString()).toBe("1. a\n<div>\n1. xz\n1. y\n</div>");

    expect(enterAt("1. a\n%%\n1. x\n1. y\n%%", 0)).toBe("1. a\n2. \n%%\n1. x\n1. y\n%%");
    const insideComment = asView(open("1. a\n%%\n1. x\n1. y\n%%", 2, 4));
    typeText(insideComment, "z");
    expect(insideComment.state.doc.toString()).toBe("1. a\n%%\n1. xz\n1. y\n%%");
  });

  it("ignores IME composition and preserves transaction annotations, effects, userEvent, and undo grouping", () => {
    const compose = open("1. a\n3. b", 0, 4).update({
      changes: { from: 4, insert: "x" },
      userEvent: "input.type.compose",
    });
    expect(compose.state.doc.toString()).toBe("1. ax\n3. b");

    const tagEffect = StateEffect.define<string>();
    const seen: { userEvent: string | undefined; time: number | undefined; isolated: unknown; effect: string | undefined }[] = [];
    const spy = EditorState.transactionExtender.of((tr) => {
      if (tr.docChanged) {
        seen.push({
          userEvent: tr.annotation(Transaction.userEvent),
          time: tr.annotation(Transaction.time),
          isolated: tr.annotation(isolateHistory),
          effect: tr.effects.find((e) => e.is(tagEffect))?.value,
        });
      }
      return null;
    });

    let state = EditorState.create({
      doc: "1. a\n3. b",
      extensions: [history(), historyEditRanges, indentUnit.of("\t"), renumberLists, spy],
    });
    const tr1 = state.update({
      changes: { from: 4, insert: "x" },
      userEvent: "input.type",
      annotations: [Transaction.time.of(1000), isolateHistory.of("after")],
      effects: tagEffect.of("kept"),
    });
    state = tr1.state;
    expect(state.doc.toString()).toBe("1. ax\n2. b");
    expect(seen.some((s) => s.userEvent === "input.type" && s.time === 1000 && s.isolated === "after" && s.effect === "kept")).toBe(true);

    // Consecutive typed edits without isolation join into one history group and stay joined in historyEditRanges.
    let typed = EditorState.create({
      doc: "1. a\n3. b",
      extensions: [history(), historyEditRanges, indentUnit.of("\t"), renumberLists],
    });
    typed = typed.update({
      changes: { from: 4, insert: "x" },
      userEvent: "input.type",
      annotations: Transaction.time.of(1000),
    }).state;
    typed = typed.update({
      changes: { from: 5, insert: "y" },
      userEvent: "input.type",
      annotations: Transaction.time.of(1050),
    }).state;
    expect(typed.doc.toString()).toBe("1. axy\n2. b");
    expect(typed.field(historyEditRanges).last).toEqual([
      { from: 4, to: 6 },
      { from: 7, to: 8 },
    ]);
    let undone = typed;
    undo({ state: typed, dispatch: (t) => (undone = t.state) });
    expect(undone.doc.toString()).toBe("1. a\n3. b");
  });
});

describe("Enter on a task item", () => {
  const enter = (doc: string) => replay(doc, [{ do: "key", keys: "Enter", at: { line: 0, ch: doc.split("\n")[0].length } }]);

  it("continues a numbered task as unticked", () => {
    expect(enter("1. [x] a")).toBe("1. [x] a\n2. [ ] ");
  });

  it("continues a bulleted task", () => {
    expect(enter("- [ ] a")).toBe("- [ ] a\n- [ ] ");
  });

  it("leaves the list from an empty task", () => {
    expect(enter("- [ ] ")).toBe("");
    expect(enter("1. [ ] ")).toBe("");
  });

  it("outdents an empty nested list item before leaving the list", () => {
    const afterFirstEnter = replay("- a\n\t- b\n\t- ", [{ do: "key", keys: "Enter", at: { line: 2, ch: 3 } }]);
    expect(afterFirstEnter).toBe("- a\n\t- b\n- ");
    const afterSecondEnter = replay(afterFirstEnter, [{ do: "key", keys: "Enter", at: { line: 2, ch: 2 } }]);
    expect(afterSecondEnter).toBe("- a\n\t- b\n");

    const orderedOutdent = replay("1. a\n\t1. b\n\t2. ", [{ do: "key", keys: "Enter", at: { line: 2, ch: 4 } }]);
    expect(orderedOutdent).toBe("1. a\n\t1. b\n2. ");
  });

  it("leaves a plain item alone", () => {
    expect(enter("- a")).toBe("- a\n- ");
  });
});
