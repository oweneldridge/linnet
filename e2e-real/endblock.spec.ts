import { test, expect, openApp, openNote, settle } from "./fixture";

const pic = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#8a8"/></svg>';

const cases: Record<string, string> = {
  "A1.md": "text\n\n```mermaid\ngraph TD\nA-->B\n```",
  "A2.md": "text\n\n```js\nconst a=1;\n```",
  "A3.md": "text\n\n| a | b |\n| - | - |\n| 1 | 2 |",
  "A4.md": "text\n\n<div>html</div>",
  "A5.md": "text\n\n![[pic.svg|200]]",
  "A6.md": "text\n\n$$\nx\n$$",
  "A7.md": "text\n\n![[Inner]]",
  "A8.md": "text\n\n> [!note] t\n> b",
  "A9.md": "text\n\n```query\nLIST\n```",
};

test.describe("clicking below a block that ends a note with no trailing newline", () => {
  test.use({
    vaultFiles: {
      ...cases,
      "Inner.md": "inner\n",
      "pic.svg": pic,
      "Plain.md": "plain paragraph",
      "FencedNl.md": "text\n\n```js\nconst a=1;\n```\n",
    },
  });

  test("opens a new line instead of typing into the block source", async ({ page, vault }) => {
    await openApp(page, vault);

    const clickBelow = async (name: string) => {
      await openNote(page, name);
      await page.locator(".pane:not(.dock) .cm-line").first().click();
      await page.waitForTimeout(100);
      const bottom = await page.evaluate(() => {
        const c = document.querySelector(".pane:not(.dock) .cm-content")!;
        const kids = [...c.children].filter((k) => k.getBoundingClientRect().height > 0);
        const last = kids[kids.length - 1].getBoundingClientRect();
        const cb = c.getBoundingClientRect();
        return { x: cb.x, y: last.bottom };
      });
      await page.mouse.click(bottom.x + 80, bottom.y + 12);
      await page.keyboard.type("E");
    };

    for (const [file, orig] of Object.entries(cases)) {
      const name = file.replace(/\.md$/, "");
      await clickBelow(name);
      const sep = name === "A4" || name === "A8" ? "\n\n" : "\n";
      await expect.poll(() => vault.read(file)).toBe(`${orig}${sep}E`);
    }

    await clickBelow("Plain");
    await expect.poll(() => vault.read("Plain.md")).toBe("plain paragraphE");

    await clickBelow("FencedNl");
    await settle(page, 1200);
    expect(vault.read("FencedNl.md")).toBe("text\n\n```js\nconst a=1;\n```\nE");
  });
});
