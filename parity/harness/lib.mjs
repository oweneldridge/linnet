// The parity harness's shared pieces: loading and checking cases, preparing a
// vault, the safety check, and comparing a run against a golden. The format is
// described in parity/harness/README.md.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

export const STEPS = {
  rename: ["path", "to"],
  create: ["path", "content"],
  delete: ["path"],
  type: ["path", "at", "text"],
  key: ["path", "at", "keys"],
  command: ["name"],
  observe: ["name", "what"],
  wait: [],
  answer: ["button"],
  select: ["path"],
  "select-files": ["paths"],
  paste: ["path", "at", "text"],
};
const OPTIONAL = { observe: ["path", "query"], wait: ["ms"], command: ["path", "id"], select: ["from", "to", "ranges"], paste: ["html", "plain"] };
// Steps that leave a caret or a selection behind for an "at": "caret" after them.
const CARET = new Set(["select", "type", "key", "paste"]);

export const PROBES = {
  words: { path: true },
  backlinks: { path: true },
  outline: { path: true },
  tags: { path: "optional" },
  search: { path: false, query: true },
  unresolved: { path: false },
  "reading-text": { path: true },
  "status-bar": { path: "optional" },
};

export const DEFAULT_IGNORE = [".obsidian/**", ".trash/**", ".linnet/**", ".basalt/**", "**/.DS_Store"];
const NORMALISE = new Set(["final-newline", "json-key-order"]);

export class CaseError extends Error {}

/** A case a driver can't run or read for certain: reported as skipped, never as a match. */
export class Skip extends Error {}

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new CaseError(`${p}: ${e.message}`);
  }
};

function checkPath(where, p) {
  if (typeof p !== "string" || !p || p.startsWith("/") || p.includes("\\") || p.split("/").some((s) => s === ".." || s === "." || s === ""))
    throw new CaseError(`${where}: "${p}" isn't a vault-relative path`);
}

const isPos = (p) => !!p && Number.isInteger(p.line) && Number.isInteger(p.ch) && p.line >= 0 && p.ch >= 0;
const posAfter = (a, b) => a.line > b.line || (a.line === b.line && a.ch > b.ch);

function checkRange(at, r, allowOther = true) {
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new CaseError(`${at}: range must be { from, to }`);
  if (!allowOther) for (const k of Object.keys(r)) if (k !== "from" && k !== "to") throw new CaseError(`${at}: range doesn't take "${k}"`);
  for (const k of ["from", "to"]) if (!isPos(r[k])) throw new CaseError(`${at}: ${k} must be { line, ch } (0-based)`);
  if (!posAfter(r.to, r.from)) throw new CaseError(`${at}: to must come after from`);
}

function checkAt(where, at) {
  if (at === "end" || at === "caret") return;
  if (!isPos(at)) throw new CaseError(`${where}: at must be "end", "caret" or { line, ch } (0-based)`);
}

/** Throws a CaseError for anything the format doesn't allow. */
export function validateCase(id, c) {
  const where = (s) => `case ${id}: ${s}`;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new CaseError(where("the folder name must be lowercase words joined by hyphens"));
  const known = new Set(["title", "source", "obsidian", "settings", "tags"]);
  for (const k of Object.keys(c.case)) if (!known.has(k)) throw new CaseError(where(`case.json has an unknown key "${k}"`));
  if (typeof c.case.title !== "string" || !c.case.title) throw new CaseError(where("case.json needs a title"));
  if (typeof c.case.source !== "string" || !/^https:\/\//.test(c.case.source)) throw new CaseError(where("case.json needs a source: the public page it comes from"));
  if (c.case.settings !== undefined) {
    if (typeof c.case.settings !== "object" || Array.isArray(c.case.settings)) throw new CaseError(where("settings must map .obsidian file names to JSON"));
    for (const f of Object.keys(c.case.settings)) if (!/^[\w.-]+\.json$/.test(f)) throw new CaseError(where(`settings file "${f}" must be a .json file directly under .obsidian`));
  }
  if (!Array.isArray(c.steps) || !c.steps.length) throw new CaseError(where("steps.json must be a non-empty list"));
  const names = new Set();
  let caretIn = null;
  c.steps.forEach((s, i) => {
    const at = where(`step ${i + 1}`);
    const need = STEPS[s?.do];
    if (!need) throw new CaseError(`${at}: unknown step "${s?.do}"`);
    const allowed = new Set(["do", "note", ...need, ...(OPTIONAL[s.do] ?? [])]);
    for (const k of Object.keys(s)) if (!allowed.has(k)) throw new CaseError(`${at}: ${s.do} doesn't take "${k}"`);
    for (const k of need) if (s[k] === undefined) throw new CaseError(`${at}: ${s.do} needs "${k}"`);
    if ("path" in s) checkPath(at, s.path);
    if (s.do === "rename") checkPath(at, s.to);
    if (s.do === "type" || s.do === "key" || s.do === "paste") checkAt(at, s.at);
    if (s.at === "caret" && caretIn !== s.path) throw new CaseError(`${at}: "caret" needs a select, type, key or paste in ${s.path} right before it`);
    if (s.do !== "wait") caretIn = CARET.has(s.do) ? s.path : null;
    if (s.do === "select") {
      const hasPair = s.from !== undefined || s.to !== undefined;
      const hasRanges = s.ranges !== undefined;
      if (hasPair === hasRanges) throw new CaseError(`${at}: select needs from and to, or ranges (not both)`);
      if (hasPair) checkRange(at, s);
      else {
        if (!Array.isArray(s.ranges) || !s.ranges.length) throw new CaseError(`${at}: ranges must be a non-empty list`);
        s.ranges.forEach((r, idx) => {
          checkRange(at, r, false);
          if (idx > 0 && !posAfter(r.from, s.ranges[idx - 1].to)) throw new CaseError(`${at}: ranges must be in order and not overlap`);
        });
      }
    }
    if (s.do === "select-files") {
      if (!Array.isArray(s.paths) || !s.paths.length) throw new CaseError(`${at}: paths must be a non-empty list`);
      for (const p of s.paths) checkPath(at, p);
      if (new Set(s.paths).size !== s.paths.length) throw new CaseError(`${at}: duplicate path in select-files`);
    }
    if (s.do === "paste") {
      if (typeof s.text !== "string") throw new CaseError(`${at}: text must be text`);
      if (s.html !== undefined && typeof s.html !== "string") throw new CaseError(`${at}: html must be text`);
      if (s.plain !== undefined && s.plain !== true) throw new CaseError(`${at}: plain must be true, or left out`);
    }
    if (s.do === "observe") {
      const probe = PROBES[s.what];
      if (!probe) throw new CaseError(`${at}: unknown probe "${s.what}"`);
      if (probe.path === true && !s.path) throw new CaseError(`${at}: ${s.what} needs "path"`);
      if (probe.path === false && s.path) throw new CaseError(`${at}: ${s.what} doesn't take "path"`);
      if (probe.query && typeof s.query !== "string") throw new CaseError(`${at}: ${s.what} needs "query"`);
      if (!probe.query && s.query !== undefined) throw new CaseError(`${at}: ${s.what} doesn't take "query"`);
      if (names.has(s.name)) throw new CaseError(`${at}: observe name "${s.name}" is used twice`);
      names.add(s.name);
    }
    if (s.do === "answer" && (typeof s.button !== "string" || !s.button.trim())) throw new CaseError(`${at}: button must be the label of a button, as text`);
    if (s.do === "wait" && s.ms !== undefined && !(Number.isInteger(s.ms) && s.ms >= 0)) throw new CaseError(`${at}: ms must be a whole number`);
  });
  const cmp = c.compare;
  const ck = new Set(["files", "ignore", "observations", "normalise"]);
  for (const k of Object.keys(cmp)) if (!ck.has(k)) throw new CaseError(where(`compare.json has an unknown key "${k}"`));
  if (cmp.files !== "all" && !(Array.isArray(cmp.files) && cmp.files.every((g) => typeof g === "string"))) throw new CaseError(where('compare.files must be "all" or a list of globs'));
  if (!Array.isArray(cmp.ignore)) throw new CaseError(where("compare.ignore must be a list of globs"));
  const obs = cmp.observations;
  if (obs !== "all" && obs !== "none" && !(Array.isArray(obs) && obs.every((n) => names.has(n)))) throw new CaseError(where('compare.observations must be "all", "none" or names from observe steps'));
  for (const n of cmp.normalise) if (!NORMALISE.has(n)) throw new CaseError(where(`unknown normalise "${n}"`));
}

/** Every case under `dir`, checked, filtered by id or tag. */
export function loadCases(dir, { id, tag } = {}) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const root = join(dir, name);
    if (!statSync(root).isDirectory()) continue;
    if (id && name !== id) continue;
    const c = {
      id: name,
      root,
      case: readJson(join(root, "case.json")),
      steps: readJson(join(root, "steps.json")),
      compare: { files: "all", ignore: DEFAULT_IGNORE, observations: "all", normalise: [], ...(existsSync(join(root, "compare.json")) ? readJson(join(root, "compare.json")) : {}) },
    };
    if (!existsSync(join(root, "vault"))) throw new CaseError(`case ${name}: no vault/ folder`);
    validateCase(name, c);
    if (tag && !(c.case.tags ?? []).includes(tag)) continue;
    out.push(c);
  }
  if (id && !out.length) throw new CaseError(`no case named ${id}`);
  return out;
}

// Files, plus each empty folder as "path/" so a folder left behind counts.
export function walk(dir, base = dir, out = [], folders = false) {
  const names = readdirSync(dir).sort();
  if (folders && !names.length && dir !== base) out.push(`${relative(base, dir).split(sep).join("/")}/`);
  for (const name of names) {
    const p = join(dir, name);
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) walk(p, base, out, folders);
    else out.push(relative(base, p).split(sep).join("/"));
  }
  return out;
}

/** A hash of everything in the case folder, so a golden knows which case it was recorded from. */
export function hashCase(root) {
  const h = createHash("sha256");
  for (const rel of walk(root)) {
    h.update(rel);
    h.update("\0");
    h.update(readFileSync(join(root, rel)));
    h.update("\0");
  }
  return h.digest("hex");
}

/** `**` crosses folders, `*` and `?` don't. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += ".*";
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const matchesAny = (rel, globs) => globs.some((g) => globToRegExp(g).test(rel));

/** The files a comparison looks at, vault-relative and sorted. */
export function comparedFiles(dir, cmp) {
  const listed = cmp.files === "all" ? null : cmp.files;
  const ignored = (rel) => matchesAny(rel, cmp.ignore) || (rel.endsWith("/") && matchesAny(rel.slice(0, -1), cmp.ignore));
  return walk(dir, dir, [], true).filter((rel) => (listed ? matchesAny(rel, listed) : !ignored(rel)));
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

function normalised(rel, buf, normalise) {
  let b = buf;
  if (normalise.includes("json-key-order") && rel.endsWith(".json")) {
    try {
      b = Buffer.from(JSON.stringify(sortKeys(JSON.parse(b.toString("utf8"))), null, 2));
    } catch {
      /* not JSON after all: compare as written */
    }
  }
  if (normalise.includes("final-newline")) {
    let end = b.length;
    while (end > 0 && (b[end - 1] === 0x0a || b[end - 1] === 0x0d)) end--;
    b = b.subarray(0, end);
  }
  return b;
}

/** Compare two vault trees. Returns { same, diffs: [{ path, kind, want?, got? }] }. */
export function compareTrees(wantDir, gotDir, cmp) {
  const want = comparedFiles(wantDir, cmp);
  const got = comparedFiles(gotDir, cmp);
  const diffs = [];
  const gotSet = new Set(got);
  for (const rel of want) {
    if (!gotSet.has(rel)) {
      diffs.push({ path: rel, kind: "missing" });
      continue;
    }
    if (rel.endsWith("/")) continue;
    const a = normalised(rel, readFileSync(join(wantDir, rel)), cmp.normalise);
    const b = normalised(rel, readFileSync(join(gotDir, rel)), cmp.normalise);
    if (!a.equals(b)) diffs.push({ path: rel, kind: "content", want: a.toString("utf8"), got: b.toString("utf8") });
  }
  const wantSet = new Set(want);
  for (const rel of got) if (!wantSet.has(rel)) diffs.push({ path: rel, kind: "extra" });
  return { same: !diffs.length, diffs };
}

const canon = (v) => JSON.stringify(sortKeys(v));

/** Compare observations by value. A missing value on either side is a difference. */
export function compareObservations(want, got, which, unread = {}) {
  const names = which === "none" ? [] : which === "all" ? [...new Set([...Object.keys(want), ...Object.keys(got)])].sort() : which;
  const diffs = [];
  for (const n of names) {
    if (n in unread) continue;
    if (!(n in want) || !(n in got) || canon(want[n]) !== canon(got[n])) diffs.push({ name: n, want: want[n], got: got[n] });
  }
  return { same: !diffs.length, diffs };
}

/** Headings as `[level, text]` to the Outline pane's nesting: depth 0 is the shallowest level present. */
export function outlineDepths(headings) {
  const min = Math.min(...headings.map(([l]) => l));
  return headings.map(([l, t]) => [l - min, t]);
}

// iCloud, plus any folders listed in PARITY_PROTECT (colon-separated).
const FORBIDDEN = () => [join(homedir(), "Library/Mobile Documents"), ...(process.env.PARITY_PROTECT ?? "").split(":").filter(Boolean)];

/** Vault folders Obsidian already knows, from its vault list. Paths only. */
export function knownObsidianVaults(file = join(homedir(), "Library/Application Support/obsidian/obsidian.json")) {
  if (!existsSync(file)) return [];
  try {
    const vaults = JSON.parse(readFileSync(file, "utf8")).vaults ?? {};
    return Object.values(vaults).map((v) => v?.path).filter((p) => typeof p === "string");
  } catch {
    return [];
  }
}

const inside = (p, root) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** Throws unless `dir` is a folder of its own under `root` and nowhere near a real vault. */
export function assertSafeVault(dir, { root = join(homedir(), "parity-vaults"), known = knownObsidianVaults() } = {}) {
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const d = real(dir);
  const r = real(root);
  if (!inside(d, r) || d === r) throw new Error(`refusing ${dir}: parity vaults must be under ${root}`);
  for (const f of FORBIDDEN()) if (inside(d, real(f)) || inside(real(f), d)) throw new Error(`refusing ${dir}: it overlaps ${f}`);
  for (const k of known) {
    const kr = real(k);
    if (inside(kr, r)) continue;
    if (inside(d, kr) || inside(kr, d)) throw new Error(`refusing ${dir}: it overlaps a vault Obsidian already has open`);
  }
  return d;
}

/** Copy a case's starting vault to `to`, write its settings, drop .keep files. */
export function prepareVault(c, to) {
  rmSync(to, { recursive: true, force: true });
  cpSync(join(c.root, "vault"), to, { recursive: true });
  for (const [file, value] of Object.entries(c.case.settings ?? {})) {
    const p = join(to, ".obsidian", file);
    mkdirSync(dirname(p), { recursive: true });
    const before = existsSync(p) ? readJson(p) : {};
    writeFileSync(p, JSON.stringify({ ...before, ...value }, null, 2));
  }
  for (const rel of walk(to)) if (rel.split("/").pop() === ".keep") rmSync(join(to, rel));
}

/** Copy a vault without the paths a comparison ignores, for a golden. */
export function copyCompared(from, to, cmp) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const rel of comparedFiles(from, cmp)) {
    if (rel.endsWith("/")) {
      mkdirSync(join(to, rel), { recursive: true });
      continue;
    }
    mkdirSync(dirname(join(to, rel)), { recursive: true });
    cpSync(join(from, rel), join(to, rel));
  }
}

/** Load a golden, or say why it can't be used. */
export function loadGolden(goldens, c) {
  const root = join(goldens, c.id);
  if (!existsSync(join(root, "meta.json"))) return { status: "skipped", reason: "no golden recorded" };
  const meta = readJson(join(root, "meta.json"));
  if (meta.caseHash !== hashCase(c.root)) return { status: "stale", reason: `case changed since it was recorded (Obsidian ${meta.obsidian ?? "?"}, ${meta.recorded ?? "?"})` };
  if (meta.skipped) return { status: "skipped", reason: `Obsidian's side was skipped when recorded: ${meta.skipped}` };
  return { status: "ok", meta, vault: join(root, "vault"), observations: existsSync(join(root, "observations.json")) ? readJson(join(root, "observations.json")) : {} };
}
