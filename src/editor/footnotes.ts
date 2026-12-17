// Live Preview footnote decorations: conceals [^id] and ^[inline] delimiters as raised marks
// when the caret is outside the span, while keeping definition lines visible.
import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { proseMask } from "../lib/markdown";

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

function inCode(view: EditorView, pos: number): boolean {
  const tree = syntaxTree(view.state);
  for (let cur = tree.resolveInner(pos, 1) as { name: string; parent: unknown } | null; cur; cur = cur.parent as typeof cur) {
    if (CODE_NODES.has(cur.name)) return true;
  }
  return false;
}

function build(view: EditorView): DecorationSet {
  const doc = view.state.doc;
  const text = doc.toString();
  if (!text.includes("[^") && !text.includes("^[")) return Decoration.none;

  const prose = proseMask(text.split("\n"));
  const ranges = view.state.selection.ranges;
  const touches = (from: number, to: number) => ranges.some((r) => r.from <= to && r.to >= from);

  const items: { from: number; to: number; deco: Decoration }[] = [];
  const seenLines = new Set<number>();

  for (const vis of view.visibleRanges) {
    const startLine = doc.lineAt(vis.from).number;
    const endLine = doc.lineAt(vis.to).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      if (seenLines.has(ln) || !prose[ln - 1]) continue;
      seenLines.add(ln);
      const line = doc.line(ln);
      if (DEF_BODY.test(stripQuotePrefix(line.text))) continue;

      let i = 0;
      const src = line.text;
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
            if (!touches(from, to) && !inCode(view, from + 1)) {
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
            if (!touches(from, to) && !inCode(view, from + 1)) {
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

  items.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const it of items) builder.add(it.from, it.to, it.deco);
  return builder.finish();
}

export const footnotes: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet || u.viewportChanged) this.decorations = build(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);
