import { describe, expect, it } from "vitest";
import {
  DEF_START_RE,
  EMPHASIS_CHECK_LIMIT,
  blankEmails,
  blankUrls,
  hiddenSpans,
  keepsEmphasis,
  linkUntilSettled,
  linkifyMention,
  maskForMentions,
  mentionLines,
  mentionLinesFor,
  mentionRegex,
} from "./linkify";

describe("blankUrls and blankEmails", () => {
  it("blanks bare URLs including balanced-parenthesis paths like Mercury_(planet) (Bug #2)", () => {
    const u = "https://en.wikipedia.org/wiki/Mercury_(planet)";
    expect(blankUrls(u)).toBe(" ".repeat(u.length));

    const wrapped = `See (${u}) and planet outside.`;
    const out = blankUrls(wrapped);
    expect(out.length).toBe(wrapped.length);
    expect(out).toBe(`See (${" ".repeat(u.length)}) and planet outside.`);

    const trailed = "Check https://example.com/Target?q=1. and www.example.org/Mercury_(planet), ok";
    expect(blankUrls(trailed)).not.toContain("Target");
    expect(blankUrls(trailed)).not.toContain("planet");
    expect(blankUrls(trailed)).toContain("ok");
  });

  it("never links inside bare URLs with parenthesized segments via linkifyMention", () => {
    const urlLine = "See https://en.wikipedia.org/wiki/Mercury_(planet) today";
    expect(linkifyMention(urlLine, "planet", "planet")).toBeNull();
    const withProse = "See https://en.wikipedia.org/wiki/Mercury_(planet) and planet today";
    expect(linkifyMention(withProse, "planet", "planet")).toBe(
      "See https://en.wikipedia.org/wiki/Mercury_(planet) and [[planet]] today",
    );
  });

  it("blanks emails cleanly", () => {
    const s = "Mail ideas@x.com or Ideas";
    expect(blankEmails(s)).toBe("Mail             or Ideas");
  });
});

describe("maskForMentions and block IDs (Bug #1)", () => {
  it("masks block IDs ^Target so Link all never turns ^Target into ^[[Target]]", () => {
    expect(linkifyMention("Paragraph text ^Target", "Target", "Target")).toBeNull();
    expect(linkifyMention("^Target", "Target", "Target")).toBeNull();
    expect(linkifyMention("Target text ^Target", "Target", "Target")).toBe("[[Target]] text ^Target");
    expect(maskForMentions("Line ^Target  ").trim()).toBe("Line");
  });

  it("masks code spans, comments, math, existing links, footnotes, HTML, tags, and callout headers", () => {
    const samples = [
      "`Ideas`",
      "%% Ideas %%",
      "math $Ideas^2$ here",
      "[[Ideas]]",
      "[[Other|Ideas]]",
      "[Ideas](Note.md)",
      "note[^Ideas]",
      '<span title="Ideas">x</span>',
      "<!-- Ideas -->",
      "> [!ideas] Title",
      "#ideas",
      "Ideas@x.com",
    ];
    for (const s of samples) {
      expect(linkifyMention(s, "Ideas", "Ideas"), s).toBeNull();
    }
    expect(linkifyMention("Ideas in prose. See [x](<y", "Ideas", "Ideas")).toBe("[[Ideas]] in prose. See [x](<y");
    expect(linkifyMention("Run `echo $$` and $5 and Ideas $10", "Ideas", "Ideas")).toBe(
      "Run `echo $$` and $5 and [[Ideas]] $10",
    );
  });
});

describe("hiddenSpans, mentionLines, mentionLinesFor, and DEF_START_RE", () => {
  it("skips frontmatter, fenced code, indented code, HTML blocks, multi-line math, comments, and link defs", () => {
    const doc = [
      "---",
      "title: Ideas",
      "---",
      "Ideas in prose",
      "",
      "    Ideas in code",
      "",
      "```",
      "Ideas in fence",
      "```",
      "",
      "<div>",
      "Ideas in div",
      "</div>",
      "",
      "%%",
      "Ideas in comment",
      "%%",
      "",
      "$$",
      "Ideas + x",
      "$$",
      "",
      "[Ideas]: https://example.com",
    ].join("\n");

    expect(DEF_START_RE.test("[Ideas]: https://example.com")).toBe(true);
    expect(hiddenSpans(doc).length).toBeGreaterThan(0);

    const masked = mentionLines(doc);
    const re = mentionRegex("Ideas", "gu");
    const hits = masked.flatMap((l, i) => (re.test(l) ? [i] : []));
    expect(hits).toEqual([3]);

    expect(mentionLinesFor(doc, mentionRegex("Missing"))).toEqual(doc.split("\n").map(() => ""));
  });
});

describe("mentionRegex and table alias escaping (Bug #3)", () => {
  it("respects word boundaries for Latin names, longest match first, and CJK/Hangul character matching", () => {
    const re = mentionRegex(["Three", "Three laws of motion"], "giu");
    expect("Three laws of motion".match(re)?.[0]).toBe("Three laws of motion");

    const wordRe = mentionRegex("Target");
    expect(wordRe.test("Target")).toBe(true);
    expect(wordRe.test("Target's")).toBe(true);
    expect(wordRe.test("Target-1")).toBe(true);
    expect(wordRe.test("Targets")).toBe(false);
    expect(wordRe.test("Retarget")).toBe(false);

    const krRe = mentionRegex("메모");
    expect(krRe.test("새메모장")).toBe(true);
  });

  it("preserves original casing and pipe-escapes alias links inside Markdown tables", () => {
    expect(linkifyMention("see ideas here", "Ideas", "Ideas")).toBe("see [[ideas]] here");
    expect(linkifyMention("see kubectl ref here", ["Kube", "kubectl ref"], "Kube")).toBe(
      "see [[Kube|kubectl ref]] here",
    );

    const table = ["| Tool | Notes |", "| --- | --- |", "| kubectl ref | plain |"];
    const masked = mentionLines(table.join("\n"));
    expect(linkifyMention(table[2], ["Kube", "kubectl ref"], "Kube", masked[2], table, 2)).toBe(
      "| [[Kube\\|kubectl ref]] | plain |",
    );

    // Pipe outside a table does not trigger unnecessary backslash escaping.
    const prose = ["kubectl ref | plain"];
    expect(linkifyMention(prose[0], ["Kube", "kubectl ref"], "Kube", undefined, prose, 0)).toBe(
      "[[Kube|kubectl ref]] | plain",
    );
  });
});

describe("keepsEmphasis and linkUntilSettled", () => {
  it("links chained and paired emphasis mentions safely across passes", async () => {
    expect(EMPHASIS_CHECK_LIMIT).toBeGreaterThan(10_000);
    let doc = "o*Ideas\n_*Ideas\nand *Ideas*Ideas stuck";
    const total = await linkUntilSettled(async () => {
      const lines = doc.split("\n");
      const masked = mentionLinesFor(doc, mentionRegex("Ideas"));
      let count = 0;
      for (let i = 0; i < lines.length; i++) {
        const next = linkifyMention(lines[i], "Ideas", "Ideas", masked[i], lines, i);
        if (next !== null) {
          lines[i] = next;
          count++;
        }
      }
      doc = lines.join("\n");
      return count;
    });
    expect(total).toBeGreaterThan(0);
    expect(doc).toBe("o*[[Ideas]]\n_*[[Ideas]]\nand *[[Ideas]]*[[Ideas]] stuck");
    expect(keepsEmphasis(["*Ideas* here"], 0, 1, 6)).toBe(true);
  });

  it("settles repeated adjacent emphasis chains (*Ideas x16*)", async () => {
    let longDoc = "*Ideas".repeat(16) + "* x";
    await linkUntilSettled(async () => {
      const lines = longDoc.split("\n");
      const masked = mentionLinesFor(longDoc, mentionRegex("Ideas"));
      let count = 0;
      for (let i = 0; i < lines.length; i++) {
        const next = linkifyMention(lines[i], "Ideas", "Ideas", masked[i], lines, i);
        if (next !== null) {
          lines[i] = next;
          count++;
        }
      }
      longDoc = lines.join("\n");
      return count;
    });
    expect(longDoc).toBe("*[[Ideas]]".repeat(16) + "* x");
  });

  it("masks shortcut reference links when defined and ignores undefined brackets", () => {
    const doc = "See [Ideas] here.\n\n[Ideas]: https://example.com";
    const masked = mentionLinesFor(doc, mentionRegex("Ideas"));
    expect(masked[0]).not.toContain("Ideas");
    expect(masked[2]).not.toContain("Ideas");

    const folded = "See [  ideas  ] and ![Ideas] here.\n\n[Ideas]: https://example.com";
    const foldedMasked = mentionLinesFor(folded, mentionRegex("Ideas"));
    expect(foldedMasked[0]).not.toContain("ideas");
    expect(foldedMasked[0]).not.toContain("Ideas");

    const undefinedRef = "See [Ideas] without def here.";
    const undefMasked = mentionLines(undefinedRef);
    expect(linkifyMention(undefinedRef, "Ideas", "Ideas", undefMasked[0])).toBe("See [[[Ideas]]] without def here.");
  });

  it("masks inline comments, math, and HTML before unclosed wikilinks", () => {
    expect(linkifyMention("%% [[ %% Target", "Target", "Target")).toBe("%% [[ %% [[Target]]");
    expect(linkifyMention("<!-- [[ --> Target", "Target", "Target")).toBe("<!-- [[ --> [[Target]]");
    expect(linkifyMention("<span>[[</span> Target", "Target", "Target")).toBe("<span>[[</span> [[Target]]");
    expect(linkifyMention('<span title="[[">x</span> Target', "Target", "Target")).toBe(
      '<span title="[[">x</span> [[Target]]',
    );
    expect(linkifyMention("$[[$ Target", "Target", "Target")).toBe("$[[$ [[Target]]");
    expect(linkifyMention("See [[unclosed Target", "Target", "Target")).toBeNull();
  });

  it("guards Highlight ==...== and Strikethrough ~~...~~ boundaries in keepsEmphasis", () => {
    expect(keepsEmphasis(["a==Target==b"], 0, 3, 9)).toBe(false);
    expect(keepsEmphasis(["a~~Target~~b"], 0, 3, 9)).toBe(false);
    expect(keepsEmphasis(["==Target=="], 0, 2, 8)).toBe(true);
    expect(keepsEmphasis(["~~Target~~"], 0, 2, 8)).toBe(true);
    expect(keepsEmphasis(["- item with snake_case and Target"], 0, 27, 33)).toBe(true);
  });

  it("handles footnotes before real link definitions and block HTML/callouts between surviving mentions", () => {
    const fnAndDef = "See [Ideas] here.\n\n[^1]: fn\n\n[Ideas]: https://example.com";
    const maskedDef = mentionLinesFor(fnAndDef, mentionRegex("Ideas"));
    expect(maskedDef[0]).not.toContain("Ideas");
    expect(maskedDef[4]).not.toContain("Ideas");

    const htmlBetween = "Target\n<div>\nTarget\n</div>";
    const htmlMasked = mentionLinesFor(htmlBetween, mentionRegex("Target"));
    expect(htmlMasked[0]).toBe("Target");
    expect(htmlMasked[2].trim()).toBe("");

    const calloutBetween = ["Target", `${"> ".repeat(41)}[!note] T`, `${"> ".repeat(41)}Target`].join("\n");
    const calloutMasked = mentionLinesFor(calloutBetween, mentionRegex("Target"));
    expect(calloutMasked[0]).toBe(mentionLines(calloutBetween)[0]);
    expect(calloutMasked[0]).toBe("Target");
    expect(calloutMasked[2].trim()).toBe("");

    const calloutFence = ["Target", "> [!note] T", "> ```", "> Target", "> ```", "Target"].join("\n");
    const cfMasked = mentionLinesFor(calloutFence, mentionRegex("Target"));
    expect(cfMasked[0]).toBe("Target");
    expect(cfMasked[3].trim()).toBe("");
    expect(cfMasked[5]).toBe("Target");
  });

  it("runs linearly on pathological ]: repeats and large contiguous blocks without blank lines", () => {
    const targetRe = mentionRegex("Target");

    const manyColons = "]: ".repeat(50_000) + " Target";
    const manyColonsAfterFn = "[^1]: fn\n" + "]: ".repeat(50_000) + " Target";
    const contiguousPlain = Array.from({ length: 40_000 }, () => "Target").join("\n");
    const contiguousWithEarlyHtml = "<p>x</p>\n\n" + contiguousPlain;
    const contiguousWithEarlyCallout = "> [!note] x\n\n" + contiguousPlain;

    const t0 = performance.now();
    expect(hiddenSpans(manyColons)).toEqual([]);
    expect(mentionLinesFor(manyColons, targetRe)[0]).toContain("Target");
    expect(hiddenSpans(manyColonsAfterFn)).toEqual([]);
    expect(mentionLinesFor(manyColonsAfterFn, targetRe)[1]).toContain("Target");

    expect(mentionLinesFor(contiguousPlain, targetRe).every((l) => l === "Target")).toBe(true);
    expect(mentionLinesFor(contiguousWithEarlyHtml, targetRe).slice(2).every((l) => l === "Target")).toBe(true);
    expect(mentionLinesFor(contiguousWithEarlyCallout, targetRe).slice(2).every((l) => l === "Target")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
