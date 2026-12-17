// Runs the recorded link cases through the index and compares with what was observed.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveAttachment } from "./attachments";
import type { Attachment, VaultNote } from "./vault";
import { VaultIndex } from "./vaultIndex";

type Step = { do: string; name?: string; what?: string; path?: string; content?: string };

const LINNET_CHOICES = new Set([
  "lr-42", // Obsidian's answer depends on which copy arrived first. Linnet goes by path: see linkpath.test.ts.
  "lr-30", // Linnet also lets a plain [[alias]] reach its note. Obsidian leaves it unresolved.
  "ld-09", // The same choice as lr-30.
  "lr-65", // Obsidian drops a Markdown link with a malformed escape. Linnet still follows it.
]);

function walk(dir: string, base = dir, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, base, out);
    else if (n !== ".keep") out.push(p.slice(base.length + 1));
  }
  return out;
}

function recorded(prefixes: string[]) {
  const cases = [];
  for (const id of readdirSync("parity/cases").sort()) {
    if (!prefixes.some((p) => id.startsWith(`${p}-`)) || LINNET_CHOICES.has(id)) continue;
    const golden = join("parity/goldens", id, "observations.json");
    if (!existsSync(golden)) continue;
    const steps: Step[] = JSON.parse(readFileSync(join("parity/cases", id, "steps.json"), "utf8"));
    if (steps.some((s) => !["observe", "wait", "create"].includes(s.do))) continue;
    if (!steps.some((s) => s.what === "backlinks" || s.what === "unresolved")) continue;
    cases.push({ id, steps, observed: JSON.parse(readFileSync(golden, "utf8")) });
  }
  return cases;
}

const stem = (rel: string) => (rel.split("/").pop() ?? rel).replace(/\.md$/i, "");
const note = (rel: string, content: string): VaultNote => ({ path: `/v/${rel}`, rel, name: stem(rel), content });
const attachment = (rel: string) =>
  ({ path: `/v/${rel}`, rel, name: rel.split("/").pop() ?? rel }) as unknown as Attachment;

describe.each(recorded(["lr", "pl", "ec", "ld", "ol"]))("$id", ({ id, steps, observed }) => {
  const vault = join("parity/cases", id, "vault");
  const files = new Map(walk(vault).map((f) => [f, readFileSync(join(vault, f), "utf8")]));

  const probeAt = (upTo: number) => {
    const now = new Map(files);
    for (const s of steps.slice(0, upTo)) if (s.do === "create") now.set(s.path as string, s.content ?? "");
    const notes = [...now].filter(([f]) => /\.md$/i.test(f)).map(([f, t]) => note(f, t));
    const others = [...now.keys()].filter((f) => !/\.md$/i.test(f)).map(attachment);
    const idx = new VaultIndex();
    idx.build(notes);
    return idx.linkCounts((raw, from) => resolveAttachment(others, raw, from)?.rel ?? null);
  };

  steps.forEach((s, i) => {
    if (s.what === "backlinks") {
      it(`${s.name}`, () => {
        const { resolved } = probeAt(i);
        const want = (s.path as string).normalize("NFC");
        const countFor = (to: Record<string, number>) =>
          Object.entries(to).reduce((sum, [k, n]) => (k.normalize("NFC") === want ? sum + n : sum), 0);
        const got = Object.entries(resolved)
          .map(([from, to]) => [from.normalize("NFC"), countFor(to)] as const)
          .filter(([, n]) => n > 0)
          .sort();
        const expected = (observed[s.name as string] as [string, number][]).map(([p, n]) => [p.normalize("NFC"), n]);
        expect(got).toEqual(expected);
      });
    } else if (s.what === "unresolved") {
      it(`${s.name}`, () => {
        const { unresolved } = probeAt(i);
        const got = Object.entries(unresolved)
          .flatMap(([from, to]) => Object.keys(to).map((t) => [from.normalize("NFC"), t.normalize("NFC")]))
          .sort();
        const expected = (observed[s.name as string] as [string, string][]).map(([p, t]) => [
          p.normalize("NFC"),
          t.normalize("NFC"),
        ]);
        expect(got).toEqual(expected);
      });
    }
  });
});
