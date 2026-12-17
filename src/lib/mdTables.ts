// GFM table delimiter validation, O(n) paragraph-interruption guard, and
// Obsidian table-end rules (non-pipe lines end an active table).
import { Table, TaskList, Strikethrough, Autolink, type LeafBlockParser, type MarkdownConfig } from "@lezer/markdown";

function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

/**
 * True if `text` is a valid GFM table delimiter row (`| --- | :---: |`),
 * evaluated in strictly linear O(n) time without backtracking regexes.
 */
export function delimiterRow(text: string): boolean {
  let i = 0;
  let end = text.length;
  if (end > 0 && text.charCodeAt(end - 1) === 13) end--;
  while (end > 0 && isSpaceOrTab(text.charCodeAt(end - 1))) end--;

  // Skip optional blockquote prefixes and leading horizontal whitespace.
  while (i < end) {
    const ch = text.charCodeAt(i);
    if (ch === 62 || isSpaceOrTab(ch)) i++;
    else break;
  }
  if (i >= end) return false;

  // Reject multi-line strings.
  for (let k = i; k < end; k++) {
    const c = text.charCodeAt(k);
    if (c === 10 || c === 13) return false;
  }

  // Optional single leading pipe.
  if (text.charCodeAt(i) === 124) i++;

  let pipedCells = 0;
  while (i < end) {
    while (i < end && isSpaceOrTab(text.charCodeAt(i))) i++;
    if (i >= end) break;

    if (text.charCodeAt(i) === 58) i++; // optional leading ':'
    let hyphens = 0;
    while (i < end && text.charCodeAt(i) === 45) {
      hyphens++;
      i++;
    }
    if (hyphens === 0) return false;
    if (i < end && text.charCodeAt(i) === 58) i++; // optional trailing ':'
    while (i < end && isSpaceOrTab(text.charCodeAt(i))) i++;

    if (i < end) {
      if (text.charCodeAt(i) !== 124) return false;
      pipedCells++;
      i++;
    } else {
      // Final cell with no trailing pipe is allowed only if an earlier pipe existed.
      return pipedCells > 0;
    }
  }
  return pipedCells > 0;
}

function hasUnescapedPipe(line: string, from: number): boolean {
  for (let i = from; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 124) return true;
    if (c === 92) i++;
  }
  return false;
}

function countRowCells(line: string): number {
  let count = 0;
  let first = true;
  let hasContent = false;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 124 && !esc) {
      if (!first || hasContent) count++;
      first = false;
      hasContent = false;
    } else if (esc || (c !== 32 && c !== 9)) {
      hasContent = true;
    }
    esc = !esc && c === 92;
  }
  if (hasContent) count++;
  return count;
}

/**
 * Lightweight per-LeafBlock observer that tracks in O(1) per subsequent line
 * whether this leaf is an active GFM table, without touching `leaf.content`
 * (avoiding V8 ConsString flattening on 40k-line non-table paragraphs).
 */
class ActiveTableTracker implements LeafBlockParser {
  checked = false;
  active = false;
  constructor(private readonly headerCols: number) {}

  nextLine(_cx: unknown, line: { text: string; pos: number }): boolean {
    if (!this.checked) {
      this.checked = true;
      const raw = line.text.slice(line.pos);
      this.active = delimiterRow(raw) && countRowCells(raw) === this.headerCols;
    }
    return false;
  }

  finish(): boolean {
    return false;
  }
}

const stockTable = Table.parseBlock![0];

// Observed Obsidian behavior (te-06, te-13 t-list): a table does not interrupt
// a preceding paragraph without a blank line.
const SafeTable: MarkdownConfig = {
  ...Table,
  parseBlock: [
    {
      ...stockTable,
      endLeaf: () => false,
    },
  ],
};

export const SafeGFM: readonly MarkdownConfig[] = [SafeTable, TaskList, Strikethrough, Autolink];

/**
 * Ends an active Markdown table cleanly on any non-pipe line (te-02, te-03,
 * te-05, te-13 t-quote), instead of absorbing plain prose as empty table cells.
 */
export const ObsidianTables: MarkdownConfig = {
  parseBlock: [
    {
      name: "ObsidianTableEnd",
      leaf(_cx, leaf) {
        return hasUnescapedPipe(leaf.content, 0) ? new ActiveTableTracker(countRowCells(leaf.content)) : null;
      },
      endLeaf(_cx, line, leaf) {
        for (const p of leaf.parsers) {
          if (p instanceof ActiveTableTracker && p.active) {
            return !hasUnescapedPipe(line.text, line.pos);
          }
        }
        return false;
      },
      before: "SetextHeading",
    },
  ],
};
