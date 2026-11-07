// Enter in a list. The library carries a bulleted task on to the next line but not a numbered
// one, which recorded as carrying on too (ln-16).
import { insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import { ChangeSet, EditorSelection, type StateCommand } from "@codemirror/state";

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });
const NUMBERED_TASK = /^[ \t>]*\d{1,9}[.)][ \t]+\[[ xX]\](?:[ \t]+|$)/;

export const continueListMarkup: StateCommand = ({ state, dispatch }) => {
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  const task = sel.empty ? NUMBERED_TASK.exec(line.text) : null;
  if (!task || sel.head < line.from + task[0].length) return continueMarkup({ state, dispatch });
  if (!line.text.slice(task[0].length).trim()) {
    dispatch(state.update({ changes: { from: line.from, to: line.to }, scrollIntoView: true, userEvent: "delete" }));
    return true;
  }
  return continueMarkup({
    state,
    dispatch(tr) {
      const head = tr.newSelection.main.head;
      const box = ChangeSet.of({ from: head, insert: "[ ] " }, tr.newDoc.length);
      dispatch(state.update({ changes: tr.changes.compose(box), selection: EditorSelection.cursor(head + 4), scrollIntoView: true, userEvent: "input" }));
    },
  });
};
