// Unlinked mention scanning and wikilink insertion, masked to match
// Rendering/link-extraction semantics so links are never created inside code,
// math, comments, HTML, existing links, URLs, tags, or block IDs.
import { parser as commonmarkParser, Strikethrough, type DelimiterType, type MarkdownConfig } from "@lezer/markdown";
import { delimiterRow } from "./mdTables";
import {
  frontmatterEnd,
  mdLinkRegexGlobal,
  proseMask,
  scanTags,
  wikilinkRegex,
} from "./markdown";
import { commentRanges, INDENTED_RE, linkDefinitions, mathBlocks, mayNestDeep, rawRangesBeyondComments } from "./render";

export const DEF_START_RE = /^[ \t]*\[(?:\\.|[^\]\n])+\]:/;
export const EMPHASIS_CHECK_LIMIT = 100_000;

const CJK_OR_HANGUL_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/;
const URL_START_RE = /(?:^|(?<=[\s(<["']))(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BLOCK_ID_RE = /(?:^|(?<=[ \t]))(\^[A-Za-z0-9-]+)(?=[ \t]*$)/;

function replaceWithSpaces(chars: string[], from: number, to: number): void {
  const end = Math.min(chars.length, to);
  for (let i = Math.max(0, from); i < end; i++) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

function stripQuotePrefix(line: string): { prefixLen: number; rest: string } {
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
  return { prefixLen: i, rest: line.slice(i) };
}

function trimGfmUrlEnd(line: string, from: number, rawTo: number): number {
  let to = rawTo;
  while (to > from) {
    const ch = line[to - 1];
    if ("?!.,:*_~'\"><".includes(ch)) {
      to--;
      continue;
    }
    if (ch === ")") {
      let open = 0;
      let close = 0;
      for (let i = from; i < to; i++) {
        if (line[i] === "(") open++;
        else if (line[i] === ")") close++;
      }
      if (close > open) {
        to--;
        continue;
      }
      break;
    }
    if (ch === ";") {
      const entity = /&(?:[A-Za-z]+|#\d+|#x[\da-fA-F]+);$/.exec(line.slice(from, to));
      if (entity) {
        to -= entity[0].length;
        continue;
      }
      to--;
      continue;
    }
    break;
  }
  return to;
}

/**
 * Blank bare URLs on a line with spaces of matching length, trimming trailing
 * punctuation and unbalanced closing parentheses per GFM section 6.5 so URLs
 * containing parenthesized segments (e.g. `Mercury_(planet)`) are blanked whole.
 */
export function blankUrls(line: string): string {
  if (!line.includes("://") && !/www\./i.test(line)) return line;
  const chars = line.split("");
  URL_START_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_START_RE.exec(line))) {
    const from = m.index;
    const to = trimGfmUrlEnd(line, from, from + m[0].length);
    if (to > from) replaceWithSpaces(chars, from, to);
  }
  return chars.join("");
}

/** Blank email addresses on a line with equal-length spaces. */
export function blankEmails(line: string): string {
  if (!line.includes("@")) return line;
  return line.replace(EMAIL_RE, (m) => " ".repeat(m.length));
}

function maskInlineCode(chars: string[], line: string): void {
  if (!line.includes("`")) return;
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let openLen = 0;
    while (i + openLen < line.length && line[i + openLen] === "`") openLen++;
    let j = i + openLen;
    let found = -1;
    while (j < line.length) {
      if (line[j] === "`") {
        let closeLen = 0;
        while (j + closeLen < line.length && line[j + closeLen] === "`") closeLen++;
        if (closeLen === openLen) {
          found = j + closeLen;
          break;
        }
        j += closeLen;
      } else {
        j++;
      }
    }
    if (found >= 0) {
      replaceWithSpaces(chars, i, found);
      i = found;
    } else {
      i += openLen;
    }
  }
}

function maskInlineComments(chars: string[]): void {
  let i = 0;
  while (i < chars.length - 1) {
    if (chars[i] === "%" && chars[i + 1] === "%") {
      let bs = 0;
      for (let k = i - 1; k >= 0 && chars[k] === "\\"; k--) bs++;
      if (bs % 2 === 1) {
        i += 2;
        continue;
      }
      let j = i + 2;
      let close = -1;
      while (j < chars.length - 1) {
        if (chars[j] === "%" && chars[j + 1] === "%") {
          let cbs = 0;
          for (let k = j - 1; k >= 0 && chars[k] === "\\"; k--) cbs++;
          if (cbs % 2 === 0) {
            close = j + 2;
            break;
          }
        }
        j++;
      }
      if (close >= 0) {
        replaceWithSpaces(chars, i, close);
        i = close;
        continue;
      }
    }
    i++;
  }
}

function maskInlineMath(chars: string[]): void {
  let hasDollar = false;
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "$") {
      hasDollar = true;
      break;
    }
  }
  if (!hasDollar) return;

  let i = 0;
  while (i < chars.length) {
    if (chars[i] !== "$") {
      i++;
      continue;
    }
    let bs = 0;
    for (let k = i - 1; k >= 0 && chars[k] === "\\"; k--) bs++;
    if (bs % 2 === 1) {
      i++;
      continue;
    }
    if (chars[i + 1] === "$") {
      let j = i + 2;
      let found = -1;
      while (j < chars.length - 1) {
        if (chars[j] === "\\") {
          j += 2;
          continue;
        }
        if (chars[j] === "$" && chars[j + 1] === "$") {
          found = j + 2;
          break;
        }
        j++;
      }
      if (found >= 0) {
        replaceWithSpaces(chars, i, found);
        i = found;
        continue;
      }
      i += 2;
      continue;
    }

    const next = chars[i + 1] ?? "";
    if (!next || next === " " || next === "\t") {
      i++;
      continue;
    }
    let j = i + 1;
    let found = -1;
    while (j < chars.length) {
      if (chars[j] === "\\") {
        j += 2;
        continue;
      }
      if (chars[j] === "$") {
        const prev = chars[j - 1];
        const after = chars[j + 1] ?? "";
        if (prev !== " " && prev !== "\t" && !/^\d$/.test(after)) {
          found = j + 1;
          break;
        }
      }
      j++;
    }
    if (found >= 0) {
      replaceWithSpaces(chars, i, found);
      i = found;
      continue;
    }
    i++;
  }
}

function parseCommonMarkHtmlTagEnd(chars: string[], start: number): number {
  const n = chars.length;
  if (chars[start] !== "<" || start + 1 >= n) return -1;
  // Comment <!-- ... -->
  if (chars[start + 1] === "!" && chars[start + 2] === "-" && chars[start + 3] === "-") {
    for (let j = start + 4; j < n - 2; j++) {
      if (chars[j] === "-" && chars[j + 1] === "-" && chars[j + 2] === ">") return j + 3;
    }
    return -1;
  }
  // Closing tag </name ...>
  if (chars[start + 1] === "/") {
    let j = start + 2;
    if (j >= n || !/[A-Za-z]/.test(chars[j])) return -1;
    while (j < n && /[A-Za-z0-9-]/.test(chars[j])) j++;
    while (j < n && (chars[j] === " " || chars[j] === "\t")) j++;
    return chars[j] === ">" ? j + 1 : -1;
  }
  // Angle-bracket autolink <scheme:...> or <user@host>
  if (/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]/.test(chars[start + 1])) {
    let j = start + 1;
    while (j < n) {
      const c = chars[j];
      if (c === ">") {
        const inner = chars.slice(start + 1, j).join("");
        if (/^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>]*$/.test(inner) || /^[^\s<>@]+@[^\s<>@]+$/.test(inner)) {
          return j + 1;
        }
        break;
      }
      if (c === " " || c === "\t" || c === "<") break;
      j++;
    }
  }
  // Open tag <name (attr)* /?> per CommonMark section 6.6 (strictly O(n))
  let j = start + 1;
  if (j >= n || !/[A-Za-z]/.test(chars[j])) return -1;
  j++;
  while (j < n && /[A-Za-z0-9-]/.test(chars[j])) j++;
  while (j < n) {
    let ws = 0;
    while (j < n && (chars[j] === " " || chars[j] === "\t")) {
      ws++;
      j++;
    }
    if (j >= n) return -1;
    if (chars[j] === ">") return j + 1;
    if (chars[j] === "/" && chars[j + 1] === ">") return j + 2;
    if (ws === 0) return -1;
    if (!/[A-Za-z_:]/.test(chars[j])) return -1;
    j++;
    while (j < n && /[A-Za-z0-9_.:-]/.test(chars[j])) j++;
    let k = j;
    while (k < n && (chars[k] === " " || chars[k] === "\t")) k++;
    if (k < n && chars[k] === "=") {
      j = k + 1;
      while (j < n && (chars[j] === " " || chars[j] === "\t")) j++;
      if (j >= n) return -1;
      if (chars[j] === '"' || chars[j] === "'") {
        const q = chars[j++];
        while (j < n && chars[j] !== q) j++;
        if (j >= n) return -1;
        j++;
      } else {
        const valStart = j;
        while (j < n && !/[\s"'=<>`]/.test(chars[j])) j++;
        if (j === valStart) return -1;
      }
    }
  }
  return -1;
}

function maskHtmlAndAutolinks(chars: string[]): { from: number; to: number }[] {
  const inlineSpans: { from: number; to: number }[] = [];
  const openTags: { name: string; contentFrom: number }[] = [];

  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== "<") continue;
    const end = parseCommonMarkHtmlTagEnd(chars, i);
    if (end > i) {
      const raw = chars.slice(i, end).join("");
      const closeMatch = /^<\/([A-Za-z][A-Za-z0-9-]*)\s*>$/.exec(raw);
      if (closeMatch) {
        const tagName = closeMatch[1].toLowerCase();
        for (let k = openTags.length - 1; k >= 0; k--) {
          if (openTags[k].name === tagName) {
            inlineSpans.push({ from: openTags[k].contentFrom, to: i });
            openTags.length = k;
            break;
          }
        }
      } else if (!raw.startsWith("<!--") && !raw.endsWith("/>")) {
        const openMatch = /^<([A-Za-z][A-Za-z0-9-]*)(?:[\s>]|$)/.exec(raw);
        if (openMatch && !/^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>]*>$/.test(raw.slice(1)) && !/^[^\s<>@]+@[^\s<>@]+>$/.test(raw.slice(1))) {
          openTags.push({ name: openMatch[1].toLowerCase(), contentFrom: end });
        }
      }
      replaceWithSpaces(chars, i, end);
      i = end - 1;
    }
  }
  return inlineSpans;
}

function maskUnclosedWikilinks(chars: string[], inlineHtmlSpans: readonly { from: number; to: number }[] = []): void {
  for (let i = 0; i < chars.length - 1; i++) {
    if (chars[i] === "[" && chars[i + 1] === "[") {
      let bs = 0;
      for (let k = i - 1; k >= 0 && chars[k] === "\\"; k--) bs++;
      if (bs % 2 === 1) continue;
      let htmlTo = -1;
      for (const span of inlineHtmlSpans) {
        if (i >= span.from && i < span.to && (htmlTo < 0 || span.to < htmlTo)) {
          htmlTo = span.to;
        }
      }
      if (htmlTo >= 0) {
        replaceWithSpaces(chars, i, htmlTo);
        i = htmlTo - 1;
        continue;
      }
      replaceWithSpaces(chars, i, chars.length);
      return;
    }
  }
}

const refKey = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

function mayHaveLinkDefs(content: string): boolean {
  let pos = content.indexOf("]:");
  if (pos < 0) return false;
  let open = -1;
  let nextOpen = content.indexOf("[");
  while (pos >= 0) {
    while (nextOpen >= 0 && nextOpen < pos) {
      open = nextOpen;
      nextOpen = content.indexOf("[", nextOpen + 1);
    }
    if (open >= 0 && content[open + 1] !== "^") return true;
    if (nextOpen < 0) return false;
    pos = content.indexOf("]:", Math.max(pos + 2, nextOpen + 1));
  }
  return false;
}

function maskShortcutRefLinks(chars: string[], definedLabels: ReadonlySet<string>): void {
  if (definedLabels.size === 0) return;
  const s = chars.join("");
  const re = /!?\[((?:\\.|[^\\[\]\n]|\[[^\][\n]*\])+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const bracketStart = m[0].startsWith("!") ? m.index + 1 : m.index;
    let bs = 0;
    for (let k = bracketStart - 1; k >= 0 && s[k] === "\\"; k--) bs++;
    if (bs % 2 === 1) continue;
    if (bracketStart > 0 && s[bracketStart - 1] === "[") continue;
    const end = m.index + m[0].length;
    if (end < s.length && (s[end] === "[" || s[end] === "(")) continue;
    if (definedLabels.has(refKey(m[1]))) {
      replaceWithSpaces(chars, m.index, end);
    }
  }
}

/**
 * Blank all non-mention syntax on a single line while keeping string length and
 * character offsets identical.
 */
export function maskForMentions(line: string, definedLabels?: ReadonlySet<string>): string {
  const chars = line.split("");

  // 1. Inline code spans first so `[[x]]`, `%%`, `$`, `<tag>` inside code mask cleanly.
  maskInlineCode(chars, line);

  // 2. Trailing block IDs (`^id`) so `^Target` never becomes `^[[Target]]`.
  const bm = BLOCK_ID_RE.exec(line);
  if (bm && bm.index !== undefined) {
    const start = line.indexOf("^", bm.index);
    if (start >= 0) replaceWithSpaces(chars, start, start + bm[1].length);
  }

  // 3. Callout header markers `[!type]`.
  const q = stripQuotePrefix(line);
  if (q.prefixLen > 0) {
    const cm = /^[ \t]*(\[![^\]\n]+\])/.exec(q.rest);
    if (cm) {
      const start = q.prefixLen + cm[0].indexOf(cm[1]);
      replaceWithSpaces(chars, start, start + cm[1].length);
    }
  }

  // 4. Wikilinks / embeds and Markdown links / images.
  const curAfterLinks = () => {
    const s = chars.join("");
    const wre = wikilinkRegex();
    let m: RegExpExecArray | null;
    while ((m = wre.exec(s))) {
      const from = m.index > 0 && s[m.index - 1] === "!" ? m.index - 1 : m.index;
      replaceWithSpaces(chars, from, m.index + m[0].length);
    }
    const s2 = chars.join("");
    const mre = mdLinkRegexGlobal();
    while ((m = mre.exec(s2))) {
      replaceWithSpaces(chars, m.index, m.index + m[0].length);
    }
  };
  curAfterLinks();

  // 5. Footnote refs/defs (`[^id]`, `[^id]:`), full/collapsed reference links (`[text][ref]`),
  // and shortcut reference links (`[label]`) whose labels exist in `definedLabels`.
  {
    const s = chars.join("");
    for (const re of [/\[\^[^\]\s]+\]:?/g, /\[(?:\\.|[^\]\n])+\]\[(?:\\.|[^\]\n])*\]/g]) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(s))) replaceWithSpaces(chars, m.index, m.index + m[0].length);
    }
  }

  // 6. Inline `%%comments%%` and inline `$...$` / `$$...$$` math.
  maskInlineComments(chars);
  maskInlineMath(chars);

  // 7. HTML comments, CommonMark HTML tags, and angle-bracket autolinks.
  const inlineHtmlSpans = maskHtmlAndAutolinks(chars);

  // 8. Shortcut reference links (`[label]`) that survived comments/math/HTML.
  if (definedLabels && definedLabels.size > 0) {
    maskShortcutRefLinks(chars, definedLabels);
  }

  // 9. Any remaining unclosed `[[` wikilink opener (scoped inside closed `<tag>...</tag>` spans).
  maskUnclosedWikilinks(chars, inlineHtmlSpans);

  // 10. Bare URLs and emails.
  const withoutUrls = blankEmails(blankUrls(chars.join("")));
  const outChars = withoutUrls.split("");

  // 11. Tags (`#tag`) last so `#foo` inside blanked URLs/code does not re-trigger.
  for (const tag of scanTags(withoutUrls)) {
    replaceWithSpaces(outChars, tag.from, tag.to);
  }

  return outChars.join("");
}

function mergeHiddenSpans(spans: { from: number; to: number }[]): { from: number; to: number }[] {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: { from: number; to: number }[] = [spans[0]];
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1];
    if (spans[i].from <= prev.to) prev.to = Math.max(prev.to, spans[i].to);
    else merged.push(spans[i]);
  }
  return merged;
}

/**
 * Character ranges across `content` that are hidden from unlinked-mention
 * matching (comments, indented code, HTML blocks, deep nesting, math blocks,
 * and link reference definitions).
 */
export function hiddenSpans(content: string): { from: number; to: number }[] {
  const spans: { from: number; to: number }[] = [];
  if (content.includes("%%")) {
    for (const [from, to] of commentRanges(content)) spans.push({ from, to });
  }
  for (const [from, to] of rawRangesBeyondComments(content, true, true, true)) {
    spans.push({ from, to });
  }
  if (content.includes("$$")) {
    for (const [from, to] of mathBlocks(content)) spans.push({ from, to });
  }
  if (mayHaveLinkDefs(content)) {
    const defs = linkDefinitions(content);
    if (defs.lines.size > 0) {
      const lines = content.split("\n");
      const starts: number[] = [];
      let off = 0;
      for (const l of lines) {
        starts.push(off);
        off += l.length + 1;
      }
      for (const ln of defs.lines) {
        if (ln < 0 || ln >= lines.length) continue;
        const raw = lines[ln];
        if (/^[ \t]*\[\^/.test(stripQuotePrefix(raw).rest)) continue;
        spans.push({ from: starts[ln], to: starts[ln] + raw.length });
      }
    }
  }
  return mergeHiddenSpans(spans);
}

/** Mask every line of `content` for unlinked mention search, preserving line and column offsets. */
export function mentionLines(content: string): string[] {
  const lines = content.split("\n");
  const prose = proseMask(lines);
  const defs = mayHaveLinkDefs(content) ? linkDefinitions(content) : null;
  const spans = hiddenSpans(content);

  // Build line start offsets to project document-level hiddenSpans onto lines.
  const lineStart = new Array<number>(lines.length);
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStart[i] = pos;
    pos += lines[i].length + 1;
  }

  let spanIdx = 0;
  const out = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    if (!prose[i]) {
      out[i] = " ".repeat(lines[i].length);
      continue;
    }
    const start = lineStart[i];
    const end = start + lines[i].length;
    let line = lines[i];

    while (spanIdx < spans.length && spans[spanIdx].to <= start) spanIdx++;
    if (spanIdx < spans.length && spans[spanIdx].from < end) {
      const buf = line.split("");
      for (let k = spanIdx; k < spans.length && spans[k].from < end; k++) {
        replaceWithSpaces(buf, spans[k].from - start, spans[k].to - start);
      }
      line = buf.join("");
    }
    const lineLabels = defs ? (defs.own.get(i) ?? defs.labels) : undefined;
    out[i] = maskForMentions(line, lineLabels);
  }
  return out;
}

const MULTILINE_HTML_RE = /<!--|<\?|<![A-Za-z]|<!\[CDATA\[|<(?:pre|script|style|textarea)(?:[\s/>]|$)/i;

/**
 * Like `mentionLines(content)`, but returns blank lines immediately when `re`
 * does not match any unmasked mention and scopes expensive document-level parses
 * (comments, HTML/indented/deep raw ranges, math blocks, link definitions) to
 * lines with surviving candidates.
 */
export function mentionLinesFor(content: string, re: RegExp): string[] {
  const probe = new RegExp(re.source, re.flags.replace(/g/g, ""));
  if (!probe.test(content)) return content.split("\n").map(() => "");

  const lines = content.split("\n");
  const out = new Array<string>(lines.length).fill("");
  const prose = proseMask(lines);

  const surviving: { idx: number; prelim: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!prose[i] || !probe.test(lines[i])) continue;
    const prelim = maskForMentions(lines[i]);
    if (probe.test(prelim)) surviving.push({ idx: i, prelim });
  }
  if (surviving.length === 0) return out;

  const lineStart = new Array<number>(lines.length);
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStart[i] = pos;
    pos += lines[i].length + 1;
  }

  const lastIdx = surviving[surviving.length - 1].idx;
  const lastEnd = lineStart[lastIdx] + lines[lastIdx].length;
  const prefixSlice = content.slice(0, lastEnd);

  const needDefs = mayHaveLinkDefs(content);
  const defs = needDefs ? linkDefinitions(content) : null;

  const needComments = content.includes("%%") && content.indexOf("%%") < lastEnd;
  const needMath = content.includes("$$") && content.indexOf("$$") < lastEnd;
  const needIndented = surviving.some(({ idx }) => INDENTED_RE.test(lines[idx]));

  let needHtml = MULTILINE_HTML_RE.test(prefixSlice);
  if (!needHtml && prefixSlice.includes("<")) {
    let prevHtmlIdx = -1;
    for (const { idx } of surviving) {
      if (lines[idx].includes("<")) {
        needHtml = true;
        break;
      }
      for (let k = idx - 1; k > prevHtmlIdx && lines[k].trim() !== ""; k--) {
        if (lines[k].includes("<")) {
          needHtml = true;
          break;
        }
      }
      if (needHtml) break;
      prevHtmlIdx = idx;
    }
  }

  let needDeep = false;
  const hasCallouts = prefixSlice.includes("[!");
  let prevDeepIdx = -1;
  for (const { idx } of surviving) {
    if (mayNestDeep(lines[idx])) {
      needDeep = true;
      break;
    }
    if (hasCallouts) {
      if (/^[ \t]*>/.test(lines[idx]) || lines[idx].includes("[!")) {
        needDeep = true;
        break;
      }
      for (let k = idx - 1; k > prevDeepIdx && lines[k].trim() !== ""; k--) {
        if (lines[k].includes("[!")) {
          needDeep = true;
          break;
        }
      }
      if (needDeep) break;
      prevDeepIdx = idx;
    }
  }

  const spans: { from: number; to: number }[] = [];
  if (needComments) {
    for (const [from, to] of commentRanges(content)) spans.push({ from, to });
  }
  if (needIndented || needHtml || needDeep) {
    for (const [from, to] of rawRangesBeyondComments(content, needIndented, needHtml, needDeep)) {
      spans.push({ from, to });
    }
  }
  if (needMath) {
    for (const [from, to] of mathBlocks(content)) spans.push({ from, to });
  }
  if (defs && defs.lines.size > 0) {
    for (const ln of defs.lines) {
      if (ln < 0 || ln >= lines.length) continue;
      const raw = lines[ln];
      if (/^[ \t]*\[\^/.test(stripQuotePrefix(raw).rest)) continue;
      spans.push({ from: lineStart[ln], to: lineStart[ln] + raw.length });
    }
  }

  const merged = mergeHiddenSpans(spans);
  let spanIdx = 0;
  for (const { idx, prelim } of surviving) {
    const start = lineStart[idx];
    const end = start + lines[idx].length;
    while (spanIdx < merged.length && merged[spanIdx].to <= start) spanIdx++;
    const lineLabels = defs ? (defs.own.get(idx) ?? defs.labels) : undefined;
    if (spanIdx < merged.length && merged[spanIdx].from < end) {
      const buf = lines[idx].split("");
      for (let k = spanIdx; k < merged.length && merged[k].from < end; k++) {
        replaceWithSpaces(buf, merged[k].from - start, merged[k].to - start);
      }
      out[idx] = maskForMentions(buf.join(""), lineLabels);
    } else if (lineLabels && lineLabels.size > 0) {
      out[idx] = maskForMentions(lines[idx], lineLabels);
    } else {
      out[idx] = prelim;
    }
  }
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build a regex matching any of `names` on word boundaries (character match for CJK/Hangul). */
export function mentionRegex(names: string | string[], flags = "iu"): RegExp {
  const list = [...new Set((Array.isArray(names) ? names : [names]).map((s) => s.trim()).filter(Boolean))];
  const normFlags = flags.includes("u") ? flags : `${flags}u`;
  if (list.length === 0) return new RegExp("(?!)", normFlags);
  list.sort((a, b) => b.length - a.length);
  const alts = list.map((name) => {
    const esc = escapeRegex(name);
    const leftBound = !CJK_OR_HANGUL_RE.test(name[0]) && /^[\p{L}\p{N}_]/u.test(name) ? "(?<![\\p{L}\\p{N}_])" : "";
    const rightBound =
      !CJK_OR_HANGUL_RE.test(name[name.length - 1]) && /[\p{L}\p{N}_]$/u.test(name) ? "(?![\\p{L}\\p{N}_])" : "";
    return `${leftBound}${esc}${rightBound}`;
  });
  return new RegExp(`(?:${alts.join("|")})`, normFlags);
}

const EMPHASIS_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\p{P}\p{S}]/u;
const HighlightDelim: DelimiterType = { resolve: "Highlight", mark: "HighlightMark" };
const HighlightAndWikilinkConfig: MarkdownConfig = {
  defineNodes: ["Highlight", "HighlightMark", "Wikilink"],
  parseInline: [
    {
      name: "Wikilink",
      before: "Link",
      parse(cx, next, pos) {
        if (next !== 91 || cx.char(pos + 1) !== 91) return -1;
        for (let i = pos + 2; i < cx.end - 1; i++) {
          const ch = cx.char(i);
          if (ch === 10 || ch === 13 || ch === 91) return -1;
          if (ch === 93 && cx.char(i + 1) === 93) {
            if (cx.slice(pos + 2, i).trim().length === 0) return -1;
            return cx.addElement(cx.elt("Wikilink", pos, i + 2));
          }
        }
        return -1;
      },
    },
    {
      name: "Highlight",
      after: "Emphasis",
      parse(cx, next, pos) {
        if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1;
        const before = cx.slice(pos - 1, pos);
        const after = cx.slice(pos + 2, pos + 3);
        const sBefore = /\s|^$/.test(before);
        const sAfter = /\s|^$/.test(after);
        const pBefore = EMPHASIS_PUNCT.test(before);
        const pAfter = EMPHASIS_PUNCT.test(after);
        return cx.addDelimiter(
          HighlightDelim,
          pos,
          pos + 2,
          !sAfter && (!pAfter || sBefore || pBefore),
          !sBefore && (!pBefore || sAfter || pAfter),
        );
      },
    },
  ],
};
const emphasisParser = commonmarkParser.configure([Strikethrough, HighlightAndWikilinkConfig]);
const isDelimChar = (ch: string) => ch === "*" || ch === "_" || ch === "~" || ch === "=";

function emphasisSignature(text: string, insertFrom?: number, insertTo?: number): string {
  const sig: string[] = [];
  const shift = (pos: number) => {
    if (insertFrom === undefined || insertTo === undefined) return pos;
    if (pos >= insertTo + 4) return pos - 4;
    if (pos > insertFrom) return pos - 2;
    return pos;
  };
  emphasisParser.parse(text).iterate({
    enter(node) {
      if (node.name === "EmphasisMark" || node.name === "StrikethroughMark" || node.name === "HighlightMark") {
        sig.push(`${node.name}:${shift(node.from)}:${shift(node.to)}`);
      }
    },
  });
  return sig.join(",");
}

/**
 * True when wrapping `[from, to)` on `lines[lineIdx]` in `[[...]]` preserves
 * every existing CommonMark emphasis, strikethrough, and Obsidian highlight pairing.
 */
export function keepsEmphasis(lines: string[], lineIdx: number, from: number, to: number): boolean {
  if (lineIdx < 0 || lineIdx >= lines.length) return true;
  const line = lines[lineIdx];
  const prevCh = from > 0 ? line[from - 1] : "";
  const nextCh = to < line.length ? line[to] : "";
  if (!isDelimChar(prevCh) && !isDelimChar(nextCh) && !/[*_~=]/.test(line.slice(from, to))) {
    return true;
  }

  let startLine = lineIdx;
  while (startLine > 0 && lines[startLine - 1].trim() !== "") startLine--;
  let endLine = lineIdx;
  while (endLine + 1 < lines.length && lines[endLine + 1].trim() !== "") endLine++;

  const fmEnd = lines.length > 1 && lines[0].trim() === "---" ? frontmatterEnd(lines) : -1;
  if (fmEnd >= 0 && lineIdx <= fmEnd) return true;
  if (fmEnd >= 0 && startLine <= fmEnd) startLine = fmEnd + 1;

  const para = lines.slice(startLine, endLine + 1).join("\n");
  if (
    para.length > EMPHASIS_CHECK_LIMIT ||
    (!para.includes("*") && !para.includes("_") && !para.includes("~") && !para.includes("="))
  ) {
    return true;
  }

  let absFrom = 0;
  for (let i = startLine; i < lineIdx; i++) absFrom += lines[i].length + 1;
  absFrom += from;
  const absTo = absFrom + (to - from);

  const before = emphasisSignature(para);
  const linked = `${para.slice(0, absFrom)}[[${para.slice(absFrom, absTo)}]]${para.slice(absTo)}`;
  const after = emphasisSignature(linked, absFrom, absTo);
  return before === after;
}

/** Repeatedly run `pass` until a pass links 0 additional mentions (or `maxPasses`). */
export async function linkUntilSettled(pass: () => Promise<number>, maxPasses = 50): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxPasses; i++) {
    const linked = await pass();
    if (linked <= 0) break;
    total += linked;
  }
  return total;
}

function isTableLine(lines: string[], idx: number): boolean {
  if (idx < 0 || idx >= lines.length) return false;
  const lineText = stripQuotePrefix(lines[idx]).rest;
  if (!/(?:^|[^\\])\|/.test(lineText)) return false;
  let head = idx;
  while (head > 0) {
    const prev = stripQuotePrefix(lines[head - 1]).rest;
    if (!prev.trim() || !/(?:^|[^\\])\|/.test(prev)) break;
    head--;
  }
  if (head + 1 >= lines.length) return false;
  const delim = stripQuotePrefix(lines[head + 1]).rest;
  if (!delimiterRow(delim)) return false;
  return idx >= head;
}

/**
 * Turn the first linkable unlinked mention of `names` on `line` into a wikilink
 * targeting `linkText` (preserving mention case when it matches `linkText`, and
 * pipe-escaping aliases `[[target\|alias]]` inside Markdown tables). Returns null
 * when no linkable mention is found.
 */
export function linkifyMention(
  line: string,
  names: string | string[],
  linkText: string,
  maskedLine?: string,
  allLines?: string[],
  lineIdx?: number,
): string | null {
  const masked = maskedLine ?? maskForMentions(line);
  const lines = allLines ?? [line];
  const idx = lineIdx ?? 0;
  const re = mentionRegex(names, "giu");
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const from = m.index;
    const to = from + m[0].length;
    if (!keepsEmphasis(lines, idx, from, to)) continue;
    const matched = line.slice(from, to);
    const sameName = matched.normalize("NFC").toLowerCase() === linkText.normalize("NFC").toLowerCase();
    const inTable = allLines !== undefined && lineIdx !== undefined && isTableLine(allLines, lineIdx);
    const replacement = sameName ? `[[${matched}]]` : `[[${linkText}${inTable ? "\\|" : "|"}${matched}]]`;
    return `${line.slice(0, from)}${replacement}${line.slice(to)}`;
  }
  return null;
}
