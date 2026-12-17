// Keyboard commands for inline formatting: Mod-b (bold), Mod-i (italic), and Mod-k (Markdown link).
import { syntaxTree } from "@codemirror/language";
import { ChangeSet, EditorSelection, type ChangeSpec, type EditorState, type SelectionRange, type StateCommand } from "@codemirror/state";
import type { EditorView, KeyBinding } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

type EmphasisKind = "StrongEmphasis" | "Emphasis";

const WORD_CHAR = /[\p{L}\p{N}_]/u;
const LINE_PREFIX = /^([ \t]*(?:(?: {0,3}>[ \t]?)+|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+)?)/;

function findEnclosing(state: EditorState, pos: number, side: -1 | 1, typeName: EmphasisKind): SyntaxNode | null {
  for (let cur: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); cur; cur = cur.parent) {
    if (cur.name === typeName) return cur;
  }
  return null;
}

function markerPair(node: SyntaxNode): { openFrom: number; openTo: number; closeFrom: number; closeTo: number } | null {
  const first = node.firstChild;
  const last = node.lastChild;
  if (!first || !last || first === last) return null;
  if (first.name !== "EmphasisMark" || last.name !== "EmphasisMark") return null;
  return { openFrom: first.from, openTo: first.to, closeFrom: last.from, closeTo: last.to };
}

function wordAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const line = state.doc.lineAt(pos);
  const rel = pos - line.from;
  const text = line.text;
  let start = rel;
  let end = rel;
  while (start > 0 && WORD_CHAR.test(text[start - 1])) start--;
  while (end < text.length && WORD_CHAR.test(text[end])) end++;
  if (start === end) return null;
  return { from: line.from + start, to: line.from + end };
}

function enclosingForRange(state: EditorState, from: number, to: number, typeName: EmphasisKind): SyntaxNode | null {
  const a = findEnclosing(state, from, 1, typeName) ?? findEnclosing(state, from, -1, typeName);
  const b = findEnclosing(state, to, -1, typeName) ?? findEnclosing(state, to, 1, typeName);
  if (a && a.from <= from && to <= a.to) return a;
  if (b && b.from <= from && to <= b.to) return b;
  return null;
}

function trimRange(state: EditorState, rangeFrom: number, rangeTo: number): { from: number; to: number } {
  const doc = state.doc;
  let from = rangeFrom;
  let to = rangeTo;
  while (to > from && doc.sliceString(to - 1, to) === "\n") to--;
  while (from < to && /[ \t]/.test(doc.sliceString(from, from + 1))) from++;
  while (to > from && /[ \t]/.test(doc.sliceString(to - 1, to))) to--;
  return { from, to };
}

function wrapMultiLine(state: EditorState, from: number, to: number, marker: string): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  const startLine = state.doc.lineAt(from).number;
  const endLine = state.doc.lineAt(to).number;
  for (let ln = startLine; ln <= endLine; ln++) {
    const line = state.doc.line(ln);
    let segFrom = Math.max(from, line.from);
    const segTo = Math.min(to, line.to);
    if (ln > startLine) {
      const prefix = LINE_PREFIX.exec(line.text)?.[1].length ?? 0;
      segFrom = Math.max(segFrom, line.from + prefix);
    }
    const trimmed = trimRange(state, segFrom, segTo);
    if (trimmed.from < trimmed.to) {
      changes.push({ from: trimmed.from, insert: marker }, { from: trimmed.to, insert: marker });
    }
  }
  return changes;
}

function toggleRange(
  state: EditorState,
  range: SelectionRange,
  marker: string,
  typeName: EmphasisKind,
  seenWords: Set<string>,
  seenNodes: Set<string>,
): { changes: ChangeSpec[]; range: SelectionRange } {
  if (range.empty) {
    const pos = range.from;
    const node = findEnclosing(state, pos, -1, typeName) ?? findEnclosing(state, pos, 1, typeName);
    const pair = node ? markerPair(node) : null;
    if (node && pair && pos > node.from && pos < node.to) {
      const nodeKey = `${node.from}:${node.to}`;
      if (seenNodes.has(nodeKey)) {
        return { changes: [], range: EditorSelection.cursor(pos) };
      }
      seenNodes.add(nodeKey);
      const changes: ChangeSpec[] = [
        { from: pair.openFrom, to: pair.openTo, insert: "" },
        { from: pair.closeFrom, to: pair.closeTo, insert: "" },
      ];
      const delta =
        pos <= pair.openTo
          ? -(pos - pair.openFrom)
          : pos >= pair.closeFrom
            ? -(pair.openTo - pair.openFrom) - (pos - pair.closeFrom)
            : -(pair.openTo - pair.openFrom);
      return { changes, range: EditorSelection.cursor(pos + delta) };
    }
    const word = wordAt(state, pos);
    if (word) {
      const wordKey = `${word.from}:${word.to}`;
      if (seenWords.has(wordKey)) {
        return { changes: [], range: EditorSelection.cursor(pos, pos <= word.from ? 1 : -1) };
      }
      seenWords.add(wordKey);
      return {
        changes: [
          { from: word.from, insert: marker },
          { from: word.to, insert: marker },
        ],
        range: EditorSelection.cursor(pos + marker.length),
      };
    }
    return {
      changes: [{ from: pos, insert: marker + marker }],
      range: EditorSelection.cursor(pos + marker.length),
    };
  }

  const { from, to } = trimRange(state, range.from, range.to);
  if (from >= to) {
    return {
      changes: [{ from: range.from, insert: marker + marker }],
      range: EditorSelection.cursor(range.from + marker.length),
    };
  }

  const full = enclosingForRange(state, from, to, typeName);
  const fullPair = full ? markerPair(full) : null;
  if (full && fullPair) {
    const nodeKey = `${full.from}:${full.to}`;
    if (seenNodes.has(nodeKey)) {
      return { changes: [], range: EditorSelection.range(from, to) };
    }
    seenNodes.add(nodeKey);
    const innerLen = fullPair.closeFrom - fullPair.openTo;
    const openLen = fullPair.openTo - fullPair.openFrom;
    const newFrom = Math.max(full.from, from - openLen);
    const newTo = Math.min(full.from + innerLen, to - openLen);
    return {
      changes: [
        { from: fullPair.openFrom, to: fullPair.openTo, insert: "" },
        { from: fullPair.closeFrom, to: fullPair.closeTo, insert: "" },
      ],
      range: EditorSelection.range(newFrom, Math.max(newFrom, newTo)),
    };
  }

  const leftNode = findEnclosing(state, from, 1, typeName) ?? findEnclosing(state, from, -1, typeName);
  const rightNode = findEnclosing(state, to, -1, typeName) ?? findEnclosing(state, to, 1, typeName);
  const leftPair = leftNode ? markerPair(leftNode) : null;
  const rightPair = rightNode ? markerPair(rightNode) : null;

  if (leftNode && leftPair && rightNode && rightPair && leftNode !== rightNode) {
    const removedBefore = leftPair.closeTo - leftPair.closeFrom;
    const removedOpen = rightPair.openTo - rightPair.openFrom;
    const leftMark = state.sliceDoc(leftPair.openFrom, leftPair.openTo);
    const rightClose = state.sliceDoc(rightPair.closeFrom, rightPair.closeTo);
    const changes: ChangeSpec[] = [
      { from: leftPair.closeFrom, to: leftPair.closeTo, insert: "" },
      { from: rightPair.openFrom, to: rightPair.openTo, insert: "" },
    ];
    if (rightClose !== leftMark) {
      changes.push({ from: rightPair.closeFrom, to: rightPair.closeTo, insert: leftMark });
    }
    return {
      changes,
      range: EditorSelection.range(from, Math.max(from, to - removedBefore - removedOpen)),
    };
  }

  if (leftNode && leftPair && from >= leftPair.openTo && from <= leftPair.closeFrom && to > leftNode.to) {
    const removed = leftPair.closeTo - leftPair.closeFrom;
    const openMarker = state.sliceDoc(leftPair.openFrom, leftPair.openTo);
    return {
      changes: [
        { from: leftPair.closeFrom, to: leftPair.closeTo, insert: "" },
        { from: to, insert: openMarker },
      ],
      range: EditorSelection.range(from, to - removed),
    };
  }

  if (rightNode && rightPair && from < rightNode.from && to >= rightPair.openTo && to <= rightPair.closeFrom) {
    const openMarker = state.sliceDoc(rightPair.openFrom, rightPair.openTo);
    return {
      changes: [
        { from, insert: openMarker },
        { from: rightPair.openFrom, to: rightPair.openTo, insert: "" },
      ],
      range: EditorSelection.range(from + openMarker.length, to),
    };
  }

  if (state.doc.lineAt(from).number !== state.doc.lineAt(to).number) {
    const changes = wrapMultiLine(state, from, to, marker);
    if (!changes.length) return { changes: [], range };
    const set = ChangeSet.of(changes, state.doc.length);
    return {
      changes,
      range: EditorSelection.range(set.mapPos(from, 1), set.mapPos(to, -1)),
    };
  }

  return {
    changes: [
      { from, insert: marker },
      { from: to, insert: marker },
    ],
    range: EditorSelection.range(from + marker.length, to + marker.length),
  };
}

function toggleWrap(marker: string, typeName: EmphasisKind): StateCommand {
  return ({ state, dispatch }) => {
    const seenWords = new Set<string>();
    const seenNodes = new Set<string>();
    const spec = state.changeByRange((range) => toggleRange(state, range, marker, typeName, seenWords, seenNodes));
    dispatch(state.update(spec, { scrollIntoView: true, userEvent: "input" }));
    return true;
  };
}

const insertLink: StateCommand = ({ state, dispatch }) => {
  const spec = state.changeByRange((range) => {
    if (range.empty) {
      return {
        changes: [{ from: range.from, insert: "[]()" }],
        range: EditorSelection.cursor(range.from + 1),
      };
    }
    const text = state.doc.sliceString(range.from, range.to);
    return {
      changes: [{ from: range.from, to: range.to, insert: `[${text}]()` }],
      range: EditorSelection.cursor(range.from + text.length + 3),
    };
  });
  dispatch(state.update(spec, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

export const toggleBold = toggleWrap("**", "StrongEmphasis");
export const toggleItalic = toggleWrap("*", "Emphasis");

export const markdownKeys: readonly KeyBinding[] = [
  { key: "Mod-b", run: toggleBold },
  { key: "Mod-i", run: toggleItalic },
  { key: "Mod-k", run: insertLink },
];

export type { EditorView };
