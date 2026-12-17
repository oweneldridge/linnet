# Parity harness

- One case is one folder: a starting vault, a steps file and a compare file. `record` runs the steps in Obsidian once and saves what it left on disk, plus what the case asked to observe, as a golden. `check` runs the same steps in Linnet on a fresh copy and diffs against the golden, so CI and Linnet-only runs never need Obsidian.
- The case author writes every case, and the machinery decides nothing about which cases exist. The Obsidian driver can be swapped: a manual checklist, or the documented Obsidian CLI once it's enabled. Each driver says which step kinds and probes it supports. A case it can't run is reported as skipped, never as passing, and so is any output the harness can't parse.
- Cases live in the Linnet repo under `parity/cases/<id>/` and goldens under `parity/goldens/<id>/`. The machinery lives under `parity/harness/`. Goldens are written only by `record`, never by hand.
- Runs go to `~/parity-vaults/<stamp>-record` or `-check`, outside iCloud. The harness refuses any vault path inside iCloud (`~/Library/Mobile Documents`), a folder in `PARITY_PROTECT` (colon-separated), or a vault Obsidian already lists outside `~/parity-vaults/`.

## Case folder

```
parity/cases/<id>/
  case.json      what the case is and where its expected behaviour is documented
  vault/         the starting vault, copied fresh for each app
  steps.json     what to do, in app-neutral terms
  compare.json   optional; what to compare (defaults below)
```

`<id>` is lowercase words joined by hyphens. Cases are independent; order doesn't matter.

### case.json

```json
{
  "title": "Renaming a note updates a link to it",
  "source": "https://help.obsidian.md/...",
  "obsidian": "1.14",
  "settings": {
    "app.json": { "newLinkFormat": "shortest", "alwaysUpdateLinks": true }
  },
  "tags": ["links", "rename"]
}
```

- `source`: the public help page or changelog entry the case comes from. Required. A case with no public source isn't accepted.
- `settings`: each key is a file under `.obsidian/`, written as JSON before the run, on top of whatever `vault/.obsidian/` holds. Both apps get the same files.
- `tags`: free text, used for filtering (`--tag=links`) and for the scoreboard.

### vault/

Plain files, exactly as they should be on disk. Text files are UTF-8; a case that needs another encoding or CRLF line endings includes the file byte for byte. Binary files (images, PDFs) go in as they are. An empty folder needs a `.keep` file, which the harness deletes before the run.

### steps.json

A list of steps. Each one has a `do` and its arguments. Paths are vault-relative with `/`.

```json
[
  { "do": "rename", "path": "Note.md", "to": "Note renamed.md" },
  { "do": "wait" }
]
```

Step kinds in the first version:

| `do` | Arguments | Meaning |
|---|---|---|
| `rename` | `path`, `to` | rename or move a file or folder with the app's own rename or move, as a user would |
| `create` | `path`, `content` | create the note through the app (quick switcher, or the CLI's `create`), then put `content` in as a plain-text paste |
| `delete` | `path` | delete through the app, with the vault's own delete setting |
| `type` | `path`, `at`, `text` | open the note, put the caret at `at` (`{"line": n, "ch": n}`, 0-based, or `"end"`), and type `text` key by key. `\n` is Enter |
| `key` | `path`, `at`, `keys` | same, but presses a key chord such as `Mod-b` or `Tab`. `Mod` is Cmd on macOS, Ctrl elsewhere |
| `command` | `name`, `path` and `id` (optional) | run a command from the command palette by its visible name, with this note open. The CLI driver runs commands by `id` and skips a step without one |
| `observe` | `name`, `what` | record a value for comparison (below) |
| `wait` | `ms` (optional) | let the app settle and save; default 2000 |
| `select` | `path`, `from` and `to`, or `ranges` | open the note and select from `from` to `to`, each `{"line": n, "ch": n}`, 0-based (`to` after `from`). Use `ranges` (non-empty ordered `{ from, to }` list) for multiple selections |
| `select-files` | `paths` | open the file explorer, expand any closed parent folders, and select these files (clicking a single file, or Option-clicking when selecting several) |
| `paste` | `path`, `at`, `text`, and `html` and `plain` (optional) | put the caret at `at` and paste `text`, with `html` as well if given, as if copied from somewhere else. With no `html` only plain text is on the clipboard. `"plain": true` pastes with Cmd-Shift-V |
| `answer` | `button` | click the button with exactly this label in the dialog the app is showing. It fails if nothing asks within 5 s, or if the dialog has no button with that label, and the error lists the labels it has. The CLI driver can't |

Planned: `drag` and setting properties through the Properties view.

In `type`, `key` and `paste`, `at` can also be `"caret"`: the step acts where the step right before it left the caret or selection, without opening the note or moving anything. That step, not counting `wait`, must be a `select`, `type`, `key` or `paste` in the same note.

Any step can carry `"note"`: free text shown to a person running the manual driver (for example a setting to check before starting). Automated drivers ignore it, so a case must not depend on it for anything a script has to do.

The CLI covers `rename`, `create`, `delete`, `command` and the read-back probes, for files only: it can't rename or move a folder. It has no typing or key commands, so a case with `type` or `key` steps is recorded with the manual driver.

Each step runs to completion before the next one starts. After the last step the harness waits, closes the vault in both apps, then copies each vault to the run folder.

### observe

Some behaviour leaves nothing on disk. `observe` records a named value from a fixed list of probes. Each probe takes `path` (the note it's about) unless noted, and values are plain data so a CLI, a UI driver or a person can all produce them.

| `what` | Value |
|---|---|
| `words` | `{ "words": n, "characters": n }` for the note |
| `backlinks` | the paths of notes that link to it, sorted, each with its link count: `[["A.md", 2], ...]` |
| `outline` | its headings in order, as the Outline pane nests them: `[[depth, "text"], ...]`, where depth 0 is the shallowest heading level the note uses |
| `tags` | tags with counts, sorted by tag: `[["#tag", n], ...]`; with no `path`, the whole vault |
| `search` | how many files match `query` (extra argument); no `path` |
| `unresolved` | `[source path, link text]` pairs for links that go nowhere, sorted; no `path` |
| `reading-text` | Reading view's visible text for the note, whitespace collapsed. Manual and UI drivers only |
| `status-bar` | list of visible status bar strings in order; optional `path` opens the note first. Manual and UI drivers only |

New probes get added to this table first, then to every driver. A driver that lacks a probe skips the case. Linnet's driver can also leave one probe unread; see [Linnet's driver](#linnets-driver). Probes compare values, not how an app lays them out.

### compare.json

Defaults when the file is missing:

```json
{
  "files": "all",
  "ignore": [".obsidian/**", ".trash/**", ".linnet/**", ".basalt/**", "**/.DS_Store"],
  "observations": "all"
}
```

- `files`: `"all"` compares the whole vault tree (names and bytes). A list of globs compares only those.
- `ignore`: globs left out of the comparison. Apps write their own state under `.obsidian/`, so it's ignored by default. To compare one of those files, list globs in `files` instead, for example `["**/*.md", ".obsidian/bookmarks.json"]`; `ignore` doesn't apply to a `files` list.
- `observations`: `"all"`, a list of `observe` names, or `"none"`.
- No normalisation by default: bytes must match. A case can opt in with `"normalise": ["final-newline"]` or `["json-key-order"]`, and the report says when one was used.

## Goldens

```
parity/goldens/<id>/
  meta.json          Obsidian version, driver, date, and a hash of the case folder
  vault/             Obsidian's vault after the steps, minus ignored paths
  observations.json  { "<observe name>": value }
```

`check` refuses a golden whose hash doesn't match its case (the case changed since it was recorded) and reports the case as stale, not as passing or failing. Re-record after an Obsidian update; `meta.json` says which version each golden came from.

## Run folder

```
~/parity-vaults/<stamp>-record|check/
  cases/<id>/            copy of each case as run
  obsidian/<id>/         Obsidian's vault after the steps (record only)
  linnet/<id>/           Linnet's vault after the steps (check only)
  observations.json      { "<id>": { "obsidian": {...}, "linnet": {...} } }
  report.json            per case: same | differs | skipped | stale (with reason), plus the diff
  report.md              the same, for reading
```

`report.json` is the input for the scoreboard: a case id, its tags and its result.

## Drivers

Each driver is a module in `parity/harness/drivers/` with the same small interface: which step kinds and probes it supports, open a vault folder, run one step, read one probe, close the vault. `--obsidian=<driver>` picks Obsidian's; Linnet's is always the web build on `linnet-server`, driven with Playwright through the UI.

- `manual`: prints a numbered checklist per case for a person to do in Obsidian, then waits. Observations are typed in at a prompt. This is how the Oct 13 rename run worked.
- `cli`: the documented Obsidian CLI (needs the 1.12.7+ installer and the one-time switch in Settings > General). Only the documented, non-developer commands: never `eval`, any `dev:` command or `devtools`. It works in one vault registered once by hand, `~/parity-vaults/obsidian-fixture` (or `PARITY_OBSIDIAN_VAULT`). That vault keeps Obsidian's default settings except "Automatically update internal links", which is on, because otherwise a rename waits on a dialog; the run stops if it's off. Each case's files are swapped into it, and cases with `settings` are skipped for now. `vault=` comes first on every call, and before touching anything the driver checks that `vault=` reaches the fixture's own folder. Rename, move and delete targets must resolve inside it. If the fixture vault isn't registered with Obsidian, the run stops and says so; it never edits Obsidian's config to register one.
- `ui`: macOS System Events, for what the CLI can't do: `type`, `key`, `select`, `select-files`, `paste`, `answer`, a `command` with no `id`, the `reading-text` and `status-bar` probes, and `settings` files. Everything else goes through `cli`, with the same fixture and settling. Same rules as `cli`, and never CDP. Close the real vaults first, keep the screen unlocked, and leave the Mac alone: a run takes keyboard focus. `caffeinate` keeps an idle Mac from locking.
  - Right before every Return and every chord with Cmd, Ctrl or Option, in the same script as the key, it checks that Obsidian is the frontmost app and that every Obsidian window is the fixture's. If not, the run stops and no later key is sent. A newline in `type` text is a Return, and so are the Returns the driver presses itself. Plain keys go unchecked, and the run also stops if a `type` ends with Obsidian no longer in front.
  - After moving the caret it selects back to one end and compares with the file. A caret that isn't where the case asked skips the case. So far this has skipped 3 of 3 notes with frontmatter and 0 of 2 without. The cause hasn't been tested.
  - `select` puts the caret at `from` the same way (picking any inline-markup range first so Live Preview reveals its delimiters), then holds Shift and goes down a line at a time, back to the line's start, and along. Extra items in `ranges` are added by guarded Option-drag over `.cm-line` runs read from the accessibility tree, using font-scaled character positions. It copies the selection and compares it with the file, and a mismatch skips the case. `"caret"` isn't checked: it counts on nothing having moved since the step before.
  - `select-files` opens the file explorer, expands collapsed parent folders by guarded click, and either clicks a single file or toggles unwanted selections off and Option-clicks each wanted file on, verifying the selected rows in the accessibility tree. Guarded pointer calls check screen lock, frontmost Obsidian, single-vault fixture windows, and window bounds before any mouse event, and always release Option in `finally`.
  - The clipboard, every type on it, is saved before the first key and put back when the run ends, including after Ctrl-C. It's held in memory, never logged or written to disk. A process killed outright can't put it back. During the run the caret check and `paste` overwrite it.
  - `reading-text` comes from the accessibility tree, without the note's name or its properties: copying from Reading view gives the source. Runs are joined by where they sit on the page, so spacing can differ from a browser's `innerText`. `status-bar` reads non-empty text runs from `.status-bar` in order; when given `path`, it clears any prior selection by focusing and moving to the top of markdown notes and waits for the bar to settle.
  - A `command` with no `id` goes through the palette, and nothing checks it picked the right row. See below for dialogs. `type` text outside plain ASCII skips the case. A case's `settings` go into the fixture's own `.obsidian` and come back after the case.
  - At the end of each case it looks for anything still waiting on an answer: a modal, a suggestion list, a second window, a system sheet or a native menu. A case that leaves one errors and records nothing. Any older golden stays on disk until the case records again. The driver then closes it with a reload, and Escape if that isn't enough, and the run goes on. If it stays open, or the page can't be seen because the window is minimized or the screen locked, the run stops. Notices don't count. When it's a dialog, the error lists its buttons, so the case can add an `answer` step for one. The `cli` driver has no such check. It only sees what's open at the end of a case, a dialog opening more than 2 seconds after the last file change can be missed, and it hasn't met a real system sheet.
  - `answer` presses the button through the accessibility tree, in the window whose title is the fixture's. No key is sent, so it needs no front-app check. It waits up to 5 s for a dialog, and up to 5 s more for it to close after the click. It only clicks in Obsidian's own dialogs: if a native menu, a system sheet, a suggestion list or another window is open too, the case fails. A rename that asks first doesn't answer the CLI until the dialog closes, so that step takes 30 s and then counts because the file moved.
  - Not built: clicking Link on a mention, view options, Live Preview text, suggestion choices, prompts, folder moves. Computed colour and style need devtools, so they stay out.

What the CLI does, as seen on 1.14.4:

- A failed command still exits 0 and prints `Error: ...` (or `Vault not found.`) on stdout. The driver counts that as a failure and skips the case.
- Every write prints where it ended up (`Created: X`, `Renamed: a -> b`, `Moved: a -> b`), and the driver skips the case when that isn't the step's path. `create` on a path that's taken makes `Name 1.md` instead.
- `move` won't create a missing folder, so a move into one skips.
- `delete` follows the vault's delete setting but didn't ask about a note's attachments, so a case about attachment cleanup needs the manual driver.
- A call that doesn't answer in 30 seconds stops the run. Obsidian is most likely showing a dialog in the fixture window, and a request it already took can still finish once the dialog closes.
- Output shapes aren't documented. The parsers read what the 1.14.4 CLI prints (JSON, with counts as strings, and `No ... found.` for nothing), and anything else makes the case skipped.

Settling, before and during a case:

- New files aren't in Obsidian's index right away, nothing in the CLI says when they are, and neither a fixed wait nor a quiet spell shows it. 200 new notes sat near 0 for 4.6 s then landed in 1.5 s. A note written last was seen with 28 of 200 read. A read 1.5 s after a swap got 0 of 25 tags.
- So before a case's first step, each note goes in with a tag of its own on line 1, and each canvas with a card holding a dead link of its own. Once the index has them all, the exact bytes go back. A mark leaving the index shows that file's real text has been read, and the steps start only when all of them, and any left by a stopped run, have gone. A case doesn't need a leading `wait` for this. It adds about 1 to 4 s for up to 25 notes. A canvas that can't be parsed gets no mark, and other file types have none.
- A window can stop reading canvases while notes go on: a canvas then never reached the index in 45 s, and a rename never fixed its links, until a reload. The cause isn't known. So each run starts by reloading the fixture's window, and a case whose only unread files are canvases gets one more reload after 8 s. If that doesn't clear it, the case ends in an error.
- A client sometimes never gets its answer while later ones do. That happened a few times in each full run, and not in 450 reads on a vault with nothing changing. A read is asked again. A write can't be, so the disk decides: if the file moved, appeared or went, the write counts, with no reply to check. If it hasn't, or for a `command`, that case ends in an error with no golden, the window reloads, and the next case runs. Two in a row stop the run.
- A write has no mark to watch. An `observe` after a write, and the copy of the vault at the end, wait for the value to hold still (1 s and 2 s). That's weaker: it can't see a stall longer than the hold. Add a `wait` if a case needs more.
- If the index doesn't get there within 120 s (`PARITY_SETTLE_MS`), the case ends in an error and writes no golden. Back-to-back swaps of hundreds of new notes can keep Obsidian busy past the 30 s limit (`PARITY_OBSIDIAN_TIMEOUT_MS`), which stops the run.

## Running

```
npm run parity:record -- --obsidian=manual|cli [--tag=links] [--case=<id>]
npm run parity:check [-- [--tag=links] [--case=<id>]]
```

`record` prepares the run folder, runs Obsidian's side with the chosen driver and writes goldens. `check` builds Linnet (`vite build`, `cargo build -p linnet-server`), runs Linnet's side unattended against every case that has a fresh golden, and writes the report. It exits non-zero if any case differs.

### Linnet's driver

`check` goes through the web build's UI, and that can't read everything:

- A `settings` key Linnet doesn't read skips the case, because it would otherwise run as if the key weren't set. `alwaysUpdateLinks: true` still runs, since Linnet's rename always does that. As Linnet learns a key, add it to `READS` in `drivers/linnet.spec.ts`.
- The side panels only follow notes, so a probe whose `path` isn't a `.md` file goes unread. The rest of the case still counts: the report says `not read:` beside it and the summary counts those cases. A case that only reads and has nothing left to read is skipped.
- `answer` clicks in Linnet's own dialogs, which are `<dialog>` elements. Linnet asks some things with the browser's `confirm()`, which has no labels to match, so no case can answer one, and Playwright dismisses any that comes up outside a `delete`. If Linnet asks nothing, the case errors and the Playwright output says why.
- `select`, `paste` and `"caret"` set single or multiple selections through CodeMirror, as the caret already was, and a paste is a paste event carrying the text and any HTML. Cmd-Shift-V can't be sent that way, so a plain paste skips the case.
- `select-files` clicks one file in the explorer, or skips when more than one path is asked because Linnet has no multi-file selection.
- `status-bar` reads trimmed text items from `.status-bar .status-bar-item` in order.
- `unresolved` reads the Links view one note at a time. No default layout shows that view, so the driver adds it to the saved layout before the case's steps. It lists a dead link once per note, ignoring case, and keeps the text as written, so `[[Nope.md]]` reads as `Nope.md`. A vault with a canvas leaves the probe unread.

## Tests

`npm run test:parity` runs the harness's own unit tests. They don't need either app.
