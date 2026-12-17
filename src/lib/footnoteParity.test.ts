import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./render";

function readingText(md: string): string {
  const html = renderMarkdown(md);
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(?:p|div|h[1-6]|li|td|th|tr|blockquote)>|<br\s*\/?>|<hr\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const norm = (s: string) => s.replace(/\s*↩︎/g, " ↩︎").replace(/\s+/g, " ").trim();

describe("footnote rendering parity (fn-01..12, fn-15)", () => {
  for (const id of ["fn-01", "fn-02", "fn-03", "fn-04", "fn-05", "fn-06", "fn-07", "fn-08", "fn-09", "fn-10", "fn-11", "fn-12"]) {
    it(`${id}: matches Obsidian Reading view output`, () => {
      const md = readFileSync(`parity/cases/${id}/vault/n.md`, "utf8");
      const want = JSON.parse(readFileSync(`parity/goldens/${id}/observations.json`, "utf8")).reading as string;
      expect(norm(readingText(md))).toBe(norm(want));
    });
  }

  it("fn-15: renders a footnote definition at EOF without a trailing newline", () => {
    const md = readFileSync("parity/cases/fn-15/vault/n.md", "utf8");
    expect(norm(readingText(md))).toBe("A[1]. Def ↩︎");
  });

  it("stays linear on deeply nested quotes and unmatched inline footnotes", () => {
    const t0 = performance.now();
    renderMarkdown("> ".repeat(5000) + "[^a]: b");
    renderMarkdown("^[".repeat(30_000) + "]");
    renderMarkdown("Self[^1]\n\n[^1]: [^1]");
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
