// node --test parity/harness/ui.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version as cliVersion } from "./drivers/cli.mjs";
import { close as uiClose, probes as uiProbes, steps as uiSteps, _test as uiTest } from "./drivers/ui.mjs";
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
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ script, args, stdin }) + "\\n");
const deny = process.env.FAKE_DENY;
if (deny && script.includes("frontmost")) { process.stderr.write("execution error: " + deny + " (-2700)"); process.exit(1); }
if (process.env.FAKE_OUT) process.stdout.write(process.env.FAKE_OUT);
`, { mode: 0o755 });
  process.env.PARITY_OSASCRIPT = bin;
  cliVersion.cached = "1.14.5 (installer 1.14.4)";
  uiTest.reset();
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const end = () => {
    delete process.env.PARITY_OSASCRIPT;
    delete process.env.FAKE_DENY;
    delete process.env.FAKE_OUT;
    uiTest.reset();
    rmSync(dir, { recursive: true, force: true });
  };
  let out;
  try {
    out = fn(calls);
  } catch (e) {
    end();
    throw e;
  }
  if (out?.then) return out.finally(end);
  end();
  return out;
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
    for (const file of ["ui-answer.js", "ui-clipboard.js", "ui-dialogs.js", "ui-editor.js", "ui-explorer.js", "ui-mouse.js", "ui-reading.js", "ui-session.js", "ui-statusbar.js"]) {
      execFileSync("osacompile", ["-l", "JavaScript", "-o", join(dir, `${file}.scpt`), new URL(`./drivers/${file}`, import.meta.url).pathname]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const page = (...top) => ({ minimized: false, sheet: false, top: ["app-container", ...top] });

test("a scan reports what's left open by class, and never by title", () => {
  assert.deepEqual(uiTest.readScan({ windows: [page()] }), { open: [] });
  assert.deepEqual(uiTest.readScan({ windows: [page("modal-container,mod-dim")] }), { open: ["modal-container"] });
  assert.deepEqual(uiTest.readScan({ windows: [page("something-new")] }), { open: ["something-new"] });
  assert.deepEqual(uiTest.readScan({ windows: [page("notice-container")] }), { open: [] });
  assert.deepEqual(uiTest.readScan({ windows: [page("")] }), { open: ["an unnamed element"] });
  assert.deepEqual(uiTest.readScan({ windows: [{ ...page(), sheet: true }] }), { open: ["a system dialog"] });
  assert.deepEqual(uiTest.readScan({ windows: [page()], menus: 1 }), { open: ["a native menu"] });
  assert.deepEqual(uiTest.readScan({ windows: [page(), { minimized: false, sheet: false, top: null }] }), { open: ["another window"] });
  assert.deepEqual(uiTest.readScan({ windows: [{ minimized: false, sheet: false, top: ["titlebar", "vertical-tab-header"] }, page()] }), { open: ["another window"] });
});

test("a scan that can't see the page never says nothing is open", () => {
  for (const scan of [{ windows: [] }, { windows: [{ minimized: false, sheet: false, top: null }] }, { windows: [{ minimized: false, sheet: false, top: [] }] }]) {
    const r = uiTest.readScan(scan);
    assert.ok(r.blind, JSON.stringify(scan));
    assert.equal(r.open, undefined);
    assert.equal(r.final, undefined);
  }
  const min = uiTest.readScan({ windows: [{ minimized: true, sheet: false, top: null }] });
  assert.match(min.blind, /minimized/);
  assert.equal(min.final, true);
});

// Answers a scan from the list, in order. The last answer repeats.
const scans = (...answers) => {
  let i = 0;
  const look = async () => answers[Math.min(i++, answers.length - 1)];
  look.count = () => i;
  return look;
};
const reloads = () => {
  const r = async () => void r.count++;
  r.count = 0;
  return r;
};

const noButtons = () => [];

test("a case that ends with a dialog open fails, and the run goes on", async () => {
  uiTest.reset();
  await assert.rejects(uiTest.endCheck(scans({ open: ["modal-container"] }), noButtons), (e) => {
    assert.match(e.message, /modal-container/);
    assert.doesNotMatch(e.message, /stopped the run/);
    return true;
  });
  assert.equal(uiTest.haltedNow(), null);
});

test("a dialog left open is named with its buttons, so the case can say which to click", async () => {
  uiTest.reset();
  await assert.rejects(uiTest.endCheck(scans({ open: ["modal-container"] }), () => ["One", 'Say "two"']), /Its buttons: "One", "Say \\"two\\""\. Add an answer step that clicks one/);
  let listed = 0;
  await assert.rejects(uiTest.endCheck(scans({ open: ["a native menu"] }), () => [String(++listed)]), /a native menu open at its end, so nothing was recorded\. Add a step that answers it$/);
  assert.equal(listed, 0, "only dialogs have buttons to list");
  await assert.rejects(uiTest.endCheck(scans({ open: ["modal-container"] }), () => { throw new Error("System Events said no"); }), /modal-container open at its end, so nothing was recorded\. Add a step/);
  assert.equal(uiTest.haltedNow(), null);
});

const clicks = (...answers) => {
  const c = (label) => {
    c.labels.push(label);
    return answers[Math.min(c.labels.length - 1, answers.length - 1)];
  };
  c.labels = [];
  return c;
};
const clock = () => {
  let t = 0;
  return { now: () => t, wait: async (ms) => void (t += ms) };
};

test("the ui driver has an answer step", () => {
  assert.ok(uiSteps.has("answer"));
});

test("answer clicks the button once the dialog shows, then waits for it to close", async () => {
  uiTest.reset();
  const click = clicks({ pressed: true });
  const look = scans({ open: [] }, { open: ["modal-container"] }, { open: ["modal-container"] }, { open: [] });
  await uiTest.answer("Cancel", { look, click, ...clock() });
  assert.deepEqual(click.labels, ["Cancel"]);
  assert.equal(look.count(), 4);
});

test("answer with nothing asked fails after 5 s and clicks nothing", async () => {
  uiTest.reset();
  const click = clicks({ pressed: true });
  const time = clock();
  await assert.rejects(uiTest.answer("Cancel", { look: scans({ open: [] }), click, ...time }), /nothing asked for an answer within 5 s, so there was no "Cancel" to click/);
  assert.deepEqual(click.labels, []);
  assert.ok(time.now() >= 5000 && time.now() < 6000);
  assert.equal(uiTest.haltedNow(), null);
});

test("a label the dialog doesn't have fails and lists the ones it has", async () => {
  uiTest.reset();
  await assert.rejects(uiTest.answer("Nope", { look: scans({ open: ["modal-container"] }), click: clicks({ labels: ["One", "Two"] }), ...clock() }), /the dialog has no button "Nope"\. Its buttons: "One", "Two"/);
  assert.equal(uiTest.haltedNow(), null);
});

test("two buttons with the label fail rather than one being picked", async () => {
  uiTest.reset();
  await assert.rejects(uiTest.answer("OK", { look: scans({ open: ["modal-container"] }), click: clicks({ labels: ["OK", "OK"] }), ...clock() }), /the dialog has 2 buttons "OK"/);
});

test("a dialog still open after the click fails the case", async () => {
  uiTest.reset();
  const time = clock();
  await assert.rejects(uiTest.answer("Cancel", { look: scans({ open: ["modal-container"] }), click: clicks({ pressed: true }), ...time }), /a dialog was still open 5 s after clicking "Cancel"/);
  assert.ok(time.now() >= 5000 && time.now() < 6000);
});

test("one of two stacked dialogs closing is enough", async () => {
  uiTest.reset();
  await uiTest.answer("OK", { look: scans({ open: ["modal-container", "modal-container"] }, { open: ["modal-container"] }), click: clicks({ pressed: true }), ...clock() });
});

test("answer only clicks in Obsidian's own dialogs", async () => {
  for (const other of ["a native menu", "a system dialog", "another window", "suggestion-container"]) {
    uiTest.reset();
    const click = clicks({ pressed: true });
    await assert.rejects(uiTest.answer("OK", { look: scans({ open: ["modal-container", other] }), click, ...clock() }), new RegExp(`${other} is open, and answer only clicks buttons in Obsidian's own dialogs`));
    assert.deepEqual(click.labels, []);
  }
});

test("a blind scan while answering stops the run", async () => {
  uiTest.reset();
  await assert.rejects(uiTest.answer("OK", { look: scans({ blind: "can't see the page in the fixture window" }), click: clicks({ pressed: true }), ...clock() }), /stopped the run: can't see the page/);
  uiTest.reset();
  await assert.rejects(uiTest.answer("OK", { look: scans({ open: ["modal-container"] }, { blind: "the fixture window is minimized", final: true }), click: clicks({ pressed: true }), ...clock() }), /stopped the run: the fixture window is minimized/);
  uiTest.reset();
});

test("a click the script couldn't make fails the case with its reason", async () => {
  uiTest.reset();
  await assert.rejects(uiTest.answer("OK", { look: scans({ open: ["modal-container"] }), click: clicks({ error: "no dialog is open" }), ...clock() }), /couldn't click "OK": no dialog is open/);
  assert.equal(uiTest.haltedNow(), null);
});

test("the real click hands the fixture's title and the label to the script as arguments", () => {
  fakeOsascript((calls) => {
    process.env.FAKE_OUT = '{"pressed":true}';
    const label = `Don't "x" update`;
    assert.deepEqual(uiTest.clickButton(label), { pressed: true });
    process.env.FAKE_OUT = '{"labels":["A"]}';
    assert.deepEqual(uiTest.listButtons(), ["A"]);
    const [click, list] = calls();
    assert.equal(click.script, "JavaScript");
    assert.match(click.args[0], /drivers\/ui-answer\.js$/);
    assert.deepEqual(click.args.slice(1), ["obsidian-fixture - Obsidian 1.14.5", label]);
    assert.deepEqual(list.args.slice(1), ["obsidian-fixture - Obsidian 1.14.5"]);
  });
});

test("the click script presses one button in the fixture's window and sends no keys", () => {
  const src = readFileSync(new URL("./drivers/ui-answer.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /keystroke|keyCode|key code|\.click\(/);
  assert.match(src, /const \[suffix, label\] = argv;/);
  assert.match(src, /t === suffix \|\| t\.endsWith\(" - " \+ suffix\)/);
  assert.match(src, /role\(el\) === "AXButton"/);
  assert.equal((src.match(/perform\(\)/g) ?? []).length, 1);
  assert.match(src, /if \(hits\.length !== 1\) return say\(\{ labels \}\);\s+hits\[0\]\.actions/, "two buttons with the label press neither");
  assert.equal((src.match(/argv/g) ?? []).length, 2, "the label only ever comes from argv");
});

test("the answer step runs the click through answer", () => {
  const src = readFileSync(new URL("./drivers/ui.mjs", import.meta.url), "utf8");
  assert.match(src, /async answer\(s\) \{\s+await answer\(s\.button\);\s+\}/);
});

test("a case that ends with nothing open passes", async () => {
  uiTest.reset();
  await uiTest.endCheck(scans({ open: [] }));
  assert.equal(uiTest.haltedNow(), null);
});

test("not seeing the page at the end of a case stops the run", async () => {
  uiTest.reset();
  await assert.rejects(uiTest.endCheck(scans({ blind: "the fixture window is minimized", final: true })), /stopped the run: the fixture window is minimized/);
  uiTest.reset();
});

const noEscape = () => assert.fail("Escape wasn't needed");

test("an open dialog is reloaded away, and only checked again after that", async () => {
  uiTest.reset();
  const r = reloads();
  const look = scans({ open: ["modal-container"] }, { open: [] });
  await uiTest.closeDialogs("v", look, r, noEscape);
  assert.equal(r.count, 1);
  assert.equal(look.count(), 2);
  assert.equal(uiTest.haltedNow(), null);
});

test("what outlives a reload gets one Escape, in the guarded form", async () => {
  uiTest.reset();
  const r = reloads();
  let escapes = 0;
  await uiTest.closeDialogs("v", scans({ open: ["a native menu"] }, { open: ["a native menu"] }, { open: [] }), r, () => void escapes++);
  assert.equal(r.count, 1);
  assert.equal(escapes, 1);
  assert.equal(uiTest.haltedNow(), null);
});

test("the real Escape checks the front app first, and a refusal stops the run", async () => {
  await fakeOsascript(async (calls) => {
    process.env.FAKE_DENY = "the frontmost app is Terminal, not Obsidian";
    await assert.rejects(uiTest.closeDialogs("v", scans({ open: ["a native menu"] }), async () => {}), /stopped the run: the frontmost app is Terminal/);
    const [{ script }] = calls();
    assert.ok(guardedFirst(script, "key code 53"));
  });
});

test("nothing open means no reload", async () => {
  uiTest.reset();
  const r = reloads();
  await uiTest.closeDialogs("v", scans({ open: [] }), r, noEscape);
  assert.equal(r.count, 0);
});

test("a dialog a reload and Escape can't close stops the run", async () => {
  uiTest.reset();
  const r = reloads();
  let escapes = 0;
  await assert.rejects(uiTest.closeDialogs("v", scans({ open: ["a system dialog"] }), r, () => void escapes++), /stopped the run: a system dialog stayed open after a reload and Escape/);
  assert.equal(r.count, 1);
  assert.equal(escapes, 1);
  assert.throws(() => uiTest.press("Enter"), /stopped the run/);
  uiTest.reset();
});

test("a blind scan after the reload stops the run too", async () => {
  uiTest.reset();
  await assert.rejects(uiTest.closeDialogs("v", scans({ open: ["modal-container"] }, { blind: "can't see the page" }), reloads(), noEscape), /stopped the run: can't see the page/);
  uiTest.reset();
});

test("the scan script reads only: no keys, no text", () => {
  const src = readFileSync(new URL("./drivers/ui-dialogs.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /keystroke|keyCode|key code|\.click\(|perform/);
  assert.doesNotMatch(src, /\.value\(\)\s*\?\?|\.title\(\)|\.name\(\)|\.description\(\)/);
});

test("the check runs after the case's writes settle and before anything is kept", () => {
  const src = readFileSync(new URL("./drivers/cli.mjs", import.meta.url), "utf8");
  const settled = src.indexOf("await steady(fixtureHash, { hold: 2000 })");
  const checked = src.indexOf("await ui?.ended()");
  const copied = src.indexOf("cpSync(join(FIXTURE, e), join(vaultDir, e)");
  assert.ok(settled > 0 && settled < checked && checked < copied);
});

test("a case that didn't end clean gets its dialogs closed, whatever ended it", () => {
  const src = readFileSync(new URL("./drivers/ui.mjs", import.meta.url), "utf8");
  assert.match(src, /async after\(_c, vault\) \{\s+await restoreSettings\(vault\);\s+if \(!endedClean && !halted\) await closeDialogs\(vault\);/);
  assert.match(src, /async ended\(\) \{\s+await endCheck\(\);\s+endedClean = true;/);
  assert.match(src, /if \(first\) await closeDialogs\(vault\);/);
});

const lc = (line, ch) => ({ line, ch });

test("a selection grows from its start, a line at a time and then a character at a time", () => {
  assert.deepEqual(uiTest.selectKeys(lc(0, 2), lc(0, 5)), ["Shift-ArrowRight", "Shift-ArrowRight", "Shift-ArrowRight"]);
  assert.deepEqual(uiTest.selectKeys(lc(1, 4), lc(3, 2)), ["Shift-ArrowDown", "Shift-ArrowDown", "Shift-Mod-ArrowLeft", "Shift-ArrowRight", "Shift-ArrowRight"]);
  assert.deepEqual(uiTest.selectKeys(lc(0, 0), lc(1, 0)), ["Shift-ArrowDown", "Shift-Mod-ArrowLeft"]);
});

// Any call to the Obsidian CLI fails, so a step that opens its note or moves the caret can't pass.
async function withoutCli(fn) {
  const dir = tmp();
  process.env.PARITY_OBSIDIAN_CLI = join(dir, "no-obsidian");
  try {
    return await fn();
  } finally {
    delete process.env.PARITY_OBSIDIAN_CLI;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a key or typing at the caret sends only its keys, so a selection stays as it is", async () => {
  await fakeOsascript(async (calls) => {
    await withoutCli(async () => {
      await uiTest.hooks.steps.key({ do: "key", path: "A.md", at: "caret", keys: "Mod-b" }, "v");
      await uiTest.hooks.steps.type({ do: "type", path: "A.md", at: "caret", text: "Z" }, "v");
    });
    const all = calls();
    assert.equal(all.length, 3);
    assert.ok(guardedFirst(all[0].script, "using {command down}"));
    assert.deepEqual(all[0].args.slice(1), ["b"]);
    assert.deepEqual(all[1].args.slice(1), ["Z"]);
    assert.ok(all[2].script.includes("return frontApp"));
  });
});

test("a key at a position still moves the caret first", async () => {
  await fakeOsascript(async () => {
    await withoutCli(() => assert.rejects(uiTest.hooks.steps.key({ do: "key", path: "A.md", at: "end", keys: "Mod-b" }, "v"), /obsidian open failed/));
  });
});

test("paste puts the text, and the HTML if there is any, on the clipboard, then presses Cmd-V", async () => {
  await fakeOsascript(async (calls) => {
    await withoutCli(async () => {
      await uiTest.hooks.steps.paste({ do: "paste", path: "A.md", at: "caret", text: "x\ny" }, "v");
      await uiTest.hooks.steps.paste({ do: "paste", path: "A.md", at: "caret", text: "x", html: "<b>x</b>" }, "v");
      await uiTest.hooks.steps.paste({ do: "paste", path: "A.md", at: "caret", text: "x", html: "<b>x</b>", plain: true }, "v");
    });
    const all = calls();
    assert.deepEqual(all.map((c) => (c.script === "JavaScript" ? "set" : "key")), ["set", "key", "set", "key", "set", "key"]);
    const sets = all.filter((c) => c.script === "JavaScript");
    for (const c of sets) assert.match(c.args[0], /drivers\/ui-clipboard\.js$/);
    assert.deepEqual(sets.map((c) => [c.args[1], JSON.parse(c.stdin)]), [["set", { text: "x\ny" }], ["set", { text: "x", html: "<b>x</b>" }], ["set", { text: "x", html: "<b>x</b>" }]]);
    const keys = all.filter((c) => c.script !== "JavaScript");
    for (const k of keys) assert.ok(guardedFirst(k.script, "keystroke"));
    assert.deepEqual(keys.map((k) => [k.args[1], k.script.includes("shift down")]), [["v", false], ["v", false], ["v", true]]);
  });
});

test("the clipboard is saved whole before the run and put back once at the end", () => {
  fakeOsascript((calls) => {
    const before = process.listenerCount("SIGINT");
    const saved = '[{"public.utf8-plain-text":"aGk=","public.rtf":"e1xydGY="}]';
    process.env.FAKE_OUT = saved;
    uiTest.saveClipboard();
    delete process.env.FAKE_OUT;
    assert.equal(process.listenerCount("SIGINT"), before + 1, "a Ctrl-C puts it back too");
    uiClose();
    uiClose();
    const all = calls();
    assert.deepEqual(all.map((c) => c.args.slice(1)), [["save"], ["restore"]]);
    assert.equal(all[1].stdin, saved);
    assert.equal(process.listenerCount("SIGINT"), before);
  });
});

test("a clipboard that can't be saved stops the run before anything touches it", () => {
  fakeOsascript((calls) => {
    process.env.FAKE_OUT = "not json";
    assert.throws(() => uiTest.saveClipboard(), (e) => /stopped the run: couldn't save the clipboard/.test(e.message) && !e.message.includes("json"));
    uiClose();
    assert.equal(calls().length, 1, "nothing to put back");
  });
});

test("the clipboard script only moves the clipboard through stdin and stdout", () => {
  const src = readFileSync(new URL("./drivers/ui-clipboard.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /writeToFile|createFileAtPath|NSFileManager|keystroke|key code|console\.log/);
  assert.match(src, /fileHandleWithStandardInput/);
  for (const mode of ["save", "restore", "set"]) assert.match(src, new RegExp(`mode === "${mode}"`));
});

test("the record loop puts things back even when a case can't be prepared", () => {
  const src = readFileSync(new URL("./run.mjs", import.meta.url), "utf8");
  assert.match(src, /\} finally \{\s+driver\.close\?\.\(\);\s+\}/);
});

test("the whole clipboard is saved when the run first takes focus, before any key", () => {
  const src = readFileSync(new URL("./drivers/ui.mjs", import.meta.url), "utf8");
  const pre = src.slice(src.indexOf("function preflight()"), src.indexOf("frontCheck();\n}", src.indexOf("function preflight()")));
  assert.match(pre, /activated = true;\s+saveClipboard\(\);/);
  assert.doesNotMatch(src, /clipboard = paste\(\)/);
});

test("blind scans check focus before retrying, unless minimized or locked", async () => {
  let reads = 0;
  let waits = 0;
  await assert.rejects(
    uiTest.scan({
      read: () => (++reads, { blind: "can't see the page in the fixture window" }),
      locked: () => false,
      checkFront: () => {
        throw new Error("stopped the run: the frontmost app is Terminal, not Obsidian");
      },
      wait: async () => void waits++,
    }),
    /stopped the run: the frontmost app is Terminal/,
  );
  assert.equal(reads, 1);
  assert.equal(waits, 0);

  let checked = 0;
  const min = await uiTest.scan({
    read: () => ({ blind: "the fixture window is minimized", final: true }),
    locked: () => false,
    checkFront: () => void checked++,
    wait: async () => void waits++,
  });
  assert.equal(min.final, true);
  assert.equal(checked, 0);

  const locked = await uiTest.scan({
    read: () => ({ blind: "Obsidian shows no windows" }),
    locked: () => true,
    checkFront: () => void checked++,
    wait: async () => void waits++,
  });
  assert.match(locked.blind, /screen is locked/);
  assert.equal(checked, 0);

  let tries = 0;
  const ok = await uiTest.scan({
    read: () => (tries++ < 2 ? { blind: "can't see the page in the fixture window" } : { open: [] }),
    locked: () => false,
    checkFront: () => void checked++,
    wait: async () => void waits++,
  });
  assert.deepEqual(ok, { open: [] });
  assert.equal(checked, 2);
  assert.equal(waits, 2);
});

test("read-only helper scripts send no keys or pointer events and scope to fixture", () => {
  for (const file of ["ui-statusbar.js", "ui-editor.js", "ui-explorer.js"]) {
    const src = readFileSync(new URL(`./drivers/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /keystroke|keyCode|key code|\.click\(|perform|CGEvent/);
    assert.match(src, /t === suffix \|\| t\.endsWith\(" - " \+ suffix\)/);
  }
});

test("mouse script checks lock, frontmost Obsidian, fixture windows, and bounds before CGEventPost", () => {
  const src = readFileSync(new URL("./drivers/ui-mouse.js", import.meta.url), "utf8");
  const postIdx = src.indexOf("CGEventPost");
  assert.ok(postIdx > 0);
  for (const marker of ["CGSSessionScreenIsLocked", 'frontApp !== "Obsidian"', 'endsWith(" - " + suffix)', "inside(x1, y1)"]) {
    const idx = src.indexOf(marker);
    assert.ok(idx > 0 && idx < postIdx, `${marker} must run before CGEventPost`);
  }
  assert.match(src, /finally\s*\{\s*if \(withAlt\) postKey\(58, false\)/);
});

test("rangeCoords maps plain lines, runs, proportional xs, and unique hidden-markup ranges", () => {
  const axLines = [
    { runs: [{ text: "one", x: 100, y: 200, w: 30, h: 20 }] },
    { runs: [{ text: "two", x: 100, y: 224, w: 30, h: 20 }] },
    { runs: [{ text: "alpha ", x: 100, y: 248, w: 60, h: 20 }, { text: "beta", x: 160, y: 248, w: 40, h: 20 }] },
    { runs: [{ text: "gamma delta", x: 100, y: 272, w: 94, h: 20, xs: [100, 109.5, 118, 131.6, 145.2, 153.7, 157.9, 167.4, 176.2, 180, 185.5, 194] }] },
  ];
  const rawLines = ["one", "**two**", "alpha beta", "gamma delta"];
  assert.deepEqual(uiTest.rangeCoords(axLines, rawLines, lc(0, 0), lc(0, 3)), { x1: 100, y1: 210, x2: 130, y2: 210 });
  assert.deepEqual(uiTest.rangeCoords(axLines, rawLines, lc(1, 2), lc(1, 5)), { x1: 100, y1: 234, x2: 130, y2: 234 });
  assert.deepEqual(uiTest.rangeCoords(axLines, rawLines, lc(2, 3), lc(2, 8)), { x1: 130, y1: 258, x2: 180, y2: 258 });
  assert.deepEqual(uiTest.rangeCoords(axLines, rawLines, lc(3, 6), lc(3, 11)), { x1: 157.9, y1: 282, x2: 194, y2: 282 });
  assert.throws(() => uiTest.rangeCoords(axLines, ["**x x**"], lc(0, 2), lc(0, 3)), Skip);
  assert.throws(() => uiTest.rangeCoords(axLines, rawLines, lc(9, 0), lc(9, 1)), Skip);
});

test("primaryRangeIndex selects inline-markup or multi-line ranges first", () => {
  assert.equal(uiTest.primaryRangeIndex([{ from: lc(0, 0), to: lc(0, 3) }, { from: lc(1, 0), to: lc(1, 3) }], ["one", "two"]), 0);
  assert.equal(uiTest.primaryRangeIndex([{ from: lc(0, 0), to: lc(0, 3) }, { from: lc(1, 2), to: lc(1, 5) }], ["one", "**two**"]), 1);
  assert.equal(uiTest.primaryRangeIndex([{ from: lc(0, 2), to: lc(0, 5) }, { from: lc(1, 0), to: lc(1, 3) }], ["**one**", "two"]), 0);
  assert.equal(uiTest.primaryRangeIndex([{ from: lc(0, 0), to: lc(0, 3) }, { from: lc(1, 0), to: lc(2, 3) }], ["one", "two", "three"]), 1);
});

test("ui driver declares select-files and status-bar, and status-bar without path keeps selection open", async () => {
  assert.ok(uiSteps.has("select-files"));
  assert.ok(uiProbes.has("status-bar"));
  await fakeOsascript(async (calls) => {
    process.env.FAKE_OUT = JSON.stringify({ items: ["1 word", "5 characters"] });
    await withoutCli(async () => {
      const items = await uiTest.hooks.probes["status-bar"]({ do: "observe", name: "bar", what: "status-bar" }, "v", { wait: async () => {} });
      assert.deepEqual(items, ["1 word", "5 characters"]);
    });
    const [sessCall, sbCall] = calls();
    assert.equal(calls().length, 2);
    assert.match(sessCall.args[0], /drivers\/ui-session\.js$/);
    assert.match(sbCall.args[0], /drivers\/ui-statusbar\.js$/);
  });
});

test("status-bar with markdown path opens the note, resets focus/caret, and settles the bar", async () => {
  const dir = tmp();
  const cliLog = join(dir, "cli.log");
  const bin = join(dir, "obsidian");
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify(args) + "\\n");
const kv = Object.fromEntries(args.slice(2).map((a) => { const i = a.indexOf("="); return i < 0 ? [a, true] : [a.slice(0, i), a.slice(i + 1)]; }));
if (args[1] === "open") process.stdout.write("Opened: " + kv.path + "\\n");
else if (args[1] === "command") process.stdout.write("Executed: " + kv.id + "\\n");
`, { mode: 0o755 });
  process.env.PARITY_OBSIDIAN_CLI = bin;
  try {
    await fakeOsascript(async (calls) => {
      process.env.FAKE_OUT = JSON.stringify({ items: ["0 backlinks", "1,234 words", "6,170 characters"] });
      const items = await uiTest.hooks.probes["status-bar"](
        { do: "observe", name: "bar", what: "status-bar", path: "A.md" },
        "v",
        { settle: async (fn) => fn(), hash: () => "h", hold: 0, wait: async () => {} },
      );
      assert.deepEqual(items, ["0 backlinks", "1,234 words", "6,170 characters"]);
      const cliCalls = readFileSync(cliLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.deepEqual(cliCalls, [
        ["vault=v", "open", "path=A.md"],
        ["vault=v", "command", "id=editor:focus"],
      ]);
      const all = calls();
      assert.ok(all[0].script.includes("key code 126 using {command down}"));
      assert.ok(all.slice(1).some((c) => /drivers\/ui-statusbar\.js$/.test(c.args[0] ?? "")));
    });
  } finally {
    delete process.env.PARITY_OBSIDIAN_CLI;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UI driver normalises NFD note paths to NFC for CLI open and explorer matching", async () => {
  const nfd = "e\u0301te\u0301.md";
  const nfc = "\u00e9t\u00e9.md";
  assert.equal(uiTest.samePath(nfc, nfd), true);
  assert.equal(uiTest.samePath("\u00e9t\u00e9.png", "e\u0301te\u0301.PNG"), true);
  assert.equal(uiTest.samePath("autre.md", nfd), false);

  const dir = tmp();
  const cliLog = join(dir, "cli.log");
  const bin = join(dir, "obsidian");
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify(args) + "\\n");
const kv = Object.fromEntries(args.slice(2).map((a) => { const i = a.indexOf("="); return i < 0 ? [a, true] : [a.slice(0, i), a.slice(i + 1)]; }));
if (args[1] === "open") process.stdout.write("Opened: " + kv.path + "\\n");
else if (args[1] === "command") process.stdout.write("Executed: " + kv.id + "\\n");
`, { mode: 0o755 });
  process.env.PARITY_OBSIDIAN_CLI = bin;
  try {
    await uiTest.hooks.steps.command({ do: "command", path: nfd, id: "editor:focus", name: "Focus" }, "v");
    const cliCalls = readFileSync(cliLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(cliCalls, [
      ["vault=v", "open", `path=${nfc}`],
      ["vault=v", "command", "id=editor:focus"],
    ]);
  } finally {
    delete process.env.PARITY_OBSIDIAN_CLI;
    rmSync(dir, { recursive: true, force: true });
  }
});
