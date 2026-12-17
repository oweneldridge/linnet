import { test, expect } from "@playwright/test";

// Properties panel — the mock's WithProps.md has frontmatter (status/priority/done).
test("Properties panel edits, adds, and removes frontmatter", async ({ page }) => {
  await page.goto("/app-harness.html");
  await page.evaluate(() => {
    Object.keys(localStorage).filter((k) => k.includes("workspace") || k.includes("rightTab")).forEach((k) => localStorage.removeItem(k));
  });
  await page.reload();
  await page.locator(".tree-row.file", { hasText: "WithProps" }).click();
  await expect(page.locator(".cm-editor")).toBeVisible();
  await page.locator(".pane.dock .tab.view-tab", { hasText: "Properties" }).click();
  await expect(page.locator(".properties .prop-key")).toHaveText(["status", "priority", "done"]);
  // Edit a value.
  const statusRow = page.locator(".prop-row", { hasText: "status" });
  await statusRow.locator(".prop-value").fill("final");
  await statusRow.locator(".prop-value").press("Enter");
  await expect(statusRow.locator(".prop-value")).toHaveValue("final");
  // Add a property.
  await page.locator(".prop-add .prop-value").fill("author");
  await page.locator(".prop-add-btn").click();
  await expect(page.locator(".properties .prop-key")).toContainText(["author"]);
  // Remove a property.
  await page.locator(".prop-row", { hasText: "priority" }).locator(".prop-del").click();
  await expect(page.locator(".properties .prop-key")).toHaveText(["status", "done", "author"]);
});

test("property inputs, prompt inputs, and task checkboxes all have accessible names", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __mockExtraFiles: Record<string, string> }).__mockExtraFiles = {
      "A11yProps.md": "---\ntitle: Hello\ndone: false\ncount: 3\ntags: [one, two]\n---\n\n# Body\n\n- [ ] buy milk\n- [x] ship patch\n",
    };
  });
  await page.goto("/app-harness.html");
  await page.evaluate(() => {
    Object.keys(localStorage).filter((k) => k.includes("workspace") || k.includes("rightTab")).forEach((k) => localStorage.removeItem(k));
  });
  await page.reload();
  await page.locator(".tree-row.file", { hasText: "A11yProps" }).click();
  await expect(page.locator(".cm-properties")).toBeVisible();

  // Trigger inline new-property inputs (.cm-prop-new).
  await page.locator(".cm-prop-add").click();
  await expect(page.locator(".cm-prop-keyinput")).toBeVisible();

  const unnamedCm = await page.evaluate(() =>
    [...document.querySelectorAll(".cm-prop-input, .cm-prop-check, .cm-prop-del, .cm-prop-additem, .cm-prop-removeitem, .cm-task-checkbox")]
      .filter((el) => !(el.getAttribute("aria-label") || "").trim())
      .map((el) => el.className),
  );
  expect(unnamedCm).toEqual([]);
  await expect(page.locator(".cm-task-checkbox").first()).toHaveAttribute("aria-label", "buy milk");

  // Properties panel add controls.
  await page.locator(".pane.dock .tab.view-tab", { hasText: "Properties" }).click();
  await expect(page.locator(".prop-add .prop-value")).toHaveAttribute("aria-label", "New property name");
  await expect(page.locator(".prop-add-btn")).toHaveAttribute("aria-label", "Add property");

  // Reading view task checkboxes.
  await page.locator(".pane:not(.dock) .cm-content").first().click();
  await page.keyboard.press("ControlOrMeta+e");
  await expect(page.locator(".reading-view .md-task-check").first()).toHaveAttribute("aria-label", "buy milk");
  await expect(page.locator(".reading-view .md-task-check").nth(1)).toHaveAttribute("aria-label", "ship patch");

  // Prompt modal input (.prompt-input).
  await page.keyboard.press("ControlOrMeta+p");
  await page.locator(".palette-input").first().fill("New folder");
  await page.keyboard.press("Enter");
  await expect(page.locator(".prompt-input")).toHaveAttribute("aria-label", /.+/);
});
