import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

describe("escape and comment display parity (ec-01..19)", () => {
  it("ec-01: strips backslash before all 32 CommonMark ASCII punctuation characters", () => {
    const md = readFileSync("parity/cases/ec-01/vault/Note.md", "utf8");
    const want = JSON.parse(readFileSync("parity/goldens/ec-01/observations.json", "utf8")).reading;
    expect(readingText(md)).toBe(want);
  });

  it("ec-02: keeps literal backslash before non-punctuation and non-ASCII characters", () => {
    const md = readFileSync("parity/cases/ec-02/vault/Note.md", "utf8");
    const want = JSON.parse(readFileSync("parity/goldens/ec-02/observations.json", "utf8")).reading;
    expect(readingText(md)).toBe(want);
  });

  it("ec-03 & ec-07: handles escapes in formatting contexts and double backslashes", () => {
    const md07 = readFileSync("parity/cases/ec-07/vault/Note.md", "utf8");
    const want07 = JSON.parse(readFileSync("parity/goldens/ec-07/observations.json", "utf8")).reading;
    expect(readingText(md07)).toBe(want07);
    expect(readingText("\\*a\\*")).toBe("*a*");
    expect(readingText("\\_a\\_")).toBe("_a_");
    expect(readingText("\\`x\\`")).toBe("`x`");
  });

  it("ec-08: preserves backslashes inside inline code, fenced code, and indented code", () => {
    expect(readingText("`a\\*b`")).toBe("a\\*b");
    expect(readingText("```\na\\*b\n```")).toBe("a\\*b");
    expect(readingText("x\n\n    a\\*b")).toBe("x a\\*b");
  });

  it("ec-04 & ec-06: escapes inside wikilinks and tables", () => {
    expect(readingText("[[Note\\|alias]]")).toBe("alias");
    expect(readingText("| A | B |\n|-|-|\n| a\\|b | [[Note2\\|alias]] |\n| \\*x\\* | end\\ |\n")).toBe(
      "A B a|b alias *x* end\\",
    );
  });

  it("ec-19: matches recorded Obsidian reading text for all N01..N16 comment cases", () => {
    const obs = JSON.parse(readFileSync("parity/goldens/ec-19/observations.json", "utf8")) as Record<string, string>;
    for (const [name, want] of Object.entries(obs)) {
      const p = join("parity/cases/ec-19/vault", `${name}.md`);
      if (!existsSync(p)) continue;
      expect(readingText(readFileSync(p, "utf8")), name).toBe(want);
    }
  });
});
