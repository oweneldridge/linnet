import { describe, expect, it } from "vitest";
import { linkpathDest } from "./linkpath";

function dest(link: string, from: string | null, files: string[], ext = ".md") {
  const forward = linkpathDest(link, from, files, (f) => f, ext);
  // The order candidates arrive in must not change the answer.
  const backward = linkpathDest(link, from, [...files].reverse(), (f) => f, ext);
  expect(backward).toBe(forward);
  return forward;
}

describe("linkpathDest", () => {
  it.each<[string, string, string | null, string[], string | null]>([
    ["lr-01 bare name, only copy in a subfolder", "Target", "Src.md", ["Sub/Target.md"], "Sub/Target.md"],
    ["lr-02 a root copy wins from the root", "Target", "Src.md", ["Other/Target.md", "Sub/Target.md", "Target.md"], "Target.md"],
    ["lr-02 a root copy beats a copy in the same folder", "Target", "Sub/Note.md", ["Other/Target.md", "Sub/Target.md", "Target.md"], "Target.md"],
    ["lr-02 a root copy wins from another folder", "Target", "Other/Deep/Note.md", ["Other/Target.md", "Sub/Target.md", "Target.md"], "Target.md"],
    ["lr-03 a copy in the same folder wins", "Target", "A/Note.md", ["A/Target.md", "B/Target.md"], "A/Target.md"],
    ["lr-39 a copy in the same folder wins, second folder", "Target", "B/Z3.md", ["A/Target.md", "B/Target.md"], "B/Target.md"],
    ["lr-04 the shallower copy wins", "Target", "Note.md", ["A/B/C/Target.md", "A/Target.md"], "A/Target.md"],
    ["lr-05 partial path", "B/Target", "Src.md", ["A/B/Target.md"], "A/B/Target.md"],
    ["lr-07 full path", "A/B/Target", "Src.md", ["A/B/Target.md"], "A/B/Target.md"],
    ["lr-07 full path with a leading slash", "/A/B/Target", "Src.md", ["A/B/Target.md"], "A/B/Target.md"],
    ["lr-08 exact path over a same-named root file", "Sub/Target", "Src.md", ["Sub/Target.md", "Target.md"], "Sub/Target.md"],
    ["lr-09 with the extension", "Target.md", "Src.md", ["Target.md"], "Target.md"],
    ["lr-10 double extension finds nothing", "Target.md.md", "Src.md", ["Target.md"], null],
    ["lr-10 a dot in the name", "v1.2", "Src.md", ["v1.2.md"], "v1.2.md"],
    ["lr-10 a dot in the name with the extension", "v1.2.md", "Src.md", ["v1.2.md"], "v1.2.md"],
    ["lr-16 letter case in the name", "TARGET", "Src.md", ["Target.md"], "Target.md"],
    ["lr-17 letter case in the folder", "sub/Target", "Src.md", ["Sub/Target.md"], "Sub/Target.md"],
    ["lr-17 letter case beyond ASCII", "élan", "Src.md", ["Élan.md"], "Élan.md"],
    ["lr-18 ./ starts at the source folder", "./Target", "Sub/Note.md", ["Sub/Target.md", "Target.md"], "Sub/Target.md"],
    ["lr-19 ../ climbs one folder", "../Target", "Sub/Note.md", ["Sub/Target.md", "Target.md"], "Target.md"],
    ["lr-19 ../ past the root stays at the root", "../../Target", "Sub/Note.md", ["Sub/Target.md", "Target.md"], "Target.md"],
    ["lr-20 a bare file name looks at the root first", "Target.md", "Sub/Note.md", ["Sub/Target.md", "Target.md"], "Target.md"],
    ["lr-21 a folder path looks at the root first", "Other/Target.md", "Sub/Note.md", ["Other/Target.md", "Sub/Other/Target.md"], "Other/Target.md"],
    ["lr-28 a trailing slash finds nothing", "Sub/", "Src.md", ["Sub/Inner.md"], null],
    ["lr-29 no match", "Nope", "Src.md", ["Target.md"], null],
  ])("%s", (_name, link, from, files, expected) => {
    expect(dest(link, from, files)).toBe(expected);
  });

  it("lr-11 an attachment needs its extension", () => {
    expect(dest("Figure 1", "Src.md", ["Figure 1.png"], "")).toBe(null);
  });

  it("lr-12 an attachment in a subfolder by bare name", () => {
    expect(dest("Figure 1.png", "Src.md", ["Assets/Figure 1.png"], "")).toBe("Assets/Figure 1.png");
  });

  it("lr-14 an attachment extension in another letter case", () => {
    expect(dest("Figure.PNG", "Src.md", ["Figure.png"], "")).toBe("Figure.png");
  });

  it("lr-50 a partial path can start inside a folder name, but a name must be whole", () => {
    expect(dest("B/Target", "Src.md", ["AB/Target.md"])).toBe("AB/Target.md");
    expect(dest("arget", "Src.md", ["Target.md"])).toBe(null);
  });

  it("lr-44 a copy under the source note's folder beats a shallower one elsewhere", () => {
    expect(dest("Target", "X/Note.md", ["A/Target.md", "X/Deep/Target.md"])).toBe("X/Deep/Target.md");
  });

  it("lr-43 a copy in a parent of the source note's folder gets no such preference", () => {
    expect(dest("Target", "X/Y/Note.md", ["A/Target.md", "X/Target.md"])).toBe("A/Target.md");
  });

  it("lr-48 a relative path is worked out from the source note's folder, then searched", () => {
    expect(dest("../Target", "Sub/Note.md", ["A/Target.md"])).toBe("A/Target.md");
    expect(dest("./Target", "Sub/Note.md", ["A/Target.md"])).toBe(null);
  });

  it("lr-60 a path worked out that way gets no preference for the source note's folder", () => {
    expect(dest("../Target", "Sub/Note.md", ["A/Target.md", "Sub/Target.md"])).toBe("A/Target.md");
  });

  it("lr-58 and lr-59 the shallowest copy comes next", () => {
    expect(dest("Target", "X/Note.md", ["X/A/B/Target.md", "X/C/Target.md"])).toBe("X/C/Target.md");
    expect(dest("Target", "Z.md", ["A/B/Target.md", "C/Target.md"])).toBe("C/Target.md");
  });

  it("reads a backslash as part of the name", () => {
    expect(dest("Sub\\Target", "Src.md", ["Sub/Target.md"])).toBeNull();
  });

  it("works with no source note", () => {
    expect(dest("Target", null, ["A/Target.md", "Target.md"])).toBe("Target.md");
    expect(dest("./Target", null, ["Target.md"])).toBe("Target.md");
  });

  it("returns the candidate, not its path", () => {
    const a = { rel: "A/Target.md" };
    expect(linkpathDest("Target", "Src.md", [a], (c) => c.rel, ".md")).toBe(a);
  });

  // Basalt choice: where a link from elsewhere could mean either copy, Obsidian went to
  // the copy that arrived first (lr-41, lr-42). Basalt goes by path, so the answer
  // doesn't depend on history.
  it("goes by path when nothing else decides", () => {
    expect(dest("Target", "Z.md", ["B/Target.md", "A/Target.md"])).toBe("A/Target.md");
    expect(dest("B/Target", "Src.md", ["C/B/Target.md", "A/B/Target.md"])).toBe("A/B/Target.md");
  });
});
