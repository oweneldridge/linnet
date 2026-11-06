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
 * vault root, one at that path from the source note's folder, then the shallowest
 * file whose path ends with it, then the first by path. A path starting with ./,
 * ../ or / only means that one place. Letter case doesn't matter. `defaultExt` is
 * tried after the path as written.
 */
export function linkpathDest<T>(
  linkpath: string,
  sourceRel: string | null,
  cands: readonly T[],
  relOf: (c: T) => string,
  defaultExt = "",
): T | null {
  const path = fold(linkpath.replace(/\\/g, "/"));
  if (!path || path.endsWith("/")) return null;
  const files = cands.map((c) => ({ c, rel: fold(relOf(c)) }));
  const ext = fold(defaultExt);
  const at = (full: string) =>
    files.find((f) => f.rel === full) ?? (ext ? files.find((f) => f.rel === full + ext) : undefined);

  if (path.startsWith("./") || path.startsWith("../")) return at(fromSourceFolder(path, sourceRel))?.c ?? null;
  if (path.startsWith("/")) return at(path.slice(1))?.c ?? null;

  const folder = sourceRel ? fold(sourceRel).split("/").slice(0, -1).join("/") : "";
  const ending = (tail: string) => {
    const hits = files.filter((f) => f.rel.endsWith(`/${tail}`));
    return hits.sort((a, b) => compareRels(a.rel, b.rel))[0];
  };
  const hit =
    at(path) ?? (folder ? at(`${folder}/${path}`) : undefined) ?? ending(path) ?? (ext ? ending(path + ext) : undefined);
  return hit?.c ?? null;
}
