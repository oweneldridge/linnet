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
import { _test as cliTest, cliPath, parse, sameFileList } from "./drivers/cli.mjs";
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

test("an answer step names the button to click", () => {
  validateCase("a-case", base({ steps: [{ do: "answer", button: "Cancel", note: "for a person" }] }));
  rejects(base({ steps: [{ do: "answer" }] }), /needs "button"/);
  for (const bad of ["", "  ", 3, ["OK"]]) rejects(base({ steps: [{ do: "answer", button: bad }] }), /button must be/);
  rejects(base({ steps: [{ do: "answer", button: "OK", path: "A.md" }] }), /doesn't take "path"/);
});

const sel = (from, to, path = "A.md") => ({ do: "select", path, from, to });
const lc = (line, ch) => ({ line, ch });

test("select names a forward range in one note", () => {
  validateCase("a-case", base({ steps: [sel(lc(0, 0), lc(3, 8))] }));
  validateCase("a-case", base({ steps: [sel(lc(0, 2), lc(0, 3))] }));
  validateCase("a-case", base({ steps: [{ do: "select", path: "A.md", ranges: [{ from: lc(0, 0), to: lc(0, 3) }] }] }));
  validateCase("a-case", base({ steps: [{ do: "select", path: "A.md", ranges: [{ from: lc(0, 0), to: lc(0, 3) }, { from: lc(1, 2), to: lc(1, 5) }] }] }));
  rejects(base({ steps: [sel(lc(0, 2), lc(0, 2))] }), /to must come after from/);
  rejects(base({ steps: [sel(lc(1, 0), lc(0, 5))] }), /to must come after from/);
  for (const bad of ["end", "caret", { line: 0 }, { line: -1, ch: 0 }]) {
    rejects(base({ steps: [sel(bad, lc(9, 9))] }), /from must be \{ line, ch \}/);
    rejects(base({ steps: [sel(lc(0, 0), bad)] }), /to must be \{ line, ch \}/);
  }
  rejects(base({ steps: [{ ...sel(lc(0, 0), lc(0, 1)), at: "end" }] }), /doesn't take "at"/);
  rejects(base({ steps: [{ do: "select", path: "A.md" }] }), /from and to, or ranges/);
  rejects(base({ steps: [{ do: "select", path: "A.md", from: lc(0, 0), to: lc(0, 3), ranges: [{ from: lc(1, 0), to: lc(1, 2) }] }] }), /not both/);
  rejects(base({ steps: [{ do: "select", path: "A.md", ranges: [] }] }), /ranges must be a non-empty list/);
  rejects(base({ steps: [{ do: "select", path: "A.md", ranges: [{ from: lc(0, 0), to: lc(0, 5) }, { from: lc(0, 3), to: lc(0, 8) }] }] }), /in order and not overlap/);
  rejects(base({ steps: [{ do: "select", path: "A.md", ranges: [{ from: lc(0, 0), to: lc(0, 3) }, { from: lc(0, 3), to: lc(0, 6) }] }] }), /in order and not overlap/);
  rejects(base({ steps: [{ do: "select", path: "A.md", ranges: [{ from: lc(0, 0), to: lc(0, 3), extra: 1 }] }] }), /doesn't take "extra"/);
});

test("select-files names one or more unique explorer paths and doesn't satisfy at caret", () => {
  validateCase("a-case", base({ steps: [{ do: "select-files", paths: ["A.md", "F/B.md"] }] }));
  rejects(base({ steps: [{ do: "select-files", paths: [] }] }), /paths must be a non-empty list/);
  rejects(base({ steps: [{ do: "select-files", paths: ["A.md", "A.md"] }] }), /duplicate path/);
  rejects(base({ steps: [{ do: "select-files", paths: ["../A.md"] }] }), /vault-relative/);
  rejects(base({ steps: [{ do: "select-files", paths: ["A.md"] }, { do: "key", path: "A.md", at: "caret", keys: "Mod-b" }] }), /"caret" needs a select, type, key or paste/);
});

test("at caret carries on from the step right before it, in the same note", () => {
  const s = sel(lc(0, 0), lc(0, 3));
  validateCase("a-case", base({ steps: [s, { do: "key", path: "A.md", at: "caret", keys: "Mod-b" }, { do: "wait" }, { do: "type", path: "A.md", at: "caret", text: "Z" }] }));
  validateCase("a-case", base({ steps: [{ do: "select", path: "A.md", ranges: [{ from: lc(0, 0), to: lc(0, 3) }, { from: lc(1, 0), to: lc(1, 2) }] }, { do: "key", path: "A.md", at: "caret", keys: "Mod-b" }] }));
  validateCase("a-case", base({ steps: [{ do: "paste", path: "A.md", at: lc(0, 0), text: "x", html: "<b>x</b>" }, { do: "paste", path: "A.md", at: "caret", text: "y" }] }));
  const needs = /"caret" needs a select, type, key or paste in A\.md right before it/;
  rejects(base({ steps: [{ do: "key", path: "A.md", at: "caret", keys: "Mod-b" }] }), needs);
  rejects(base({ steps: [{ do: "wait" }, { do: "type", path: "A.md", at: "caret", text: "Z" }] }), needs);
  rejects(base({ steps: [sel(lc(0, 0), lc(0, 3), "B.md"), { do: "key", path: "A.md", at: "caret", keys: "Mod-b" }] }), needs);
  rejects(base({ steps: [s, { do: "observe", name: "n", what: "words", path: "A.md" }, { do: "key", path: "A.md", at: "caret", keys: "Mod-b" }] }), needs);
  rejects(base({ steps: [s, { do: "command", name: "Toggle bold", path: "A.md" }, { do: "key", path: "A.md", at: "caret", keys: "Mod-b" }] }), needs);
});

test("paste takes text, and HTML or plain if asked", () => {
  validateCase("a-case", base({ steps: [{ do: "paste", path: "A.md", at: "end", text: "x\ny" }] }));
  validateCase("a-case", base({ steps: [{ do: "paste", path: "A.md", at: lc(1, 2), text: "x", html: "<p>x</p>", plain: true }] }));
  rejects(base({ steps: [{ do: "paste", path: "A.md", at: "end" }] }), /needs "text"/);
  rejects(base({ steps: [{ do: "paste", path: "A.md", at: "end", text: 3 }] }), /text must be text/);
  rejects(base({ steps: [{ do: "paste", path: "A.md", at: "end", text: "x", html: 1 }] }), /html must be text/);
  rejects(base({ steps: [{ do: "paste", path: "A.md", at: "end", text: "x", plain: "yes" }] }), /plain must be true/);
  rejects(base({ steps: [{ do: "paste", path: "A.md", at: "end", text: "x", plain: false }] }), /plain must be true/);
});

test("observe steps name a known probe with the arguments it takes", () => {
  rejects(base({ steps: [{ do: "observe", name: "n", what: "colour" }] }), /unknown probe/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "words" }] }), /needs "path"/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "unresolved", path: "A.md" }] }), /doesn't take "path"/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "search" }] }), /needs "query"/);
  rejects(base({ steps: [{ do: "observe", name: "n", what: "words", path: "A.md", query: "x" }] }), /doesn't take "query"/);
  validateCase("a-case", base({ steps: [{ do: "observe", name: "bar", what: "status-bar" }] }));
  validateCase("a-case", base({ steps: [{ do: "observe", name: "bar", what: "status-bar", path: "A.md" }] }));
  rejects(base({ steps: [{ do: "observe", name: "bar", what: "status-bar", query: "x" }] }), /doesn't take "query"/);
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
  put(b, { "A.md": "same", "B.md": "two", "New.md": "y", ".obsidian/app.json": '{"x":1}', ".linnet/s.json": "{}", ".basalt/legacy.json": "{}" });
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
  assert.ok(compareObservations({ w: 1, x: 2 }, { x: 2 }, "all", { w: "no panel" }).same);
  assert.equal(compareObservations({ w: 1, x: 2 }, { x: 3 }, "all", { w: "no panel" }).same, false);
  assert.ok(compareObservations({ w: 1 }, {}, ["w"], { w: "no panel" }).same);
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

test("settling waits for each file's own mark to arrive and then leave", async () => {
  const canvas = JSON.stringify({ nodes: [{ id: "a", type: "text", text: "[[Target]]" }], edges: [], extra: 1 }, null, "\t");
  const files = [
    { rel: "a.md", bytes: Buffer.from("---\nt: 1\n---\nA") },
    { rel: "b.md", bytes: Buffer.from("```\nopen fence") },
    { rel: "c.canvas", bytes: Buffer.from(canvas) },
    { rel: "d.png", bytes: Buffer.from("not read") },
  ];
  const disk = new Map();
  const index = new Map();
  let t = 0;
  const log = [];
  const clock = { now: () => t, wait: async (ms) => void (t += ms) };
  // Stands still for a long spell, then reads the canvas last.
  const marks = () => {
    if (t >= 1000) for (const [rel, text] of disk) if (rel !== "c.canvas" || t >= 1500) index.set(rel, text);
    const onLine1 = [...index.entries()].filter(([r]) => r.endsWith(".md")).flatMap(([, x]) => x.match(/^#(zzsettle\w+)/)?.[1] ?? []);
    const inCards = [...index.entries()].filter(([r]) => r.endsWith(".canvas")).flatMap(([, x]) => x.match(/\[\[(zzsettle\w+)\]\]/)?.[1] ?? []);
    return new Set([...onLine1, ...inCards]);
  };
  await cliTest.settleIndex({ files, nonce: "x", limit: 9000, ...clock, marks, put: (rel, b) => (disk.set(rel, b.toString()), log.push([t, rel])) });
  assert.ok(t >= 1500, `returned at ${t}, before the index got there`);
  assert.equal(disk.get("a.md"), "---\nt: 1\n---\nA");
  assert.equal(disk.get("b.md"), "```\nopen fence");
  assert.equal(disk.get("c.canvas"), canvas, "the canvas's exact bytes go back");
  assert.ok(!disk.has("d.png"), "a file with no way to mark it is left alone");
  assert.equal(log.length, 6);
  assert.ok(log.slice(3).every(([at]) => at >= 1500), "real text went back before every mark showed");
  assert.deepEqual([...marks()], []);
});

test("a window that stopped reading canvases gets one reload, and only for canvases", async () => {
  let t = 0;
  const clock = { now: () => t, wait: async (ms) => void (t += ms) };
  const canvas = { rel: "c.canvas", bytes: Buffer.from('{"nodes":[]}') };
  const note = { rel: "a.md", bytes: Buffer.from("A") };
  // Notes get read, the canvas doesn't until the reload.
  let reloads = 0;
  let wedged = true;
  let phase = 0;
  const seen = (ids) => () => new Set(phase === 0 ? ids : []);
  await cliTest.settleIndex({
    files: [note, canvas],
    nonce: "x",
    limit: 60000,
    recoverAfter: 2000,
    ...clock,
    recover: async () => {
      reloads++;
      wedged = false;
    },
    put: () => void (phase = wedged ? 0 : 1),
    marks: () => (wedged ? seen(["zzsettlexn0"])() : phase === 0 ? new Set(["zzsettlexn0", "zzsettlexn1"]) : new Set()),
  }).catch(() => {});
  assert.equal(reloads, 1);
  // Notes still unread at the same age are slow, not stuck, so no reload.
  t = 0;
  let noteReloads = 0;
  await assert.rejects(
    cliTest.settleIndex({ files: [note], nonce: "x", limit: 5000, recoverAfter: 1000, ...clock, recover: async () => void noteReloads++, put: () => {}, marks: () => new Set() }),
    /hasn't read/,
  );
  assert.equal(noteReloads, 0);
  // It doesn't reload again and again: a second stall ends in the error.
  t = 0;
  let again = 0;
  await assert.rejects(
    cliTest.settleIndex({ files: [canvas], nonce: "x", limit: 5000, recoverAfter: 1000, ...clock, recover: async () => void again++, put: () => {}, marks: () => new Set() }),
    /hasn't read these files: 1, c\.canvas/,
  );
  assert.equal(again, 1);
});

test("a canvas that can't be parsed can't be marked", () => {
  for (const bad of ["{ cut off", "[]", '{"nodes":{}}']) assert.equal(cliTest.markFor({ rel: "x.canvas", bytes: Buffer.from(bad) }, "m"), null);
  const good = JSON.parse(cliTest.markFor({ rel: "x.canvas", bytes: Buffer.from('{"nodes":[],"edges":[]}') }, "m").toString());
  assert.equal(good.nodes[0].text, "[[m]]");
  assert.deepEqual(good.edges, []);
});

test("settling gives up with an error instead of letting a golden through", async () => {
  let t = 0;
  const base = { files: [{ rel: "a.md", bytes: Buffer.from("A") }], nonce: "x", limit: 500, now: () => t, wait: async (ms) => void (t += ms), put: () => {} };
  await assert.rejects(cliTest.settleIndex({ ...base, marks: () => new Set() }), /hasn't read these files: 1, a\.md/);
  t = 0;
  await assert.rejects(cliTest.settleIndex({ ...base, marks: () => new Set(["zzsettlexn0"]) }), /still holds these settle marks: 1, zzsettlexn0/);
  // A run stopped midway left its marks in the index, even with nothing to mark in this case.
  t = 0;
  await assert.rejects(cliTest.settleIndex({ ...base, files: [], marks: () => new Set(["zzsettleoldn3"]) }), /zzsettleoldn3/);
  await cliTest.settleIndex({ ...base, files: [], marks: () => new Set() });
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

test("a read that never gets its answer is asked again, and a write isn't", () => {
  const dir = tmp();
  const bin = join(dir, "obsidian");
  const count = join(dir, "count");
  // The first call in a run hangs, as a client sometimes does while others are answered.
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const n = fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)}, "utf8")) : 0;
fs.writeFileSync(${JSON.stringify(count)}, String(n + 1));
if (n === 0) setTimeout(() => {}, 8000); else process.stdout.write("answered\\n");
`, { mode: 0o755 });
  process.env.PARITY_OBSIDIAN_CLI = bin;
  process.env.PARITY_OBSIDIAN_READ_TIMEOUT_MS = "1500";
  process.env.PARITY_OBSIDIAN_TIMEOUT_MS = "1500";
  try {
    assert.equal(cliTest.cli("fx", "tags", { format: "json" }, ["counts"]), "answered\n");
    assert.equal(readFileSync(count, "utf8"), "2");
    // A write that timed out may still land, so it stops the run rather than going twice.
    rmSync(count);
    assert.throws(() => cliTest.cli("fx", "rename", { path: "a.md", name: "b" }), /didn't answer/);
    assert.equal(readFileSync(count, "utf8"), "1");
  } finally {
    cliTest.unstick();
    delete process.env.PARITY_OBSIDIAN_CLI;
    delete process.env.PARITY_OBSIDIAN_READ_TIMEOUT_MS;
    delete process.env.PARITY_OBSIDIAN_TIMEOUT_MS;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a write with a lost reply counts if the disk shows it landed, and stops the run if not", async () => {
  const dir = tmp();
  const bin = join(dir, "obsidian");
  writeFileSync(bin, `#!${process.execPath}\nsetTimeout(() => {}, 8000);\n`, { mode: 0o755 });
  process.env.PARITY_OBSIDIAN_CLI = bin;
  process.env.PARITY_OBSIDIAN_TIMEOUT_MS = "1500";
  let t = 0;
  const clock = { now: () => t, wait: async (ms) => void (t += ms), grace: 1000 };
  const hangs = () => cliTest.cli("fx", "rename", { path: "a.md", name: "b" });
  const fail = () => assert.fail("no reply to check");
  const quiet = process.stderr.write;
  process.stderr.write = () => true;
  try {
    let tries = 0;
    await cliTest.write(hangs, () => ++tries > 2, fail, clock);
    assert.equal(tries, 3);
    delete process.env.PARITY_OBSIDIAN_CLI;
    process.env.PARITY_OBSIDIAN_CLI = "/bin/echo";
    assert.ok(cliTest.cli("fx", "rename").includes("vault=fx"), "the run stopped though the write landed");
    process.env.PARITY_OBSIDIAN_CLI = bin;
    t = 0;
    await assert.rejects(cliTest.write(hangs, () => false, fail, clock), /didn't answer/);
    assert.throws(() => cliTest.cli("fx", "tags"), /didn't answer/);
    cliTest.unstick();
    // A reply that does come is still checked, and an ordinary failure isn't excused.
    await assert.rejects(cliTest.write(() => "Created: x 1.md", () => true, (o) => cliTest.expect(o, "Created: x.md"), clock), Skip);
    await assert.rejects(cliTest.write(() => { throw new Skip("no such file"); }, () => true, fail, clock), Skip);
  } finally {
    process.stderr.write = quiet;
    cliTest.unstick();
    delete process.env.PARITY_OBSIDIAN_CLI;
    delete process.env.PARITY_OBSIDIAN_TIMEOUT_MS;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one lost answer costs a case, and two in a row stop the run", async () => {
  const dir = tmp();
  const bin = join(dir, "obsidian");
  writeFileSync(bin, `#!${process.execPath}\nsetTimeout(() => {}, 8000);\n`, { mode: 0o755 });
  process.env.PARITY_OBSIDIAN_CLI = bin;
  process.env.PARITY_OBSIDIAN_TIMEOUT_MS = "1500";
  const quiet = process.stderr.write;
  process.stderr.write = () => true;
  let reloads = 0;
  const reloadWindow = async () => void reloads++;
  const stall = () => assert.throws(() => cliTest.cli("fx", "command", { id: "x" }), /didn't answer/);
  try {
    await cliTest.afterStall("fx", reloadWindow);
    assert.equal(reloads, 0, "nothing stalled, so nothing to reload");
    stall();
    await cliTest.afterStall("fx", reloadWindow);
    assert.equal(reloads, 1);
    assert.equal(cliTest.stuckNow(), null, "the next case should run");
    stall();
    await cliTest.afterStall("fx", reloadWindow);
    assert.equal(reloads, 1);
    assert.match(cliTest.stuckNow(), /didn't answer/, "two in a row should stop the run");
  } finally {
    process.stderr.write = quiet;
    cliTest.unstick();
    cliTest.resetStalls();
    delete process.env.PARITY_OBSIDIAN_CLI;
    delete process.env.PARITY_OBSIDIAN_TIMEOUT_MS;
    rmSync(dir, { recursive: true, force: true });
  }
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
    assert.throws(() => cliTest.cli("fx", "rename"), /didn't answer in 2s/);
    assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
  } finally {
    cliTest.unstick();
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
  assert.match(say({ do: "answer", button: "Cancel" }), /Click "Cancel" in the dialog/);
  assert.match(say({ do: "select", path: "A.md", from: { line: 0, ch: 2 }, to: { line: 3, ch: 8 } }), /Open "A\.md" and select from line 1, after 2 characters, to line 4, after 8 characters/);
  assert.match(say({ do: "key", path: "A.md", at: "caret", keys: "Mod-b" }), /In "A\.md", leave the caret or selection where the last step left it, and press Cmd-b/);
  assert.match(say({ do: "type", path: "A.md", at: "caret", text: "Z" }), /In "A\.md", leave the caret or selection where the last step left it, and type exactly/);
  assert.match(say({ do: "paste", path: "A.md", at: "end", text: "x", html: "<b>x</b>" }), /as HTML[\s\S]*<b>x<\/b>[\s\S]*very end[\s\S]*press Cmd-V\./);
  assert.match(say({ do: "paste", path: "A.md", at: "end", text: "x", html: "<b>x</b>", plain: true }), /press Cmd-Shift-V/);
  assert.match(say({ do: "paste", path: "A.md", at: "caret", text: "x\ny" }), /as plain text[\s\S]*\| x\n\s+\| y[\s\S]*where the last step left it/);
  assert.match(say({ do: "select", path: "A.md", ranges: [{ from: { line: 0, ch: 0 }, to: { line: 0, ch: 3 } }, { from: { line: 1, ch: 2 }, to: { line: 1, ch: 5 } }] }), /make these selections \(Option-drag[\s\S]*from line 1, after 0 characters, to line 1, after 3 characters; from line 2, after 2 characters, to line 2, after 5 characters/);
  assert.match(say({ do: "select-files", paths: ["A.md", "F/B.md"] }), /file explorer, select "A\.md", "F\/B\.md" \(Option-click/);
  assert.match(say({ do: "observe", name: "bar", what: "status-bar" }), /status bar items currently shown/);
  assert.match(say({ do: "observe", name: "bar", what: "status-bar", path: "A.md" }), /status bar items shown for "A\.md"/);
});

test("CLI file comparison and probes normalise NFD disk paths to NFC", () => {
  const nfd = "e\u0301te\u0301.md";
  const nfc = "\u00e9t\u00e9.md";
  assert.equal(cliPath(nfd), nfc);
  assert.equal(sameFileList(["Src.md", nfd], parse.files(`Src.md\n${nfc}\n`)), true);
  assert.equal(sameFileList(["Src.md", nfd], parse.files("Src.md\n")), false);

  const calls = [];
  const stub = (vault, command, args, flags = []) => {
    calls.push([vault, command, args, flags]);
    if (command === "wordcount") return "1\n";
    if (command === "backlinks") return '[{"file":"Src.md","count":"1"}]';
    if (command === "outline") return '[{"level":1,"heading":"H"}]';
    if (command === "tags") return '[{"tag":"#t","count":"1"}]';
    throw new Error(`unexpected ${command}`);
  };
  assert.deepEqual(cliTest.probe(stub, "fx", { what: "words", path: nfd }), { words: 1, characters: 1 });
  assert.deepEqual(cliTest.probe(stub, "fx", { what: "backlinks", path: nfd }), [["Src.md", 1]]);
  assert.deepEqual(cliTest.probe(stub, "fx", { what: "outline", path: nfd }), [[0, "H"]]);
  assert.deepEqual(cliTest.probe(stub, "fx", { what: "tags", path: nfd }), [["#t", 1]]);
  for (const [, cmd, args] of calls) {
    assert.equal(args.path, nfc, `${cmd} should pass NFC path`);
  }
});
