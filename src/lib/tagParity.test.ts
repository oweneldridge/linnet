// Runs the recorded tag cases through extractTags and compares with what was observed.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractTags } from "./vaultIndex";

type Step = { do: string; name?: string; what?: string; path?: string };

// The tags probe lists a tag once per spelling, with a count. extractTags keeps one spelling
// per tag, so this compares the set of tags, ignoring case.
const fold = (names: string[]) => [...new Set(names.map((n) => n.replace(/^#/, "").toLowerCase()))].sort();

function recorded() {
  const out: { id: string; name: string; text: string; want: string[] }[] = [];
  for (const id of readdirSync("parity/cases").sort()) {
    if (!id.startsWith("tag-")) continue;
    const golden = join("parity/goldens", id, "observations.json");
    if (!existsSync(golden)) continue;
    const observed = JSON.parse(readFileSync(golden, "utf8")) as Record<string, [string, number][]>;
    const steps: Step[] = JSON.parse(readFileSync(join("parity/cases", id, "steps.json"), "utf8"));
    for (const s of steps) {
      if (s.do !== "observe" || s.what !== "tags" || !s.path) continue;
      const text = readFileSync(join("parity/cases", id, "vault", s.path), "utf8");
      out.push({ id, name: s.name as string, text, want: fold(observed[s.name as string].map(([t]) => t)) });
    }
  }
  return out;
}

describe("recorded tags", () => {
  const cases = recorded();

  it("found the recordings", () => {
    expect(cases.length).toBeGreaterThan(60);
  });

  it.each(cases)("$id $name", ({ text, want }) => {
    expect(fold(extractTags(text))).toEqual(want);
  });
});
