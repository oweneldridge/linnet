import { test, expect } from "@playwright/test";

// Audio recorder — mic hardware is mocked (getUserMedia + MediaRecorder) so the
// full record → save-attachment → embed-at-cursor flow runs headless.
test("record audio saves an attachment and embeds it in the note", async ({ page }) => {
  await page.addInitScript(() => {
    // @ts-expect-error test shim
    navigator.mediaDevices = navigator.mediaDevices || {};
    navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] }) as unknown as MediaStream;
    class FakeRec {
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        setTimeout(() => this.ondataavailable?.({ data: new Blob(["x"], { type: "audio/webm" }) }), 10);
      }
      stop() {
        this.onstop?.();
      }
    }
    // @ts-expect-error test shim
    window.MediaRecorder = FakeRec;
  });
  await page.goto("/app-harness.html");
  await page.evaluate(() => {
    Object.keys(localStorage).filter((k) => k.includes("workspace")).forEach((k) => localStorage.removeItem(k));
  });
  await page.reload();
  await page.locator(".tree-row.file", { hasText: "Ideas" }).click();
  await expect(page.locator(".cm-editor")).toBeVisible();
  await page.locator('.ribbon-btn[title^="Command palette"]').click();
  await page.locator(".palette-input").first().fill("Record audio");
  await page.keyboard.press("Enter");
  await expect(page.locator(".rec-indicator")).toBeVisible();
  await page.locator(".rec-stop").click();
  await expect(page.locator(".rec-indicator")).toHaveCount(0);
  await expect(page.locator(".pane .cm-content")).toContainText(/!\[\[Recording .*\.webm\]\]/);
});

test("failed recording stays recoverable with download, retry, and discard", async ({ page }) => {
  await page.addInitScript(() => {
    // @ts-expect-error test shim
    navigator.mediaDevices = navigator.mediaDevices || {};
    navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] }) as unknown as MediaStream;
    class FakeRec {
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        setTimeout(() => this.ondataavailable?.({ data: new Blob(["recorded-bytes"], { type: "audio/webm" }) }), 10);
      }
      stop() {
        this.onstop?.();
      }
    }
    // @ts-expect-error test shim
    window.MediaRecorder = FakeRec;
    let failWrite = true;
    (window as unknown as { __setFail: (v: boolean) => void }).__setFail = (v) => (failWrite = v);
    (window as unknown as { __mockHook: (cmd: string) => unknown }).__mockHook = (cmd) => {
      if (cmd === "write_attachment" && failWrite) return Promise.reject("disk full");
    };
  });
  await page.goto("/app-harness.html");
  await page.locator(".tree-row.file", { hasText: "Ideas" }).click();
  await expect(page.locator(".cm-editor")).toBeVisible();
  await page.locator('.ribbon-btn[title^="Command palette"]').click();
  await page.locator(".palette-input").first().fill("Record audio");
  await page.keyboard.press("Enter");
  await page.locator(".rec-stop").click();

  const bar = page.locator(".unsaved-recording");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("Recording not saved");
  await expect(bar.locator("a[download]")).toHaveAttribute("href", /^blob:/);

  await page.evaluate(() => (window as unknown as { __setFail: (v: boolean) => void }).__setFail(false));
  await bar.getByRole("button", { name: "Retry save" }).click();
  await expect(bar).toHaveCount(0);
  await expect(page.locator(".pane .cm-content")).toContainText(/!\[\[Recording .*\.webm\]\]/);
});

test("recordings over 4 MB stream in chunks without hitting a 64 MB cap", async ({ page }) => {
  await page.addInitScript(() => {
    // @ts-expect-error test shim
    navigator.mediaDevices = navigator.mediaDevices || {};
    navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] }) as unknown as MediaStream;
    class FakeRec {
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        const big = new Uint8Array(4 * 1024 * 1024 + 128);
        big.fill(65);
        setTimeout(() => this.ondataavailable?.({ data: new Blob([big], { type: "audio/webm" }) }), 10);
      }
      stop() {
        this.onstop?.();
      }
    }
    // @ts-expect-error test shim
    window.MediaRecorder = FakeRec;
    const cmds: string[] = [];
    (window as unknown as { __cmds: string[] }).__cmds = cmds;
    (window as unknown as { __mockHook: (cmd: string) => void }).__mockHook = (cmd) => {
      if (cmd.endsWith("_attachment")) cmds.push(cmd);
    };
  });
  await page.goto("/app-harness.html");
  await page.locator(".tree-row.file", { hasText: "Ideas" }).click();
  await expect(page.locator(".cm-editor")).toBeVisible();
  await page.locator('.ribbon-btn[title^="Command palette"]').click();
  await page.locator(".palette-input").first().fill("Record audio");
  await page.keyboard.press("Enter");
  await page.locator(".rec-stop").click();

  await expect(page.locator(".pane .cm-content")).toContainText(/!\[\[Recording .*\.webm\]\]/);
  const cmds = await page.evaluate(() => (window as unknown as { __cmds: string[] }).__cmds);
  expect(cmds).toEqual(["begin_attachment", "append_attachment", "append_attachment", "finish_attachment"]);
});
