// Vault-wide link rewriting for note rename/move. Pure logic (tested in
// rename.test.ts); the App orchestrates: snapshot resolution, perform the
// filesystem rename, then read-modify-write each affected source FROM DISK.
import {
  encodeMdPath,
  internalFileHref,
  internalLinkTarget,
  mdLinkRegexGlobal,
  proseMask,
  targetPathPart,
  wikilinkRegex,
  yamlEscape,
  yamlLinkAt,
  type YamlLine,
  yamlValueLines,
  yamlUnescape,
} from "./markdown";

const INLINE_CODE_RE = /`[^`\n]*`/g;

// Splits one markdown-link match into (prefix)(url-token)(title+close). Same
// one-level-bracket text class as mdLinkRegexGlobal so the scanner and this
// parser agree on every match. The three groups span the match exactly, which
// the masked-offset splicing below relies on.
const MD_PARTS =
  /^(!?\[(?:\\.|[^\\\][\n]|\[[^\][\n]*\])*\]\(\s*)(<[^>]+>|(?:[^()\s]|\([^()\s]*\))+)((?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\))$/;

/** Maps a link target to its new path part, or null to leave it. `literal`
 * means `raw` is a whole file path whose `#` is part of the name (a markdown
 * link to `a%23b.png`), not a heading. */
export type LinkMapper = (raw: string, literal?: boolean) => string | null;

/** A Markdown link with no file extension, which names a note. */
function noteHref(href: string): { path: string; fragment: string } | null {
  const hashAt = href.indexOf("#");
  if (hashAt === 0) return null;
  const rawPath = hashAt < 0 ? href : href.slice(0, hashAt);
  const path = internalLinkTarget(rawPath);
  if (!path) return null;
  return { path, fragment: hashAt < 0 ? "" : href.slice(hashAt) };
}

/** Rewrite internal markdown-style links on a single (code-masked) line. */
function rewriteMdLine(
  original: string,
  masked: string,
  mapTarget: LinkMapper,
  yaml: YamlLine = false,
): string | null {
  const re = mdLinkRegexGlobal();
  let m: RegExpExecArray | null;
  let out = "";
  let last = 0;
  let changed = false;
  while ((m = re.exec(masked))) {
    const parts = MD_PARTS.exec(m[0]);
    if (!parts) continue;
    const ctx = yaml ? yamlLinkAt(original, m.index, m[0].length, yaml) : null;
    if (ctx && !ctx.ok) continue;
    let urlToken = yamlUnescape(parts[2], ctx?.quote ?? null);
    const angled = urlToken.startsWith("<") && urlToken.endsWith(">");
    const href = angled ? urlToken.slice(1, -1) : urlToken;
    const internal = internalFileHref(href) ?? noteHref(href);
    if (!internal) continue;
    const hasExt = /\.[a-z0-9]{1,10}$/i.test(internal.path);
    // A file name with # can only be a markdown link's (as %23); no note can
    // be linked by such a name.
    const literal = internal.path.includes("#");
    if (literal && /\.md$/i.test(internal.path)) continue;
    const newPathPart = literal ? mapTarget(internal.path, true) : mapTarget(internal.path + internal.fragment);
    if (newPathPart === null) continue;
    // Note targets come back without `.md`; attachment targets keep their extension.
    // A note link written without one gets one when it's rewritten.
    const newPath = !hasExt || /\.md$/i.test(internal.path) ? `${newPathPart}.md` : newPathPart;
    // An angled link stays angled, with the raw path, as Obsidian keeps it,
    // when that path reads back as itself (no `#` in the name, no `%XX`).
    const raw = newPath + internal.fragment;
    const back = angled && !/[<>\n]/.test(raw) ? internalFileHref(raw) : null;
    urlToken =
      back?.path === newPath
        ? `<${raw}>`
        : encodeMdPath(newPath) + internal.fragment;
    urlToken = yamlEscape(urlToken, ctx?.quote ?? null);
    // `parts` matched the code-MASKED copy: splice the prefix (link text) and
    // tail (title + close) from `original` BY OFFSET — the mask is
    // length-preserving — so inline code inside them survives on disk.
    out +=
      original.slice(last, m.index) +
      original.slice(m.index, m.index + parts[1].length) +
      urlToken +
      original.slice(m.index + parts[1].length + parts[2].length, m.index + m[0].length);
    last = m.index + m[0].length;
    changed = true;
  }
  if (!changed) return null;
  return out + original.slice(last);
}

/**
 * Rewrite every wikilink/embed in `content` whose target `mapTarget` maps to a
 * new path part. The `#heading`/`^block` suffix and `|alias` are preserved.
 * Skipped, exactly matching how links are EXTRACTED so a rewrite can never
 * touch text the backlinks pane didn't show: fenced code blocks, YAML comments
 * and inline code spans (matches are found against a code-masked copy of the
 * line and spliced back into the original). Frontmatter property values are
 * rewritten with their YAML quoting kept valid. Returns null when unchanged.
 */
export function rewriteLinks(content: string, mapTarget: LinkMapper): string | null {
  const lines = content.split("\n");
  const prose = proseMask(lines);
  const yamlLines = yamlValueLines(lines);
  let changed = false;
  const re = wikilinkRegex();
  for (let i = 0; i < lines.length; i++) {
    // Property values hold links too (Obsidian rewrites them on rename).
    const yaml = yamlLines[i];
    if ((!prose[i] && !yaml) || !lines[i].includes("[")) continue;
    const original = lines[i];
    // Mask inline code with same-length blanks; offsets stay identical, so
    // matches found in the masked copy splice cleanly into the original.
    const masked = yaml ? original : original.replace(INLINE_CODE_RE, (m) => " ".repeat(m.length));
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let out = "";
    let last = 0;
    while ((m = re.exec(masked))) {
      const ctx = yaml ? yamlLinkAt(original, m.index, m[0].length, yaml) : null;
      if (ctx && !ctx.ok) continue;
      const quote = ctx?.quote ?? null;
      const alias = m[2];
      // `[[Note\|alias]]` in a table: the backslash escapes the pipe, it isn't
      // part of the name. It stays in the suffix sliced from the original below.
      let raw = m[1].trim();
      if (alias !== undefined && raw.endsWith("\\")) raw = raw.slice(0, -1).trimEnd();
      const pathPart = targetPathPart(raw);
      if (!pathPart) continue; // [[#heading]] self-ref
      const mapped = mapTarget(yamlUnescape(raw, quote));
      if (mapped === null) continue;
      const newPathPart = yamlEscape(mapped, quote);
      // m matched the code-MASKED copy; the suffix (#heading / ^block) and
      // alias are re-emitted, so slice them from `original` BY OFFSET (the
      // mask is length-preserving) — else inline code in them would be
      // written back to disk as blanks. The target itself is safe: a
      // code-masked target fails resolution and is skipped above.
      const targetEnd = m.index + 2 + m[1].length;
      const suffixStart =
        m.index +
        2 +
        (m[1].length - m[1].trimStart().length) +
        raw.indexOf(pathPart) +
        pathPart.length;
      const suffix = original.slice(suffixStart, targetEnd).trimEnd();
      const aliasText =
        alias !== undefined
          ? original.slice(targetEnd + 1, m.index + m[0].length - 2)
          : undefined;
      out +=
        original.slice(last, m.index) +
        `[[${newPathPart}${suffix}${aliasText !== undefined ? `|${aliasText}` : ""}]]`;
      last = m.index + m[0].length;
      changed = true;
    }
    if (last > 0) lines[i] = out + original.slice(last);
    // Second pass: markdown-style internal links on the (possibly updated) line.
    const current = lines[i];
    const maskedNow = yaml ? current : current.replace(INLINE_CODE_RE, (mm) => " ".repeat(mm.length));
    const mdRewritten = rewriteMdLine(current, maskedNow, mapTarget, yaml);
    if (mdRewritten !== null) {
      lines[i] = mdRewritten;
      changed = true;
    }
  }
  // A link written back as it was isn't a change: the note stays untouched.
  const out = lines.join("\n");
  return changed && out !== content ? out : null;
}

/**
 * Vault link target for a renamed/moved note under Obsidian\x27s "shortest"
 * rule: bare name when unique, vault-relative folder path when shadowed.
 */
export function linkTargetFor(newRel: string, basenameTaken: boolean): string {
  const clean = newRel.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\.md$/i, "");
  if (basenameTaken) return clean;
  const slash = clean.lastIndexOf("/");
  return slash < 0 ? clean : clean.slice(slash + 1);
}

export type LinkFormat = "shortest" | "relative" | "absolute";

function splitRelParts(rel: string): string[] {
  return rel.replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter(Boolean);
}

/**
 * Compute a relative link target from `fromRel` (note path with `.md`) to
 * `toRelNoExt` (extension-stripped note path or attachment path). Matches
 * Obsidian\x27s rule: uses bare subpath (`B`, `sub/Leaf`) in the same folder or
 * deeper unless `reaches` reports that a root note shadows it, in which case
 * `./` is prepended.
 */
export function relativeLinkTarget(
  fromRel: string,
  toRelNoExt: string,
  reaches?: (text: string) => boolean,
): string {
  const fromParts = splitRelParts(fromRel);
  const fromDir = fromParts.slice(0, -1);
  const toParts = splitRelParts(toRelNoExt);

  let common = 0;
  while (common < fromDir.length && common < toParts.length - 1 && fromDir[common] === toParts[common]) {
    common++;
  }
  const up = fromDir.length - common;
  const down = toParts.slice(common);
  const rel = [...Array<string>(up).fill(".."), ...down].join("/");
  if (up === 0 && reaches && !reaches(rel)) {
    return `./${rel}`;
  }
  return rel;
}

/** Format a target path according to Obsidian\x27s `newLinkFormat` setting. */
export function linkTargetForFormat(
  format: LinkFormat,
  newRelNoExt: string,
  basenameTaken: boolean,
  fromRel?: string | null,
  reaches?: (text: string) => boolean,
): string {
  const norm = newRelNoExt.replace(/\\/g, "/").replace(/^\/+/, "");
  if (format === "absolute") return norm;
  if (format === "relative" && fromRel !== undefined && fromRel !== null) {
    return relativeLinkTarget(fromRel, norm, reaches);
  }
  return linkTargetFor(norm, basenameTaken);
}

/** Context for a single-pass folder or attachment move link rewrite. */
export interface FolderMoveCtx {
  resolvePre: (raw: string, fromPath: string) => string | null;
  resolvePost: (raw: string, fromPath: string) => string | null;
  movedNewPathByOld: Map<string, string>;
  noteAt: (path: string) => { rel: string; name: string } | undefined;
  nameTaken: (name: string, exceptPath: string) => boolean;
  format: LinkFormat;
  resolveAttPre?: (raw: string, fromPath: string, literal?: boolean) => string | null;
  resolveAttPost?: (raw: string, fromPath: string, literal?: boolean) => string | null;
  movedAttNewPathByOld?: Map<string, string>;
  attAt?: (path: string) => { rel: string; name: string } | undefined;
  attNameTaken?: (name: string, exceptPath: string) => boolean;
}

/**
 * Per-file link mapper for folder moves (specs/own-links-on-move.md, ol-02..11):
 * leaves links alone whenever they still resolve to the same destination after
 * the move, and rewrites only links whose target moved or resolution broke.
 */
export function folderMoveMapper(
  ctx: FolderMoveCtx,
  oldFromPath: string,
  newFromPath: string,
  newFromRel: string,
): LinkMapper {
  return (raw, literal = false) => {
    if (!literal) {
      const preNote = ctx.resolvePre(raw, oldFromPath);
      if (preNote !== null) {
        const expected = ctx.movedNewPathByOld.get(preNote) ?? preNote;
        const postNote = ctx.resolvePost(raw, newFromPath);
        if (postNote === expected) return null;
        const dest = ctx.noteAt(expected);
        if (!dest) return null;
        const destRelNoExt = dest.rel.replace(/\.md$/i, "");
        const taken = ctx.nameTaken(dest.name, expected);
        return linkTargetForFormat(
          ctx.format,
          destRelNoExt,
          taken,
          newFromRel,
          (t) => ctx.resolvePost(t, newFromPath) === expected,
        );
      }
    }

    if (ctx.resolveAttPre && ctx.resolveAttPost && ctx.attAt) {
      const preAtt = ctx.resolveAttPre(raw, oldFromPath, literal);
      if (preAtt !== null) {
        const expectedAtt = ctx.movedAttNewPathByOld?.get(preAtt) ?? preAtt;
        const postAtt = ctx.resolveAttPost(raw, newFromPath, literal);
        if (postAtt === expectedAtt) return null;
        const att = ctx.attAt(expectedAtt);
        if (!att) return null;
        const taken = ctx.attNameTaken?.(att.name, expectedAtt) ?? true;
        return linkTargetForFormat(
          ctx.format,
          att.rel,
          taken,
          newFromRel,
          (t) => ctx.resolveAttPost!(t, newFromPath, literal) === expectedAtt,
        );
      }
    }
    return null;
  };
}
