// Basalt's side of a parity check: each planned case's steps through the web
// build's UI, on a fresh copy of its vault served by basalt-server. Leaves the
// vault in <run>/basalt/<id> and what it observed in <run>/basalt-out/<id>.json.
import { test, expect, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const RUN = process.env.PARITY_RUN ?? "";
const PLAN = RUN && existsSync(join(RUN, "plan.json")) ? (JSON.parse(readFileSync(join(RUN, "plan.json"), "utf8")) as string[]) : [];

type At = "end" | { line: number; ch: number };
type Step =
  | { do: "rename"; path: string; to: string }
  | { do: "create"; path: string; content: string }
  | { do: "delete"; path: string }
  | { do: "type"; path: string; at: At; text: string }
  | { do: "key"; path: string; at: At; keys: string }
  | { do: "command"; path?: string; name: string }
  | { do: "observe"; name: string; what: string; path?: string; query?: string }
  | { do: "wait"; ms?: number };

class Skip extends Error {}

async function serve(dir: string) {
  const port = await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
  const env: NodeJS.ProcessEnv = { ...process.env, BASALT_PORT: String(port), BASALT_HOST: "127.0.0.1", BASALT_WEB_DIR: join(ROOT, "dist") };
  delete env.BASALT_AUTH;
  delete env.BASALT_VAULT;
  const proc = spawn(join(ROOT, "target/debug/basalt-server"), ["--vault", dir], { env, stdio: "ignore" });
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

/** Opens every folder above `path` in the tree. */
async function reveal(page: Page, path: string) {
  const parts = segments(path).slice(0, -1);
  for (let depth = 0; depth < parts.length; depth++) {
    const row = page.locator(".tree-row.folder").filter({ has: page.locator(".tree-name", { hasText: new RegExp(`^${esc(parts[depth])}$`) }) });
    const at = await row.evaluateAll((els, pad) => els.findIndex((e) => (e as HTMLElement).style.paddingLeft === pad), `${8 + depth * 14}px`);
    if (at < 0) throw new Skip(`folder ${parts.slice(0, depth + 1).join("/")} isn't in the file tree`);
    const r = row.nth(at);
    if (!(await r.locator(".chevron.open").count())) await r.click();
  }
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function fileRow(page: Page, path: string) {
  await reveal(page, path);
  const row = page.locator(`.tree-row.file[data-path="${path}"], .tree-row.file[data-path$="/${path}"]`).first();
  if (!(await row.count())) throw new Skip(`${path} isn't in the file tree`);
  return row;
}

async function folderRow(page: Page, path: string) {
  await reveal(page, `${path}/x`);
  const parts = segments(path);
  const row = page.locator(".tree-row.folder").filter({ has: page.locator(".tree-name", { hasText: new RegExp(`^${esc(parts.at(-1)!)}$`) }) });
  const at = await row.evaluateAll((els, pad) => els.findIndex((e) => (e as HTMLElement).style.paddingLeft === pad), `${8 + (parts.length - 1) * 14}px`);
  return at < 0 ? null : row.nth(at);
}

async function openNote(page: Page, path: string) {
  await (await fileRow(page, path)).click();
  await expect(page.locator(".pane:not(.dock) .tab.active .tab-name").first()).toHaveText(stem(segments(path).at(-1)!));
  await expect(editor(page)).toBeVisible();
}

async function caret(page: Page, at: At) {
  await editor(page).click();
  if (at === "end") {
    await page.keyboard.press("ControlOrMeta+End");
    return;
  }
  // Placing the caret is setup, not what's under test, so it goes through CodeMirror itself.
  const ok = await editor(page).evaluate((el, at) => {
    type View = { state: { doc: { lines: number; line(n: number): { from: number; length: number } } }; dispatch(t: unknown): void; focus(): void };
    const dom = el as unknown as { cmTile?: { root?: { view?: View } }; cmView?: { view?: View } };
    const view = dom.cmTile?.root?.view ?? dom.cmView?.view;
    if (!view || at.line >= view.state.doc.lines) return false;
    const line = view.state.doc.line(at.line + 1);
    if (at.ch > line.length) return false;
    view.dispatch({ selection: { anchor: line.from + at.ch } });
    view.focus();
    return true;
  }, at);
  if (!ok) throw new Skip(`can't put the caret at line ${at.line}, ch ${at.ch}`);
}

const chord = (keys: string) => keys.split("-").map((k) => (k === "Mod" ? "ControlOrMeta" : k)).join("+");

const isFolder = (dir: string, path: string) => statSync(join(dir, path), { throwIfNoEntry: false })?.isDirectory() ?? false;

async function rename(page: Page, dir: string, path: string, to: string) {
  const folder = isFolder(dir, path) ? await folderRow(page, path) : null;
  if (isFolder(dir, path) && !folder) throw new Skip(`folder ${path} isn't in the file tree`);
  if (folder) {
    await folder.click({ button: "right" });
    await page.locator(".ctx-item", { hasText: /^Rename folder/ }).click();
    await page.locator(".prompt-input").fill(to);
  } else {
    await (await fileRow(page, path)).click({ button: "right" });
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
  await editor(page).evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, content);
}

async function remove(page: Page, dir: string, path: string) {
  page.once("dialog", (d) => void d.accept());
  const row = isFolder(dir, path) ? await folderRow(page, path) : await fileRow(page, path);
  if (!row) throw new Skip(`${path} isn't in the file tree`);
  await row.click({ button: "right" });
  await page.locator(".ctx-item.danger", { hasText: /^Delete/ }).click();
}

async function command(page: Page, name: string) {
  await page.getByRole("button", { name: /^Command palette/ }).click();
  await page.locator(".palette-input").first().fill(name);
  const option = page.locator("[role=option]").filter({ hasText: new RegExp(`^${esc(name)}`) });
  if (!(await option.count())) throw new Skip(`Basalt has no command "${name}"`);
  await option.first().click();
}

async function dockTab(page: Page, name: string) {
  const tab = page.getByRole("tab", { name, exact: true });
  if (!(await tab.count())) throw new Skip(`no ${name} panel`);
  await tab.first().click();
}

const int = (s: string | null) => Number((s ?? "").replace(/[^\d]/g, ""));

async function observe(page: Page, dir: string, s: Extract<Step, { do: "observe" }>): Promise<unknown> {
  if (s.path) await openNote(page, s.path);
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
      if (s.path) throw new Skip("Basalt shows tags for the whole vault only");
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
    case "reading-text": {
      await page.locator('button[title^="Toggle Reading view"]').first().click();
      const text = await page.locator(".pane:not(.dock) .reading-view").first().innerText();
      await page.locator('button[title^="Toggle Reading view"]').first().click();
      return text.replace(/\s+/g, " ").trim();
    }
  }
  throw new Skip(`Basalt's driver has no probe "${s.what}"`);
}

test.skip(!PLAN.length, "nothing planned: run parity/harness/run.mjs check");

for (const id of PLAN) {
  test(id, async ({ page }) => {
    const dir = join(RUN, "basalt", id);
    const steps = JSON.parse(readFileSync(join(RUN, "cases", id, "steps.json"), "utf8")) as Step[];
    const out: { observations: Record<string, unknown>; skipped?: string } = { observations: {} };
    const server = await serve(dir);
    try {
      await page.goto(server.url + "/");
      await expect(page.locator(".sidebar")).toBeVisible();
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
            await openNote(page, s.path);
            await caret(page, s.at);
            await page.keyboard.type(s.text);
            break;
          case "key":
            await openNote(page, s.path);
            await caret(page, s.at);
            await page.keyboard.press(chord(s.keys));
            break;
          case "command":
            if (s.path) await openNote(page, s.path);
            await command(page, s.name);
            break;
          case "observe":
            out.observations[s.name] = await observe(page, dir, s);
            break;
          case "wait":
            await page.waitForTimeout(s.ms ?? 2000);
            break;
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
    mkdirSync(join(RUN, "basalt-out"), { recursive: true });
    writeFileSync(join(RUN, "basalt-out", `${id}.json`), JSON.stringify(out, null, 2));
  });
}
