import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./render";

function readingText(md: string): string {
  const html = renderMarkdown(md);
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<span class="md-callout-icon">[^<]*<\/span>/gi, "")
    .replace(/<\/(?:p|div|h[1-6]|li|td|th|tr|blockquote|section)>|<br\s*\/?>|<hr\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

describe("quote typography and rendering parity (qt-01, 02, 03, 08, 10)", () => {
  for (const id of ["qt-01", "qt-02", "qt-03", "qt-08", "qt-10"]) {
    it(`${id}: matches Obsidian Reading view text`, () => {
      const md = readFileSync(`parity/cases/${id}/vault/A.md`, "utf8");
      const want = JSON.parse(readFileSync(`parity/goldens/${id}/observations.json`, "utf8")).A as string;
      expect(readingText(md)).toBe(want);
    });
  }

  it("wires Obsidian's five public --blockquote-* CSS variables with normal default font-style", () => {
    const css = readFileSync("src/styles.css", "utf8");
    const theme = readFileSync("src/editor/theme.ts", "utf8");
    for (const v of [
      "--blockquote-border-thickness",
      "--blockquote-border-color",
      "--blockquote-background-color",
      "--blockquote-color",
      "--blockquote-font-style",
    ]) {
      expect(css).toContain(v);
      expect(theme).toContain(v);
    }
    expect(css).toMatch(/\.reading-view blockquote\s*\{[\s\S]*?font-style:\s*var\(--blockquote-font-style,\s*normal\)/);
    expect(theme).toMatch(/\.cm-blockquote[\s\S]*?fontStyle:\s*"var\(--blockquote-font-style,\s*normal\)"/);
  });
});
