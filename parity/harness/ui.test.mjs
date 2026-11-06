// node --test parity/harness/ui.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version as cliVersion } from "./drivers/cli.mjs";
import { _test as uiTest } from "./drivers/ui.mjs";
import { Skip } from "./lib.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "parity-ui-"));

// Every call the UI driver makes to osascript, through a fake that can refuse.
function fakeOsascript(fn) {
  const dir = tmp();
  const log = join(dir, "log");
  const bin = join(dir, "osascript");
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const [script, ...args] = process.argv.slice(3);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ script, args }) + "\\n");
const deny = process.env.FAKE_DENY;
if (deny && script.includes("frontmost")) { process.stderr.write("execution error: " + deny + " (-2700)"); process.exit(1); }
`, { mode: 0o755 });
  process.env.PARITY_OSASCRIPT = bin;
  cliVersion.cached = "1.14.5 (installer 1.14.4)";
  uiTest.reset();
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  try {
    return fn(calls);
  } finally {
    delete process.env.PARITY_OSASCRIPT;
    delete process.env.FAKE_DENY;
    uiTest.reset();
    rmSync(dir, { recursive: true, force: true });
  }
}
const pressesReturn = (s) => s.includes("key code 36");
const isChord = (s) => s.includes(" using {");
const guardedFirst = (s, action) => s.includes("frontmost is true") && s.indexOf("frontmost is true") < s.indexOf(action);

test("every Return and every Cmd chord checks the frontmost app in the same call", () => {
  fakeOsascript((calls) => {
    for (const k of ["Enter", "Return", "Mod-b", "Mod-Shift-k", "Ctrl-c", "Alt-x", "Mod-ArrowUp", "Shift-Mod-ArrowUp", "Mod-Enter"]) uiTest.press(k);
    const all = calls();
    assert.equal(all.length, 9);
    for (const { script } of all) {
      const action = pressesReturn(script) ? "key code 36" : isChord(script) ? " using {" : assert.fail(script);
      assert.ok(guardedFirst(script, action), `no check before: ${script}`);
    }
  });
});

test("keys with no Return and no modifier go without the check", () => {
  fakeOsascript((calls) => {
    for (const k of ["Tab", "Escape", "ArrowDown", "Backspace", "a"]) uiTest.press(k);
    for (const { script } of calls()) assert.ok(!script.includes("frontmost is true"), script);
  });
});

test("a newline typed in text is a checked Return, and never reaches keystroke", () => {
  fakeOsascript((calls) => {
    uiTest.type("one\n\ntwo\tthree\n");
    const all = calls();
    assert.equal(all.filter((c) => pressesReturn(c.script)).length, 3);
    for (const c of all.filter((c) => pressesReturn(c.script))) assert.ok(guardedFirst(c.script, "key code 36"));
    const typed = all.filter((c) => c.script.includes("keystroke")).map((c) => c.args[1]);
    assert.deepEqual(typed, ["one", "two", "three"]);
    for (const t of typed) assert.ok(!/[\r\n]/.test(t));
    assert.ok(all.at(-1).script.includes("return frontApp"), "keys went unchecked at the end");
  });
});

test("text that can't be typed for certain skips, and sends nothing", () => {
  fakeOsascript((calls) => {
    assert.throws(() => uiTest.type("caf\u00e9"), Skip);
    assert.throws(() => uiTest.type("a\rb"), Skip);
    assert.equal(calls().length, 0);
  });
});

test("a refused check stops the run, and no later key is sent", () => {
  fakeOsascript((calls) => {
    process.env.FAKE_DENY = "the frontmost app is Terminal, not Obsidian";
    assert.throws(() => uiTest.press("Enter"), /stopped the run: the frontmost app is Terminal, not Obsidian/);
    const sent = calls().length;
    delete process.env.FAKE_DENY;
    for (const k of ["Enter", "Mod-p", "Tab", "a"]) assert.throws(() => uiTest.press(k), /stopped the run/);
    assert.throws(() => uiTest.type("x"), /stopped the run/);
    assert.equal(calls().length, sent, "a key went out after the stop");
  });
});

test("the check fails closed when Obsidian lists no windows", () => {
  assert.match(uiTest.GUARD, /count of names\) is 0 then error/);
  assert.ok(uiTest.GUARD.indexOf("count of names") < uiTest.GUARD.indexOf("repeat with"));
});

test("text runs join by where they sit on the page", () => {
  const line = (y, ...parts) => {
    let x = 0;
    return parts.map((text) => {
      const w = text.length * 8;
      const r = { text, x, y, w, h: 20 };
      x += w;
      return r;
    });
  };
  assert.equal(uiTest.joinRuns([...line(0, "first line"), ...line(25, "second ", "bold", " and ", "alias")]), "first line second bold and alias");
  assert.equal(uiTest.joinRuns(line(0, "a", "b")), "ab");
  // Table cells share a line with a gap between them.
  assert.equal(uiTest.joinRuns([{ text: "a", x: 0, y: 0, w: 8, h: 20 }, { text: "b", x: 100, y: 0, w: 8, h: 20 }]), "a b");
  // A bigger run on the same line still counts as that line.
  assert.equal(uiTest.joinRuns([{ text: "x", x: 0, y: 4, w: 8, h: 16 }, { text: "y", x: 8, y: 0, w: 8, h: 24 }]), "xy");
  assert.equal(uiTest.joinRuns([{ text: "\u200b", x: 0, y: 0, w: 0, h: 20 }, { text: "  a   b ", x: 0, y: 30, w: 50, h: 20 }]), "a b");
  assert.equal(uiTest.joinRuns([]), "");
});

test("a chord the driver can't read skips instead of guessing", () => {
  assert.deepEqual(uiTest.parseChord("Mod-b"), { key: "b", mods: ["command down"] });
  assert.deepEqual(uiTest.parseChord("Mod-Shift-Enter"), { key: "Enter", mods: ["command down", "shift down"] });
  assert.deepEqual(uiTest.parseChord("Mod--"), { key: "-", mods: ["command down"] });
  assert.throws(() => uiTest.parseChord("Hyper-b"), Skip);
  assert.throws(() => uiTest.parseChord("F19"), Skip);
});

test("the UI driver's scripts compile", { skip: process.platform !== "darwin" }, () => {
  const dir = tmp();
  try {
    for (const [i, action] of ["key code 36", "keystroke (item 2 of argv) using {command down, shift down}", "return frontApp"].entries()) {
      execFileSync("osacompile", ["-o", join(dir, `${i}.scpt`), "-e", uiTest.script(action, true)]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
