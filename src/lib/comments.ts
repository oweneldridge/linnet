// Finds %%comments%%. A %% at the start of a line with space or nothing after it opens a block,
// which runs to the next %% anywhere and hides the rest of the note if there isn't one. Any other
// %% is a comment only if another closes it before the paragraph ends. A backslash stops a %%
// opening, but not closing (ec-15), and code and wikilinks keep theirs (ec-11, ec-14).

const FENCE = /^((?: {0,3}>[ \t]?)*)[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const QUOTES = /^(?: {0,3}>[ \t]?)*/;
const PARAGRAPH_BREAK = /\n[ \t>\r]*\n/;
const BEFORE_BLOCK = /^(?: {0,3}>[ \t]?)* {0,3}(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?$/;

const lineEnd = (md: string, from: number) => {
  const n = md.indexOf("\n", from);
  return n < 0 ? md.length : n;
};
const quoteDepth = (quotes: string) => quotes.split(">").length - 1;

function afterFrontmatter(md: string): number {
  const nl0 = md.indexOf("\n");
  if (nl0 < 0) return 0;
  if (!/^\uFEFF?---\r?$/.test(md.slice(0, nl0))) return 0;
  let pos = nl0 + 1;
  while (pos < md.length) {
    const nl = md.indexOf("\n", pos);
    if (md.startsWith("---", pos)) return nl < 0 ? md.length : nl + 1;
    if (nl < 0) break;
    pos = nl + 1;
  }
  return 0;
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
function closingBackticks(
  md: string,
  from: number,
  size: number,
  noCloseBefore: Map<number, number>,
): number {
  if (from < (noCloseBefore.get(size) ?? -1)) return -1;
  const re = /`+/g;
  re.lastIndex = from;
  let prev = from;
  for (let m = re.exec(md); m; m = re.exec(md)) {
    const br = PARAGRAPH_BREAK.exec(md.slice(prev, m.index));
    if (br) {
      noCloseBefore.set(size, prev + br.index);
      return -1;
    }
    if (m[0].length === size) return m.index;
    prev = m.index + m[0].length;
  }
  noCloseBefore.set(size, md.length);
  return -1;
}

/** The end of the comment a %% at `at` opens, or -1 if it's only text. */
function commentEnd(md: string, at: number, lineStart: number): number {
  const close = md.indexOf("%%", at + 2);
  if (BEFORE_BLOCK.test(md.slice(lineStart, at))) {
    return close < 0 ? md.length : close + 2;
  }
  const eol = lineEnd(md, at);
  if (close < 0 || close >= eol) return -1;
  return close + 2;
}

/** The comments in a note, in order. `code` holds ranges of indented code, which the caller
 * finds with a parse only when a %% could be in one. */
export function findComments(md: string, code: readonly (readonly [number, number])[] = []): [number, number][] {
  const spans: [number, number][] = [];
  if (!md.includes("%%")) return spans;
  const token = /\\[\s\S]|`+|\[\[|%%/g;
  const noCloseBefore = new Map<number, number>();
  let pos = afterFrontmatter(md);
  while (pos < md.length) {
    let end = lineEnd(md, pos);
    let lineStart = pos;
    let line = md.slice(pos, end);
    if (line.includes("```") || line.includes("~~~")) {
      const fence = FENCE.exec(line);
      if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
        pos = pastFence(md, end, fence[1], fence[2]);
        continue;
      }
    }
    if (!line.includes("\\") && !line.includes("`") && !line.includes("[[") && !line.includes("%%")) {
      pos = end + 1;
      continue;
    }
    token.lastIndex = 0;
    for (let m = token.exec(line); m; m = token.exec(line)) {
      const t = m[0];
      const absIdx = lineStart + m.index;
      let nextAbs = -1;
      if (t[0] === "`") {
        const close = closingBackticks(md, absIdx + t.length, t.length, noCloseBefore);
        if (close < 0) continue;
        nextAbs = close + t.length;
      } else if (t === "[[") {
        const close = line.indexOf("]]", m.index + 2);
        if (close >= 0) token.lastIndex = close + 2;
        continue;
      } else if (t === "%%") {
        const held = code.find(([from, to]) => absIdx >= from && absIdx < to);
        if (held) {
          nextAbs = held[1];
        } else {
          const stop = commentEnd(md, absIdx, lineStart);
          if (stop < 0) continue;
          spans.push([absIdx, stop]);
          nextAbs = stop;
        }
      } else {
        continue; // a backslash and what it escapes
      }
      if (nextAbs > end) {
        lineStart = md.lastIndexOf("\n", nextAbs - 1) + 1;
        end = lineEnd(md, nextAbs);
        line = md.slice(lineStart, end);
      }
      token.lastIndex = nextAbs - lineStart;
    }
    pos = end + 1;
  }
  return spans;
}
