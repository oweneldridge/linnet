// Obsidian by hand: prints each case's steps as a checklist and asks for the
// observed values at the points the case observes them.
import { createInterface } from "node:readline";
import { outlineDepths } from "../lib.mjs";

export const name = "manual";
export const steps = new Set(["rename", "create", "delete", "type", "key", "command", "observe", "wait", "answer", "select", "select-files", "paste"]);
export const probes = new Set(["words", "backlinks", "outline", "tags", "search", "unresolved", "reading-text", "status-bar"]);

const pos = (p) => `line ${p.line + 1}, after ${p.ch} character${p.ch === 1 ? "" : "s"}`;
const where = (at) => (at === "end" ? "at the very end of the note" : `on ${pos(at)}`);
const lead = (s) => (s.at === "caret" ? `In "${s.path}", leave the caret or selection where the last step left it, and` : `Open "${s.path}", put the caret ${where(s.at)}, and`);

export function describe(s) {
  const note = s.note ? ` (${s.note})` : "";
  switch (s.do) {
    case "rename":
      return `Rename or move "${s.path}" so it ends up at "${s.to}", using the file explorer.${note}`;
    case "create":
      return `Create the note "${s.path}" with the quick switcher, then paste this as plain text (Cmd-Shift-V):\n${indent(s.content)}${note}`;
    case "delete":
      return `Delete "${s.path}" from the file explorer.${note}`;
    case "type":
      return `${lead(s)} type exactly (⏎ means press Enter):\n${indent(s.text.replace(/\n/g, "⏎\n"))}${note}`;
    case "key":
      return `${lead(s)} press ${s.keys.replace(/Mod/g, "Cmd")}.${note}`;
    case "command":
      return `${s.path ? `With "${s.path}" open, run` : "Run"} "${s.name}" from the command palette.${note}`;
    case "observe":
      return `Note down ${probeText(s)}.${note}`;
    case "wait":
      return `Wait ${Math.round((s.ms ?? 2000) / 1000)} seconds.${note}`;
    case "select":
      if (s.ranges) {
        return `Open "${s.path}" and make these selections (Option-drag for each extra one): ${s.ranges.map((r) => `from ${pos(r.from)}, to ${pos(r.to)}`).join("; ")}.${note}`;
      }
      return `Open "${s.path}" and select from ${pos(s.from)}, to ${pos(s.to)}.${note}`;
    case "select-files":
      return `In the file explorer, select ${s.paths.map((p) => `"${p}"`).join(", ")} (Option-click each extra file).${note}`;
    case "paste":
      return `Put this on the clipboard ${s.html === undefined ? "as plain text" : "as HTML (open it in a browser and copy it)"}:\n${indent(s.html ?? s.text)}\n    ${lead(s)} press ${s.plain ? "Cmd-Shift-V" : "Cmd-V"}.${note}`;
    case "answer":
      return `Click "${s.button}" in the dialog that's open.${note}`;
  }
  return JSON.stringify(s);
}

const indent = (t) => t.split("\n").map((l) => `      | ${l}`).join("\n");

function probeText(s) {
  switch (s.what) {
    case "words":
      return `the word and character counts in the status bar for "${s.path}"`;
    case "backlinks":
      return `the notes listed under Linked mentions in Backlinks for "${s.path}", with how many links each has`;
    case "outline":
      return `the headings in the Outline for "${s.path}"`;
    case "tags":
      return s.path ? `the tags in "${s.path}" with their counts` : "every tag in the Tags pane with its count";
    case "search":
      return `how many files Search lists for the query: ${s.query}`;
    case "unresolved":
      return "every link that goes to a note that doesn't exist, and the note it's in";
    case "reading-text":
      return `the text Reading view shows for "${s.path}"`;
    case "status-bar":
      return s.path ? `the status bar items shown for "${s.path}"` : "the status bar items currently shown";
  }
}

// One reader for the whole run, so piped answers aren't lost between prompts.
let reader = null;
const rl = {
  async question(prompt) {
    if (!reader) reader = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
    process.stdout.write(prompt);
    const { value, done } = await reader.next();
    if (done) throw new Error("input ended before the checklist was done");
    return value;
  },
};

export function close() {
  reader?.return?.();
  reader = null;
}

async function lines(rl, prompt) {
  process.stdout.write(`${prompt} (one per line, empty line to finish)\n`);
  const out = [];
  for (;;) {
    const l = (await rl.question("  > ")).trim();
    if (!l) return out;
    out.push(l);
  }
}

const num = async (rl, q) => {
  for (;;) {
    const v = (await rl.question(`  ${q}: `)).trim().replace(/,/g, "");
    if (/^\d+$/.test(v)) return Number(v);
  }
};

const splitLast = (l) => {
  const m = /^(.*\S)\s+(\d+)$/.exec(l);
  return m ? [m[1], Number(m[2])] : [l, 1];
};

async function askProbe(rl, s) {
  switch (s.what) {
    case "words":
      return { words: await num(rl, "words"), characters: await num(rl, "characters") };
    case "backlinks":
      return (await lines(rl, "Each linking note's path and its link count, e.g. Folder/A.md 2")).map(splitLast).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    case "outline":
      return outlineDepths(
        (await lines(rl, "Each heading as its level (the number of #) then its text, e.g. 2 Section")).map((l) => {
          const m = /^(\d)\s+(.*)$/.exec(l);
          return m ? [Number(m[1]), m[2]] : [0, l];
        }),
      );
    case "tags":
      return (await lines(rl, "Each tag and its count, e.g. #idea 3")).map(splitLast).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    case "search":
      return await num(rl, "how many files Search lists");
    case "unresolved":
      return (await lines(rl, "Each as: note path, a tab, then the link text")).map((l) => l.split("\t")).sort((a, b) => (a.join("\t") < b.join("\t") ? -1 : 1));
    case "reading-text":
      return (await rl.question("  Paste the text on one line: ")).replace(/\s+/g, " ").trim();
    case "status-bar":
      return (await lines(rl, "Each visible status bar item, in order")).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  }
}

export async function version() {
  return (await rl.question("Obsidian version (Settings > About): ")).trim() || "unknown";
}

/** Walks a person through one case. The vault is already prepared at `vaultDir`. */
export async function run(c, vaultDir) {
  const observations = {};
  process.stdout.write(`\n== ${c.id}: ${c.case.title}\nOpen ${vaultDir} with "Open folder as vault". Use Obsidian as you normally would; don't open its developer tools.\n`);
  let n = 0;
  for (const s of c.steps) {
    n++;
    process.stdout.write(`\n${n}. ${describe(s)}\n`);
    if (s.do === "observe") observations[s.name] = await askProbe(rl, s);
    else await rl.question("   Press Enter when done. ");
  }
  await rl.question("\nWait a couple of seconds, close the vault, then press Enter. ");
  return { observations };
}
