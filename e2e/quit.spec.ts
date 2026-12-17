import { test, expect } from "@playwright/test";

test("app-quit-requested flushes pending note edits before responding allow: true", async ({ page }) => {
  await page.addInitScript(() => {
    const calls: { cmd: string; args: Record<string, unknown> }[] = [];
    (window as unknown as { __quitCalls: typeof calls }).__quitCalls = calls;
    (window as unknown as { __mockHook: (cmd: string, args: Record<string, unknown>) => void }).__mockHook = (
      cmd,
      args,
    ) => {
      if (cmd === "write_note" || cmd === "register_quit_guard" || cmd === "respond_quit") {
        calls.push({ cmd, args });
      }
    };
  });

  await page.goto("/app-harness.html");
  await page.locator(".tree-row.file", { hasText: "Ideas" }).first().click();
  const editor = page.locator(".pane:not(.dock) .cm-content").first();
  await expect(editor).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { __quitCalls: { cmd: string }[] }).__quitCalls.some(
          (c) => c.cmd === "register_quit_guard",
        ),
      ),
    )
    .toBe(true);

  await page.evaluate(() => {
    (window as unknown as { __quitCalls: unknown[] }).__quitCalls.length = 0;
  });

  // Type inside the 500 ms debounce window and quit immediately.
  await editor.click();
  await page.keyboard.type(" flush before quit");
  await page.evaluate(() => {
    (window as unknown as { __mockEmit: (name: string, payload: unknown) => void }).__mockEmit(
      "app-quit-requested",
      1,
    );
  });

  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { __quitCalls: { cmd: string; args: Record<string, unknown> }[] }).__quitCalls.some(
          (c) => c.cmd === "respond_quit",
        ),
      ),
    )
    .toBe(true);

  const calls = await page.evaluate(
    () => (window as unknown as { __quitCalls: { cmd: string; args: Record<string, unknown> }[] }).__quitCalls,
  );
  const writeIdx = calls.findIndex((c) => c.cmd === "write_note");
  const respIdx = calls.findIndex((c) => c.cmd === "respond_quit");
  expect(writeIdx).toBeGreaterThanOrEqual(0);
  expect(respIdx).toBeGreaterThan(writeIdx);
  expect(String(calls[writeIdx].args.content)).toContain("flush before quit");
  expect(calls[respIdx].args).toEqual({ seq: 1, allow: true });
});

test("app-quit-requested honors user cancel on failed flush and allows a subsequent quit", async ({ page }) => {
  await page.addInitScript(() => {
    let failWrite = true;
    let confirmAnswer = false;
    let registered = false;
    const replies: Record<string, unknown>[] = [];
    (window as unknown as { __setQuitTest: (fail: boolean, ok: boolean) => void }).__setQuitTest = (fail, ok) => {
      failWrite = fail;
      confirmAnswer = ok;
    };
    (window as unknown as { __quitReady: () => boolean }).__quitReady = () => registered;
    (window as unknown as { __quitReplies: Record<string, unknown>[] }).__quitReplies = replies;
    (window as unknown as { __mockConfirm: () => boolean }).__mockConfirm = () => confirmAnswer;
    (window as unknown as { __mockHook: (cmd: string, args: Record<string, unknown>) => unknown }).__mockHook = (
      cmd,
      args,
    ) => {
      if (cmd === "register_quit_guard") registered = true;
      if (cmd === "write_note" && failWrite) return Promise.reject("disk full");
      if (cmd === "respond_quit") replies.push(args);
    };
  });

  await page.goto("/app-harness.html");
  await page.locator(".tree-row.file", { hasText: "Ideas" }).first().click();
  const editor = page.locator(".pane:not(.dock) .cm-content").first();
  await expect(editor).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __quitReady: () => boolean }).__quitReady())).toBe(true);

  await editor.click();
  await page.keyboard.type(" unsaved edit");
  await page.evaluate(() => {
    (window as unknown as { __mockEmit: (name: string, payload: unknown) => void }).__mockEmit(
      "app-quit-requested",
      1,
    );
  });

  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __quitReplies: Record<string, unknown>[] }).__quitReplies.length))
    .toBe(1);
  expect(
    await page.evaluate(() => (window as unknown as { __quitReplies: Record<string, unknown>[] }).__quitReplies[0]),
  ).toEqual({ seq: 1, allow: false });

  await page.evaluate(() => {
    (window as unknown as { __setQuitTest: (fail: boolean, ok: boolean) => void }).__setQuitTest(false, true);
    (window as unknown as { __mockEmit: (name: string, payload: unknown) => void }).__mockEmit(
      "app-quit-requested",
      2,
    );
  });

  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __quitReplies: Record<string, unknown>[] }).__quitReplies.length))
    .toBe(2);
  expect(
    await page.evaluate(() => (window as unknown as { __quitReplies: Record<string, unknown>[] }).__quitReplies[1]),
  ).toEqual({ seq: 2, allow: true });
});
