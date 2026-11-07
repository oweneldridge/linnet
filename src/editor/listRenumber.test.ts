// Replays the recorded list cases through the real commands and compares with the recorded files.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deleteLine } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { markdown, commonmarkLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, type StateCommand, type Transaction, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { indentListItem, outdentListItem } from "./listIndent";
import { continueListMarkup } from "./listContinue";
import { renumberLists } from "./listRenumber";
import { editorMarkdown } from "./markdownExt";

type Step = { do: string; path?: string; at?: { line: number; ch: number }; text?: string; keys?: string };

const open = (doc: string, line: number, ch: number) => {
  const state = EditorState.create({
    doc,
    extensions: [indentUnit.of("\t"), renumberLists, markdown({ base: commonmarkLanguage, extensions: editorMarkdown, addKeymap: false })],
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
  if (key === "Enter") return continueListMarkup(asState);
  if (key === "Tab") return indentListItem(view as unknown as EditorView);
  if (key === "Shift-Tab") return outdentListItem(view as unknown as EditorView);
  if (key === "Mod-Shift-k") return deleteLine(view as unknown as EditorView);
  throw new Error(`no such key in this test: ${key}`);
}

function typeText(view: ReturnType<typeof asView>, text: string) {
  for (const c of text) {
    if (c === "\n") press(view, "Enter");
    else view.dispatch(view.state.update({ ...view.state.replaceSelection(c), userEvent: "input.type" }));
  }
}

function replay(doc: string, step: Step) {
  const view = asView(open(doc, step.at!.line, step.at!.ch));
  if (step.do === "type") typeText(view, step.text as string);
  else press(view, step.keys as string);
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
    for (const step of steps.filter((s) => s.do === "type" || s.do === "key")) {
      it(`${id} ${step.path}`, () => {
        const doc = readFileSync(join("parity/cases", id, "vault", step.path as string), "utf8");
        const want = readFileSync(join("parity/goldens", id, "vault", step.path as string), "utf8");
        expect(replay(doc, step)).toBe(want);
      });
    }
  }
});

describe("renumbering", () => {
  const enterAt = (doc: string, line: number) => {
    const ch = doc.split("\n")[line].length;
    return replay(doc, { do: "key", keys: "Enter", at: { line, ch } });
  };

  it("leaves hand-typed numbers alone while typing in an item", () => {
    const view = asView(open("1. a\n3. b\n7. c", 0, 4));
    typeText(view, "x");
    expect(view.state.doc.toString()).toBe("1. ax\n3. b\n7. c");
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

  it("keeps zero padding", () => {
    expect(enterAt("01. a\n02. b\n03. c", 0)).toBe("01. a\n02. \n03. b\n04. c");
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
});

describe("Enter on a task item", () => {
  const enter = (doc: string) => replay(doc, { do: "key", keys: "Enter", at: { line: 0, ch: doc.split("\n")[0].length } });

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

  it("leaves a plain item alone", () => {
    expect(enter("- a")).toBe("- a\n- ");
  });
});
