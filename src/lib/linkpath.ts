const fold = (s: string) => s.normalize("NFC").toLowerCase();

const depth = (rel: string) => rel.split("/").length;

function compareRels(a: string, b: string) {
  return depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0);
}

/** A path starting with ./ or ../, as a path from the vault root. Climbing past the root stays there. */
function fromSourceFolder(path: string, sourceRel: string | null): string {
  const folders = sourceRel ? fold(sourceRel).split("/").slice(0, -1) : [];
  let rest = path;
  for (;;) {
    if (rest.startsWith("./")) rest = rest.slice(2);
    else if (rest.startsWith("../")) {
      folders.pop();
      rest = rest.slice(3);
    } else break;
  }
  return [...folders, rest].join("/");
}

/**
 * The candidate a link path points at. In order: a file at that path from the
 * vault root, one at that path from the source note's folder, then a file whose
 * path ends with it, those under the source note's folder first, then the shallowest,
 * then the first by path. The ending needn't start at a folder (lr-50). A leading /
 * means that one place, and ./ and ../ are worked out from the source note's folder,
 * then searched from the root (lr-48, lr-60). Letter case doesn't matter. `defaultExt` is tried after the path as written.
 */
export function linkpathDest<T>(
  linkpath: string,
  sourceRel: string | null,
  cands: readonly T[],
  relOf: (c: T) => string,
  defaultExt = "",
): T | null {
  const path = fold(linkpath);
  if (!path || path.endsWith("/")) return null;
  const files = cands.map((c) => ({ c, rel: fold(relOf(c)) }));
  const ext = fold(defaultExt);
  const at = (full: string) =>
    files.find((f) => f.rel === full) ?? (ext ? files.find((f) => f.rel === full + ext) : undefined);

  if (path.startsWith("/")) return at(path.slice(1))?.c ?? null;

  const relative = path.startsWith("./") || path.startsWith("../");
  const want = relative ? fromSourceFolder(path, sourceRel) : path;
  const folder = sourceRel ? fold(sourceRel).split("/").slice(0, -1).join("/") : "";
  const inFolder = folder && !relative ? `${folder}/` : null;
  const ending = (tail: string) => {
    const suffix = tail.includes("/") ? tail : `/${tail}`;
    const hits = files.filter((f) => f.rel.endsWith(suffix));
    const near = inFolder ? hits.filter((f) => f.rel.startsWith(inFolder)) : [];
    return (near.length ? near : hits).sort((a, b) => compareRels(a.rel, b.rel))[0];
  };
  const hit =
    at(want) ??
    (folder && !relative ? at(`${folder}/${want}`) : undefined) ??
    ending(want) ??
    (ext ? ending(want + ext) : undefined);
  return hit?.c ?? null;
}
