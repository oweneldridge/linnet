// Obsidian through its documented CLI. Only the non-developer commands: never
// eval, dev:* or devtools. Output shapes aren't documented, so anything this
// can't read for certain skips the case instead of guessing.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix } from "node:path";
import { assertSafeVault, knownObsidianVaults, outlineDepths, Skip } from "../lib.mjs";

export const name = "cli";
export const steps = new Set(["rename", "create", "delete", "command", "observe", "wait"]);
export const probes = new Set(["words", "backlinks", "outline", "tags", "search", "unresolved"]);

const BIN = process.env.PARITY_OBSIDIAN_CLI ?? "obsidian";
// One vault registered once by hand ("Open folder as vault"); each case's
// files are swapped into it.
export const FIXTURE = process.env.PARITY_OBSIDIAN_VAULT ?? join(homedir(), "parity-vaults", "obsidian-fixture");
const NEVER = /^(eval|devtools|dev:)/;

function cli(vault, command, args = {}, flags = []) {
  if (NEVER.test(command)) throw new Error(`not allowed: ${command}`);
  const argv = [`vault=${vault}`, command, ...Object.entries(args).map(([k, v]) => `${k}=${v}`), ...flags];
  try {
    return execFileSync(BIN, argv, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    throw new Skip(`obsidian ${command} failed: ${(e.stderr || e.message || "").toString().trim().slice(0, 300)}`);
  }
}

export async function version() {
  try {
    return execFileSync(BIN, ["version"], { encoding: "utf8", timeout: 30_000 }).trim();
  } catch (e) {
    throw new Error(`the Obsidian CLI didn't answer (${e.message}). It needs the 1.12.7+ installer and "Command line interface" turned on in Settings > General.`);
  }
}

function registeredName() {
  const real = assertSafeVault(FIXTURE);
  if (!knownObsidianVaults().some((p) => p === real || p === FIXTURE)) {
    throw new Error(`${FIXTURE} isn't a vault Obsidian knows. Open it once with "Open folder as vault", then rerun. The harness won't edit Obsidian's config to register it.`);
  }
  return basename(FIXTURE);
}

function swapIn(from) {
  for (const e of readdirSync(FIXTURE)) if (e !== ".obsidian") rmSync(join(FIXTURE, e), { recursive: true, force: true });
  for (const e of readdirSync(from)) if (e !== ".obsidian") cpSync(join(from, e), join(FIXTURE, e), { recursive: true });
}

const json = (out, what) => {
  try {
    return JSON.parse(out);
  } catch {
    throw new Skip(`couldn't read ${what} as JSON`);
  }
};

const strOf = (o, keys) => keys.map((k) => o?.[k]).find((v) => typeof v === "string");
const numOf = (o, keys) => keys.map((k) => o?.[k]).find((v) => Number.isInteger(v));
const byFirst = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

function rows(v, what) {
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") {
    const arrays = Object.values(v).filter(Array.isArray);
    if (arrays.length === 1) return arrays[0];
  }
  throw new Skip(`${what}: unexpected shape`);
}

export const parse = {
  words(out) {
    // "Words: 12" on its own line, or "12 words" with the number on the same line.
    const read = (label) => {
      const hits = [
        ...out.matchAll(new RegExp(`^[ \\t]*${label}s?[ \\t]*[:=][ \\t]*(\\d[\\d,]*)[ \\t]*$`, "gim")),
        ...out.matchAll(new RegExp(`(?<![\\d,])(\\d[\\d,]*)[ \\t]*${label}s?\\b`, "gi")),
      ];
      if (hits.length !== 1) throw new Skip("wordcount: unexpected shape");
      return Number(hits[0][1].replace(/,/g, ""));
    };
    return { words: read("word"), characters: read("character") };
  },
  backlinks(out) {
    return rows(json(out, "backlinks"), "backlinks")
      .map((r) => {
        const p = typeof r === "string" ? r : strOf(r, ["path", "file", "source"]);
        const n = typeof r === "string" ? 1 : numOf(r, ["count", "links", "total"]);
        if (!p || n === undefined) throw new Skip("backlinks: unexpected row");
        return [p, n];
      })
      .sort(byFirst);
  },
  outline(out) {
    const flat = [];
    const visit = (list) => {
      for (const h of rows(list, "outline")) {
        const level = numOf(h, ["level", "depth"]);
        const text = strOf(h, ["heading", "text", "title"]);
        if (level === undefined || text === undefined) throw new Skip("outline: unexpected row");
        flat.push([level, text]);
        if (Array.isArray(h.children)) visit(h.children);
      }
    };
    visit(json(out, "outline"));
    return outlineDepths(flat);
  },
  tags(out) {
    const v = json(out, "tags");
    const list = !Array.isArray(v) && v && typeof v === "object" && Object.values(v).every(Number.isInteger) ? Object.entries(v) : rows(v, "tags");
    return list
      .map((r) => {
        if (Array.isArray(r) && typeof r[0] === "string" && Number.isInteger(r[1])) return [r[0].startsWith("#") ? r[0] : `#${r[0]}`, r[1]];
        const t = strOf(r, ["tag", "name"]);
        const n = numOf(r, ["count", "total"]);
        if (!t || n === undefined) throw new Skip("tags: unexpected row");
        return [t.startsWith("#") ? t : `#${t}`, n];
      })
      .sort(byFirst);
  },
  search(out) {
    const files = new Set();
    for (const r of rows(json(out, "search"), "search")) {
      const p = typeof r === "string" ? r : strOf(r, ["path", "file"]);
      if (!p) throw new Skip("search: unexpected row");
      files.add(p);
    }
    return files.size;
  },
  unresolved(out) {
    const pairs = [];
    for (const r of rows(json(out, "unresolved"), "unresolved")) {
      const link = strOf(r, ["link", "target", "name"]);
      const sources = Array.isArray(r?.sources) ? r.sources : Array.isArray(r?.files) ? r.files : null;
      if (!link || !sources) throw new Skip("unresolved: unexpected row");
      for (const s of sources) {
        const p = typeof s === "string" ? s : strOf(s, ["path", "file"]);
        if (!p) throw new Skip("unresolved: unexpected source");
        pairs.push([p, link]);
      }
    }
    return pairs.sort((a, b) => (a.join("\t") < b.join("\t") ? -1 : 1));
  },
};

function probe(call, vault, s) {
  switch (s.what) {
    case "words":
      return parse.words(call(vault, "wordcount", { path: s.path }));
    case "backlinks":
      return parse.backlinks(call(vault, "backlinks", { path: s.path, format: "json" }, ["counts"]));
    case "outline":
      return parse.outline(call(vault, "outline", { path: s.path, format: "json" }));
    case "tags":
      return parse.tags(call(vault, "tags", { ...(s.path ? { path: s.path } : {}), format: "json" }, ["counts"]));
    case "search":
      return parse.search(call(vault, "search", { query: s.query, format: "json" }));
    case "unresolved":
      return parse.unresolved(call(vault, "unresolved", { format: "json" }, ["verbose"]));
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
  if (c.case.settings && Object.keys(c.case.settings).length) {
    throw new Skip("cases with settings need their own registered vault; the CLI driver doesn't support them yet");
  }
  const vault = registeredName();
  swapIn(vaultDir);
  await sleep(1500);
  const observations = {};
  const raw = [];
  const logged = (fn) => (...a) => {
    const out = fn(...a);
    raw.push({ args: a.slice(1, 3), out });
    return out;
  };
  const call = logged(cli);
  for (const s of c.steps) {
    switch (s.do) {
      case "rename": {
        ensureInside(s.path);
        ensureInside(s.to);
        if (posix.dirname(s.path) === posix.dirname(s.to)) call(vault, "rename", { path: s.path, name: posix.basename(s.to) });
        else call(vault, "move", { path: s.path, to: s.to });
        break;
      }
      case "create":
        ensureInside(s.path);
        // The CLI reads \n and \t in content=; a backslash of its own can't be passed through for certain.
        if (s.content.includes("\\")) throw new Skip("create content with a backslash can't go through the CLI as written");
        call(vault, "create", { path: s.path, content: s.content.replace(/\n/g, "\\n").replace(/\t/g, "\\t") });
        break;
      case "delete":
        ensureInside(s.path);
        call(vault, "delete", { path: s.path });
        break;
      case "command":
        if (!s.id) throw new Skip(`command "${s.name}" has no id; the CLI runs commands by id`);
        if (s.path) call(vault, "open", { path: s.path });
        call(vault, "command", { id: s.id });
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
  await sleep(2000);
  for (const e of readdirSync(vaultDir)) if (e !== ".obsidian") rmSync(join(vaultDir, e), { recursive: true, force: true });
  for (const e of readdirSync(FIXTURE)) if (e !== ".obsidian") cpSync(join(FIXTURE, e), join(vaultDir, e), { recursive: true });
  if (rawDir) {
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, `${c.id}.json`), JSON.stringify(raw, null, 2));
  }
  return { observations };
}

export const _test = { swapIn };
