// Keeps numbered lists counting after an edit that adds, removes, edits or moves lines,
// walking forward from the changed line. A level is the marker's column divided by 4, so
// items indented by 3 count at the level above them (parity/cases/ln-07, ln-17).
import { EditorState, type ChangeSpec, type Text } from "@codemirror/state";
import { HTML_BLOCK } from "../lib/render";

const QUOTE = /^ {0,3}>[ \t]?/;
const MARK = /^([ \t]*)(?:(\d{1,9})([.)])|[-*+])[ \t]/;
// Lines that start a block of their own: headings, code fences, and thematic breaks.
const OWN_BLOCK = /^[ \t]*(?:#{1,6}(?:\s|$)|```|~~~|([-*_])[ \t]*\1[ \t]*\1[ \t*_-]*$)/;
const CLOSE_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

type HtmlBlockKind = "comment" | "pi" | "cdata" | "decl" | "raw" | "type6";

function indentCols(indent: string): number {
  let col = 0;
  for (const c of indent) col = c === "\t" ? col + 4 - (col % 4) : col + 1;
  return col;
}

function isMathFence(rest: string): boolean {
  return /^[ \t]*\$\$/.test(rest);
}

function htmlBlockKind(rest: string): HtmlBlockKind | null {
  const lead = rest.trimStart();
  if (!lead.startsWith("<")) return null;
  if (lead.startsWith("<!--")) return "comment";
  if (lead.startsWith("<?")) return "pi";
  if (/^<!\[CDATA\[/i.test(lead)) return "cdata";
  if (/^<![A-Z]/.test(lead)) return "decl";
  if (/^<(?:pre|script|style|textarea)(?:[\s/>]|$)/i.test(lead)) return "raw";
  const trimmed = lead.trimEnd();
  if (HTML_BLOCK.test(trimmed) && trimmed.includes(">")) return "type6";
  return null;
}

function htmlBlockClosesOnLine(kind: HtmlBlockKind, rest: string): boolean {
  switch (kind) {
    case "comment":
      return rest.includes("-->");
    case "pi":
      return rest.includes("?>");
    case "cdata":
      return rest.includes("]]>");
    case "decl":
      return rest.includes(">");
    case "raw":
      return /<\/(?:pre|script|style|textarea)\s*>/i.test(rest);
    case "type6":
      return false;
  }
}

function isBlockCommentStart(lineText: string): boolean {
  const m = /^(?: {0,3}>[ \t]?)* {0,3}(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?%%/.exec(lineText);
  if (!m) return false;
  return lineText.indexOf("%%", m[0].length) < 0;
}

type Read =
  | { kind: "blank"; depth: number }
  | { kind: "block"; depth: number }
  | { kind: "text"; depth: number; indented: boolean; cols: number }
  | { kind: "bullet"; depth: number; level: number }
  | { kind: "number"; depth: number; level: number; at: number; digits: string; delim: string };

const levelOf = (indent: string) => Math.floor(indentCols(indent) / 4);

function read(text: string): Read {
  let at = 0;
  let depth = 0;
  for (let q = QUOTE.exec(text); q; q = QUOTE.exec(text.slice(at))) {
    at += q[0].length;
    depth++;
  }
  const rest = text.slice(at);
  if (!rest.trim()) return { kind: "blank", depth };
  if (OWN_BLOCK.test(rest) || isMathFence(rest) || htmlBlockKind(rest) !== null || isBlockCommentStart(text)) {
    return { kind: "block", depth };
  }
  const m = MARK.exec(rest);
  if (!m) {
    const ws = /^[ \t]*/.exec(rest)![0];
    return { kind: "text", depth, indented: ws.length > 0, cols: indentCols(ws) };
  }
  const level = levelOf(m[1]);
  if (!m[2]) return { kind: "bullet", depth, level };
  return { kind: "number", depth, level, at: at + m[1].length, digits: m[2], delim: m[3] };
}

/**
 * Scan lines `1..maxLine` lazily without flattening `doc` to a string, returning
 * a 1-based byte mask where `1` means the line lies inside frontmatter, fenced code,
 * indented code, a math block, an HTML block, or a multi-line `%%` comment block.
 */
export function nonListLineMask(doc: Text, maxLine = doc.lines): Uint8Array {
  const limit = Math.min(Math.max(1, maxLine), doc.lines);
  const mask = new Uint8Array(limit + 1);
  if (limit === 0) return mask;

  // Check optional leading YAML frontmatter first without splitting the doc.
  let lineNo = 1;
  if (doc.lines >= 2 && /^\uFEFF?---\r?$/.test(doc.line(1).text)) {
    let fmClose = -1;
    const scanMax = doc.lines;
    for (let j = 2; j <= scanMax; j++) {
      if (doc.line(j).text.startsWith("---")) {
        fmClose = j;
        break;
      }
    }
    if (fmClose >= 2) {
      const endFm = Math.min(limit, fmClose);
      for (let j = 1; j <= endFm; j++) mask[j] = 1;
      lineNo = endFm + 1;
    }
  }
  if (lineNo > limit) return mask;

  let fence: { marker: string; len: number; depth: number } | null = null;
  let math: { depth: number } | null = null;
  let html: { kind: HtmlBlockKind; depth: number } | null = null;
  let inComment = false;
  let inIndentedCode = false;
  let prevBlank = lineNo === 1;
  let activeListCol = -1;

  const iter = doc.iterLines(lineNo, limit + 1);
  while (!iter.next().done) {
    const text = iter.value;
    const cur = lineNo++;

    if (fence) {
      mask[cur] = 1;
      let at = 0;
      let depth = 0;
      for (let q = QUOTE.exec(text); q; q = QUOTE.exec(text.slice(at))) {
        at += q[0].length;
        depth++;
      }
      const rest = text.slice(at);
      const close = CLOSE_FENCE.exec(rest);
      if (depth < fence.depth || (close && close[1][0] === fence.marker && close[1].length >= fence.len)) {
        fence = null;
      }
      prevBlank = !rest.trim();
      activeListCol = -1;
      inIndentedCode = false;
      continue;
    }

    if (inComment) {
      mask[cur] = 1;
      if (text.includes("%%")) {
        inComment = false;
      }
      prevBlank = !text.trim();
      continue;
    }

    let at = 0;
    let depth = 0;
    for (let q = QUOTE.exec(text); q; q = QUOTE.exec(text.slice(at))) {
      at += q[0].length;
      depth++;
    }
    const rest = text.slice(at);
    const trimmed = rest.trim();

    if (math) {
      if (depth < math.depth) {
        math = null;
      } else {
        mask[cur] = 1;
        if (rest.trimEnd().endsWith("$$")) math = null;
        prevBlank = !trimmed;
        activeListCol = -1;
        inIndentedCode = false;
        continue;
      }
    }

    if (html) {
      if (!trimmed && html.kind === "type6") {
        html = null;
        prevBlank = true;
        activeListCol = -1;
        inIndentedCode = false;
        continue;
      }
      if (depth < html.depth) {
        html = null;
      } else {
        mask[cur] = 1;
        if (htmlBlockClosesOnLine(html.kind, rest)) html = null;
        prevBlank = !trimmed;
        activeListCol = -1;
        inIndentedCode = false;
        continue;
      }
    }

    if (!trimmed) {
      prevBlank = true;
      if (inIndentedCode) mask[cur] = 1;
      continue;
    }

    const fenceMatch = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(rest);
    if (fenceMatch && !(fenceMatch[2][0] === "`" && fenceMatch[3].includes("`"))) {
      mask[cur] = 1;
      fence = { marker: fenceMatch[2][0], len: fenceMatch[2].length, depth };
      prevBlank = false;
      activeListCol = -1;
      inIndentedCode = false;
      continue;
    }

    if (isBlockCommentStart(text)) {
      mask[cur] = 1;
      inComment = true;
      prevBlank = false;
      activeListCol = -1;
      inIndentedCode = false;
      continue;
    }

    if (isMathFence(rest)) {
      mask[cur] = 1;
      const afterOpen = rest.trimStart().slice(2);
      if (!afterOpen.trimEnd().endsWith("$$")) {
        math = { depth };
      }
      prevBlank = false;
      activeListCol = -1;
      inIndentedCode = false;
      continue;
    }

    const hk = htmlBlockKind(rest);
    if (hk !== null) {
      mask[cur] = 1;
      if (!htmlBlockClosesOnLine(hk, rest)) {
        html = { kind: hk, depth };
      }
      prevBlank = false;
      activeListCol = -1;
      inIndentedCode = false;
      continue;
    }

    const ws = /^[ \t]*/.exec(rest)![0];
    const cols = indentCols(ws);
    if (inIndentedCode) {
      if (cols >= 4) {
        mask[cur] = 1;
        prevBlank = false;
        continue;
      }
      inIndentedCode = false;
    }

    const listThreshold = activeListCol >= 0 ? activeListCol + 4 : 4;
    if (prevBlank && cols >= listThreshold) {
      mask[cur] = 1;
      inIndentedCode = true;
      prevBlank = false;
      continue;
    }

    const mark = MARK.exec(rest);
    if (mark) {
      activeListCol = indentCols(mark[1]) + (mark[2] ? mark[2].length + 1 : 1) + 1;
    } else if (cols < 4) {
      activeListCol = -1;
    }
    prevBlank = false;
  }

  return mask;
}

export function isLineInNonListBlock(doc: Text, lineNumber: number): boolean {
  return nonListLineMask(doc, lineNumber)[lineNumber] === 1;
}

/** Line number to the digits it should have. */
type Numbers = Map<number, string>;

const levelKey = (depth: number, level: number) => `${depth}:${level}`;

/** A paragraph of its own, as against a line carrying on the item above it. */
const startsParagraph = (doc: Text, i: number, r: Read) =>
  r.kind === "text" && !r.indented && (i === 1 || read(doc.line(i - 1).text).kind === "blank");

/** The number of the item before line `i` at this level, or null if it's the first. */
function previous(doc: Text, set: Numbers, i: number, level: number, depth: number): number | null {
  let afterBlank = false;
  for (let j = i - 1; j >= 1; j--) {
    const r = read(doc.line(j).text);
    if (r.depth > depth) {
      if (r.kind === "number" || r.kind === "bullet") return null;
      afterBlank = false;
      continue;
    }
    if (r.depth < depth) return null;
    if (r.kind === "block") return null;
    if (r.kind === "blank") {
      afterBlank = true;
      continue;
    }
    if (r.kind === "text") {
      if (startsParagraph(doc, j, r) || (afterBlank && r.cols >= 4)) return null;
      afterBlank = false;
      continue;
    }
    afterBlank = false;
    if (r.level > level) continue;
    if (r.kind === "bullet" || r.level < level) return null;
    return Number(set.get(j) ?? r.digits);
  }
  return null;
}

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
    if (r.level === sub) set.set(j, String(next++));
  }
}

type Moved = "indent" | "dedent" | null;

function walk(
  doc: Text,
  set: Numbers,
  start: number,
  moved: Moved,
  deletedStart: Map<string, number>,
) {
  let cur: { level: number; depth: number; next: number } | null = null;
  let afterBlank = false;
  for (let i = start; i <= doc.lines; i++) {
    const r = read(doc.line(i).text);
    if (cur && r.depth > cur.depth) {
      if (r.kind === "number" || r.kind === "bullet") return;
      afterBlank = false;
      continue; // non-list quote lines beside a list don't end it (ln-13)
    }
    if (cur && r.depth < cur.depth) return;
    if (r.kind === "block") return;
    if (r.kind === "blank") {
      if (moved) return; // Tab/Shift-Tab doesn't renumber past a blank line (ln-33)
      afterBlank = true;
      continue;
    }
    if (r.kind === "text") {
      if (startsParagraph(doc, i, r) || (afterBlank && r.cols >= 4)) return;
      afterBlank = false;
      continue;
    }
    afterBlank = false;
    if (r.kind === "bullet") {
      if (cur && r.level > cur.level) continue;
      return;
    }
    if (cur && r.level > cur.level) continue;

    let value: number;
    if (cur && r.level === cur.level) {
      value = cur.next;
    } else {
      const before = previous(doc, set, i, r.level, r.depth);
      if (before !== null) {
        value = before + 1;
      } else {
        const key = levelKey(r.depth, r.level);
        const startNum = deletedStart.get(key);
        if (startNum !== undefined) {
          deletedStart.delete(key);
          value = startNum;
        } else {
          value = moved && i === start ? 1 : Number(r.digits);
        }
      }
    }
    set.set(i, String(value));
    if (moved === "dedent" && i === start) restartBelow(doc, set, i, r.level, r.depth);
    cur = { level: r.level, depth: r.depth, next: value + 1 };
  }
}

export const renumberLists = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged) return tr;
  if (
    tr.isUserEvent("input.type.compose") ||
    tr.isUserEvent("input.renumber") ||
    tr.isUserEvent("undo") ||
    tr.isUserEvent("redo")
  ) {
    return tr;
  }
  const moved: Moved = tr.isUserEvent("input.indent") ? "indent" : tr.isUserEvent("delete.dedent") ? "dedent" : null;
  if (!tr.isUserEvent("input") && !tr.isUserEvent("delete") && !tr.isUserEvent("move")) return tr;

  const starts = new Set<number>();
  const deletedStart = new Map<string, number>();
  const old = tr.startState.doc;
  const emptySet: Numbers = new Map();
  let hasNumberNeighbor = false;

  tr.changes.iterChanges((fromA, toA, fromB, toB) => {
    const startNew = tr.newDoc.lineAt(fromB).number;
    const endNew = tr.newDoc.lineAt(toB).number;
    const checkFrom = Math.max(1, startNew - 1);
    const checkTo = Math.min(tr.newDoc.lines, endNew + 1);
    for (let ln = checkFrom; ln <= checkTo && !hasNumberNeighbor; ln++) {
      if (read(tr.newDoc.line(ln).text).kind === "number") hasNumberNeighbor = true;
    }
    for (let ln = startNew; ln <= endNew; ln++) starts.add(ln);
    if (fromA < toA) {
      const startOld = old.lineAt(fromA).number;
      const endPos = toA > fromA && old.lineAt(toA).from === toA ? toA - 1 : toA;
      const endOld = old.lineAt(endPos).number;
      for (let ln = startOld; ln <= endOld; ln++) {
        const oldLine = old.line(ln);
        const r = read(oldLine.text);
        if (r.kind === "number") hasNumberNeighbor = true;
        if (fromA <= oldLine.from && toA >= oldLine.to) {
          if (r.kind === "number" && previous(old, emptySet, ln, r.level, r.depth) === null) {
            const key = levelKey(r.depth, r.level);
            if (!deletedStart.has(key)) deletedStart.set(key, Number(r.digits));
          }
        }
      }
    }
  });
  if (!starts.size || !hasNumberNeighbor) return tr;

  const doc = tr.newDoc;
  const set: Numbers = new Map();
  for (const s of [...starts].sort((a, b) => a - b)) walk(doc, set, s, moved, deletedStart);
  if (!set.size) return tr;

  let maxLine = 1;
  for (const ln of set.keys()) if (ln > maxLine) maxLine = ln;
  const blocked = nonListLineMask(doc, maxLine);

  const changes: ChangeSpec[] = [];
  for (const [i, text] of set) {
    if (blocked[i]) continue; // numbers in frontmatter, code, math, HTML, or comment blocks stay as they are
    const line = doc.line(i);
    const r = read(line.text);
    if (r.kind !== "number") continue;
    if (text !== r.digits) changes.push({ from: line.from + r.at, to: line.from + r.at + r.digits.length, insert: text });
  }
  if (!changes.length) return tr;

  return [tr, { changes, sequential: true }];
});
