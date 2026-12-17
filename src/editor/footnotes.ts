// Live Preview footnote decorations: conceals [^id] and ^[inline] delimiters as raised marks
// when the caret is outside the span, while keeping definition lines visible.
import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { frontmatterRange, treeChanged } from "./regions";

function stripQuotePrefix(line: string): string {
  let i = 0;
  while (i < line.length) {
    let s = i;
    let sp = 0;
    while (s < line.length && line[s] === " " && sp < 3) {
      s++;
      sp++;
    }
    if (s < line.length && line[s] === ">") {
      i = s + 1;
      if (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    } else {
      break;
    }
  }
  return line.slice(i);
}

const DEF_BODY = /^[ \t]*\[\^[^\]\s]+\]:/;
const CODE_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode", "CodeText", "CodeMark", "CodeInfo"]);

const CONCEAL = Decoration.replace({});
const REF_MARK = Decoration.mark({ class: "cm-footnote-ref" });
const INLINE_MARK = Decoration.mark({ class: "cm-footnote-inline" });

function inCode(tree: Tree, pos: number): boolean {
  for (let cur = tree.resolveInner(pos, 1) as { name: string; parent: unknown } | null; cur; cur = cur.parent as typeof cur) {
    if (CODE_NODES.has(cur.name)) return true;
  }
  return false;
}

function build(view: EditorView, fm: { from: number; to: number } | null): DecorationSet {
  const doc = view.state.doc;
  const ranges = view.state.selection.ranges;
  const touches = (from: number, to: number) => ranges.some((r) => r.from <= to && r.to >= from);

  let tree: Tree | null = null;
  const items: { from: number; to: number; deco: Decoration }[] = [];
  const seenLines = new Set<number>();

  for (const vis of view.visibleRanges) {
    const startLine = doc.lineAt(vis.from).number;
    const endLine = doc.lineAt(vis.to).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      if (seenLines.has(ln)) continue;
      seenLines.add(ln);
      const line = doc.line(ln);
      if (fm && line.to <= fm.to) continue;
      const src = line.text;
      if (!src.includes("[^") && !src.includes("^[")) continue;
      if (DEF_BODY.test(stripQuotePrefix(src))) continue;

      let i = 0;
      while (i < src.length) {
        if (src[i] === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === "[" && src[i + 1] === "^") {
          let j = i + 2;
          let valid = true;
          while (j < src.length) {
            const ch = src[j];
            if (ch === " " || ch === "\t" || ch === "[") {
              valid = false;
              break;
            }
            if (ch === "]") break;
            j++;
          }
          if (valid && j < src.length && j > i + 2) {
            const from = line.from + i;
            const to = line.from + j + 1;
            tree ??= syntaxTree(view.state);
            if (!touches(from, to) && !inCode(tree, from + 1)) {
              items.push({ from, to: from + 2, deco: CONCEAL });
              items.push({ from: from + 2, to: to - 1, deco: REF_MARK });
              items.push({ from: to - 1, to, deco: CONCEAL });
            }
            i = j + 1;
            continue;
          }
        } else if (src[i] === "^" && src[i + 1] === "[") {
          let depth = 1;
          let j = i + 2;
          while (j < src.length && depth > 0) {
            if (src[j] === "\\" && j + 1 < src.length) {
              j += 2;
              continue;
            }
            if (src[j] === "[") depth++;
            else if (src[j] === "]") depth--;
            if (depth === 0) break;
            j++;
          }
          if (depth === 0 && j < src.length && j > i + 2) {
            const from = line.from + i;
            const to = line.from + j + 1;
            tree ??= syntaxTree(view.state);
            if (!touches(from, to) && !inCode(tree, from + 1)) {
              items.push({ from, to: from + 2, deco: CONCEAL });
              items.push({ from: from + 2, to: to - 1, deco: INLINE_MARK });
              items.push({ from: to - 1, to, deco: CONCEAL });
            }
            i = j + 1;
            continue;
          }
        }
        i++;
      }
    }
  }

  if (items.length === 0) return Decoration.none;
  items.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const it of items) builder.add(it.from, it.to, it.deco);
  return builder.finish();
}

export const footnotes: Extension = ViewPlugin.fromClass(
  class {
    fm: { from: number; to: number } | null;
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.fm = frontmatterRange(view.state);
      this.decorations = build(view, this.fm);
    }
    update(u: ViewUpdate) {
      if (u.docChanged) this.fm = frontmatterRange(u.view.state);
      if (u.docChanged || u.selectionSet || u.viewportChanged || treeChanged(u)) {
        this.decorations = build(u.view, this.fm);
      }
    }
  },
  { decorations: (v) => v.decorations },
);
