// npm run test:parity
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertSafeVault,
  CaseError,
  compareObservations,
  compareTrees,
  copyCompared,
  DEFAULT_IGNORE,
  globToRegExp,
  hashCase,
  loadCases,
  loadGolden,
  outlineDepths,
  prepareVault,
  Skip,
  validateCase,
} from "./lib.mjs";
import { _test as cliTest, parse } from "./drivers/cli.mjs";
import { describe as say } from "./drivers/manual.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "parity-harness-"));
const put = (root, files) => {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
};
const cmp = (over = {}) => ({ files: "all", ignore: DEFAULT_IGNORE, observations: "all", normalise: [], ...over });
const base = (over = {}) => ({ case: { title: "t", source: "https://help.example/page" }, steps: [{ do: "wait" }], compare: cmp(), ...over });
const rejects = (c, re, id = "a-case") => assert.throws(() => validateCase(id, c), (e) => e instanceof CaseError && re.test(e.message));

test("a case needs a title, a public source and a known shape", () => {
  validateCase("a-case", base());
  rejects(base(), /lowercase/, "A_Case");
  rejects(base({ case: { title: "t" } }), /source/);
  rejects(base({ case: { title: "t", source: "file:///x" } }), /source/);
  rejects(base({ case: { title: "t", source: "https://x", extra: 1 } }), /unknown key "extra"/);
  rejects(base({ case: { title: "t", source: "https://x", settings: { "../app.json": {} } } }), /directly under \.obsidian/);
  rejects(base({ steps: [] }), /non-empty/);
  rejects(base({ compare: cmp({ files: "some" }) }), /compare\.files/);
  rejects(base({ compare: cmp({ normalise: ["trim"] }) }), /unknown normalise/);
});

test("steps are checked for kind, arguments and paths", () => {
  rejects(base({ steps: [{ do: "click" }] }), /unknown step "click"/);
  rejects(base({ steps: [{ do: "rename", path: "A.md" }] }), /needs "to"/);
  rejects(base({ steps: [{ do: "rename", path: "A.md", to: "B.md", how: 1 }] }), /doesn't take "how"/);
  for (const bad of ["../A.md", "/A.md", "a//b.md", "./A.md", "a\\b.md"]) rejects(base({ steps: [{ do: "delete", path: bad }] }), /vault-relative/);
  rejects(base({ steps: [{ do: "type", path: "A.md", at: { line: -1, ch: 0 }, text: "x" }] }), /0-based/);
  validateCase("a-case", base({ steps: [{ do: "type", path: "A.md", at: "end", text: "x", note: "for a person" }] }));
  validateCase("a-case", base({ steps: [{ do: "command", name: "Toggle bold", id: "x:y" }] }));
});

test("observe steps name a known probe with the arguments it takes", () => {
  rejects(base({ steps: [{ do: "observe", name: "n", what: "colour" }] }), /unknown probe/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "words" }] }), /needs "path"/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "unresolved", path: "A.md" }] }), /doesn't take "path"/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "search" }] }), /needs "query"/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "words", path: "A.md", query: "x" }] }), /doesn't take "query"/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "tags" }, { do: "observe", name: "n", what: "tags" }] }), /used twice/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "tags" }], compare: cmp({ observations: ["m"] }) }), /compare\.observations/);
  validateCase("a-case", base({ steps: [{ do: "observe", name: "n", what: "tags" }], compare: cmp({ observations: ["n"] }) }));
});

test("cases load with defaults and filter by id and tag", () => {
  const dir = tmp();
  for (const [id, tags] of [["one", ["links"]], ["two", ["tags"]]]) {
    put(join(dir, id), { "case.json": JSON.stringify({ title: id, source: "https://x", tags }), "steps.json": '[{"do":"wait"}]', "vault/A.md": "a" });
  }
  assert.deepEqual(loadCases(dir).map((c) => c.id), ["one", "two"]);
  assert.deepEqual(loadCases(dir, { tag: "tags" }).map((c) => c.id), ["two"]);
  assert.deepEqual(loadCases(dir, { id: "one" })[0].compare, cmp());
  assert.throws(() => loadCases(dir, { id: "three" }), /no case named three/);
  put(join(dir, "bad"), { "case.json": "{", "steps.json": "[]" });
  assert.throws(() => loadCases(dir), CaseError);
});

test("globs: ** crosses folders, * doesn't", () => {
  assert.ok(globToRegExp("**/*.md").test("a.md"));
  assert.ok(globToRegExp("**/*.md").test("x/y/a.md"));
  assert.ok(!globToRegExp("*.md").test("x/a.md"));
  assert.ok(globToRegExp(".obsidian/**").test(".obsidian/app.json"));
  assert.ok(!globToRegExp(".obsidian/**").test("notes/.obsidian.md"));
  assert.ok(globToRegExp("**/.DS_Store").test("x/.DS_Store"));
  assert.ok(globToRegExp("a?.md").test("ab.md") && !globToRegExp("a?.md").test("a/.md"));
  assert.ok(globToRegExp("(x)+.md").test("(x)+.md"));
});

test("trees compare by name and bytes, leaving app state out", () => {
  const a = tmp();
  const b = tmp();
  put(a, { "A.md": "same", "B.md": "one", "Gone.md": "x", ".obsidian/app.json": "{}", ".trash/T.md": "t" });
  put(b, { "A.md": "same", "B.md": "two", "New.md": "y", ".obsidian/app.json": '{"x":1}', ".basalt/s.json": "{}" });
  const r = compareTrees(a, b, cmp());
  assert.equal(r.same, false);
  assert.deepEqual(r.diffs.map((d) => [d.path, d.kind]), [["B.md", "content"], ["Gone.md", "missing"], ["New.md", "extra"]]);
  assert.equal(r.diffs[0].want, "one");
  assert.equal(r.diffs[0].got, "two");
  const only = compareTrees(a, b, cmp({ files: ["A.md", ".obsidian/app.json"] }));
  assert.deepEqual(only.diffs.map((d) => d.path), [".obsidian/app.json"]);
});

test("an empty folder counts, so one left behind or missing shows", () => {
  const a = tmp();
  const b = tmp();
  put(a, { "A.md": "a" });
  put(b, { "A.md": "a" });
  mkdirSync(join(a, "Kept/Inner"), { recursive: true });
  mkdirSync(join(b, "Moved"), { recursive: true });
  mkdirSync(join(b, ".trash"), { recursive: true });
  assert.deepEqual(compareTrees(a, b, cmp()).diffs.map((d) => [d.path, d.kind]), [["Kept/Inner/", "missing"], ["Moved/", "extra"]]);
  const to = join(tmp(), "g");
  copyCompared(a, to, cmp());
  assert.ok(existsSync(join(to, "Kept/Inner")) && compareTrees(a, to, cmp()).same);
});

test("bytes must match unless a case opts in to a normalisation", () => {
  const a = tmp();
  const b = tmp();
  put(a, { "A.md": "text\n", "b.json": '{"x":1,"y":2}', "C.md": "a\r\n" });
  put(b, { "A.md": "text", "b.json": '{"y":2,"x":1}', "C.md": "a\n" });
  assert.deepEqual(compareTrees(a, b, cmp()).diffs.map((d) => d.path), ["A.md", "C.md", "b.json"]);
  assert.deepEqual(compareTrees(a, b, cmp({ normalise: ["final-newline"] })).diffs.map((d) => d.path), ["b.json"]);
  assert.deepEqual(compareTrees(a, b, cmp({ normalise: ["json-key-order"] })).diffs.map((d) => d.path), ["A.md", "C.md"]);
});

test("observations compare by value, and a missing side differs", () => {
  assert.ok(compareObservations({ w: { words: 2, characters: 9 } }, { w: { characters: 9, words: 2 } }, "all").same);
  assert.deepEqual(compareObservations({ w: 1 }, { w: 2 }, "all").diffs, [{ name: "w", want: 1, got: 2 }]);
  assert.equal(compareObservations({ w: 1 }, {}, "all").same, false);
  assert.equal(compareObservations({}, { w: 1 }, "all").same, false);
  assert.ok(compareObservations({ w: 1, v: 1 }, { w: 1, v: 2 }, ["w"]).same);
  assert.equal(compareObservations({}, {}, ["w"]).same, false, "a named observation neither side has");
  assert.ok(compareObservations({ w: 1 }, { w: 2 }, "none").same);
  assert.equal(compareObservations({ t: [["#a", 1], ["#b", 2]] }, { t: [["#b", 2], ["#a", 1]] }, "all").same, false);
});

test("vaults must be their own folder under the runs folder and clear of real vaults", () => {
  const root = tmp();
  mkdirSync(join(root, "run/x"), { recursive: true });
  assert.ok(assertSafeVault(join(root, "run/x"), { root, known: [] }).endsWith("run/x"));
  assert.throws(() => assertSafeVault(root, { root, known: [] }), /must be under/);
  assert.throws(() => assertSafeVault(tmp(), { root, known: [] }), /must be under/);
  assert.throws(() => assertSafeVault(join(root, "../escape"), { root, known: [] }), /must be under/);
  assert.ok(assertSafeVault(join(root, "run/x"), { root, known: [join(root, "run")] }), "a registered fixture inside the root is fine");
});

test("a known vault outside the runs folder that overlaps is refused", () => {
  const home = tmp();
  const root = join(home, "runs");
  mkdirSync(join(root, "v"), { recursive: true });
  assert.throws(() => assertSafeVault(join(root, "v"), { root, known: [home] }), /already has open/);
  assert.ok(assertSafeVault(join(root, "v"), { root, known: [join(home, "elsewhere")] }));
});

test("preparing a vault copies it, merges settings and drops .keep files", () => {
  const dir = tmp();
  put(dir, { "vault/A.md": "a", "vault/Empty/.keep": "", "vault/.obsidian/app.json": '{"keep":true,"x":1}' });
  const c = { root: dir, case: { settings: { "app.json": { x: 2 }, "daily-notes.json": { folder: "D" } } } };
  const to = join(tmp(), "v");
  prepareVault(c, to);
  assert.equal(readFileSync(join(to, "A.md"), "utf8"), "a");
  assert.ok(existsSync(join(to, "Empty")) && !existsSync(join(to, "Empty/.keep")));
  assert.deepEqual(JSON.parse(readFileSync(join(to, ".obsidian/app.json"), "utf8")), { keep: true, x: 2 });
  assert.deepEqual(JSON.parse(readFileSync(join(to, ".obsidian/daily-notes.json"), "utf8")), { folder: "D" });
});

test("a golden is stale once its case changes", () => {
  const cases = tmp();
  const goldens = tmp();
  put(join(cases, "c"), { "case.json": "{}", "steps.json": "[]", "vault/A.md": "a" });
  const c = { id: "c", root: join(cases, "c") };
  assert.equal(loadGolden(goldens, c).status, "skipped");
  put(join(goldens, "c"), { "meta.json": JSON.stringify({ caseHash: hashCase(c.root), obsidian: "1.14.4" }), "vault/A.md": "a", "observations.json": '{"w":1}' });
  const g = loadGolden(goldens, c);
  assert.equal(g.status, "ok");
  assert.deepEqual(g.observations, { w: 1 });
  writeFileSync(join(cases, "c/vault/A.md"), "b");
  assert.equal(loadGolden(goldens, c).status, "stale");
  put(join(cases, "c"), { "vault/A.md": "a", "vault/New.md": "" });
  assert.equal(loadGolden(goldens, c).status, "stale");
  rmSync(join(cases, "c/vault/New.md"));
  put(join(goldens, "c"), { "meta.json": JSON.stringify({ caseHash: hashCase(c.root) }) });
  renameSync(join(cases, "c/vault/A.md"), join(cases, "c/vault/B.md"));
  assert.equal(loadGolden(goldens, c).status, "stale", "a file renamed with the same bytes");
});

test("outline depths count from the shallowest heading", () => {
  assert.deepEqual(outlineDepths([[2, "a"], [3, "b"], [2, "c"], [4, "d"]]), [[0, "a"], [1, "b"], [0, "c"], [2, "d"]]);
  assert.deepEqual(outlineDepths([]), []);
});

test("the CLI parsers read the shapes the CLI prints and skip the rest", () => {
  assert.equal(parse.count("17\n"), 17);
  assert.throws(() => parse.count("words: 17"), Skip);
  assert.deepEqual(parse.backlinks('[{"file":"b.md","count":"2"},{"file":"a.md","count":1}]'), [["a.md", 1], ["b.md", 2]]);
  assert.deepEqual(parse.backlinks("No backlinks found.\n"), []);
  assert.throws(() => parse.backlinks("a.md\t1"), Skip);
  assert.throws(() => parse.backlinks('[{"file":"a.md"}]'), Skip);
  assert.throws(() => parse.backlinks('[{"file":"a.md","count":"two"}]'), Skip);
  assert.throws(() => parse.backlinks('{"file":"a.md","count":1}'), Skip);
  assert.deepEqual(parse.outline('[{"level":2,"heading":"A","line":1},{"level":3,"heading":"B","line":3},{"level":2,"heading":"C","line":5}]'), [[0, "A"], [1, "B"], [0, "C"]]);
  assert.deepEqual(parse.outline("No headings found."), []);
  assert.throws(() => parse.outline('[{"level":"2","heading":"A"}]'), Skip);
  assert.deepEqual(parse.tags('[{"tag":"#b","count":"2"},{"tag":"#a","count":"1"}]'), [["#a", 1], ["#b", 2]]);
  assert.deepEqual(parse.tags("No tags found."), []);
  assert.throws(() => parse.tags('[{"tag":"a","count":"1"}]'), Skip);
  assert.equal(parse.search('["b.md","a.md","a.md"]'), 2);
  assert.equal(parse.search("No matches found."), 0);
  assert.throws(() => parse.search('[{"path":"a.md"}]'), Skip);
  assert.throws(() => parse.search("Error: something"), Skip);
});

test("unresolved sources are split against the vault's files", () => {
  const files = parse.files("A.md\nFolder/C.md\nD, with comma.md\nX.md\n");
  const out = JSON.stringify([
    { link: "Nowhere", count: "2", sources: "Folder/C.md, D, with comma.md" },
    { link: "Y", count: "2", sources: "X.md" },
  ]);
  assert.deepEqual(parse.unresolved(out, files), [["D, with comma.md", "Nowhere"], ["Folder/C.md", "Nowhere"], ["X.md", "Y"]]);
  assert.deepEqual(parse.unresolved("No unresolved links found.", files), []);
  assert.throws(() => parse.unresolved('[{"link":"Y","sources":"Gone.md"}]', files), Skip);
  assert.throws(() => parse.unresolved('[{"link":"Y","sources":["X.md"]}]', files), Skip);
  const both = parse.files("a.md\nb.md\na.md, b.md\n");
  assert.throws(() => parse.unresolved('[{"link":"Y","sources":"a.md, b.md"}]', both), /can't tell/);
  assert.deepEqual(parse.files("No files found."), new Set());
});

test("the CLI driver puts vault= first and treats printed errors as failures", () => {
  const dir = tmp();
  const bin = join(dir, "obsidian");
  writeFileSync(bin, '#!/bin/sh\nif [ -n "$FAKE_OUT" ]; then printf "%s" "$FAKE_OUT"; else printf "%s|" "$@"; fi\n', { mode: 0o755 });
  process.env.PARITY_OBSIDIAN_CLI = bin;
  try {
    assert.equal(cliTest.cli("fx", "search", { query: "two words" }, ["total"]), "vault=fx|search|query=two words|total|");
    process.env.FAKE_OUT = "17\n";
    assert.equal(cliTest.cli("fx", "wordcount", { path: "a.md" }, ["words"]), "17\n");
    for (const out of ['Error: File "a.md" not found.', "Vault not found."]) {
      process.env.FAKE_OUT = out;
      assert.throws(() => cliTest.cli("fx", "wordcount"), Skip);
    }
    for (const cmd of ["eval", "devtools", "dev:dom"]) assert.throws(() => cliTest.cli("fx", cmd), /not allowed/);
    cliTest.expect("Created: New.md\n", "Created: New.md");
    assert.throws(() => cliTest.expect("Created: New 1.md\n", "Created: New.md"), Skip);
  } finally {
    delete process.env.PARITY_OBSIDIAN_CLI;
    delete process.env.FAKE_OUT;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settling waits for each note's own tag to arrive and then leave", async () => {
  const notes = [{ rel: "a.md", bytes: Buffer.from("---\nt: 1\n---\nA") }, { rel: "b.md", bytes: Buffer.from("B") }];
  const disk = new Map();
  const index = new Map();
  let t = 0;
  const log = [];
  const clock = { now: () => t, wait: async (ms) => void (t += ms) };
  // Stands still for a long spell, then reads one note at a time.
  const tags = () => {
    if (t >= 1000) for (const [rel, text] of disk) if (rel === "b.md" || t >= 1500) index.set(rel, text);
    // Only line 1 counts: anything lower could sit in a fence or a comment the note leaves open.
    return new Set([...index.values()].flatMap((x) => x.match(/^#zzsettle\w+/) ?? []));
  };
  await cliTest.settleIndex({ notes, nonce: "x", limit: 9000, ...clock, tags, put: (rel, b) => (disk.set(rel, b.toString()), log.push([t, rel])) });
  assert.ok(t >= 1500, `returned at ${t}, before the index got there`);
  assert.equal(disk.get("a.md"), "---\nt: 1\n---\nA");
  assert.equal(disk.get("b.md"), "B");
  assert.equal(log.length, 4);
  assert.ok(log.slice(2).every(([at]) => at >= 1500), "real text went back before both tags showed");
  assert.deepEqual([...tags()], []);
});

test("settling gives up with an error instead of letting a golden through", async () => {
  let t = 0;
  const base = { notes: [{ rel: "a.md", bytes: Buffer.from("A") }], nonce: "x", limit: 500, now: () => t, wait: async (ms) => void (t += ms), put: () => {} };
  await assert.rejects(cliTest.settleIndex({ ...base, tags: () => new Set() }), /hasn't read these notes: 1, a\.md/);
  t = 0;
  await assert.rejects(cliTest.settleIndex({ ...base, tags: () => new Set(["#zzsettlexn0"]) }), /still holds these settle tags: 1, #zzsettlexn0/);
  // A run stopped midway left its tags in the index, even with no notes in this case.
  t = 0;
  await assert.rejects(cliTest.settleIndex({ ...base, notes: [], tags: () => new Set(["#keep", "#zzsettleoldn3"]) }), /zzsettleoldn3/);
  await cliTest.settleIndex({ ...base, notes: [], tags: () => new Set(["#keep"]) });
});

test("steady holds out for a value that stops changing", async () => {
  let t = 0;
  const clock = { now: () => t, wait: async (ms) => void (t += ms) };
  const read = () => (t < 900 ? `v${Math.floor(t / 300)}` : "final");
  assert.equal(await cliTest.steady(read, { hold: 400, every: 100, limit: 5000, ...clock }), "final");
  assert.ok(t >= 1300);
  t = 0;
  await assert.rejects(cliTest.steady(() => String(t), { hold: 400, every: 100, limit: 500, ...clock }), /still changing/);
});

test("a client that ignores SIGTERM can't hold the run forever", () => {
  const dir = tmp();
  const bin = join(dir, "obsidian");
  writeFileSync(bin, `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nsetTimeout(() => {}, 8000);\n`, { mode: 0o755 });
  process.env.PARITY_OBSIDIAN_CLI = bin;
  // Long enough for the client to reach its handler before the signal comes.
  process.env.PARITY_OBSIDIAN_TIMEOUT_MS = "2000";
  const t0 = Date.now();
  try {
    assert.throws(() => cliTest.cli("fx", "tags"), /didn't answer in 2s/);
    assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
  } finally {
    delete process.env.PARITY_OBSIDIAN_CLI;
    delete process.env.PARITY_OBSIDIAN_TIMEOUT_MS;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the manual checklist says what to do with each step", () => {
  assert.match(say({ do: "rename", path: "A.md", to: "F/B.md" }), /"A\.md".*"F\/B\.md"/);
  assert.match(say({ do: "type", path: "A.md", at: { line: 2, ch: 3 }, text: "a\nb" }), /line 3, after 3 characters[\s\S]*a⏎/);
  assert.match(say({ do: "key", path: "A.md", at: "end", keys: "Mod-b" }), /very end.*Cmd-b/);
  assert.match(say({ do: "observe", name: "n", what: "search", query: "x y" }), /how many files.*x y/);
  assert.match(say({ do: "wait", note: "let it save" }), /2 seconds\. \(let it save\)/);
});
