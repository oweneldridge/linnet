import { describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { commonmarkLanguage, markdown } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, type StateCommand } from "@codemirror/state";
import { markdownKeys, toggleBold, toggleItalic } from "./markdownKeys";

function createState(doc: string, ranges: { from: number; to?: number }[]) {
  const sel = EditorSelection.create(ranges.map((r) => EditorSelection.range(r.from, r.to ?? r.from)));
  return EditorState.create({
    doc,
    selection: sel,
    extensions: [EditorState.allowMultipleSelections.of(true), history(), markdown({ base: commonmarkLanguage, addKeymap: false })],
  });
}

function run(state: EditorState, cmd: StateCommand): EditorState {
  let next = state;
  cmd({ state, dispatch: (tr) => (next = tr.state) });
  return next;
}

const insertLinkCmd = markdownKeys.find((k) => k.key === "Mod-k")!.run as StateCommand;

describe("toggleBold and toggleItalic", () => {
  it("inserts empty marker pairs on an empty line or in whitespace", () => {
    const b = run(createState("", [{ from: 0 }]), toggleBold);
    expect(b.doc.toString()).toBe("****");
    expect(b.selection.main.head).toBe(2);

    const i = run(createState("a  b", [{ from: 2 }]), toggleItalic);
    expect(i.doc.toString()).toBe("a ** b");
    expect(i.selection.main.head).toBe(3);
  });

  it("wraps the word under a collapsed caret", () => {
    const s = run(createState("make this bold", [{ from: 13 }]), toggleBold);
    expect(s.doc.toString()).toBe("make this **bold**");
    expect(s.selection.main.head).toBe(15);
  });

  it("toggles off when the caret or selection is inside formatted text", () => {
    const s1 = run(createState("**bold** text", [{ from: 4 }]), toggleBold);
    expect(s1.doc.toString()).toBe("bold text");
    expect(s1.selection.main.head).toBe(2);

    const s2 = run(createState("__bold__ text", [{ from: 2, to: 6 }]), toggleBold);
    expect(s2.doc.toString()).toBe("bold text");

    const s3 = run(createState("**bold** text", [{ from: 0, to: 8 }]), toggleBold);
    expect(s3.doc.toString()).toBe("bold text");

    const s4 = run(createState("*it* text", [{ from: 2 }]), toggleItalic);
    expect(s4.doc.toString()).toBe("it text");
  });

  it("wraps a word selection, moves surrounding spaces outside, and keeps trailing newlines outside", () => {
    const s1 = run(createState("one two three", [{ from: 4, to: 7 }]), toggleBold);
    expect(s1.doc.toString()).toBe("one **two** three");
    expect(s1.selection.main.from).toBe(6);
    expect(s1.selection.main.to).toBe(9);

    const s2 = run(createState("a one b", [{ from: 1, to: 6 }]), toggleBold);
    expect(s2.doc.toString()).toBe("a **one** b");

    const s3 = run(createState("one\ntwo\n", [{ from: 0, to: 4 }]), toggleBold);
    expect(s3.doc.toString()).toBe("**one**\ntwo\n");
  });

  it("extends bold when selection overlaps an existing bold span (v1.14)", () => {
    const s1 = run(createState("some **bold text** on the line", [{ from: 12, to: 30 }]), toggleBold);
    expect(s1.doc.toString()).toBe("some **bold text on the line**");

    const s2 = run(createState("some **bold text** on the line", [{ from: 0, to: 12 }]), toggleBold);
    expect(s2.doc.toString()).toBe("**some bold text** on the line");
  });

  it("supports combining bold and italic and toggling each back", () => {
    const s1 = run(createState("*one*", [{ from: 1, to: 4 }]), toggleBold);
    expect(s1.doc.toString()).toBe("***one***");
    const s2 = run(s1, toggleBold);
    expect(s2.doc.toString()).toBe("*one*");
    const s3 = run(s2, toggleItalic);
    expect(s3.doc.toString()).toBe("one");
  });

  it("supports multiple cursors and single-step undo", () => {
    const s0 = createState("one\n**two**", [
      { from: 0, to: 3 },
      { from: 6, to: 9 },
    ]);
    const s1 = run(s0, toggleBold);
    expect(s1.doc.toString()).toBe("**one**\ntwo");
    const s2 = run(s1, undo);
    expect(s2.doc.toString()).toBe("one\n**two**");
  });

  it("wraps multiple lines while keeping block prefixes outside markers", () => {
    const s = run(createState("- item 1\n- item 2", [{ from: 2, to: 17 }]), toggleBold);
    expect(s.doc.toString()).toBe("- **item 1**\n- **item 2**");
  });

  it("deduplicates multiple cursors inside the same word or formatted node", () => {
    const b = run(createState("one", [{ from: 1 }, { from: 2 }]), toggleBold);
    expect(b.doc.toString()).toBe("**one**");
    expect(b.selection.ranges.map((r) => r.from)).toEqual([3, 4]);

    const unwrapped = run(b, toggleBold);
    expect(unwrapped.doc.toString()).toBe("one");
    expect(unwrapped.selection.ranges.map((r) => r.from)).toEqual([1, 2]);

    const i = run(createState("one", [{ from: 0 }, { from: 3 }]), toggleItalic);
    expect(i.doc.toString()).toBe("*one*");
    expect(i.selection.ranges.map((r) => r.from)).toEqual([1, 4]);
  });

  it("preserves existing __ and _ delimiters when extending or merging formatted spans", () => {
    const extBoldRight = run(createState("some __bold text__ on the line", [{ from: 12, to: 30 }]), toggleBold);
    expect(extBoldRight.doc.toString()).toBe("some __bold text on the line__");

    const extBoldLeft = run(createState("some __bold text__ on the line", [{ from: 0, to: 12 }]), toggleBold);
    expect(extBoldLeft.doc.toString()).toBe("__some bold text__ on the line");

    const extItalicRight = run(createState("some _italic text_ on the line", [{ from: 13, to: 30 }]), toggleItalic);
    expect(extItalicRight.doc.toString()).toBe("some _italic text on the line_");

    const extItalicLeft = run(createState("some _italic text_ on the line", [{ from: 0, to: 13 }]), toggleItalic);
    expect(extItalicLeft.doc.toString()).toBe("_some italic text_ on the line");

    const merged = run(createState("**one** and __two__", [{ from: 4, to: 16 }]), toggleBold);
    expect(merged.doc.toString()).toBe("**one and two**");
  });
});

describe("Mod-k insertLink", () => {
  it("inserts an empty link or wraps the selection with caret in the URL", () => {
    const empty = run(createState("", [{ from: 0 }]), insertLinkCmd);
    expect(empty.doc.toString()).toBe("[]()");
    expect(empty.selection.main.head).toBe(1);

    const wrapped = run(createState("see docs here", [{ from: 4, to: 8 }]), insertLinkCmd);
    expect(wrapped.doc.toString()).toBe("see [docs]() here");
    expect(wrapped.selection.main.head).toBe(11);
  });
});
