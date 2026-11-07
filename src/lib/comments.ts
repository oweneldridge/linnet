// Finds %%comments%%. A %% at the start of a line with space or nothing after it opens a block,
// which runs to the next %% anywhere and hides the rest of the note if there isn't one. Any other
// %% is a comment only if another closes it before the paragraph ends. A backslash stops a %%
// opening, but not closing (ec-15), and code and wikilinks keep theirs (ec-11, ec-14).
import { frontmatterEnd } from "./markdown";

const FENCE = /^((?: {0,3}>[ \t]?)*)[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const QUOTES = /^(?: {0,3}>[ \t]?)*/;
const PARAGRAPH_BREAK = /\n[ \t>\r]*\n/;
const BEFORE_BLOCK = /^[ \t>]*$/;

const lineEnd = (md: string, from: number) => {
  const n = md.indexOf("\n", from);
  return n < 0 ? md.length : n;
};
const quoteDepth = (quotes: string) => quotes.split(">").length - 1;

function afterFrontmatter(md: string): number {
  if (!md.startsWith("---")) return 0;
  const lines = md.split("\n");
  if (lines[0].trim() !== "---") return 0;
  const end = frontmatterEnd(lines);
  if (end < 0) return 0;
  let at = 0;
  for (let i = 0; i <= end; i++) at += lines[i].length + 1;
  return at;
}

/** Where to go on from a fence opened on the line ending at `end`. It also ends with its quote. */
function pastFence(md: string, end: number, quotes: string, marker: string): number {
  const depth = quoteDepth(quotes);
  let pos = end + 1;
  while (pos < md.length) {
    const e = lineEnd(md, pos);
    const line = md.slice(pos, e);
    const q = (QUOTES.exec(line) as RegExpExecArray)[0];
    if (quoteDepth(q) < depth) return pos;
    const close = CLOSE_FENCE.exec(line.slice(q.length));
    if (close && close[1][0] === marker[0] && close[1].length >= marker.length) return e + 1;
    pos = e + 1;
  }
  return md.length;
}

/** The start of the closing run of exactly `size` backticks, within the paragraph. */
function closingBackticks(md: string, from: number, size: number): number {
  const re = /`+/g;
  re.lastIndex = from;
  for (let m = re.exec(md); m; m = re.exec(md)) {
    if (PARAGRAPH_BREAK.test(md.slice(from, m.index))) return -1;
    if (m[0].length === size) return m.index;
  }
  return -1;
}

/** The end of the comment a %% at `at` opens, or -1 if it's only text. */
function commentEnd(md: string, at: number, lineStart: number): number {
  const close = md.indexOf("%%", at + 2);
  const next = md[at + 2];
  if (BEFORE_BLOCK.test(md.slice(lineStart, at)) && (next === undefined || /\s/.test(next))) {
    return close < 0 ? md.length : close + 2;
  }
  if (close < 0 || PARAGRAPH_BREAK.test(md.slice(at, close))) return -1;
  return close + 2;
}

/** The comments in a note, in order. `code` holds ranges of indented code, which the caller
 * finds with a parse only when a %% could be in one. */
export function findComments(md: string, code: readonly (readonly [number, number])[] = []): [number, number][] {
  const spans: [number, number][] = [];
  if (!md.includes("%%")) return spans;
  const token = /\\[\s\S]|`+|\[\[|%%/g;
  let pos = afterFrontmatter(md);
  while (pos < md.length) {
    let end = lineEnd(md, pos);
    let lineStart = pos;
    const fence = FENCE.exec(md.slice(pos, end));
    if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
      pos = pastFence(md, end, fence[1], fence[2]);
      continue;
    }
    token.lastIndex = pos;
    for (let m = token.exec(md); m && m.index < end; m = token.exec(md)) {
      const t = m[0];
      if (t[0] === "`") {
        const close = closingBackticks(md, m.index + t.length, t.length);
        if (close < 0) continue;
        token.lastIndex = close + t.length;
      } else if (t === "[[") {
        const close = md.indexOf("]]", m.index + 2);
        if (close >= 0 && close < end) token.lastIndex = close + 2;
        continue;
      } else if (t === "%%") {
        const at = m.index;
        const held = code.find(([from, to]) => at >= from && at < to);
        if (held) {
          token.lastIndex = held[1];
        } else {
          const stop = commentEnd(md, at, lineStart);
          if (stop < 0) continue;
          spans.push([at, stop]);
          token.lastIndex = stop;
        }
      } else {
        continue; // a backslash and what it escapes
      }
      if (token.lastIndex > end) {
        lineStart = md.lastIndexOf("\n", token.lastIndex - 1) + 1;
        end = lineEnd(md, token.lastIndex);
      }
    }
    pos = end + 1;
  }
  return spans;
}
