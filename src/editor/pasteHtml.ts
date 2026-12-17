// Converts rich HTML pasted into the editor into Markdown, skipping code blocks and inline code.
import { syntaxTree } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { htmlToMarkdown, pastedHtmlMatters } from "../lib/htmlToMarkdown";

const CODE_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode", "CodeText", "CodeMark", "CodeInfo"]);
const EMPTY_TASK_LINE = /^[ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]*$/;
const LEADING_TASK_MARK = /^(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]*/;

function insideCode(view: EditorView, pos: number): boolean {
  const tree = syntaxTree(view.state);
  for (const side of [-1, 1] as const) {
    for (let cur = tree.resolveInner(pos, side) as { name: string; parent: unknown } | null; cur; cur = cur.parent as typeof cur) {
      if (CODE_NODES.has(cur.name)) return true;
    }
  }
  return false;
}

export const pasteHtml: Extension = EditorView.domEventHandlers({
  paste(event, view) {
    if (view.state.readOnly) return false;
    const sel = view.state.selection.main;
    if (insideCode(view, sel.from)) return false;

    const html = event.clipboardData?.getData("text/html") ?? "";
    if (!html || !pastedHtmlMatters(html)) return false;

    let md = htmlToMarkdown(html);
    if (!md) return false;

    if (sel.empty) {
      const line = view.state.doc.lineAt(sel.from);
      if (EMPTY_TASK_LINE.test(line.text.slice(0, sel.from - line.from))) {
        md = md.replace(LEADING_TASK_MARK, "");
      }
    }

    event.preventDefault();
    view.dispatch(
      view.state.update({
        ...view.state.replaceSelection(md),
        scrollIntoView: true,
        userEvent: "input.paste",
      }),
    );
    return true;
  },
});
