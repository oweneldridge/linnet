// Linnet's side of a parity check: each planned case's steps through the web
// build's UI, on a fresh copy of its vault served by linnet-server. Leaves the
// vault in <run>/linnet/<id> and what it observed in <run>/linnet-out/<id>.json.
import { test, expect, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const RUN = process.env.PARITY_RUN ?? "";
const PLAN = RUN && existsSync(join(RUN, "plan.json")) ? (JSON.parse(readFileSync(join(RUN, "plan.json"), "utf8")) as string[]) : [];

type Pos = { line: number; ch: number };
type At = "end" | "caret" | Pos;
type Step =
  | { do: "rename"; path: string; to: string }
  | { do: "create"; path: string; content: string }
  | { do: "delete"; path: string }
  | { do: "type"; path: string; at: At; text: string }
  | { do: "key"; path: string; at: At; keys: string }
  | { do: "command"; path?: string; name: string }
  | { do: "observe"; name: string; what: string; path?: string; query?: string }
  | { do: "wait"; ms?: number }
  | { do: "answer"; button: string }
  | { do: "select"; path: string; from?: Pos; to?: Pos; ranges?: { from: Pos; to: Pos }[] }
  | { do: "select-files"; paths: string[] }
  | { do: "paste"; path: string; at: At; text: string; html?: string; plain?: true };

class Skip extends Error {}
/** One probe Linnet has nowhere to read. The case's other probes still count. */
class Unread extends Error {}

// What Linnet reads from .obsidian. Any other setting would run as if it weren't set, so the case skips.
const READS = new Set(["newLinkFormat", "useMarkdownLinks", "strictLineBreaks", "promptDelete", "showLineNumber", "readableLineLength", "openBehavior", "attachmentFolderPath"].map((k) => `app.json:${k}`));

function settingGap(id: string) {
  const { settings = {} } = JSON.parse(readFileSync(join(RUN, "cases", id, "case.json"), "utf8")) as { settings?: Record<string, Record<string, unknown>> };
  for (const [file, values] of Object.entries(settings)) {
    for (const [key, value] of Object.entries(values)) {
      // Linnet's rename always does this, so true is what it already runs as.
      if (READS.has(`${file}:${key}`) || (file === "app.json" && key === "alwaysUpdateLinks" && value === true)) continue;
      return `Linnet doesn't read ${key}=${JSON.stringify(value)} from ${file}`;
    }
  }
  return null;
}

async function serve(dir: string) {
  const port = await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
  const env: NodeJS.ProcessEnv = { ...process.env, LINNET_PORT: String(port), LINNET_HOST: "127.0.0.1", LINNET_WEB_DIR: join(ROOT, "dist") };
  delete env.LINNET_AUTH;
  delete env.LINNET_VAULT;
  delete env.BASALT_AUTH;
  delete env.BASALT_VAULT;
  const proc = spawn(join(ROOT, "target/debug/linnet-server"), ["--vault", dir], { env, stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    if (await fetch(`${url}/api/vault-root`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return { url, stop: () => new Promise<void>((r) => (proc.exitCode !== null ? r() : (proc.once("exit", () => r()), proc.kill()))) };
}

const editor = (page: Page) => page.locator(".pane:not(.dock) .cm-content").first();
const segments = (p: string) => p.split("/");
const stem = (name: string) => name.replace(/\.md$/, "");

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const folders = (page: Page) => page.locator(".tree-row.folder");

/** Walks down from the top, because two folders can share a name at one depth. */
async function folderRow(page: Page, parts: string[]) {
  const rows = await folders(page).evaluateAll((els) =>
    els.map((e) => ({ name: e.querySelector(".tree-name")?.textContent ?? "", pad: parseFloat((e as HTMLElement).style.paddingLeft) })),
  );
  let at = -1;
  for (const [depth, name] of parts.entries()) {
    const pad = 8 + depth * 14;
    let i = at + 1;
    while (i < rows.length && rows[i].pad >= pad && !(rows[i].pad === pad && rows[i].name === name)) i++;
    if (i === rows.length || rows[i].pad !== pad || rows[i].name !== name) return null;
    at = i;
  }
  return folders(page).nth(at);
}

/** Opens every folder above `path` in the tree. */
async function reveal(page: Page, path: string) {
  const parts = segments(path).slice(0, -1);
  for (let depth = 0; depth < parts.length; depth++) {
    const r = await folderRow(page, parts.slice(0, depth + 1));
    if (!r) throw new Skip(`folder ${parts.slice(0, depth + 1).join("/")} isn't in the file tree`);
    if (!(await r.locator(".chevron.open").count())) await r.click();
  }
}

const quoted = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;

async function fileRow(page: Page, dir: string, path: string) {
  await reveal(page, path);
  const row = page.locator(`.tree-row.file[data-path=${quoted(`${realpathSync(dir)}/${path}`)}]`);
  if (!(await row.count())) throw new Skip(`${path} isn't in the file tree`);
  return row;
}

const isNote = (path: string) => /\.md$/i.test(path);

async function openNote(page: Page, dir: string, path: string) {
  if (!isNote(path)) throw new Skip(`${path} isn't a note, so it doesn't open in Linnet's editor`);
  await (await fileRow(page, dir, path)).click();
  await expect(page.locator(".pane:not(.dock) .tab.active .tab-name").first()).toHaveText(stem(segments(path).at(-1)!));
  await expect(editor(page)).toBeVisible();
}

// Placing the caret or selections is setup, not what's under test, so it goes through CodeMirror itself.
async function setSelections(page: Page, ranges: { from: Pos; to: Pos }[]) {
  await editor(page).click();
  const ok = await editor(page).evaluate((el, ranges) => {
    type SelClass = { create(r: unknown[]): { ranges: unknown[] }; range(a: number, b: number): unknown };
    type View = { state: { doc: { lines: number; line(n: number): { from: number; length: number } }; selection: { constructor: SelClass } }; dispatch(t: unknown): void; focus(): void };
    const dom = el as unknown as { cmTile?: { root?: { view?: View } }; cmView?: { view?: View } };
    const view = dom.cmTile?.root?.view ?? dom.cmView?.view;
    if (!view) return false;
    const offset = (p: { line: number; ch: number }) => {
      if (p.line >= view.state.doc.lines) return null;
      const line = view.state.doc.line(p.line + 1);
      return p.ch > line.length ? null : line.from + p.ch;
    };
    const Sel = view.state.selection.constructor;
    const built = [];
    for (const r of ranges) {
      const [a, h] = [offset(r.from), offset(r.to)];
      if (a === null || h === null) return false;
      built.push(Sel.range(a, h));
    }
    const sel = Sel.create(built);
    if (sel.ranges.length !== ranges.length) return false;
    view.dispatch({ selection: sel });
    view.focus();
    return true;
  }, ranges);
  if (!ok) {
    const r = ranges[0];
    throw new Skip(ranges.length === 1 && r.from.line === r.to.line && r.from.ch === r.to.ch
      ? `can't put the caret at line ${r.from.line}, ch ${r.from.ch}`
      : `can't select ${ranges.length} range${ranges.length === 1 ? "" : "s"}`);
  }
}

/** "caret" leaves the caret or selection where the step before put it, in the note that's open. */
async function caret(page: Page, dir: string, path: string, at: At) {
  if (at === "caret") return;
  await openNote(page, dir, path);
  if (at !== "end") return setSelections(page, [{ from: at, to: at }]);
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
}

/** What a paste hands the editor. Cmd-Shift-V isn't something a page can send as a paste, so a plain paste isn't run. */
async function pasteInto(page: Page, text: string, html?: string) {
  await editor(page).evaluate((el, [text, html]) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    if (html !== null) data.setData("text/html", html);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [text, html ?? null] as const);
}

const chord = (keys: string) => keys.split("-").map((k) => (k === "Mod" ? "ControlOrMeta" : k)).join("+");

const isFolder = (dir: string, path: string) => statSync(join(dir, path), { throwIfNoEntry: false })?.isDirectory() ?? false;

async function rename(page: Page, dir: string, path: string, to: string) {
  if (isFolder(dir, path)) {
    await reveal(page, `${path}/x`);
    const folder = await folderRow(page, segments(path));
    if (!folder) throw new Skip(`folder ${path} isn't in the file tree`);
    await folder.click({ button: "right" });
    await page.locator(".ctx-item", { hasText: /^Rename folder/ }).click();
    await page.locator(".prompt-input").fill(to);
  } else {
    await (await fileRow(page, dir, path)).click({ button: "right" });
    await page.locator(".ctx-item", { hasText: /^Rename/ }).click();
    const ext = /\.[^./]+$/.exec(path)?.[0];
    await page.locator(".prompt-input").fill(ext && to.endsWith(ext) ? to.slice(0, -ext.length) : to);
  }
  await page.locator(".prompt-input").press("Enter");
  await expect(page.locator(".prompt-input")).toHaveCount(0);
}

async function create(page: Page, path: string, content: string) {
  await page.keyboard.press("ControlOrMeta+o");
  await page.locator(".palette-input").first().fill(stem(path));
  const option = page.locator("[role=option]", { hasText: "Create note" });
  if (!(await option.count())) throw new Skip(`the quick switcher offers no "Create note" for ${path}`);
  await option.first().click();
  await expect(editor(page)).toBeVisible();
  await editor(page).click();
  await pasteInto(page, content);
}

async function remove(page: Page, dir: string, path: string) {
  page.once("dialog", (d) => void d.accept());
  if (isFolder(dir, path)) await reveal(page, `${path}/x`);
  const row = isFolder(dir, path) ? await folderRow(page, segments(path)) : await fileRow(page, dir, path);
  if (!row) throw new Skip(`${path} isn't in the file tree`);
  await row.click({ button: "right" });
  await page.locator(".ctx-item.danger", { hasText: /^Delete/ }).click();
}

/** Linnet's own dialogs are <dialog>s. A browser confirm() has no labels to go by, so it isn't one of them. */
async function answer(page: Page, label: string) {
  const open = page.locator("dialog[open]");
  try {
    await open.first().waitFor({ state: "visible", timeout: 5000 });
  } catch {
    throw new Error(`Linnet asked nothing within 5 s, so there was no "${label}" to click`);
  }
  const before = await open.count();
  const top = open.last();
  const hits = top.getByRole("button", { name: label, exact: true });
  const n = await hits.count();
  if (n !== 1) {
    const labels = (await top.getByRole("button").allInnerTexts()).map((l) => JSON.stringify(l.trim()));
    throw new Error(n > 1 ? `Linnet's dialog has ${n} buttons "${label}"` : `Linnet's dialog has no button "${label}". Its buttons: ${labels.join(", ")}`);
  }
  await hits.click();
  await expect(open).toHaveCount(before - 1, { timeout: 5000 });
}

async function command(page: Page, name: string) {
  await page.getByRole("button", { name: /^Command palette/ }).click();
  await page.locator(".palette-input").first().fill(name);
  const option = page.locator("[role=option]").filter({ hasText: new RegExp(`^${esc(name)}`) });
  if (!(await option.count())) throw new Skip(`Linnet has no command "${name}"`);
  await option.first().click();
}

/**
 * Linnet's Links view exists, but no default layout shows it. It's added to the
 * saved layout before any step, so a reload can't lose work. A layout it can't
 * read just leaves the probe unread.
 */
async function addLinksTab(page: Page) {
  const saved = () => page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith("linnet.workspace.")));
  await expect.poll(saved).toBe(true);
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("linnet.workspace."))!;
    const ws = JSON.parse(localStorage.getItem(key)!) as { panes: Record<string, { tabs?: string[] }> };
    const dock = Object.values(ws.panes).find((p) => p.tabs?.some((t) => t.endsWith("view:backlinks")));
    dock?.tabs?.push(`${String.fromCharCode(0)}view:links`);
    localStorage.setItem(key, JSON.stringify(ws));
  });
  await page.reload();
  await expect(page.locator(".sidebar")).toBeVisible();
}

async function dockTab(page: Page, name: string) {
  // A note's own tab can have the same name, as Links.md does.
  const tab = page.locator(".pane.dock").getByRole("tab", { name, exact: true });
  if (!(await tab.count())) throw new Skip(`no ${name} panel`);
  await tab.first().click();
}

/** Every file in the vault, relative. Hidden ones aren't part of it to either app. */
function vaultFiles(dir: string, under = ""): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap((e) => {
    if (e.name.startsWith(".")) return [];
    const rel = under ? `${under}/${e.name}` : e.name;
    return e.isDirectory() ? vaultFiles(dir, rel) : [rel];
  });
}

const int = (s: string | null) => Number((s ?? "").replace(/[^\d]/g, ""));

async function observe(page: Page, dir: string, s: Extract<Step, { do: "observe" }>): Promise<unknown> {
  // The side panels stay on the last note when an image or canvas is opened, so they'd answer for the wrong file.
  if (s.path && !isNote(s.path)) throw new Unread(`Linnet's ${s.what} panel only follows notes, so it can't show ${s.path}`);
  if (s.path) await openNote(page, dir, s.path);
  await page.waitForTimeout(500);
  switch (s.what) {
    case "words": {
      const w = await page.locator(".status-bar-item", { hasText: /\bwords?\b/ }).first().textContent();
      const c = await page.locator(".status-bar-item", { hasText: /\bcharacters?\b/ }).first().textContent();
      return { words: int(w), characters: int(c) };
    }
    case "backlinks": {
      await dockTab(page, "Backlinks");
      const section = page.locator(".panel-section").filter({ has: page.locator(".panel-title", { hasText: /^Backlinks/ }) }).first();
      const groups = await section.locator(".ref-group-head").evaluateAll((els) =>
        els.map((e) => [e.getAttribute("title") ?? "", Number(e.querySelector(".count")?.textContent ?? "0")] as [string, number]),
      );
      return groups.map(([p, n]) => [p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p, n]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
    case "outline": {
      await dockTab(page, "Outline");
      return page.locator(".outline .outline-row").evaluateAll((els) =>
        els.map((e) => [Math.round((parseFloat((e as HTMLElement).style.paddingLeft) - 8) / 14), (e as HTMLElement).title]),
      );
    }
    case "tags": {
      if (s.path) throw new Skip("Linnet shows tags for the whole vault only");
      await dockTab(page, "Tags");
      for (;;) {
        const closed = page.locator(".tag-chevron:not(.open)");
        if (!(await closed.count())) break;
        await closed.first().click();
      }
      const rows = await page.locator(".tag-name-btn").evaluateAll((els) =>
        els.map((e) => [(e.getAttribute("title") ?? "").replace(/^Search for /, ""), Number(e.querySelector(".count")?.textContent ?? "0")] as [string, number]),
      );
      return rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
    case "search": {
      await page.keyboard.press("ControlOrMeta+Shift+f");
      await page.locator(".palette-input").first().fill(s.query ?? "");
      await page.waitForTimeout(600);
      const summary = await page.locator(".palette-summary, .palette-count").first().textContent().catch(() => null);
      await page.keyboard.press("Escape");
      const m = /in (\d+) notes?/.exec(summary ?? "");
      if (!m) throw new Skip("couldn't read Search's count");
      return Number(m[1]);
    }
    case "unresolved": {
      const files = vaultFiles(dir);
      const canvas = files.find((f) => /\.canvas$/i.test(f));
      if (canvas) throw new Unread(`Linnet's Links panel only follows notes, so it can't read the links in ${canvas}`);
      if (!(await page.locator(".pane.dock").getByRole("tab", { name: "Links", exact: true }).count())) throw new Unread("no Links panel");
      const pairs: [string, string][] = [];
      for (const note of files.filter(isNote)) {
        await openNote(page, dir, note);
        await dockTab(page, "Links");
        await expect(page.locator(".outgoing")).toBeVisible();
        await page.waitForTimeout(200);
        for (const link of await page.locator(".outgoing-item.unresolved").allTextContents()) pairs.push([note, link]);
      }
      return pairs.sort((a, b) => (a.join("\0") < b.join("\0") ? -1 : 1));
    }
    case "reading-text": {
      await page.locator('button[title^="Toggle Reading view"]').first().click();
      // Embeds fill in after the page shows, so read once it stops changing. A blank page gets longer, but can be the answer.
      const view = page.locator(".pane:not(.dock) .reading-view").first();
      let text = await view.innerText();
      for (let i = 0, last: string | null = null; text !== last || (!text && i < 5); i++) {
        last = text;
        await page.waitForTimeout(500);
        text = await view.innerText();
      }
      await page.locator('button[title^="Toggle Reading view"]').first().click();
      return text.replace(/\s+/g, " ").trim();
    }
    case "status-bar": {
      const items = await page.locator(".status-bar .status-bar-item").allTextContents();
      return items.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean);
    }
  }
  throw new Skip(`Linnet's driver has no probe "${s.what}"`);
}

test.skip(!PLAN.length, "nothing planned: run parity/harness/run.mjs check");

for (const id of PLAN) {
  test(id, async ({ page }) => {
    const dir = join(RUN, "linnet", id);
    const steps = JSON.parse(readFileSync(join(RUN, "cases", id, "steps.json"), "utf8")) as Step[];
    const out: { observations: Record<string, unknown>; unread: Record<string, string>; skipped?: string } = { observations: {}, unread: {} };
    const gap = settingGap(id);
    if (gap) {
      mkdirSync(join(RUN, "linnet-out"), { recursive: true });
      writeFileSync(join(RUN, "linnet-out", `${id}.json`), JSON.stringify({ ...out, skipped: gap }, null, 2));
      return;
    }
    const server = await serve(dir);
    try {
      await page.goto(server.url + "/");
      await expect(page.locator(".sidebar")).toBeVisible();
      if (steps.some((s) => s.do === "observe" && s.what === "unresolved")) await addLinksTab(page);
      for (const s of steps) {
        switch (s.do) {
          case "rename":
            await rename(page, dir, s.path, s.to);
            break;
          case "create":
            await create(page, s.path, s.content);
            break;
          case "delete":
            await remove(page, dir, s.path);
            break;
          case "type":
            await caret(page, dir, s.path, s.at);
            await page.keyboard.type(s.text);
            break;
          case "key":
            await caret(page, dir, s.path, s.at);
            await page.keyboard.press(chord(s.keys));
            break;
          case "select":
            await openNote(page, dir, s.path);
            await setSelections(page, s.ranges ?? [{ from: s.from!, to: s.to! }]);
            break;
          case "select-files":
            if (s.paths.length > 1) throw new Skip("Linnet's file explorer has no multi-file selection");
            await (await fileRow(page, dir, s.paths[0])).click();
            break;
          case "paste":
            if (s.plain) throw new Skip("can't send Cmd-Shift-V as a paste, so a plain paste isn't run");
            await caret(page, dir, s.path, s.at);
            await pasteInto(page, s.text, s.html);
            break;
          case "command":
            if (s.path) await openNote(page, dir, s.path);
            await command(page, s.name);
            break;
          case "observe":
            try {
              out.observations[s.name] = await observe(page, dir, s);
            } catch (e) {
              if (!(e instanceof Unread)) throw e;
              out.unread[s.name] = e.message;
            }
            break;
          case "wait":
            await page.waitForTimeout(s.ms ?? 2000);
            break;
          case "answer":
            await answer(page, s.button);
            break;
          default:
            throw new Skip(`Linnet's driver has no step "${(s as { do: string }).do}"`);
        }
      }
      await page.waitForTimeout(2000);
      await expect(page.locator(".status").first()).not.toHaveText("Saving…");
    } catch (e) {
      if (!(e instanceof Skip)) throw e;
      out.skipped = e.message;
    } finally {
      await page.close();
      await server.stop();
    }
    mkdirSync(join(RUN, "linnet-out"), { recursive: true });
    writeFileSync(join(RUN, "linnet-out", `${id}.json`), JSON.stringify(out, null, 2));
  });
}
