import { test, expect } from "@playwright/test";

test("migrates legacy basalt localStorage keys, loads require('basalt') plugins, and handles basalt:// deep links", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "basalt.recentVaults",
      JSON.stringify([{ path: "/mock/legacy-other", name: "legacy-other", ts: Date.now() }]),
    );
    localStorage.setItem("basalt-remote-images", "false");
    localStorage.setItem("basalt-hotkeys", JSON.stringify({ "toggle-reading": "Alt+KeyR" }));
    localStorage.setItem("basalt.plugins.enabled./mock/vault", JSON.stringify(["legacy-plug"]));
    const code = 'const { Plugin } = require("basalt"); module.exports = class extends Plugin { onload() { globalThis.__legacyPluginLoaded = true; } };';
    (window as unknown as { __mockHook: (cmd: string) => unknown }).__mockHook = (cmd) =>
      cmd === "list_plugins"
        ? { result: [{ id: "legacy-plug", name: "Legacy Plug", version: "1.0.0", description: "", author: "", minAppVersion: "", data: null, code }] }
        : undefined;
  });

  await page.goto("/app-harness.html");
  await expect(page.locator(".sidebar")).toBeVisible();

  // Legacy plugin loaded via `basalt.plugins.enabled.*` and `require("basalt")`.
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { __legacyPluginLoaded?: boolean }).__legacyPluginLoaded)).toBe(true);

  // Migrated storage keys promoted to linnet.* / linnet-*.
  const promoted = await page.evaluate(() => ({
    recentVaults: localStorage.getItem("linnet.recentVaults"),
    remoteImages: localStorage.getItem("linnet-remote-images"),
    hotkeys: localStorage.getItem("linnet-hotkeys"),
    enabledPlugins: localStorage.getItem("linnet.plugins.enabled./mock/vault"),
  }));
  expect(promoted.recentVaults).toContain("/mock/legacy-other");
  expect(promoted.remoteImages).toBe("false");
  expect(promoted.hotkeys).toContain("toggle-reading");
  expect(promoted.enabledPlugins).toContain("legacy-plug");

  // Legacy basalt:// deep link still navigates in Linnet.
  await page.evaluate(() =>
    (window as unknown as { __mockEmit: (n: string, p: unknown) => void }).__mockEmit("deep-link-open", "basalt://open?vault=/mock/vault&note=Ideas.md"),
  );
  await expect(page.locator(".pane:not(.dock) .tab.active .tab-name").first()).toHaveText("Ideas");
});
