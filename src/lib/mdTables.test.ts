import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parser, GFM, type MarkdownExtension } from "@lezer/markdown";
import { ObsidianTables, SafeGFM, delimiterRow } from "./mdTables";
import { renderMarkdown } from "./render";

function readingText(md: string): string {
  const html = renderMarkdown(md)
    .replace(/<div class="raw-html" data-linnet-html="([^"]*)"><\/div>/g, (_m, raw) =>
      raw.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
    );
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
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

function tableNodes(doc: string, config: MarkdownExtension = [...SafeGFM, ObsidianTables]): number {
  const tree = parser.configure(config).parse(doc);
  let count = 0;
  tree.iterate({
    enter(node) {
      if (node.name === "Table") count++;
    },
  });
  return count;
}

describe("delimiterRow", () => {
  it("accepts valid GFM delimiter rows and rejects malformed ones", () => {
    for (const valid of ["|-|-|", "| - | - |", "|--|--|", "|:-|-:|", "|:-:|:-:|", " - | - ", "|---|", "> | - | - |"]) {
      expect(delimiterRow(valid), valid).toBe(true);
    }
    for (const invalid of ["", "   ", "|", "||", "| : | - |", "| -- | -x |", "| - - | - |", "---", "| -", "| - | |", "a | b\n- | -"]) {
      expect(delimiterRow(invalid), invalid).toBe(false);
    }
  });

  it("stays linear on pathological pipe-hyphen sequences", () => {
    const t0 = performance.now();
    expect(delimiterRow("| - ".repeat(50_000) + "x")).toBe(false);
    expect(delimiterRow("| - ".repeat(50_000) + "|")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("ObsidianTables and SafeGFM parity (te-01..15)", () => {
  it("matches recorded Reading view outputs on table end cases", () => {
    for (const [id, file, key] of [
      ["te-01", "t.md", "reading"],
      ["te-02", "t.md", "reading"],
      ["te-05", "t.md", "reading"],
      ["te-06", "t.md", "reading"],
      ["te-08", "t.md", "reading"],
      ["te-10", "t.md", "reading"],
      ["te-11", "t.md", "reading"],
      ["te-12", "t-html.md", "t-html"],
      ["te-13", "t-quote.md", "t-quote"],
      ["te-13", "t-list.md", "t-list"],
      ["te-14", "t.md", "t"],
      ["te-14", "t2.md", "t2"],
      ["te-15", "t.md", "t"],
      ["te-15", "crlf.md", "crlf"],
    ] as const) {
      const md = readFileSync(`parity/cases/${id}/vault/${file}`, "utf8");
      const want = JSON.parse(readFileSync(`parity/goldens/${id}/observations.json`, "utf8"))[key] as string;
      expect(readingText(md), `${id}/${file}`).toBe(want);
    }
  });

  it("ends an outer-pipeless table at a non-pipe line (te-03 with two-hyphen delimiter)", () => {
    // Linnet/CommonMark choice: `- | -` with single `-` triggers Lezer's bullet list
    // endLeaf, whereas `-- | --` (help: Advanced formatting syntax.md) forms a table.
    const want = JSON.parse(readFileSync("parity/goldens/te-03/observations.json", "utf8")).reading as string;
    expect(readingText("a | b\n-- | --\n1 | 2\nplain text\n")).toBe(want);
  });

  it("matches te-04 block interruptions after a table", () => {
    const obs = JSON.parse(readFileSync("parity/goldens/te-04/observations.json", "utf8")) as Record<string, string>;
    for (const name of ["t-heading", "t-quote", "t-bullet", "t-ordered", "t-fence", "t-rule", "t-html"]) {
      const md = readFileSync(`parity/cases/te-04/vault/${name}.md`, "utf8");
      expect(readingText(md), name).toBe(obs[name]);
    }
  });

  it("enforces GFM header-delimiter match and delimiter syntax (te-07, te-09)", () => {
    const hdr3 = readFileSync("parity/cases/te-07/vault/t-hdr3.md", "utf8");
    expect(tableNodes(hdr3)).toBe(0);
    const n07 = readFileSync("parity/cases/te-09/vault/N07.md", "utf8");
    expect(tableNodes(n07)).toBe(0);
    for (const n of ["N01", "N02", "N03", "N04", "N05"]) {
      const md = readFileSync(`parity/cases/te-09/vault/${n}.md`, "utf8");
      expect(tableNodes(md), n).toBe(1);
    }
  });

  it("parses tables inside quotes and blank-line-separated list items", () => {
    expect(tableNodes("1. Item\n\n   | a | b |\n   | - | - |\n   | 1 | 2 |\n\nAfter\n")).toBe(1);
    expect(tableNodes("> | a | b |\n> | - | - |\n> | 1 | 2 |\n\nAfter\n")).toBe(1);
  });

  it("stays linear on large tables and pipe-heavy non-tables", () => {
    const rows = "| a | b |\n| - | - |\n" + "| 1 | 2 |\n".repeat(15_000) + "after\n";
    const t0 = performance.now();
    const p = parser.configure([...SafeGFM, ObsidianTables]);
    const tree = p.parse(rows);
    expect(tree.topNode.firstChild?.name).toBe("Table");
    expect(tree.topNode.lastChild?.name).toBe("Paragraph");
    p.parse("| a | b |\n" + "| - ".repeat(30_000) + "\n");
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("keeps GFM + ObsidianTables consistent with stock GFM except for non-pipe table end", () => {
    expect(tableNodes("| a | b |\n| - | - |\n| 1 | 2 |\nplain\n", [GFM, ObsidianTables])).toBe(1);
  });
});
