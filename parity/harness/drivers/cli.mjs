// Obsidian through its documented CLI. Only the non-developer commands: never
// eval, dev:* or devtools. Anything this can't read for certain skips the case
// instead of guessing.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix } from "node:path";
import { assertSafeVault, knownObsidianVaults, outlineDepths, Skip } from "../lib.mjs";

export const name = "cli";
export const steps = new Set(["rename", "create", "delete", "command", "observe", "wait"]);
export const probes = new Set(["words", "backlinks", "outline", "tags", "search", "unresolved"]);

const bin = () => process.env.PARITY_OBSIDIAN_CLI ?? "obsidian";
// One vault registered once by hand ("Open folder as vault"); each case's
// files are swapped into it.
export const FIXTURE = process.env.PARITY_OBSIDIAN_VAULT ?? join(homedir(), "parity-vaults", "obsidian-fixture");
const NEVER = /^(eval|devtools|dev:)/;
// The CLI exits 0 when a command fails and says so on stdout.
const FAILED = /^(Error: |Vault not found\.)/;
const NONE = /^No [a-z ]+ found\.$/;
let stuck = null;

function cli(vault, command, args = {}, flags = []) {
  if (NEVER.test(command)) throw new Error(`not allowed: ${command}`);
  if (stuck) throw new Error(stuck);
  const argv = [`vault=${vault}`, command, ...Object.entries(args).map(([k, v]) => `${k}=${v}`), ...flags];
  let out;
  try {
    out = execFileSync(bin(), argv, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    if (e.code === "ETIMEDOUT" || e.signal) {
      stuck = `obsidian ${command} didn't answer in 30s. Obsidian may be showing a dialog in the ${basename(FIXTURE)} window; close it before rerunning. A request it already took can still finish once the dialog goes.`;
      throw new Error(stuck);
    }
    throw new Skip(`obsidian ${command} failed: ${(e.stderr || e.message || "").toString().trim().slice(0, 300)}`);
  }
  if (FAILED.test(out)) throw new Skip(`obsidian ${command}: ${out.trim().slice(0, 300)}`);
  return out;
}

export async function version() {
  try {
    return execFileSync(bin(), ["version"], { encoding: "utf8", timeout: 30_000 }).trim();
  } catch (e) {
    throw new Error(`the Obsidian CLI didn't answer (${e.message}). It needs the 1.12.7+ installer and "Command line interface" turned on in Settings > General.`);
  }
}

const realOr = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

function registeredName() {
  const real = assertSafeVault(FIXTURE);
  if (!knownObsidianVaults().some((p) => p === real || p === FIXTURE)) {
    throw new Error(`${FIXTURE} isn't a vault Obsidian knows. Open it once with "Open folder as vault", then rerun. The harness won't edit Obsidian's config to register it.`);
  }
  const vault = basename(FIXTURE);
  let at;
  try {
    at = cli(vault, "vault", { info: "path" }).trim();
  } catch (e) {
    throw new Error(`couldn't ask Obsidian where vault=${vault} is: ${e.message}`);
  }
  if (realOr(at) !== real) throw new Error(`vault=${vault} reaches ${at}, not ${FIXTURE}. Give the fixture a name no other vault has.`);
  if (!updatesLinks()) throw new Error(`turn on Settings > Files and links > "Automatically update internal links" in ${vault}; without it a rename waits on a dialog.`);
  return vault;
}

function updatesLinks() {
  try {
    return JSON.parse(readFileSync(join(FIXTURE, ".obsidian", "app.json"), "utf8")).alwaysUpdateLinks === true;
  } catch {
    return false;
  }
}

// Every write says where it ended up; anything else (create on a taken path
// makes "Name 1.md") means the step didn't do what the case asked.
function expect(out, want) {
  if (out.trim() !== want) throw new Skip(`expected "${want}", Obsidian said "${out.trim().slice(0, 200)}"`);
}

function swapIn(from) {
  for (const e of readdirSync(FIXTURE)) if (e !== ".obsidian") rmSync(join(FIXTURE, e), { recursive: true, force: true });
  for (const e of readdirSync(from)) if (e !== ".obsidian") cpSync(join(from, e), join(FIXTURE, e), { recursive: true });
}

const byFirst = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const count = (v) => (Number.isInteger(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);

function list(out, what) {
  const t = out.trim();
  if (NONE.test(t)) return [];
  let v;
  try {
    v = JSON.parse(t);
  } catch {
    throw new Skip(`couldn't read ${what} as JSON`);
  }
  if (!Array.isArray(v)) throw new Skip(`${what}: unexpected shape`);
  return v;
}

// Sources come joined with ", " and a file name can hold ", " too, so split
// against the vault's real paths and skip when more than one reading fits.
function splitSources(s, files) {
  const found = [];
  const walk = (i, acc) => {
    if (found.length > 1) return;
    if (i === s.length) return void found.push(acc);
    for (const f of files) {
      const end = i + f.length;
      if (!s.startsWith(f, i)) continue;
      if (end === s.length) walk(end, [...acc, f]);
      else if (s.startsWith(", ", end)) walk(end + 2, [...acc, f]);
    }
  };
  walk(0, []);
  if (found.length !== 1) throw new Skip(`unresolved: can't tell the sources apart in "${s}"`);
  return found[0];
}

export const parse = {
  count(out) {
    const t = out.trim();
    if (!/^\d+$/.test(t)) throw new Skip("wordcount: unexpected shape");
    return Number(t);
  },
  backlinks(out) {
    return list(out, "backlinks")
      .map((r) => {
        const n = count(r?.count);
        if (typeof r?.file !== "string" || n === undefined) throw new Skip("backlinks: unexpected row");
        return [r.file, n];
      })
      .sort(byFirst);
  },
  outline(out) {
    return outlineDepths(
      list(out, "outline").map((h) => {
        if (!Number.isInteger(h?.level) || typeof h?.heading !== "string") throw new Skip("outline: unexpected row");
        return [h.level, h.heading];
      }),
    );
  },
  tags(out) {
    return list(out, "tags")
      .map((r) => {
        const n = count(r?.count);
        if (typeof r?.tag !== "string" || !r.tag.startsWith("#") || n === undefined) throw new Skip("tags: unexpected row");
        return [r.tag, n];
      })
      .sort(byFirst);
  },
  search(out) {
    const rows = list(out, "search");
    if (!rows.every((p) => typeof p === "string")) throw new Skip("search: unexpected row");
    return new Set(rows).size;
  },
  files(out) {
    const t = out.trim();
    return new Set(NONE.test(t) ? [] : t.split("\n").map((l) => l.trim()).filter(Boolean));
  },
  unresolved(out, files) {
    const pairs = new Map();
    for (const r of list(out, "unresolved")) {
      if (typeof r?.link !== "string" || typeof r?.sources !== "string") throw new Skip("unresolved: unexpected row");
      for (const s of splitSources(r.sources, files)) pairs.set(`${s}\t${r.link}`, [s, r.link]);
    }
    return [...pairs.keys()].sort().map((k) => pairs.get(k));
  },
};

function probe(call, vault, s) {
  switch (s.what) {
    case "words":
      return {
        words: parse.count(call(vault, "wordcount", { path: s.path }, ["words"])),
        characters: parse.count(call(vault, "wordcount", { path: s.path }, ["characters"])),
      };
    case "backlinks":
      return parse.backlinks(call(vault, "backlinks", { path: s.path, format: "json" }, ["counts"]));
    case "outline":
      return parse.outline(call(vault, "outline", { path: s.path, format: "json" }));
    case "tags":
      return parse.tags(call(vault, "tags", { ...(s.path ? { path: s.path } : {}), format: "json" }, ["counts"]));
    case "search":
      return parse.search(call(vault, "search", { query: s.query, format: "json" }));
    case "unresolved":
      return parse.unresolved(call(vault, "unresolved", { format: "json" }, ["verbose"]), parse.files(call(vault, "files")));
  }
  throw new Skip(`no CLI probe for ${s.what}`);
}

const ensureInside = (rel) => assertSafeVault(join(FIXTURE, rel), { root: FIXTURE });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs one case against the registered fixture vault, then copies the result
 * to `vaultDir`. Raw command output goes to `rawDir` so the shapes can be
 * checked by eye on the first run.
 */
export async function run(c, vaultDir, { rawDir } = {}) {
  if (stuck) throw new Error(stuck);
  if (c.case.settings && Object.keys(c.case.settings).length) {
    throw new Skip("cases with settings need their own registered vault; the CLI driver doesn't support them yet");
  }
  const vault = registeredName();
  swapIn(vaultDir);
  await sleep(1500);
  const observations = {};
  const raw = [];
  const call = (...a) => {
    const out = cli(...a);
    raw.push({ args: a.slice(1), out });
    return out;
  };
  try {
    for (const s of c.steps) {
      switch (s.do) {
        case "rename": {
          ensureInside(s.path);
          ensureInside(s.to);
          if (posix.dirname(s.path) === posix.dirname(s.to)) expect(call(vault, "rename", { path: s.path, name: posix.basename(s.to) }), `Renamed: ${s.path} -> ${s.to}`);
          else expect(call(vault, "move", { path: s.path, to: s.to }), `Moved: ${s.path} -> ${s.to}`);
          break;
        }
        case "create":
          ensureInside(s.path);
          // The CLI reads \n and \t in content=; a backslash of its own can't be passed through for certain.
          if (s.content.includes("\\")) throw new Skip("create content with a backslash can't go through the CLI as written");
          expect(call(vault, "create", { path: s.path, content: s.content.replace(/\n/g, "\\n").replace(/\t/g, "\\t") }), `Created: ${s.path}`);
          break;
        case "delete":
          ensureInside(s.path);
          call(vault, "delete", { path: s.path });
          break;
        case "command":
          if (!s.id) throw new Skip(`command "${s.name}" has no id; the CLI runs commands by id`);
          if (s.path) expect(call(vault, "open", { path: s.path }), `Opened: ${s.path}`);
          expect(call(vault, "command", { id: s.id }), `Executed: ${s.id}`);
          break;
        case "observe":
          observations[s.name] = probe(call, vault, s);
          break;
        case "wait":
          await sleep(s.ms ?? 2000);
          break;
        default:
          throw new Skip(`the CLI can't do "${s.do}" steps`);
      }
    }
  } finally {
    if (rawDir) {
      mkdirSync(rawDir, { recursive: true });
      writeFileSync(join(rawDir, `${c.id}.json`), JSON.stringify(raw, null, 2));
    }
  }
  await sleep(2000);
  for (const e of readdirSync(vaultDir)) if (e !== ".obsidian") rmSync(join(vaultDir, e), { recursive: true, force: true });
  for (const e of readdirSync(FIXTURE)) if (e !== ".obsidian") cpSync(join(FIXTURE, e), join(vaultDir, e), { recursive: true });
  return { observations };
}

export const _test = { cli, expect, swapIn, splitSources };
