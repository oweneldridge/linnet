import { describe, expect, it } from "vitest";
import { resolveAttachment } from "./attachments";
import {
  folderMoveMapper,
  linkTargetFor,
  linkTargetForFormat,
  relativeLinkTarget,
  rewriteLinks,
  type FolderMoveCtx,
} from "./rename";
import type { Attachment, VaultNote } from "./vault";
import { VaultIndex } from "./vaultIndex";

function makeNote(rel: string, content = ""): VaultNote {
  return {
    path: `/v/${rel}`,
    rel,
    name: rel.split("/").pop()!.replace(/\.md$/i, ""),
    content,
  };
}

function makeAtt(rel: string): Attachment {
  return {
    path: `/v/${rel}`,
    rel,
    name: rel.split("/").pop()!,
  };
}

function runFolderMove(
  preNotes: VaultNote[],
  postNotes: VaultNote[],
  moveNoteMap: Map<string, string>,
  opts: {
    format?: "shortest" | "relative" | "absolute";
    preAtts?: Attachment[];
    postAtts?: Attachment[];
    moveAttMap?: Map<string, string>;
  } = {},
) {
  const preIdx = new VaultIndex();
  preIdx.build(preNotes);
  const postIdx = new VaultIndex();
  postIdx.build(postNotes);
  const relPre = new Map([...preNotes, ...(opts.preAtts ?? [])].map((f) => [f.path, f.rel]));
  const relPost = new Map([...postNotes, ...(opts.postAtts ?? [])].map((f) => [f.path, f.rel]));
  const postByPath = new Map(postNotes.map((n) => [n.path, n]));
  const postAttByPath = new Map((opts.postAtts ?? []).map((a) => [a.path, a]));
  const ctx: FolderMoveCtx = {
    resolvePre: (raw, from) => preIdx.resolveFromRel(raw, relPre.get(from) ?? null),
    resolvePost: (raw, from) => postIdx.resolveFromRel(raw, relPost.get(from) ?? null),
    movedNewPathByOld: moveNoteMap,
    noteAt: (p) => postByPath.get(p),
    nameTaken: (name, except) =>
      postNotes.some((n) => n.path !== except && n.name.toLowerCase() === name.toLowerCase()),
    format: opts.format ?? "shortest",
    resolveAttPre: (raw, from, lit) =>
      resolveAttachment(opts.preAtts ?? [], raw, relPre.get(from) ?? null, lit)?.path ?? null,
    resolveAttPost: (raw, from, lit) =>
      resolveAttachment(opts.postAtts ?? [], raw, relPost.get(from) ?? null, lit)?.path ?? null,
    movedAttNewPathByOld: opts.moveAttMap,
    attAt: (p) => postAttByPath.get(p),
    attNameTaken: (name, except) =>
      (opts.postAtts ?? []).some((a) => a.path !== except && a.name.toLowerCase() === name.toLowerCase()),
  };
  return ctx;
}

describe("folderMoveMapper and own links on move (ol-02..11)", () => {
  it("ol-02: disambiguates bare link when destination folder shadows the name", () => {
    const pre = [makeNote("Docs/Note.md", "[[Sibling]]"), makeNote("Docs/Sibling.md"), makeNote("Other/Sibling.md")];
    const movedNote = makeNote("Other/Note.md", "[[Sibling]]");
    const post = [movedNote, pre[1], pre[2]];
    const ctx = runFolderMove(pre, post, new Map([["/v/Docs/Note.md", "/v/Other/Note.md"]]));
    const mapper = folderMoveMapper(ctx, "/v/Docs/Note.md", "/v/Other/Note.md", "Other/Note.md");
    expect(rewriteLinks("[[Sibling]]", mapper)).toBe("[[Docs/Sibling]]");
  });

  it("ol-03..08, ol-10: keeps own links unchanged when they still resolve post-move under every format", () => {
    const pre = [
      makeNote("Docs/Note.md"),
      makeNote("Docs/Sibling.md", "# H\n\ntext ^id"),
      makeNote("Root.md"),
      makeNote("Docs/Deep/Leaf.md"),
      makeNote("Docs/My Sibling.md"),
    ];
    const moved = makeNote("Other/Note.md");
    const post = [moved, ...pre.slice(1)];
    const preAtts = [makeAtt("Docs/pic.png")];
    const moveMap = new Map([["/v/Docs/Note.md", "/v/Other/Note.md"]]);

    for (const format of ["shortest", "relative", "absolute"] as const) {
      const ctx = runFolderMove(pre, post, moveMap, { format, preAtts, postAtts: preAtts });
      const mapper = folderMoveMapper(ctx, "/v/Docs/Note.md", "/v/Other/Note.md", "Other/Note.md");
      const doc = [
        "[[Sibling]] [[Root]] [[Deep/Leaf]]",
        "[t](Sibling.md) [t](../Root.md) [t](Docs/Deep/Leaf.md) [t](My%20Sibling.md)",
        "![[pic.png]] ![[Docs/pic.png]] ![[Sibling#H]] ![alt](pic.png) ![[pic.png|100]]",
        "[[Sibling#H|shown]] [[Sibling#^id]] [t](Sibling.md#H)",
        '---\nlink: "[[Sibling]]"\n---',
      ].join("\n");
      expect(rewriteLinks(doc, mapper), format).toBeNull();
    }
  });

  it("ol-09: rewrites broken folder-qualified self-link while leaving bare self-link alone", () => {
    const pre = [makeNote("Docs/Note.md")];
    const post = [makeNote("Other/Note.md")];
    const ctx = runFolderMove(pre, post, new Map([["/v/Docs/Note.md", "/v/Other/Note.md"]]));
    const mapper = folderMoveMapper(ctx, "/v/Docs/Note.md", "/v/Other/Note.md", "Other/Note.md");
    expect(rewriteLinks("# H\n\n[[#H]] [[Note#H]] [[Docs/Note]] [t](#H)", mapper)).toBe(
      "# H\n\n[[#H]] [[Note#H]] [[Note]] [t](#H)",
    );
  });

  it("ol-11: leaves unresolved links unchanged on move", () => {
    const pre = [makeNote("Docs/Note.md")];
    const post = [makeNote("Other/Note.md")];
    const ctx = runFolderMove(pre, post, new Map([["/v/Docs/Note.md", "/v/Other/Note.md"]]));
    const mapper = folderMoveMapper(ctx, "/v/Docs/Note.md", "/v/Other/Note.md", "Other/Note.md");
    expect(rewriteLinks("[[Missing]] [[Docs/Missing]] [t](Missing.md)", mapper)).toBeNull();
  });

  it("rewrites moved attachment links and extensionless Markdown links on folder move (Bug #4)", () => {
    const pre = [makeNote("Root.md"), makeNote("Docs/Old Note.md")];
    const post = [makeNote("Root.md"), makeNote("Archive/Old Note.md")];
    const preAtts = [makeAtt("Docs/img.png")];
    const postAtts = [makeAtt("Archive/img.png")];
    const ctx = runFolderMove(
      pre,
      post,
      new Map([["/v/Docs/Old Note.md", "/v/Archive/Old Note.md"]]),
      {
        format: "relative",
        preAtts,
        postAtts,
        moveAttMap: new Map([["/v/Docs/img.png", "/v/Archive/img.png"]]),
      },
    );
    const mapper = folderMoveMapper(ctx, "/v/Root.md", "/v/Root.md", "Root.md");
    expect(rewriteLinks("[x](Docs/Old%20Note) and ![p](Docs/img.png)", mapper)).toBe(
      "[x](Archive/Old%20Note.md) and ![p](Archive/img.png)",
    );
  });

  it("computes shortest, relative, and absolute formats consistently", () => {
    expect(linkTargetFor("a/b/Note.md", false)).toBe("Note");
    expect(linkTargetFor("a/b/Note.md", true)).toBe("a/b/Note");
    expect(relativeLinkTarget("a/Src.md", "a/Target")).toBe("Target");
    expect(relativeLinkTarget("a/Src.md", "a/Target", () => false)).toBe("./Target");
    expect(linkTargetForFormat("absolute", "a/b/Note", false, "c/S.md")).toBe("a/b/Note");
  });
});
