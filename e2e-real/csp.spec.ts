import { createHash } from "node:crypto";
import { readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, expect, openApp, openNote, ROOT } from "./fixture";

const pomodoroDir = join(ROOT, "plugins/pomodoro");
const pomodoroMain = readFileSync(join(pomodoroDir, "main.js"), "utf8");
const pomodoroManifest = readFileSync(join(pomodoroDir, "manifest.json"), "utf8");
const pomodoroHash = createHash("sha256").update(pomodoroMain, "utf8").digest("hex");
const wrongHash = createHash("sha256").update("tampered", "utf8").digest("hex");

const showcase = [
  "# Showcase",
  "",
  "Inline math $x^2$ and a block:",
  "",
  "$$",
  "\\int_0^1 x\\,dx",
  "$$",
  "",
  "```mermaid",
  "flowchart LR",
  "  A --> B",
  "```",
  "",
  '<div class="raw">raw <b>html</b></div>',
  "",
  "![[Tasks.base]]",
  "",
].join("\n");

test.describe("the web app's security headers", () => {
  test.use({
    vaultFiles: {
      "Showcase.md": showcase,
      "Tasks.base": "views:\n  - type: list\n    name: All\n",
      "Board.canvas": JSON.stringify({ nodes: [{ id: "a", type: "text", text: "card", x: 0, y: 0, width: 200, height: 80 }], edges: [] }),
    },
  });

  test("every response carries the CSP and friends", async ({ vault }) => {
    for (const path of ["/", "/api/vault-root", "/no/such/route"]) {
      const r = await fetch(vault.url + path);
      expect(r.headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  test("injected scripts don't run, plugins' eval does, and the app renders without violations", async ({ page, vault }) => {
    const violations: string[] = [];
    page.on("console", (m) => {
      if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
    });
    page.on("pageerror", (e) => violations.push(`pageerror: ${e.message}`));
    await openApp(page, vault);
    const injected = await page.evaluate(() => {
      const s = document.createElement("script");
      s.textContent = "window.__injected = true";
      document.body.append(s);
      return (window as unknown as { __injected?: boolean }).__injected ?? false;
    });
    expect(injected).toBe(false);
    await expect.poll(() => violations.some((v) => /inline script/i.test(v) && /Content Security Policy/i.test(v))).toBe(true);
    violations.length = 0;
    expect(await page.evaluate(() => new Function("return 1 + 1")())).toBe(2);

    await openNote(page, "Showcase");
    await expect(page.locator(".pane:not(.dock) .embed-base .base-view")).toBeVisible();
    await page.locator('button[title^="Toggle Reading view"]').click();
    const reading = page.locator(".pane:not(.dock) .reading-view");
    await expect(reading.locator("svg").first()).toBeVisible({ timeout: 15000 });
    await expect(reading.locator(".raw b")).toHaveText("html");
    await page.locator(".tree-row.attachment", { hasText: "Board" }).click();
    await expect(page.locator(".canvas-node")).toHaveCount(1);
    await page.waitForTimeout(500);
    expect(violations).toEqual([]);
  });
});

test.describe("hash-checked plugin module serving", () => {
  test.use({
    vaultFiles: {
      ".linnet/plugins/pomodoro/main.js": pomodoroMain,
      ".linnet/plugins/pomodoro/manifest.json": pomodoroManifest,
      "SymlinkTarget.js": pomodoroMain,
      ".linnet/plugins/sym/manifest.json": JSON.stringify({ id: "sym", name: "Sym", version: "1.0.0" }),
    },
  });

  test("serves approved plugins by matching SHA-256 while rejecting disabled, tampered, traversal, and symlink requests even without unsafe-eval", async ({
    page,
    vault,
  }) => {
    const violations: string[] = [];
    page.on("console", (m) => {
      if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
    });
    page.on("pageerror", (e) => violations.push(`pageerror: ${e.message}`));

    // Before enabling: module endpoint must return 404.
    const modulePath = `/api/plugin/pomodoro/${pomodoroHash}.js`;
    expect((await fetch(vault.url + modulePath)).status).toBe(404);

    // Strip 'unsafe-eval' from the HTML response CSP to verify plugin module
    // loading itself works under strict `script-src 'self'` while eval is blocked.
    await page.route(vault.url + "/", async (route) => {
      const response = await route.fetch();
      const headers = { ...response.headers() };
      headers["content-security-policy"] = headers["content-security-policy"].replace(
        "script-src 'self' 'unsafe-eval'",
        "script-src 'self'",
      );
      await route.fulfill({ response, headers });
    });

    await openApp(page, vault);
    // Run new Function in a fresh page macrotask (Playwright's Runtime.evaluate
    // carries DevTools eval privilege on its synchronous stack).
    const evalCheck = await page.evaluate(
      () =>
        new Promise<{ err: string | null; directive: string | null }>((resolve) => {
          let directive: string | null = null;
          const onCsp = (e: SecurityPolicyViolationEvent) => {
            directive = e.effectiveDirective || e.violatedDirective;
          };
          document.addEventListener("securitypolicyviolation", onCsp);
          setTimeout(() => {
            let err: string | null = null;
            try {
              new Function("return 1 + 1")();
            } catch (e) {
              err = e instanceof Error ? e.message : String(e);
            }
            setTimeout(() => {
              document.removeEventListener("securitypolicyviolation", onCsp);
              resolve({ err, directive });
            }, 0);
          }, 0);
        }),
    );
    expect(evalCheck.err).toMatch(/Content Security Policy|unsafe-eval/i);
    expect(evalCheck.directive).toMatch(/script-src/);
    violations.length = 0;

    // Enable Pomodoro in Settings and confirm it loads from /api/plugin/ with zero CSP violations.
    const moduleReq = page.waitForResponse((r) => r.url().includes(modulePath) && r.status() === 200);
    await page.keyboard.press("ControlOrMeta+p");
    await page.locator(".palette-input").first().fill("Open settings");
    await page.keyboard.press("Enter");
    await expect(page.locator(".settings")).toBeVisible();
    await page.locator(".plugin-row", { hasText: "Pomodoro Timer" }).locator('input[type="checkbox"]').check();
    await moduleReq;
    await expect(page.locator(".status-bar .plugin-status-item")).toContainText("25:00");
    expect(violations).toEqual([]);

    // While enabled: matching hash serves wrapped ES module; wrong hash, traversal,
    // extra segments, and trailing-slash routes return 404 (never SPA index.html).
    const okRes = await fetch(vault.url + modulePath);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toContain("text/javascript");
    const body = await okRes.text();
    expect(body).toContain("export default module.exports;");

    for (const badPath of [
      `/api/plugin/pomodoro/${wrongHash}.js`,
      `/api/plugin/..%2Fpomodoro/${pomodoroHash}.js`,
      `/api/plugin/pomodoro/extra/${pomodoroHash}.js`,
      "/api/plugin/",
      "/api/plugin",
    ]) {
      const bad = await fetch(vault.url + badPath);
      expect(bad.status, badPath).toBe(404);
    }

    // Disabling revokes module serving back to 404.
    await page.locator(".plugin-row", { hasText: "Pomodoro Timer" }).locator('input[type="checkbox"]').uncheck();
    await expect(page.locator(".status-bar .plugin-status-item")).toHaveCount(0);
    await expect.poll(async () => (await fetch(vault.url + modulePath)).status).toBe(404);

    // A symlinked main.js is refused (404) even if approved with the exact hash.
    symlinkSync(vault.path("SymlinkTarget.js"), vault.path(".linnet/plugins/sym/main.js"));
    const approveRes = await fetch(`${vault.url}/api/invoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmd: "approve_plugin", args: { id: "sym", hash: pomodoroHash } }),
    });
    expect(approveRes.status).toBe(200);
    expect((await fetch(`${vault.url}/api/plugin/sym/${pomodoroHash}.js`)).status).toBe(404);
  });
});

test.describe("legacy .basalt plugin compatibility", () => {
  const legacyMain = [
    'const { Plugin } = require("basalt");',
    "module.exports = class extends Plugin {",
    "  onload() {",
    '    const item = this.addStatusBarItem();',
    '    item.textContent = "LEGACY-COMPAT";',
    "  }",
    "};",
  ].join("\n");
  const legacyHash = createHash("sha256").update(legacyMain, "utf8").digest("hex");

  test.use({
    vaultFiles: {
      ".basalt/plugins/legacy-plug/main.js": legacyMain,
      ".basalt/plugins/legacy-plug/manifest.json": JSON.stringify({
        id: "legacy-plug",
        name: "Legacy Compat",
        version: "1.0.0",
        author: "Linnet",
      }),
    },
  });

  test("discovers, approves, serves, and runs a .basalt/plugins plugin calling require('basalt')", async ({ page, vault }) => {
    await openApp(page, vault);
    await page.keyboard.press("ControlOrMeta+p");
    await page.locator(".palette-input").first().fill("Open settings");
    await page.keyboard.press("Enter");
    await expect(page.locator(".settings")).toBeVisible();
    const moduleReq = page.waitForResponse((r) => r.url().includes(`/api/plugin/legacy-plug/${legacyHash}.js`) && r.status() === 200);
    await page.locator(".plugin-row", { hasText: "Legacy Compat" }).locator('input[type="checkbox"]').check();
    await moduleReq;
    await expect(page.locator(".status-bar .plugin-status-item")).toContainText("LEGACY-COMPAT");
  });
});
