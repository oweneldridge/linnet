// From the recorded ec cases, read through the functions Reading view uses.
import { describe, expect, it } from "vitest";
import { commentRanges, stripComments, stripCommentsMapped } from "./render";

const shown = (md: string) => stripComments(md).split("\n").filter((l) => l.trim());

describe("comments", () => {
  // ec-10.
  it.each([
    ["a %%c%% b", "a  b"],
    ["%%c%%x", "x"],
    ["x%%c%%", "x"],
    ["% %c% %", "% %c% %"],
    ["%%%c%%%", "%"],
    ["%%a%%b%%c%%", "b"],
  ])("%s reads %s", (md, want) => {
    expect(stripComments(md)).toBe(want);
  });
  it("takes %%%% as an empty comment", () => {
    expect(stripComments("%%%%")).toBe("");
  });

  // ec-11.
  it("reaches into headings, lists, bold, tables and quotes", () => {
    for (const line of ["# a %%c%% b", "- a %%c%% b", "**a %%c%% b**", "| a %%c%% b |", "> a %%c%% b"]) {
      expect(stripComments(line), line).toBe(line.replace("%%c%%", ""));
    }
  });
  it("leaves wikilinks alone", () => {
    for (const line of ["[[Note2|a %%c%% b]]", "[[No%%c%%te2]]"]) expect(stripComments(line)).toBe(line);
  });

  // ec-12.
  it("hides a block, in a quote and in a list too", () => {
    expect(shown("top\n\n%%\n# H\n- l\n\n%%\n\nmid")).toEqual(["top", "mid"]);
    expect(shown("%% start\nhidden\nend %%\n\nafter")).toEqual(["after"]);
    expect(shown("x\n\n> %%\n> q\n> %%\n\ny").filter((l) => l !== "> ")).toEqual(["x", "y"]);
    expect(shown("- item\n  %%\n  x\n  %%\n\nlast")).toEqual(["- item", "last"]);
  });

  // ec-13.
  it("hides the rest of the note from a %% that opens a block and never closes", () => {
    expect(shown("%%\ntext\n\ntail")).toEqual([]);
    expect(shown("%%c%%\n\nshown\n\n%%\nopen\n\ntail")).toEqual(["shown"]);
  });
  it("leaves a %% in text that never closes", () => {
    expect(stripComments("a %% b\n\ntail")).toBe("a %% b\n\ntail");
    expect(stripComments("- a %% b\n\ntail")).toBe("- a %% b\n\ntail");
    expect(stripComments("%%a%% %%b\n\ntail")).toBe(" %%b\n\ntail");
  });

  // ec-14.
  it("leaves code alone", () => {
    for (const md of ["```\n%%c%%\n```", "`%%c%%`", "x\n\n    %%c%%", "```\n%%\n```\n\ntail"]) {
      expect(stripComments(md), md).toBe(md);
    }
    expect(stripComments("`a %% b` c %% d\n\ntail")).toBe("`a %% b` c %% d\n\ntail");
  });

  // ec-15: a backslash stops a %% opening a comment, not closing one.
  // Linnet choice: per ec-19 (N02/N10), any unescaped %% at line start opens a block
  // comment regardless of the character after it, so %%x%\% opens a block comment too.
  it.each([
    ["\\%\\%x\\%\\%", "\\%\\%x\\%\\%"],
    ["\\%%x%%", "\\%%x%%"],
    ["%%x\\%%", ""],
    ["%%x%\\%", ""],
    ["%%a\\%%b%%", "b%%"],
  ])("%s reads %s", (md, want) => {
    expect(stripComments(md)).toBe(want);
  });
  it("reads those escapes in one note the same way", () => {
    const md = "\\%\\%x\\%\\%\n\n\\%%x%%\n\n%%x\\%%\n\n%%x%\\%\n\n%%a\\%%b%%";
    expect(shown(md)).toEqual(["\\%\\%x\\%\\%", "\\%%x%%", "a\\%%b%%"]);
  });

  // ec-16.
  it("isn't stopped by an HTML comment", () => {
    expect(shown("a\n\n<!-- %% -->\n\n%% <!-- -->\n\ntail")).toEqual(["a", "<!-- %% -->"]);
  });

  it("isn't read in frontmatter", () => {
    const md = "---\nk: a %%c%% b\n---\nbody";
    expect(stripComments(md)).toBe(md);
  });

  it("gives ranges from one %% to the other", () => {
    const md = "a %%one%% b\n\n%%\ntwo\n%%\nc";
    expect(commentRanges(md).map(([f, t]) => md.slice(f, t))).toEqual(["%%one%%", "%%\ntwo\n%%"]);
  });

  // ec-19: line-start %% opens a block regardless of the character after it; inline %% must close on the same line.
  it.each([
    ["a %%x\n\ny%% b\n\nend", ["a %%x", "y%% b", "end"]],
    ["%%x\n\ny%%\n\nend", ["end"]],
    ["%% x\n\ny %%\n\nend", ["end"]],
    ["%%\n\ny\n\n%%\n\nend", ["end"]],
    ["x %%\n\ny\n\n%% z\n\nend", ["x %%", "y"]],
    ["a %% b\nc %% d\n\nend", ["a %% b", "c %% d", "end"]],
    ["- %%\n  y\n  %%\n\nend", ["end"]],
    ["- %%\n\n  y\n\n  %%\n\nend", ["end"]],
    ["> a %%x\n\n> y%% b\n\nend", ["> a %%x", "> y%% b", "end"]],
    ["%%x\n\nend", []],
    ["%%  \n\nend", []],
    ["  %%\ny\n  %%\n\nend", ["end"]],
    ["**%%\nx\n%%**\n\nend", ["**%%", "x"]],
    ["`x %%\n\ny%% z`\n\nend", ["`x %%", "y%% z`", "end"]],
    ["[[a\n%%c%%\n]]\n\nend", ["[[a", "]]", "end"]],
  ])("ec-19: %j", (md, want) => {
    expect(shown(md).filter((l) => l !== "- ")).toEqual(want);
  });

  it("maps each line it keeps back to where it started", () => {
    const { text, map } = stripCommentsMapped("a\n%%\nb\n%%\nc\nd %%x%% e\nf");
    expect(text.split("\n")).toEqual(["a", "", "c", "d  e", "f"]);
    expect(map).toEqual([0, 1, 4, 5, 6]);
  });

  it("handles large paragraphs with unclosed multi-backtick spans and 1 MB frontmatter notes linearly", () => {
    const t0 = performance.now();
    const unclosedParagraph = "``unclosed " + "`a ```b ".repeat(15_000) + "%%shown%% end";
    const pSpans = commentRanges(unclosedParagraph);
    expect(pSpans.map(([f, t]) => unclosedParagraph.slice(f, t))).toEqual(["%%shown%%"]);

    const largeWithFm = "---\nk: %%fm%%\n---\n" + "plain line\n".repeat(90_000) + "\na %%c%% b";
    const spans = commentRanges(largeWithFm);
    expect(spans).toHaveLength(1);
    expect(largeWithFm.slice(spans[0][0], spans[0][1])).toBe("%%c%%");
    expect(performance.now() - t0).toBeLessThan(250);
  });
});
