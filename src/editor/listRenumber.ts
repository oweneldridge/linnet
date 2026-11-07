// Keeps numbered lists counting after an edit that adds, removes or moves lines, walking forward
// from the changed line. A level is the marker's column divided by 4, so items indented by 3 count
// at the level above them (parity/cases/ln-07).
import { EditorState, type ChangeSpec, type Text } from "@codemirror/state";
import { proseMask } from "../lib/markdown";

const MAX_NUMBER = 999_999_999;
const QUOTE = /^ {0,3}>[ \t]?/;
const MARK = /^([ \t]*)(?:(\d{1,9})([.)])|[-*+])(?:[ \t]|$)/;
// Lines that start a block of their own: a list can't run past one.
const OWN_BLOCK = /^[ \t]*(?:#{1,6}(?:\s|$)|```|~~~|<[a-zA-Z!/?]|\||\$\$|([-*_])[ \t]*\1[ \t]*\1[ \t*_-]*$)/;

type Read =
  | { kind: "blank"; depth: number }
  | { kind: "block"; depth: number }
  | { kind: "text"; depth: number; indented: boolean }
  | { kind: "bullet"; depth: number; level: number }
  | { kind: "number"; depth: number; level: number; at: number; digits: string; delim: string };

const levelOf = (indent: string) => {
  let col = 0;
  for (const c of indent) col = c === "\t" ? col + 4 - (col % 4) : col + 1;
  return Math.floor(col / 4);
};

function read(text: string): Read {
  let at = 0;
  let depth = 0;
  for (let q = QUOTE.exec(text); q; q = QUOTE.exec(text.slice(at))) {
    at += q[0].length;
    depth++;
  }
  const rest = text.slice(at);
  if (!rest.trim()) return { kind: "blank", depth };
  if (OWN_BLOCK.test(rest)) return { kind: "block", depth };
  const m = MARK.exec(rest);
  if (!m) return { kind: "text", depth, indented: /^[ \t]/.test(rest) };
  const level = levelOf(m[1]);
  if (!m[2]) return { kind: "bullet", depth, level };
  return { kind: "number", depth, level, at: at + m[1].length, digits: m[2], delim: m[3] };
}

/** Line number to the digits it should have. */
type Numbers = Map<number, string>;

/** A paragraph of its own, as against a line carrying on the item above it. */
const startsParagraph = (doc: Text, i: number, r: Read) =>
  r.kind === "text" && !r.indented && (i === 1 || read(doc.line(i - 1).text).kind === "blank");

/** The number of the item before line `i` at this level, or null if it's the first. */
function previous(doc: Text, set: Numbers, i: number, level: number, depth: number): number | null {
  for (let j = i - 1; j >= 1; j--) {
    const r = read(doc.line(j).text);
    if (r.depth > depth) continue;
    if (r.depth < depth) return null;
    if (r.kind === "block") return null;
    if (r.kind === "blank") continue;
    if (r.kind === "text") {
      if (startsParagraph(doc, j, r)) return null;
      continue;
    }
    if (r.level > level) continue;
    if (r.kind === "bullet" || r.level < level) return null;
    return Number(set.get(j) ?? r.digits);
  }
  return null;
}

/** How many digits a number written with leading zeros keeps; 0 if it has none. */
const widthOf = (digits: string) => (digits.length > 1 && digits[0] === "0" ? digits.length : 0);
const written = (value: number, width: number) => String(value).padStart(width, "0");

/** Items left under one that moved out are now a list of their own, from 1. */
function restartBelow(doc: Text, set: Numbers, i: number, level: number, depth: number) {
  let sub = -1;
  let next = 1;
  for (let j = i + 1; j <= doc.lines; j++) {
    const r = read(doc.line(j).text);
    if (r.depth !== depth || r.kind === "block" || r.kind === "text" || r.kind === "blank") return;
    if (r.level <= level) return;
    if (r.kind === "bullet") return;
    if (sub < 0) sub = r.level;
    if (r.level < sub) return;
    if (r.level === sub) set.set(j, written(next++, widthOf(r.digits)));
  }
}

type Moved = "indent" | "dedent" | null;

function walk(doc: Text, set: Numbers, start: number, moved: Moved) {
  let cur: { level: number; depth: number; next: number; delim: string; width: number } | null = null;
  let gap = false;
  for (let i = start; i <= doc.lines; i++) {
    const r = read(doc.line(i).text);
    if (cur && r.depth > cur.depth) continue; // a quote beside a list doesn't end it (ln-13)
    if (cur && r.depth < cur.depth) return;
    if (r.kind === "block") return;
    if (r.kind === "blank") {
      gap = true;
      continue;
    }
    if (r.kind === "text") {
      if (startsParagraph(doc, i, r)) return;
      continue;
    }
    if (r.kind === "bullet") {
      if (cur && r.level > cur.level) continue;
      return;
    }
    if (cur && r.level > cur.level) continue;
    // A blank line and a new delimiter start another list; a new delimiter alone doesn't (ln-12).
    if (cur && gap && r.delim !== cur.delim) return;
    gap = false;
    let value: number;
    let width = widthOf(r.digits);
    if (cur && r.level === cur.level) {
      value = cur.next;
      width = width || cur.width;
    } else {
      const before = previous(doc, set, i, r.level, r.depth);
      value = before !== null ? before + 1 : moved && i === start ? 1 : Number(r.digits);
    }
    if (value > MAX_NUMBER) return;
    set.set(i, written(value, width));
    if (moved === "dedent" && i === start) restartBelow(doc, set, i, r.level, r.depth);
    cur = { level: r.level, depth: r.depth, next: value + 1, delim: r.delim, width };
  }
}

export const renumberLists = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged) return tr;
  const moved: Moved = tr.isUserEvent("input.indent") ? "indent" : tr.isUserEvent("delete.dedent") ? "dedent" : null;
  if (!tr.isUserEvent("input") && !tr.isUserEvent("delete") && !tr.isUserEvent("move")) return tr;

  const starts = new Set<number>();
  const old = tr.startState.doc;
  tr.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
    if (moved || inserted.lines > 1 || old.lineAt(fromA).number !== old.lineAt(toA).number) starts.add(tr.newDoc.lineAt(fromB).number);
  });
  if (!starts.size) return tr;

  const doc = tr.newDoc;
  const set: Numbers = new Map();
  for (const s of [...starts].sort((a, b) => a - b)) walk(doc, set, s, moved);
  if (!set.size) return tr;
  const prose = proseMask(doc.toString().split("\n"));

  const changes: ChangeSpec[] = [];
  for (const [i, text] of set) {
    if (!prose[i - 1]) continue; // numbers in code or frontmatter stay as they are
    const line = doc.line(i);
    const r = read(line.text);
    if (r.kind !== "number") continue;
    if (text !== r.digits) changes.push({ from: line.from + r.at, to: line.from + r.at + r.digits.length, insert: text });
  }
  return changes.length ? [tr, { changes, sequential: true }] : tr;
});
