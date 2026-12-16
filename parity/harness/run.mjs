#!/usr/bin/env node
// node parity/harness/run.mjs record --obsidian=manual|cli|ui [--case=id] [--tag=t]
// node parity/harness/run.mjs check [--case=id] [--tag=t] [--no-build]
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeVault, CaseError, compareObservations, compareTrees, copyCompared, hashCase, loadCases, loadGolden, prepareVault, Skip } from "./lib.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const opts = { mode, cases: join(ROOT, "parity/cases"), goldens: join(ROOT, "parity/goldens"), runs: join(homedir(), "parity-vaults"), build: true };
  for (const a of rest) {
    const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
    if (!m) throw new CaseError(`unknown argument ${a}`);
    const [, k, v] = m;
    if (k === "no-build") opts.build = false;
    else if (["case", "tag", "obsidian", "cases", "goldens", "runs"].includes(k) && v) opts[k] = v;
    else throw new CaseError(`unknown option --${k}`);
  }
  if (mode !== "record" && mode !== "check") throw new CaseError("usage: run.mjs record --obsidian=manual|cli|ui | check");
  if (mode === "record" && !opts.obsidian) throw new CaseError("record needs --obsidian=manual, cli or ui");
  return opts;
}

function newRun(opts, cases) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const run = join(opts.runs, `${stamp}-${opts.mode}`);
  mkdirSync(run, { recursive: true });
  for (const c of cases) cpSync(c.root, join(run, "cases", c.id), { recursive: true });
  return run;
}

function writeReport(run, results) {
  writeFileSync(join(run, "report.json"), JSON.stringify(results, null, 2));
  const lines = [`# Parity ${results.mode}, ${results.at}`, ""];
  if (results.mode === "check") lines.splice(1, 0, "", "In diffs, `-` is Obsidian's golden and `+` is Basalt.");
  const count = (s) => results.cases.filter((r) => r.status === s).length;
  const partly = results.cases.filter((r) => r.partly).length;
  const summary = `${count("same")} same, ${count("differs")} differ, ${count("skipped")} skipped, ${count("stale")} stale, ${count("error")} errors, ${count("recorded")} recorded${partly ? `; ${partly} of those compared only in part` : ""}`;
  lines.push(summary, "");
  for (const r of results.cases) {
    lines.push(`## ${r.id}: ${r.status}${r.reason ? ` (${r.reason})` : ""}`);
    for (const d of r.files ?? []) {
      lines.push(`- ${d.path}: ${d.kind}`);
      if (d.kind === "content") lines.push("", "```diff", ...unified(d.want, d.got), "```", "");
    }
    for (const d of r.observations ?? []) lines.push(`- observe ${d.name}: Obsidian ${JSON.stringify(d.want)}, Basalt ${JSON.stringify(d.got)}`);
    lines.push("");
  }
  writeFileSync(join(run, "report.md"), lines.join("\n"));
  process.stdout.write(`${summary}\nReport: ${join(run, "report.md")}\n`);
}

/** A plain line diff, enough to read a report by. */
function unified(a, b) {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = x.length;
  const m = y.length;
  const lcs = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      out.push(`  ${x[i++]}`);
      j++;
    } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) out.push(`+ ${y[j++]}`);
    else out.push(`- ${x[i++]}`);
  }
  return out;
}

async function record(opts) {
  if (!["manual", "cli", "ui"].includes(opts.obsidian)) throw new CaseError(`no Obsidian driver "${opts.obsidian}"`);
  const driver = await import(`./drivers/${opts.obsidian}.mjs`);
  const cases = loadCases(opts.cases, { id: opts.case, tag: opts.tag });
  if (!cases.length) throw new CaseError(`no cases in ${opts.cases}`);
  const version = await driver.version();
  const run = newRun(opts, cases);
  const results = { mode: "record", at: new Date().toISOString(), obsidian: version, driver: driver.name, cases: [] };
  try {
    for (const c of cases) {
      const vaultDir = assertSafeVault(join(run, "obsidian", c.id), { root: opts.runs });
      const missing = c.steps.find((s) => !driver.steps.has(s.do) || (s.do === "observe" && !driver.probes.has(s.what)));
      const golden = join(opts.goldens, c.id);
      const meta = { obsidian: version, driver: driver.name, recorded: results.at, caseHash: hashCase(c.root) };
      if (missing) {
        const reason = `the ${driver.name} driver can't do ${missing.do === "observe" ? `the ${missing.what} probe` : `"${missing.do}" steps`}`;
        results.cases.push({ id: c.id, status: "skipped", reason });
        continue;
      }
      prepareVault(c, vaultDir);
      try {
        const { observations } = await driver.run(c, vaultDir, { rawDir: join(run, "raw") });
        copyCompared(vaultDir, join(golden, "vault"), c.compare);
        writeFileSync(join(golden, "observations.json"), JSON.stringify(observations, null, 2) + "\n");
        writeFileSync(join(golden, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
        results.cases.push({ id: c.id, status: "recorded" });
      } catch (e) {
        if (e instanceof Skip) results.cases.push({ id: c.id, status: "skipped", reason: e.message });
        else results.cases.push({ id: c.id, status: "error", reason: e?.message ?? String(e) });
      }
    }
  } finally {
    driver.close?.();
  }
  writeReport(run, results);
  return results.cases.some((r) => r.status === "error") ? 1 : 0;
}

function sh(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env } });
  return r.status ?? 1;
}

async function check(opts) {
  const cases = loadCases(opts.cases, { id: opts.case, tag: opts.tag });
  if (!cases.length) throw new CaseError(`no cases in ${opts.cases}`);
  const run = newRun(opts, cases);
  const results = { mode: "check", at: new Date().toISOString(), cases: [] };
  const plan = [];
  const goldens = new Map();
  for (const c of cases) {
    const g = loadGolden(opts.goldens, c);
    if (g.status !== "ok") {
      results.cases.push({ id: c.id, status: g.status, reason: g.reason });
      continue;
    }
    goldens.set(c.id, g);
    prepareVault(c, assertSafeVault(join(run, "basalt", c.id), { root: opts.runs }));
    plan.push(c.id);
  }
  writeFileSync(join(run, "plan.json"), JSON.stringify(plan));
  if (plan.length) {
    if (opts.build && (sh("npx", ["vite", "build"]) || sh("cargo", ["build", "-q", "-p", "basalt-server"]))) throw new Error("build failed");
    sh("npx", ["playwright", "test", "-c", "parity/harness/playwright.config.ts"], { PARITY_RUN: run });
  }
  for (const c of cases.filter((c) => goldens.has(c.id))) {
    const outFile = join(run, "basalt-out", `${c.id}.json`);
    if (!existsSync(outFile)) {
      results.cases.push({ id: c.id, status: "error", reason: "Basalt's driver failed; see the Playwright output" });
      continue;
    }
    const out = JSON.parse(readFileSync(outFile, "utf8"));
    if (out.skipped) {
      results.cases.push({ id: c.id, status: "skipped", reason: `Basalt's driver: ${out.skipped}` });
      continue;
    }
    const g = goldens.get(c.id);
    const files = compareTrees(g.vault, join(run, "basalt", c.id), c.compare);
    const unread = out.unread ?? {};
    const reasons = Object.values(unread).join("; ");
    const onlyReads = c.steps.every((s) => ["observe", "wait"].includes(s.do));
    if (reasons && onlyReads && Object.keys(g.observations).every((n) => n in unread)) {
      results.cases.push({ id: c.id, status: "skipped", reason: `Basalt's driver: ${reasons}` });
      continue;
    }
    const obs = compareObservations(g.observations, out.observations, c.compare.observations, unread);
    const partly = reasons ? { partly: true, reason: `not read: ${reasons}` } : {};
    results.cases.push({ id: c.id, status: files.same && obs.same ? "same" : "differs", ...partly, files: files.diffs, observations: obs.diffs });
  }
  results.cases.sort((a, b) => (a.id < b.id ? -1 : 1));
  writeReport(run, results);
  return results.cases.some((r) => r.status === "differs" || r.status === "error") ? 1 : 0;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  process.exitCode = await (opts.mode === "record" ? record(opts) : check(opts));
} catch (e) {
  process.stderr.write(`${e instanceof CaseError ? "" : "parity: "}${e.message}\n`);
  process.exitCode = 2;
}
