// Obsidian through macOS System Events, for what the CLI can't do: typing, key
// chords and Reading view text. Everything else goes through the CLI driver.
// Never devtools, CDP or Obsidian's code. Real vaults must be closed: any other
// Obsidian window stops the run.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cli, cliPath, expect, FIXTURE, probes as cliProbes, reload, runCase, steady, fixtureHash, steps as cliSteps, version, write } from "./cli.mjs";
import { Skip } from "../lib.mjs";

export { version };
export const name = "ui";
export const steps = new Set([...cliSteps, "type", "key", "answer", "select", "select-files", "paste"]);
export const probes = new Set([...cliProbes, "reading-text", "status-bar"]);

const osa = () => process.env.PARITY_OSASCRIPT ?? "osascript";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let halted = null;
let activated = false;
let clipboard = null;
let onSignal = null;
let endedClean = false;

// Passing messages, not questions. Nothing waits on them.
const HARMLESS = new Set(["notice-container", "tooltip"]);

const KEY_CODES = { Enter: 36, Return: 36, Tab: 48, Space: 49, Backspace: 51, Delete: 117, Escape: 53, ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126, Home: 115, End: 119, PageUp: 116, PageDown: 121 };
const MODS = { Mod: "command down", Cmd: "command down", Meta: "command down", Ctrl: "control down", Control: "control down", Alt: "option down", Option: "option down", Shift: "shift down" };

// In one script with the key it protects, so nothing runs between them. Names no window: a real note's title stays out of the logs.
const GUARD = `
    set frontApp to name of first process whose frontmost is true
    if frontApp is not "Obsidian" then error "the frontmost app is " & frontApp & ", not Obsidian"
    set names to name of every window of process "Obsidian"
    if (count of names) is 0 then error "Obsidian shows no windows"
    repeat with w in names
      set t to w as text
      if not (t is suffix or t ends with (" - " & suffix)) then error "an Obsidian window other than the fixture is open"
    end repeat`;

function script(action, guarded) {
  return `on run argv
  set suffix to item 1 of argv
  tell application "System Events"${guarded ? GUARD : ""}
    ${action}
  end tell
end run`;
}

function titleSuffix() {
  const v = /^\S+/.exec(version.cached ?? "")?.[0];
  if (!v) throw new Error("no Obsidian version to check window titles against");
  return `${basename(FIXTURE)} - Obsidian ${v}`;
}

function halt(why) {
  halted = `stopped the run: ${why}. No key was sent after this. Fix that and rerun.`;
  throw new Error(halted);
}

const here = (file) => join(dirname(fileURLToPath(import.meta.url)), file);

function lockedNow() {
  try {
    return screenLocked();
  } catch {
    return false;
  }
}

function screenLocked() {
  const out = execFileSync(osa(), ["-l", "JavaScript", here("ui-session.js")], { encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out).locked === true;
}

const jxa = (file, ...args) => execFileSync(osa(), ["-l", "JavaScript", here(file), ...args], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });

function failed(e, guarded) {
  const why = (e.stderr || e.message || "").toString().trim().replace(/^.*execution error: /, "").replace(/ \(-?\d+\)\s*$/, "").slice(0, 200);
  // Say the plain reason: locked, System Events reports no windows and no frontmost app.
  if (e.status !== undefined && lockedNow()) halt("the screen is locked. Unlock it and leave it unlocked for the run");
  halt(guarded ? why : `System Events said: ${why}`);
}

function osascript(action, guarded, ...args) {
  if (halted) throw new Error(halted);
  try {
    return execFileSync(osa(), ["-e", script(action, guarded), titleSuffix(), ...args], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    failed(e, guarded);
  }
}

function parseChord(keys) {
  // A trailing "-" is the minus key itself: "Mod--".
  const parts = keys.endsWith("-") ? [...keys.slice(0, -1).split("-").filter(Boolean), "-"] : keys.split("-");
  const key = parts.pop();
  const mods = parts.map((m) => {
    if (!MODS[m]) throw new Skip(`can't press "${m}" in "${keys}"`);
    return MODS[m];
  });
  if (!(key in KEY_CODES) && key.length !== 1) throw new Skip(`can't press "${key}" in "${keys}"`);
  return { key, mods };
}

// Return and any modified key do something if they land in the wrong app, so those check first. A plain key doesn't.
const isGuarded = ({ key, mods }) => mods.length > 0 || KEY_CODES[key] === 36;

/** The only way a chord or a Return leaves this driver. */
function press(keys) {
  const chord = parseChord(keys);
  const using = chord.mods.length ? ` using {${chord.mods.join(", ")}}` : "";
  if (chord.key in KEY_CODES) return osascript(`key code ${KEY_CODES[chord.key]}${using}`, isGuarded(chord));
  return osascript(`keystroke (item 2 of argv)${using}`, isGuarded(chord), chord.key.toLowerCase());
}

/** Types key by key. A newline is a Return, so it goes through press and its check. */
function type(text) {
  if (/[^\x20-\x7e\n\t]/.test(text)) throw new Skip("text outside plain ASCII can't be typed for certain");
  for (const [i, line] of text.split("\n").entries()) {
    if (i) press("Enter");
    for (const [j, piece] of line.split("\t").entries()) {
      if (j) press("Tab");
      if (piece) osascript("keystroke (item 2 of argv)", false, piece);
    }
  }
  // Plain keys aren't checked first, so a case whose keys went elsewhere is caught here.
  frontCheck();
}

const frontCheck = () => osascript("return frontApp", true);

function preflight() {
  // Only once: if focus moves mid-run the run stops, rather than taking focus back.
  if (!activated) {
    execFileSync(osa(), ["-e", 'tell application "Obsidian" to activate'], { timeout: 30_000, killSignal: "SIGKILL", stdio: "ignore" });
    activated = true;
    saveClipboard();
    execFileSync(osa(), ["-e", "delay 0.5"], { timeout: 30_000, killSignal: "SIGKILL", stdio: "ignore" });
  }
  frontCheck();
}

/**
 * What a scan found waiting on someone, by class and never by title. Anything
 * on top of the page that isn't known to be harmless counts, so a new kind
 * fails a case by name rather than slipping through. A scan that couldn't see
 * the page says so: seeing nothing isn't the same as nothing open.
 */
export function readScan({ windows, menus = 0 }) {
  if (!windows.length) return { blind: "Obsidian shows no windows" };
  const open = [];
  if (windows.length > 1) open.push("another window");
  if (windows.some((w) => w.sheet)) open.push("a system dialog");
  if (menus) open.push("a native menu");
  for (const w of windows) {
    const entries = (w.top ?? []).map((entry) => entry.split(","));
    if (!entries.some((classes) => classes.includes("app-container"))) continue;
    for (const classes of entries) {
      if (classes.includes("app-container") || classes.some((c) => HARMLESS.has(c))) continue;
      open.push(classes[0] || "an unnamed element");
    }
  }
  if (open.length) return { open };
  const [w] = windows;
  if (w.minimized) return { blind: "the fixture window is minimized", final: true };
  if (!w.top?.some((entry) => entry.split(",").includes("app-container"))) return { blind: "can't see the page in the fixture window" };
  return { open };
}

async function scan({ read = () => readScan(JSON.parse(jxa("ui-dialogs.js"))), locked = lockedNow, checkFront = frontCheck, wait = sleep } = {}) {
  for (let tries = 0; ; tries++) {
    const found = read();
    if (!found.blind) return found;
    if (locked()) return { blind: "the screen is locked. Unlock it and leave it unlocked for the run", final: true };
    if (found.final) return found;
    // Reloading Obsidian while it isn't frontmost drops AXWebArea, so check focus before retrying blind.
    checkFront();
    // The tree takes a moment to come back after a reload.
    if (tries >= 20) return found;
    await wait(500);
  }
}

const quoted = (labels) => labels.map((l) => JSON.stringify(l)).join(", ");

/** A case whose dialog nobody answered can leave its note unchanged, and that would read as the result. */
async function endCheck(look = scan, buttons = listButtons) {
  const { open, blind } = await look();
  if (blind) halt(blind);
  if (!open.length) return;
  let labels = [];
  // Only to say what the dialog offers. Not seeing its buttons doesn't change the outcome.
  if (open.includes("modal-container")) {
    try {
      labels = buttons();
    } catch {}
  }
  const left = `the case left ${open.join(", ")} open at its end, so nothing was recorded.`;
  if (labels.length) throw new Error(`${left} Its buttons: ${quoted(labels)}. Add an answer step that clicks one`);
  throw new Error(`${left} Add a step that answers it`);
}

const listButtons = () => JSON.parse(jxa("ui-answer.js", titleSuffix())).labels ?? [];

function clickButton(label) {
  if (halted) throw new Error(halted);
  try {
    return JSON.parse(jxa("ui-answer.js", titleSuffix(), label));
  } catch (e) {
    failed(e, false);
  }
}

/** Only in Obsidian's own dialog: with a menu, a sheet or another window open too, it can't tell which one asked. */
async function answer(label, { look = scan, click = clickButton, now = Date.now, wait = sleep, limit = 5000 } = {}) {
  const seen = async () => {
    const found = await look();
    if (found.blind) halt(found.blind);
    return found.open;
  };
  const dialogs = (open) => open.filter((o) => o === "modal-container").length;
  const asked = now() + limit;
  let open = await seen();
  while (!open.length) {
    if (now() >= asked) throw new Error(`nothing asked for an answer within ${limit / 1000} s, so there was no "${label}" to click`);
    await wait(250);
    open = await seen();
  }
  const other = open.filter((o) => o !== "modal-container");
  if (other.length) throw new Error(`${other.join(", ")} is open, and answer only clicks buttons in Obsidian's own dialogs`);
  const r = click(label);
  if (r.error) throw new Error(`couldn't click "${label}": ${r.error}`);
  if (!r.pressed) {
    const labels = r.labels ?? [];
    const n = labels.filter((l) => l === label).length;
    throw new Error(n > 1 ? `the dialog has ${n} buttons "${label}"` : `the dialog has no button "${label}". Its buttons: ${quoted(labels)}`);
  }
  const closed = now() + limit;
  for (;;) {
    await wait(250);
    if (dialogs(await seen()) < dialogs(open)) return;
    if (now() >= closed) throw new Error(`a dialog was still open ${limit / 1000} s after clicking "${label}"`);
  }
}

/** So one case's dialog can't swallow the next case's keys. A native menu outlives a reload, so Escape gets a turn. */
async function closeDialogs(vault, look = scan, reloadWindow = reload, escape = () => osascript(`key code ${KEY_CODES.Escape}`, true)) {
  let found = await look();
  if (found.blind) halt(found.blind);
  if (!found.open.length) return;
  await reloadWindow(vault);
  found = await look();
  if (found.open?.length) {
    escape();
    await sleep(300);
    found = await look();
  }
  if (found.blind) halt(found.blind);
  if (found.open.length) halt(`${found.open.join(", ")} stayed open after a reload and Escape. Close it by hand`);
}

const clipboardScript = (mode, input = "") =>
  execFileSync(osa(), ["-l", "JavaScript", here("ui-clipboard.js"), mode], { input, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });

/** Every type on the clipboard, held in memory and never logged: the run needs the clipboard, and it isn't the run's. */
function saveClipboard() {
  if (halted) throw new Error(halted);
  let saved;
  try {
    saved = clipboardScript("save");
    if (!Array.isArray(JSON.parse(saved))) saved = null;
  } catch {
    saved = null;
  }
  // No detail in the message: it could quote what's on the clipboard.
  if (saved === null) halt("couldn't save the clipboard, so the run would lose it. Copy something plain and rerun");
  clipboard = saved;
  onSignal = (signal) => {
    close();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

function setClipboard(text, html) {
  if (halted) throw new Error(halted);
  try {
    clipboardScript("set", JSON.stringify(html === undefined ? { text } : { text, html }));
  } catch (e) {
    failed(e, false);
  }
}

const paste = () => execFileSync("pbpaste", { encoding: "utf8" });
const copyToClipboard = (text) => execFileSync("pbcopy", { input: text });

/** What a chord copied, or a Skip if it copied nothing. The clipboard takes a moment to change. */
async function copied(chord) {
  const nonce = `zzclip${Date.now()}${Math.random()}`;
  copyToClipboard(nonce);
  press(chord);
  for (let i = 0; i < 15; i++) {
    await sleep(100);
    const out = paste();
    if (out !== nonce) return out;
  }
  throw new Skip("copying from Obsidian gave nothing; the focus may not be where the case needs it");
}

/**
 * Text runs in reading order to one string, whitespace collapsed. A run on the
 * same line as the last one joins it, unless there's a gap between them, as
 * between table cells. Anything else starts on a new line.
 */
export function joinRuns(runs) {
  let out = "";
  let last = null;
  for (const r of runs) {
    const text = r.text.replace(/\u200b/g, "");
    if (!text) continue;
    const sameLine = last && r.y < last.y + last.h && last.y < r.y + r.h;
    const touching = sameLine && r.x <= last.x + last.w + 3;
    out += (last && !touching ? " " : "") + text;
    last = r;
  }
  return out.replace(/\s+/g, " ").trim();
}

function readingViews() {
  const out = execFileSync(osa(), ["-l", "JavaScript", here("ui-reading.js"), "count"], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out).views;
}

/** A toggle can't be sent twice, so if its answer is lost the screen says whether it took. */
const setReading = (vault, on) =>
  write(() => cli(vault, "command", { id: "markdown:toggle-preview" }), () => readingViews() === (on ? 1 : 0), (out) => expect(out, "Executed: markdown:toggle-preview"));

function readingViewText() {
  if (lockedNow()) halt("the screen is locked. Unlock it and leave it unlocked for the run");
  const out = execFileSync(osa(), ["-l", "JavaScript", here("ui-reading.js")], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
  const { error, runs } = JSON.parse(out);
  if (error) throw new Skip(`couldn't read Reading view: ${error}`);
  return joinRuns(runs);
}

const openNote = (vault, path) => {
  const p = cliPath(path);
  expect(cli(vault, "open", { path: p }), `Opened: ${p}`);
};

const noteText = (path) => readFileSync(join(FIXTURE, path), "utf8").replace(/\r\n/g, "\n");

function offsetOf(text, at) {
  if (at === "end") return text.length;
  const lines = text.split("\n");
  if (at.line >= lines.length || at.ch > lines[at.line].length) throw new Skip(`${JSON.stringify(at)} isn't in the note`);
  return lines.slice(0, at.line).reduce((n, l) => n + l.length + 1, 0) + at.ch;
}

/**
 * Opens the note and puts the caret at `at`. Arrow keys can land wrong around
 * wrapped lines and hidden markup, so it selects back to one end and compares
 * with the file: a caret that isn't there skips the case, not a wrong golden.
 */
async function place(vault, path, at) {
  openNote(vault, path);
  // Safe to lose its answer: the caret check below would catch a focus that didn't move.
  await write(() => cli(vault, "command", { id: "editor:focus" }), () => true, (out) => expect(out, "Executed: editor:focus"));
  await sleep(300);
  const text = noteText(path);
  const offset = offsetOf(text, at);
  press("Mod-ArrowUp");
  if (at === "end") press("Mod-ArrowDown");
  else if (at.line || at.ch) {
    for (let i = 0; i < at.line; i++) press("ArrowDown");
    press("Mod-ArrowLeft");
    for (let i = 0; i < at.ch; i++) press("ArrowRight");
  }
  if (!text.length) return;
  // At the very start there's nothing behind the caret to select, and a copy with no selection takes the whole line.
  const back = offset > 0;
  press(back ? "Shift-Mod-ArrowUp" : "Shift-Mod-ArrowDown");
  const got = (await copied("Mod-c")).replace(/\r\n/g, "\n");
  const want = back ? text.slice(0, offset) : text;
  press(back ? "ArrowRight" : "ArrowLeft");
  if (got !== want) throw new Skip(`couldn't put the caret at ${JSON.stringify(at)} in ${path}: ${got.length} characters behind it, expected ${want.length}`);
}

/** After the caret is at `from`: down a line at a time, back to the line's start, then along. */
function selectKeys(from, to) {
  const keys = [];
  for (let i = from.line; i < to.line; i++) keys.push("Shift-ArrowDown");
  if (to.line > from.line) keys.push("Shift-Mod-ArrowLeft");
  for (let i = to.line > from.line ? 0 : from.ch; i < to.ch; i++) keys.push("Shift-ArrowRight");
  return keys;
}

/** Maps a visible character offset inside a line's AXStaticText runs to screen coordinates. */
function pointInRuns(runs, idx) {
  const total = runs.reduce((n, r) => n + r.text.length, 0);
  if (idx <= 0) return { x: runs[0].x, y: runs[0].y + runs[0].h / 2 };
  if (idx >= total) {
    const last = runs[runs.length - 1];
    return { x: last.x + last.w, y: last.y + last.h / 2 };
  }
  let pos = 0;
  for (const r of runs) {
    const end = pos + r.text.length;
    const xAt = (offset) => (Array.isArray(r.xs) && r.xs.length === r.text.length + 1 ? r.xs[offset] : r.x + (r.w * offset) / r.text.length);
    if (idx === pos) return { x: xAt(0), y: r.y + r.h / 2 };
    if (idx < end) return { x: xAt(idx - pos), y: r.y + r.h / 2 };
    pos = end;
  }
  const last = runs[runs.length - 1];
  return { x: last.x + last.w, y: last.y + last.h / 2 };
}

/** Converts a document range to start/end screen coordinates inside the editor's AX lines. */
function rangeCoords(axLines, rawLines, from, to) {
  if (from.line === to.line) {
    const rawLine = rawLines[from.line];
    const axLine = axLines[from.line];
    if (rawLine === undefined || !axLine?.runs?.length) throw new Skip(`can't locate line ${from.line + 1} on screen`);
    const visible = axLine.runs.map((r) => r.text).join("");
    let vFrom;
    let vTo;
    if (visible === rawLine) {
      vFrom = from.ch;
      vTo = to.ch;
    } else {
      const want = rawLine.slice(from.ch, to.ch);
      const first = want ? visible.indexOf(want) : -1;
      const second = first >= 0 ? visible.indexOf(want, first + 1) : -1;
      if (first < 0 || second >= 0) throw new Skip(`can't map selection on line ${from.line + 1} with hidden markup`);
      vFrom = first;
      vTo = first + want.length;
    }
    const p1 = pointInRuns(axLine.runs, vFrom);
    const p2 = pointInRuns(axLine.runs, vTo);
    return { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
  }
  const axFrom = axLines[from.line];
  const axTo = axLines[to.line];
  const rawFrom = rawLines[from.line];
  const rawTo = rawLines[to.line];
  if (rawFrom === undefined || rawTo === undefined || !axFrom?.runs?.length || !axTo?.runs?.length) {
    throw new Skip(`can't locate lines ${from.line + 1}..${to.line + 1} on screen`);
  }
  const visFrom = axFrom.runs.map((r) => r.text).join("");
  const visTo = axTo.runs.map((r) => r.text).join("");
  if (visFrom !== rawFrom || visTo !== rawTo) throw new Skip("can't option-drag across lines with hidden markup");
  const p1 = pointInRuns(axFrom.runs, from.ch);
  const p2 = pointInRuns(axTo.runs, to.ch);
  return { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
}

function mouse(mode, x1, y1, x2, y2) {
  if (halted) throw new Error(halted);
  const args = [titleSuffix(), mode, String(Math.round(x1)), String(Math.round(y1))];
  if (x2 !== undefined) args.push(String(Math.round(x2)), String(Math.round(y2)));
  const r = JSON.parse(jxa("ui-mouse.js", ...args));
  if (r.halt) halt(r.error);
  if (r.error) throw new Skip(r.error);
  return r;
}

/** Selects any inline-markup (or multi-line) range first via keyboard so Live Preview reveals its delimiters. */
function primaryRangeIndex(ranges, rawLines) {
  const hasMarkup = (r) => {
    for (let i = r.from.line; i <= r.to.line; i++) {
      if (/[*_`~=\[\]$<>\\]/.test(rawLines[i] ?? "")) return true;
    }
    return false;
  };
  const marked = ranges.findIndex(hasMarkup);
  if (marked >= 0) return marked;
  const multiLine = ranges.findIndex((r) => r.from.line !== r.to.line);
  return multiLine >= 0 ? multiLine : 0;
}

/** Checked like the caret: a selection that isn't exactly what was asked skips the case. */
async function select(vault, path, step) {
  const ranges = step.ranges ?? [{ from: step.from, to: step.to }];
  const text = noteText(path);
  const rawLines = text.split("\n");
  const wants = ranges.map((r) => text.slice(offsetOf(text, r.from), offsetOf(text, r.to)));
  const primary = ranges.length === 1 ? 0 : primaryRangeIndex(ranges, rawLines);
  const first = ranges[primary];
  await place(vault, path, first.from);
  for (const k of selectKeys(first.from, first.to)) press(k);
  const gotFirst = (await copied("Mod-c")).replace(/\r\n/g, "\n");
  if (gotFirst !== wants[primary]) throw new Skip(`couldn't select ${JSON.stringify(first.from)} to ${JSON.stringify(first.to)} in ${path}: ${gotFirst.length} characters selected, expected ${wants[primary].length}`);
  if (ranges.length === 1) return;

  const ed = JSON.parse(jxa("ui-editor.js", titleSuffix()));
  if (ed.error) throw new Skip(ed.error);
  const inBox = (x, y) => !!ed.box && x >= ed.box.x && x <= ed.box.x + ed.box.w && y >= ed.box.y && y <= ed.box.y + ed.box.h;
  for (const [i, r] of ranges.entries()) {
    if (i === primary) continue;
    const { x1, y1, x2, y2 } = rangeCoords(ed.lines, rawLines, r.from, r.to);
    if (!inBox(x1, y1) || !inBox(x2, y2)) throw new Skip(`extra selection ${JSON.stringify(r.from)} to ${JSON.stringify(r.to)} lies outside the visible editor`);
    mouse("option-drag", x1, y1, x2, y2);
    await sleep(100);
  }
  const gotAll = (await copied("Mod-c")).replace(/\r\n/g, "\n");
  const wantAll = wants.join("\n");
  if (gotAll !== wantAll) throw new Skip(`couldn't select ${ranges.length} ranges in ${path}: ${gotAll.length} characters selected, expected ${wantAll.length}`);
}

const samePath = (axPath, targetPath) => {
  const a = cliPath(axPath);
  const t = cliPath(targetPath);
  return a === t || a === t.replace(/(\.[^.]+)$/, (ext) => ext.toLowerCase());
};

/** Reveals folders if needed and selects one or more files in the explorer via guarded clicks. */
async function selectFiles(vault, paths) {
  expect(cli(vault, "command", { id: "file-explorer:open" }), "Executed: file-explorer:open");
  await sleep(300);
  frontCheck();
  const readExplorer = () => {
    const res = JSON.parse(jxa("ui-explorer.js", titleSuffix()));
    if (res.error) throw new Skip(res.error);
    return res.items;
  };
  const ancestors = new Set();
  for (const p of paths) {
    const parts = p.split("/").slice(0, -1);
    for (let i = 0; i < parts.length; i++) ancestors.add(parts.slice(0, i + 1).join("/"));
  }
  for (const folder of [...ancestors].sort((a, b) => a.split("/").length - b.split("/").length)) {
    const item = readExplorer().find((x) => x.kind === "folder" && cliPath(x.path) === cliPath(folder));
    if (!item || item.w <= 0 || item.h <= 0) throw new Skip(`folder ${folder} isn't visible in the file explorer`);
    if (item.collapsed) {
      mouse("click", item.x + item.w / 2, item.y + item.h / 2);
      await sleep(300);
    }
  }
  const items = readExplorer();
  const targets = paths.map((p) => {
    const found = items.find((x) => x.kind === "file" && samePath(x.path, p));
    if (!found || found.w <= 0 || found.h <= 0) throw new Skip(`${p} isn't visible in the file explorer`);
    return found;
  });
  const wantSet = new Set(targets.map((t) => t.path));
  // Plain click leaves an already-selected item's group intact, while Option-click toggles is-selected directly.
  for (const x of items) {
    if (x.kind === "file" && x.selected && !wantSet.has(x.path)) {
      mouse("option-click", x.x + x.w / 2, x.y + x.h / 2);
      await sleep(200);
    }
  }
  if (targets.length === 1) {
    mouse("click", targets[0].x + targets[0].w / 2, targets[0].y + targets[0].h / 2);
    await sleep(200);
    const after = readExplorer();
    const item = after.find((x) => x.kind === "file" && x.path === targets[0].path);
    const stray = after.filter((x) => x.kind === "file" && x.selected && x.path !== targets[0].path);
    if (!item || (!item.active && !item.selected) || stray.length) throw new Skip(`${paths[0]} wasn't selected in the file explorer`);
    return;
  }
  for (const t of targets) {
    if (!t.selected) {
      mouse("option-click", t.x + t.w / 2, t.y + t.h / 2);
      await sleep(200);
    }
  }
  const after = readExplorer();
  const selected = after.filter((x) => x.kind === "file" && x.selected).map((x) => x.path).sort();
  const want = targets.map((t) => t.path).sort();
  if (JSON.stringify(selected) !== JSON.stringify(want)) {
    throw new Skip(`explorer selected ${JSON.stringify(selected)}, expected ${JSON.stringify(want)}`);
  }
}

function statusBarItems() {
  if (lockedNow()) halt("the screen is locked. Unlock it and leave it unlocked for the run");
  const res = JSON.parse(jxa("ui-statusbar.js", titleSuffix()));
  if (res.error) throw new Skip(res.error);
  return res.items;
}

// "caret" leaves the caret or selection where the step before put it.
const moveTo = (vault, s) => (s.at === "caret" ? undefined : place(vault, s.path, s.at));

async function paletteCommand(label) {
  press("Mod-p");
  await sleep(300);
  type(label);
  await sleep(300);
  press("Enter");
}

const settingsBackup = () => join(dirname(FIXTURE), ".obsidian-fixture-settings.json");

/** A stopped run can leave a case's settings in the fixture, so every run puts them back first. */
async function restoreSettings(vault) {
  const backup = settingsBackup();
  if (!existsSync(backup)) return;
  for (const [file, before] of Object.entries(JSON.parse(readFileSync(backup, "utf8")))) {
    const p = join(FIXTURE, ".obsidian", file);
    if (before === null) rmSync(p, { force: true });
    else writeFileSync(p, before);
  }
  await reload(vault);
  rmSync(backup);
}

const hooks = {
  async before(c, vault) {
    endedClean = false;
    await restoreSettings(vault);
    const first = !activated;
    preflight();
    if (first) await closeDialogs(vault);
    const entries = Object.entries(c.case.settings ?? {});
    if (!entries.length) return;
    const saved = {};
    for (const [file, value] of entries) {
      if (!/^[\w.-]+\.json$/.test(file)) throw new Skip(`settings file "${file}" isn't a plain file name`);
      const p = join(FIXTURE, ".obsidian", file);
      const before = existsSync(p) ? readFileSync(p, "utf8") : null;
      saved[file] = before;
      writeFileSync(settingsBackup(), JSON.stringify(saved));
      writeFileSync(p, JSON.stringify({ ...(before ? JSON.parse(before) : {}), ...value }, null, 2));
    }
    await reload(vault);
    // Obsidian 1.15.1 opens the workspace before config loading finishes; pause briefly so settings take effect.
    await sleep(1500);
    frontCheck();
  },
  async ended() {
    await endCheck();
    endedClean = true;
  },
  async after(_c, vault) {
    await restoreSettings(vault);
    if (!endedClean && !halted) await closeDialogs(vault);
  },
  steps: {
    async type(s, vault) {
      await moveTo(vault, s);
      type(s.text);
    },
    async key(s, vault) {
      await moveTo(vault, s);
      press(s.keys);
    },
    async select(s, vault) {
      await select(vault, s.path, s);
    },
    async "select-files"(s, vault) {
      await selectFiles(vault, s.paths);
    },
    async paste(s, vault) {
      await moveTo(vault, s);
      setClipboard(s.text, s.html);
      press(s.plain ? "Mod-Shift-v" : "Mod-v");
    },
    async command(s, vault) {
      if (s.path) openNote(vault, s.path);
      if (s.id) expect(cli(vault, "command", { id: s.id }), `Executed: ${s.id}`);
      else await paletteCommand(s.name);
    },
    async answer(s) {
      await answer(s.button);
    },
  },
  probes: {
    async "reading-text"(s, vault) {
      await steady(fixtureHash, { hold: 1000 });
      openNote(vault, s.path);
      await setReading(vault, true);
      await sleep(500);
      try {
        // Copying from Reading view gives the note's source, not what's shown.
        return readingViewText();
      } finally {
        await setReading(vault, false);
      }
    },
    async "status-bar"(s, vault, { settle = steady, hash = fixtureHash, hold = 600, wait = sleep } = {}) {
      if (s.path) {
        await settle(hash, { hold: 1000 });
        openNote(vault, s.path);
        if (/\.md$/i.test(s.path)) {
          await write(() => cli(vault, "command", { id: "editor:focus" }), () => true, (out) => expect(out, "Executed: editor:focus"));
          await wait(150);
          press("Mod-ArrowUp");
        }
        return JSON.parse(await settle(() => JSON.stringify(statusBarItems()), { hold, every: 200, limit: 10_000 }));
      }
      await wait(300);
      return statusBarItems();
    },
  },
};

export async function run(c, vaultDir, opts = {}) {
  if (halted) throw new Error(halted);
  return runCase(c, vaultDir, opts, hooks);
}

export function close() {
  if (onSignal) {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    onSignal = null;
  }
  if (clipboard === null) return;
  const saved = clipboard;
  clipboard = null;
  try {
    clipboardScript("restore", saved);
  } catch {
    process.stderr.write("couldn't put the clipboard back\n");
  }
}

export const _test = { joinRuns, press, type, parseChord, isGuarded, frontCheck, script, GUARD, readScan, scan, endCheck, closeDialogs, answer, clickButton, listButtons, selectKeys, primaryRangeIndex, rangeCoords, samePath, saveClipboard, hooks, haltedNow: () => halted, reset: () => void (halted = null) };
