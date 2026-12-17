// Obsidian through its documented CLI. Only the non-developer commands: never
// eval, dev:* or devtools. Anything this can't read for certain skips the case
// instead of guessing.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix } from "node:path";
import { assertSafeVault, knownObsidianVaults, outlineDepths, Skip, walk } from "../lib.mjs";

export const name = "cli";
export const steps = new Set(["rename", "create", "delete", "command", "observe", "wait"]);
export const probes = new Set(["words", "backlinks", "outline", "tags", "search", "unresolved"]);

const bin = () => process.env.PARITY_OBSIDIAN_CLI ?? "obsidian";
const answerMs = () => Number(process.env.PARITY_OBSIDIAN_TIMEOUT_MS ?? 30_000);
const readMs = () => Number(process.env.PARITY_OBSIDIAN_READ_TIMEOUT_MS ?? 5_000);
const settleMs = () => Number(process.env.PARITY_SETTLE_MS ?? 120_000);
// One vault registered once by hand ("Open folder as vault"); each case's
// files are swapped into it.
export const FIXTURE = process.env.PARITY_OBSIDIAN_VAULT ?? join(homedir(), "parity-vaults", "obsidian-fixture");
const NEVER = /^(eval|devtools|dev:)/;
// The CLI exits 0 when a command fails and says so on stdout.
const FAILED = /^(Error: |Vault not found\.)/;
const NONE = /^No [a-z ]+ found\.$/;
let stuck = null;
let freshWindow = false;
let stalls = 0;

// A client sometimes never gets its answer while later ones do. Asking again is safe for these.
const READS = new Set(["files", "tags", "unresolved", "links", "backlinks", "outline", "search", "wordcount", "vault", "commands", "open"]);

export function cli(vault, command, args = {}, flags = []) {
  if (NEVER.test(command)) throw new Error(`not allowed: ${command}`);
  if (stuck) throw new Error(stuck);
  const argv = [`vault=${vault}`, command, ...Object.entries(args).map(([k, v]) => `${k}=${v}`), ...flags];
  const waits = READS.has(command) ? [readMs(), readMs() * 2, answerMs()] : [answerMs()];
  for (const [i, timeout] of waits.entries()) {
    let out;
    try {
      // SIGKILL: a client waiting on an answer ignores SIGTERM and would block here for good.
      out = execFileSync(bin(), argv, { encoding: "utf8", timeout, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      if (e.code !== "ETIMEDOUT" && !e.signal) throw new Skip(`obsidian ${command} failed: ${(e.stderr || e.message || "").toString().trim().slice(0, 300)}`);
      if (i < waits.length - 1) {
        process.stderr.write(`obsidian ${command}: no answer in ${timeout / 1000}s, asking again\n`);
        continue;
      }
      stuck = `obsidian ${command} didn't answer in ${timeout / 1000}s. Obsidian may be busy with a lot of new files, or showing a dialog in the ${basename(FIXTURE)} window; close any dialog before rerunning. A request it already took can still finish once the dialog goes.`;
      throw new Error(stuck);
    }
    if (FAILED.test(out)) throw new Skip(`obsidian ${command}: ${out.trim().slice(0, 300)}`);
    return out;
  }
}

export async function version() {
  try {
    return (version.cached = execFileSync(bin(), ["version"], { encoding: "utf8", timeout: answerMs(), killSignal: "SIGKILL" }).trim());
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
export function expect(out, want) {
  if (out.trim() !== want) throw new Skip(`expected "${want}", Obsidian said "${out.trim().slice(0, 200)}"`);
}

function swapIn(from) {
  for (const e of readdirSync(FIXTURE)) if (e !== ".obsidian") rmSync(join(FIXTURE, e), { recursive: true, force: true });
  for (const e of readdirSync(from)) if (e !== ".obsidian") cpSync(join(from, e), join(FIXTURE, e), { recursive: true });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SETTLE_MARK = "zzsettle";

/**
 * Nothing in the CLI says the index is done, and neither a quiet spell nor a
 * note written last shows it: 200 new notes sat near 0 for 4.6 s then landed in
 * 1.5 s, and one written last was seen with 28 read. A rename that beats the
 * index also loses for good: a canvas it hadn't read never got its links fixed.
 * So each file goes in carrying a mark of its own (markFor): a tag on a note's
 * line 1, where nothing below can hide it, or a card with a dead link on a canvas.
 * Once the index has them all the real bytes go back, and a mark leaving the
 * index shows that file's real text has been read.
 */
async function settleIndex({ files, put, marks, recover = async () => {}, recoverAfter = 8000, wait = sleep, now = Date.now, limit = settleMs(), nonce = randomBytes(4).toString("hex") }) {
  const mark = (i) => `${SETTLE_MARK}${nonce}n${i}`;
  let recovered = false;
  const until = async (pending, what) => {
    const start = now();
    const end = start + limit;
    for (;;) {
      const left = pending(marks());
      if (!left.length) return;
      if (now() > end) throw new Error(`after ${limit / 1000}s the index ${what}: ${left.length}, ${left[0]} among them`);
      // A window can stop reading canvases while notes go on, for as long as it stays open. A reload clears it.
      if (!recovered && now() - start > recoverAfter && left.every((f) => /\.canvas$/i.test(f))) {
        recovered = true;
        await recover();
      }
      await wait(250);
    }
  };
  const marked = files.map((f, i) => ({ ...f, id: mark(i), withMark: markFor(f, mark(i)) })).filter((f) => f.withMark);
  marked.forEach((f) => put(f.rel, f.withMark));
  await until((seen) => marked.filter((f) => !seen.has(f.id)).map((f) => f.rel), "hasn't read these files");
  marked.forEach((f) => put(f.rel, f.bytes));
  // Any run's marks, so a run stopped midway can't leak its own into this case.
  await until((seen) => [...seen].filter((m) => m.startsWith(SETTLE_MARK)), "still holds these settle marks");
}

/** The file with `id` added where the index will see it, or null if there's no way to mark it. */
function markFor({ rel, bytes }, id) {
  if (/\.md$/i.test(rel)) return Buffer.concat([Buffer.from(`#${id}\n\n`), bytes]);
  if (!/\.canvas$/i.test(rel)) return null;
  try {
    const canvas = JSON.parse(bytes.toString("utf8"));
    if (!Array.isArray(canvas?.nodes)) return null;
    return Buffer.from(JSON.stringify({ ...canvas, nodes: [...canvas.nodes, { id, type: "text", text: `[[${id}]]`, x: 0, y: 0, width: 100, height: 100 }] }));
  } catch {
    return null;
  }
}

/** Reads until the value holds for `hold` ms. For what has no tag to watch, so it's weaker than settleIndex. */
export async function steady(read, { hold = 1000, every = 250, wait = sleep, now = Date.now, limit = settleMs() } = {}) {
  const end = now() + limit;
  let last = read();
  let since = now();
  for (;;) {
    await wait(every);
    const cur = read();
    if (cur !== last) {
      last = cur;
      since = now();
    } else if (now() - since >= hold) return last;
    if (now() > end) throw new Error(`still changing after ${limit / 1000}s`);
  }
}

/**
 * A write's reply can be lost like a read's, but it can't safely be sent again,
 * so the disk says whether it landed. Only a write that hasn't landed stops the run.
 */
export async function write(send, landed, check, { wait = sleep, now = Date.now, grace = 10_000 } = {}) {
  let out;
  try {
    out = send();
  } catch (e) {
    if (!stuck) throw e;
    const end = now() + grace;
    for (;;) {
      if (landed()) {
        process.stderr.write("a write's reply was lost, but it landed\n");
        stuck = null;
        return;
      }
      if (now() > end) throw e;
      await wait(250);
    }
  }
  check(out);
}

/**
 * A lost answer to a write the disk can't vouch for costs that case, which writes
 * no golden. A reload clears what it can and the next case starts clean. Two in a
 * row, or a reload that doesn't answer, is more than a lost reply, so the run stops.
 */
async function afterStall(vault, reloadWindow = reload) {
  if (!stuck || ++stalls > 1) return;
  process.stderr.write(`${stuck}\nReloading, and going on with the next case.\n`);
  stuck = null;
  await reloadWindow(vault);
}

/** Reloads the fixture's window and waits until it answers. */
export async function reload(vault) {
  cli(vault, "reload");
  await sleep(1500);
  const end = Date.now() + 60_000;
  for (;;) {
    try {
      if (cli(vault, "vault", { info: "name" }).trim() === basename(FIXTURE)) return;
    } catch (e) {
      if (!(e instanceof Skip)) throw e;
    }
    if (Date.now() > end) throw new Error("Obsidian didn't come back after a reload");
    await sleep(500);
  }
}

const visible = (rel) => !rel.split("/").some((part) => part.startsWith("."));

// APFS keeps decomposed (NFD) file names on disk while Obsidian's CLI normalizes paths to NFC.
export const cliPath = (p) => p.normalize("NFC");
export const sameFileList = (diskFiles, cliFiles) =>
  JSON.stringify(diskFiles.map(cliPath).sort()) === JSON.stringify([...cliFiles].map(cliPath).sort());

async function settleVault(vault, from) {
  const all = walk(from).filter(visible).sort();
  const files = all.map((rel) => ({ rel, bytes: readFileSync(join(from, rel)) }));
  const tags = () => parse.tags(cli(vault, "tags", { format: "json" }, ["counts"]));
  const dead = () => list(cli(vault, "unresolved", { format: "json" }, ["verbose"]), "unresolved").map((r) => r?.link);
  const marks = () => new Set([...tags().map(([t]) => t.slice(1)), ...dead()].filter((m) => typeof m === "string" && m.startsWith(SETTLE_MARK)));
  await settleIndex({ files, marks, recover: () => reload(vault), put: (rel, bytes) => writeFileSync(join(FIXTURE, rel), bytes) });
  const end = Date.now() + settleMs();
  for (;;) {
    const listed = parse.files(cli(vault, "files"));
    if (sameFileList(all, listed)) break;
    if (Date.now() > end) throw new Error(`Obsidian lists ${listed.size} files, the case has ${all.length}`);
    await sleep(250);
  }
  await steady(() => JSON.stringify([tags(), cli(vault, "unresolved", { format: "json" }, ["verbose"])]), { hold: 500 });
}

export function fixtureHash() {
  const h = createHash("sha256");
  for (const rel of walk(FIXTURE).filter(visible).sort()) h.update(rel).update("\0").update(readFileSync(join(FIXTURE, rel)));
  return h.digest("hex");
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
  const p = s.path ? cliPath(s.path) : s.path;
  switch (s.what) {
    case "words":
      return {
        words: parse.count(call(vault, "wordcount", { path: p }, ["words"])),
        characters: parse.count(call(vault, "wordcount", { path: p }, ["characters"])),
      };
    case "backlinks":
      return parse.backlinks(call(vault, "backlinks", { path: p, format: "json" }, ["counts"]));
    case "outline":
      return parse.outline(call(vault, "outline", { path: p, format: "json" }));
    case "tags":
      return parse.tags(call(vault, "tags", { ...(p ? { path: p } : {}), format: "json" }, ["counts"]));
    case "search":
      return parse.search(call(vault, "search", { query: s.query, format: "json" }));
    case "unresolved":
      return parse.unresolved(call(vault, "unresolved", { format: "json" }, ["verbose"]), parse.files(call(vault, "files")));
  }
  throw new Skip(`no CLI probe for ${s.what}`);
}

const ensureInside = (rel) => assertSafeVault(join(FIXTURE, rel), { root: FIXTURE });

/**
 * Runs one case against the registered fixture vault, then copies the result
 * to `vaultDir`. Raw command output goes to `rawDir` so the shapes can be
 * checked by eye on the first run.
 */
export const run = (c, vaultDir, opts = {}) => runCase(c, vaultDir, opts);

/** `ui` adds steps, probes and setup for a driver built on this one (drivers/ui.mjs). */
export async function runCase(c, vaultDir, { rawDir } = {}, ui = null) {
  if (stuck) throw new Error(stuck);
  if (!ui && c.case.settings && Object.keys(c.case.settings).length) {
    throw new Skip("cases with settings need the ui driver, which can reload the fixture");
  }
  const vault = registeredName();
  // So a window that stopped reading canvases in an earlier run doesn't start this one that way.
  if (!freshWindow) {
    await reload(vault);
    freshWindow = true;
  }
  await ui?.before(c, vault);
  try {
    const out = await steps_(c, vaultDir, rawDir, ui, vault);
    stalls = 0;
    return out;
  } catch (e) {
    await afterStall(vault);
    throw e;
  } finally {
    await ui?.after(c, vault);
  }
}

async function steps_(c, vaultDir, rawDir, ui, vault) {
  swapIn(vaultDir);
  await settleVault(vault, vaultDir);
  const observations = {};
  let wrote = false;
  const raw = [];
  const call = (...a) => {
    const out = cli(...a);
    raw.push({ args: a.slice(1), out });
    return out;
  };
  try {
    for (const s of c.steps) {
      if (!["observe", "wait"].includes(s.do)) wrote = true;
      if (ui?.steps[s.do]) {
        await ui.steps[s.do](s, vault);
        continue;
      }
      switch (s.do) {
        case "rename": {
          ensureInside(s.path);
          ensureInside(s.to);
          const moved = () => existsSync(join(FIXTURE, s.to)) && !existsSync(join(FIXTURE, s.path));
          const from = cliPath(s.path);
          const to = cliPath(s.to);
          if (posix.dirname(s.path) === posix.dirname(s.to)) await write(() => call(vault, "rename", { path: from, name: posix.basename(to) }), moved, (out) => expect(out, `Renamed: ${from} -> ${to}`));
          else await write(() => call(vault, "move", { path: from, to }), moved, (out) => expect(out, `Moved: ${from} -> ${to}`));
          break;
        }
        case "create": {
          ensureInside(s.path);
          // The CLI reads \n and \t in content=; a backslash of its own can't be passed through for certain.
          if (s.content.includes("\\")) throw new Skip("create content with a backslash can't go through the CLI as written");
          const p = cliPath(s.path);
          await write(() => call(vault, "create", { path: p, content: s.content.replace(/\n/g, "\\n").replace(/\t/g, "\\t") }), () => existsSync(join(FIXTURE, s.path)), (out) => expect(out, `Created: ${p}`));
          break;
        }
        case "delete":
          ensureInside(s.path);
          await write(() => call(vault, "delete", { path: cliPath(s.path) }), () => !existsSync(join(FIXTURE, s.path)), () => {});
          break;
        case "command":
          if (!s.id) throw new Skip(`command "${s.name}" has no id; the CLI runs commands by id`);
          if (s.path) {
            const p = cliPath(s.path);
            expect(call(vault, "open", { path: p }), `Opened: ${p}`);
          }
          expect(call(vault, "command", { id: s.id }), `Executed: ${s.id}`);
          break;
        case "observe":
          if (ui?.probes[s.what]) {
            observations[s.name] = await ui.probes[s.what](s, vault);
            break;
          }
          if (wrote) await steady(() => JSON.stringify(probe(cli, vault, s)));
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
  await steady(fixtureHash, { hold: 2000 });
  await ui?.ended();
  for (const e of readdirSync(vaultDir)) if (e !== ".obsidian") rmSync(join(vaultDir, e), { recursive: true, force: true });
  for (const e of readdirSync(FIXTURE)) if (e !== ".obsidian") cpSync(join(FIXTURE, e), join(vaultDir, e), { recursive: true });
  return { observations };
}

export const _test = { cli, probe, write, afterStall, stuckNow: () => stuck, resetStalls: () => void (stalls = 0), expect, swapIn, splitSources, settleIndex, markFor, settleVault, steady, fixtureHash, unstick: () => void (stuck = null) };
