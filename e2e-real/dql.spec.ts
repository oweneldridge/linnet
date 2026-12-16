import { test, expect, openApp, openNote } from "./fixture";

const Q_NOTE = [
  "start",
  "",
  "```dataview",
  'TABLE length(file.inlinks) AS In, length(file.outlinks) AS Out, file.aliases AS Al',
  'WHERE startswith(file.name, "Q") and file.name != "Q"',
  "SORT file.name ASC",
  "```",
  "",
  "```dataview",
  "LIST",
  'WHERE (file.name = "QA" or file.name = "QB" or file.name = "QC") and length(file.inlinks) > 0',
  "SORT file.name ASC",
  "```",
  "",
  "```dataview",
  "LIST",
  'WHERE (file.name = "QA" or file.name = "QB" or file.name = "QC") and length(file.outlinks) > 0',
  "SORT file.name ASC",
  "```",
  "",
  "```dataview",
  "LIST",
  "FROM outgoing([[QA]])",
  "SORT file.name ASC",
  "```",
  "",
  "```dataview",
  "LIST",
  'WHERE startswith(file.name, "Q")',
  "SORT file.name ASC",
  "```",
  "",
  "```dataview",
  "LIST",
  'WHERE endswith(file.name, "C")',
  "SORT file.name ASC",
  "```",
  "",
  "```dataview",
  "LIST",
  "WHERE bogusfn(file.name)",
  "```",
  "",
  "END",
].join("\n");

test.describe("DQL file link/alias fields, FROM outgoing, and errors", () => {
  test.use({
    vaultFiles: {
      "QA.md": "---\naliases: [qa-alias]\n---\nlinks to [[QB]] and [[QC]]\n",
      "QB.md": "links to [[QC]]\n",
      "QC.md": "none\n",
      "Q.md": Q_NOTE + "\n",
    },
  });

  test("renders inlinks, outlinks, aliases, FROM outgoing, startswith/endswith, and errors in Live Preview and Reading view", async ({
    page,
    vault,
  }) => {
    await openApp(page, vault);
    await openNote(page, "Q");
    await page.locator(".pane:not(.dock) .cm-line", { hasText: /^END$/ }).click();

    const checkBlocks = async (scope: string) => {
      const blocks = page.locator(`${scope} .query-block`);
      await expect(blocks).toHaveCount(7);

      // #16 TABLE file.inlinks / file.outlinks / file.aliases
      const rows = blocks.nth(0).locator("tbody tr");
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(0).locator("td")).toHaveText(["QA", "0", "2", "qa-alias"]);
      await expect(rows.nth(1).locator("td")).toHaveText(["QB", "1", "1", ""]);
      await expect(rows.nth(2).locator("td")).toHaveText(["QC", "2", "0", ""]);

      // #16 WHERE length(file.inlinks) > 0 / length(file.outlinks) > 0
      await expect(blocks.nth(1).locator("li")).toHaveText(["QB", "QC"]);
      await expect(blocks.nth(2).locator("li")).toHaveText(["QA", "QB"]);

      // #17 FROM outgoing([[QA]])
      await expect(blocks.nth(3).locator("li")).toHaveText(["QB", "QC"]);
      await expect(blocks.nth(3)).not.toContainText("No results");

      // #18 startswith / endswith
      await expect(blocks.nth(4).locator("li")).toHaveText(["Q", "QA", "QB", "QC"]);
      await expect(blocks.nth(5).locator("li")).toHaveText(["QC"]);

      // #18 runtime unknown function surfaces .query-error instead of "No results"
      await expect(blocks.nth(6).locator(".query-error")).toContainText("unknown function bogusfn()");
      await expect(blocks.nth(6)).not.toContainText("No results");
    };

    await checkBlocks(".pane:not(.dock) .cm-query");

    await page.locator('button[title^="Toggle Reading view"]').click();
    await expect(page.locator(".pane:not(.dock) .reading-view")).toBeVisible();
    await checkBlocks(".pane:not(.dock) .reading-view");
  });
});
