// A click just outside a rendered block (a pixel row along its edge, or the
// gutter beside it) resolves to the start or end of the block's hidden source.
// The caret goes on the line beside the block instead, so a key never lands in
// front of its opening markup or after its closing markup. Clicks on the block
// itself are its widget's business.
import { EditorSelection, EditorState } from "@codemirror/state";
import type { Extension, StateField } from "@codemirror/state";
import { BlockType, EditorView, ViewPlugin } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { frontmatterRange } from "./regions";
import { htmlBlockRanges } from "../lib/htmlBlocks";

export function blockEdges(field: StateField<DecorationSet>): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.isUserEvent("select.pointer") || tr.docChanged || !tr.selection) return tr;
    const deco = tr.startState.field(field);
    const doc = tr.startState.doc;
    let moved = false;
    const ranges = tr.newSelection.ranges.map((r) => {
      if (!r.empty) return r;
      let pos = r.head;
      deco.between(r.head, r.head, (from, to, d) => {
        if (!d.spec.block) return;
        if (r.head === to && to < doc.length) pos = doc.lineAt(to + 1).from;
        else if (r.head === from && from > 0) pos = doc.lineAt(from - 1).to;
      });
      if (pos === r.head) return r;
      moved = true;
      return EditorSelection.cursor(pos);
    });
    if (!moved) return tr;
    return [tr, { selection: EditorSelection.create(ranges, tr.newSelection.mainIndex), sequential: true }];
  });
}

const QUOTE_NODES = new Set(["Blockquote"]);
const HTML_NODES = new Set(["HTMLBlock"]);
const BLOCK_NODES = new Set(["FencedCode", "CodeBlock", "Table", "HorizontalRule"]);

function trailingBlockBreak(view: EditorView): string | null {
  const { doc } = view.state;
  if (doc.length === 0) return null;
  const lastLine = doc.line(doc.lines);
  if (lastLine.text.trim() === "") return null;

  const hasAncestor = (names: Set<string>): boolean => {
    for (let n: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(view.state).resolveInner(doc.length, -1); n; n = n.parent) {
      if (names.has(n.name) && n.to === doc.length) return true;
    }
    return false;
  };

  // Blockquotes/callouts and HTML blocks need a blank line so typing below isn't
  // absorbed as a lazy continuation line.
  if (hasAncestor(QUOTE_NODES) || lastLine.text.trimStart().startsWith(">")) return "\n\n";
  if (hasAncestor(HTML_NODES) || htmlBlockRanges(doc.toString()).some((r) => r.toLine === doc.lines - 1)) {
    return "\n\n";
  }

  const lastBlock = view.lineBlockAt(doc.length);
  const trimmed = lastLine.text.trim();
  if (
    lastBlock.type !== BlockType.Text ||
    hasAncestor(BLOCK_NODES) ||
    frontmatterRange(view.state)?.to === doc.length ||
    /^(?:\x60{3,}|~{3,}|\$\$)$/.test(trimmed) ||
    /^(?:!\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)]+\))$/.test(trimmed)
  ) {
    return "\n";
  }
  return null;
}

function contentBottom(view: EditorView): number {
  const { children } = view.contentDOM;
  for (let i = children.length - 1; i >= 0; i--) {
    const r = children[i].getBoundingClientRect();
    if (r.height > 0) return r.bottom;
  }
  return view.documentTop + view.lineBlockAt(view.state.doc.length).bottom;
}

/** Clicking in the whitespace below a block that ends a note without a trailing
 * newline opens a fresh line instead of typing into the block's closing source. */
export const trailingBlockClick: Extension = ViewPlugin.fromClass(
  class {
    private readonly onMouseDown: (event: MouseEvent) => void;
    constructor(private readonly view: EditorView) {
      this.onMouseDown = (event: MouseEvent) => {
        if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
        if (view.state.readOnly) return;
        const target = event.target as Node | null;
        if (!target || (target !== view.scrollDOM && !view.contentDOM.contains(target))) return;
        if (event.clientY <= contentBottom(view)) return;
        const brk = trailingBlockBreak(view);
        if (brk === null) return;
        event.preventDefault();
        const at = view.state.doc.length;
        view.dispatch({
          changes: { from: at, insert: brk },
          selection: { anchor: at + brk.length },
          userEvent: "input",
        });
        view.focus();
      };
      this.view.scrollDOM.addEventListener("mousedown", this.onMouseDown);
    }
    destroy() {
      this.view.scrollDOM.removeEventListener("mousedown", this.onMouseDown);
    }
  },
);
