// Enter in a list: continues ordered, bulleted, and task items, handles nested children,
// strips empty markers, and skips non-prose lines such as fenced code blocks.
import { insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import { EditorSelection, type StateCommand } from "@codemirror/state";
import { proseMask } from "../lib/markdown";

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });
const LIST_LINE = /^((?: {0,3}>[ \t]?)*)([ \t]*)(?:(\d{1,9})([.)])|([-*+]))([ \t]+)(\[[ xX]\]([ \t]+|$))?/;

function indentLevel(indent: string): number {
  let col = 0;
  for (const c of indent) col = c === "\t" ? col + 4 - (col % 4) : col + 1;
  return Math.floor(col / 4);
}

export const continueListMarkup: StateCommand = ({ state, dispatch }) => {
  const sel = state.selection.main;
  if (!sel.empty || state.selection.ranges.length > 1) return continueMarkup({ state, dispatch });
  const line = state.doc.lineAt(sel.head);
  const m = LIST_LINE.exec(line.text);
  if (!m) return continueMarkup({ state, dispatch });

  const prose = proseMask(state.doc.toString().split("\n"));
  if (!prose[line.number - 1]) return false;

  const [full, quotes, indent, digits, delim, bullet, spaceAfterMark, taskPart] = m;
  const markEnd = line.from + full.length;
  if (sel.head < markEnd) return continueMarkup({ state, dispatch });

  // Empty item: outdent one level if nested; otherwise clear the marker, keeping any blockquote prefix.
  if (!line.text.slice(full.length).trim()) {
    if (indent.length > 0) {
      const nextIndent = indent.replace(/(?:\t| {1,4})$/, "");
      const keepList = `${quotes}${nextIndent}${digits ? `${digits}${delim}` : bullet}${spaceAfterMark}${taskPart ?? ""}`;
      dispatch(
        state.update({
          changes: { from: line.from, to: line.to, insert: keepList },
          selection: EditorSelection.cursor(line.from + keepList.length),
          scrollIntoView: true,
          userEvent: "delete.dedent",
        }),
      );
      return true;
    }
    const keepPrefix = quotes ? quotes.replace(/[ \t]+$/, "") : "";
    dispatch(
      state.update({
        changes: { from: line.from, to: line.to, insert: keepPrefix },
        selection: EditorSelection.cursor(line.from + keepPrefix.length),
        scrollIntoView: true,
        userEvent: "delete",
      }),
    );
    return true;
  }

  const nextMarker = digits ? `${Number(digits) + 1}${delim}` : bullet;
  const nextTask = taskPart ? "[ ] " : "";

  // Caret at the end of a parent item whose immediate child is indented deeper (ln-17):
  // insert the new item inside the child list rather than at the parent level.
  if (sel.head === line.to && line.number < state.doc.lines) {
    const nextLine = state.doc.line(line.number + 1).text;
    const child = LIST_LINE.exec(nextLine);
    if (child && child[1].split(">").length === quotes.split(">").length && indentLevel(child[2]) > indentLevel(indent)) {
      const childMarker = child[3] ? `1${child[4]}` : child[5];
      const childTask = child[7] ? "[ ] " : "";
      const insert = `\n${child[1]}${child[2]}${childMarker} ${childTask}`;
      dispatch(
        state.update({
          changes: { from: sel.head, insert },
          selection: EditorSelection.cursor(sel.head + insert.length),
          scrollIntoView: true,
          userEvent: "input",
        }),
      );
      return true;
    }
  }

  const sep = spaceAfterMark.length ? spaceAfterMark : " ";
  const insert = `\n${quotes}${indent}${nextMarker}${sep}${nextTask}`;
  dispatch(
    state.update({
      changes: { from: sel.from, to: sel.to, insert },
      selection: EditorSelection.cursor(sel.from + insert.length),
      scrollIntoView: true,
      userEvent: "input",
    }),
  );
  return true;
};
