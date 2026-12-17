import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUNDLED_IDS = ["calendar", "dataviewjs", "kanban", "pomodoro", "tasks-lite", "templater-lite"] as const;

// Plugin API — the mock vault ships a "Demo Plugin" that registers a settings
// tab and a vault event listener. Verifies the settings-tab API + that enabling
// a plugin (which runs its code) works headless.
test("a plugin can register a settings tab that renders in Settings", async ({ page }) => {
  await page.goto("/app-harness.html");
  await page.evaluate(() => {
    Object.keys(localStorage)
      .filter((k) => k.includes("workspace") || k.includes("plugins"))
      .forEach((k) => localStorage.removeItem(k));
  });
  await page.reload();
  await page.waitForSelector(".sidebar");
  // Open settings via the command palette (portable across OSes).
  await page.keyboard.press("ControlOrMeta+p");
  await page.locator(".palette-input").first().fill("Open settings");
  await page.keyboard.press("Enter");
  await expect(page.locator(".settings")).toBeVisible();
  await expect(page.locator(".plugin-name", { hasText: "Demo Plugin" })).toBeVisible();
  // No settings panel until the plugin is enabled (its onload registers it).
  await expect(page.locator(".plugin-settings-toggle")).toHaveCount(0);
  await page.locator(".plugin-row", { hasText: "Demo Plugin" }).locator('input[type="checkbox"]').check();
  await expect(page.locator(".plugin-settings-toggle")).toHaveCount(1);
  await page.locator(".plugin-settings-toggle").click();
  await expect(page.locator(".plugin-settings-mount")).toContainText("Hello from the demo plugin settings");
  // The plugin's addStatusBarItem shows in the bottom status bar.
  await expect(page.locator(".status-bar .plugin-status-item")).toContainText("demo-plugin-ok");
  // Its addRibbonIcon shows in the ribbon and its callback fires on click.
  await expect(page.locator(".ribbon-plugin-btn")).toHaveAttribute("title", "Demo action");
  await page.keyboard.press("Escape"); // close settings so the ribbon isn't covered
  await expect(page.locator(".settings")).toHaveCount(0);
  await page.locator(".ribbon-plugin-btn").click();
  expect(await page.evaluate(() => (window as unknown as { __demoRibbon: number }).__demoRibbon)).toBe(1);
  // metadataCache.getFileCache returns parsed tags/headings for a real note.
  await page.keyboard.press("ControlOrMeta+p");
  await page.locator(".palette-input").first().fill("Dump Ideas metadata");
  await page.keyboard.press("Enter");
  const meta = await page.evaluate(() => (window as unknown as { __ideasMeta: { tags: string[]; headings: { heading: string }[] } }).__ideasMeta);
  expect(meta.tags).toContain("tag/one");
  expect(meta.headings.map((h) => h.heading)).toContain("Ideas");
  // registerView adds a right-panel tab that mounts the plugin's content.
  const demo = page.locator(".pane.dock .tab.view-tab", { hasText: "Demo View" });
  // A plugin's view is told apart by its name, shown on its tab.
  await expect(demo.locator(".tab-name")).not.toHaveClass(/sr-only/);
  expect((await demo.locator(".tab-name").boundingBox())!.width).toBeGreaterThan(20);
  // A long name is cut short so the panel keeps its room.
  const width = await demo.locator(".tab-name").evaluate((el) => {
    const was = el.textContent;
    el.textContent = "A plugin view with a very long name indeed";
    const w = el.getBoundingClientRect().width;
    el.textContent = was;
    return w;
  });
  expect(width).toBeLessThan(140);
  await demo.click();
  await expect(page.locator(".pane.dock .plugin-view-mount")).toHaveText("demo-view-content");
  // vault.rename mutates the vault through the host.
  await page.keyboard.press("ControlOrMeta+p");
  await page.locator(".palette-input").first().fill("Vault rename Ideas");
  await page.keyboard.press("Enter");
  await expect(page.locator(".tree-row.file", { hasText: "IdeasViaPlugin" })).toHaveCount(1);
});

test("all six bundled plugins load through dynamic import() and reload cleanly", async ({ page }) => {
  const plugins = BUNDLED_IDS.map((id) => {
    const dir = join(ROOT, "plugins", id);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
      id?: string;
      name?: string;
      version?: string;
      description?: string;
      author?: string;
      minAppVersion?: string;
    };
    return {
      id,
      name: manifest.name ?? id,
      version: manifest.version ?? "1.0.0",
      description: manifest.description ?? "",
      author: manifest.author ?? "",
      minAppVersion: manifest.minAppVersion ?? "",
      code: readFileSync(join(dir, "main.js"), "utf8"),
      data: null,
    };
  });

  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  await page.addInitScript((ps) => {
    Object.keys(localStorage)
      .filter((k) => k.includes("workspace") || k.includes("plugins"))
      .forEach((k) => localStorage.removeItem(k));
    (window as unknown as { __mockHook: (cmd: string) => unknown }).__mockHook = (cmd) =>
      cmd === "list_plugins" ? { result: ps } : undefined;
  }, plugins);

  await page.goto("/app-harness.html");
  await page.waitForSelector(".sidebar");

  await page.keyboard.press("ControlOrMeta+p");
  await page.locator(".palette-input").first().fill("Open settings");
  await page.keyboard.press("Enter");
  await expect(page.locator(".settings")).toBeVisible();

  for (const p of plugins) {
    const row = page.locator(".plugin-row", { hasText: p.name });
    await expect(row).toBeVisible();
    await row.locator('input[type="checkbox"]').check();
  }

  for (const p of plugins) {
    await expect(page.locator(".plugin-row", { hasText: p.name }).locator('input[type="checkbox"]')).toBeChecked();
  }
  await expect(page.locator(".notices .notice")).toHaveCount(0);
  await expect(page.locator(".status-bar .plugin-status-item")).toContainText("25:00");
  await expect(page.locator(".pane.dock .tab.view-tab", { hasText: "Calendar" })).toBeVisible();

  // Disable and re-enable Pomodoro to verify unload + fresh dynamic import reload.
  const pomBox = page.locator(".plugin-row", { hasText: "Pomodoro Timer" }).locator('input[type="checkbox"]');
  await pomBox.uncheck();
  await expect(page.locator(".status-bar .plugin-status-item")).toHaveCount(0);
  await pomBox.check();
  await expect(page.locator(".status-bar .plugin-status-item")).toContainText("25:00");
  expect(pageErrors).toEqual([]);
});
