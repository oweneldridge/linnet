# linnet CLI

Command-line access to a Linnet/Obsidian vault. It reads and writes the vault's
Markdown files directly — **no running app required** — so it works headless
(e.g. in scripts, editors, and automation).

## Install

With [Homebrew](https://brew.sh) (macOS & Linux):

```sh
brew install oweneldridge/tap/linnet
```

Or from a clone (dependency-free Node 18+ script):

```sh
npm link            # exposes `linnet` on your PATH (uses the "bin" entry)
# or run it directly:
node cli/linnet.mjs --help
```

## Vault resolution

Each command needs a vault. It's found, in order:

1. `--vault <path>`
2. `$LINNET_VAULT` (or legacy `$BASALT_VAULT`)
3. walking up from the current directory for a `.obsidian`, `.linnet`, or `.basalt` folder

## Commands

```sh
linnet ls [--json]                 # list every note (relative paths)
linnet cat <note>                  # print a note (resolve by path, basename, or substring)
linnet path <note>                 # print a note's absolute path
linnet search <query> [--regex] [--limit N] [--json]
linnet new <title> [--folder F] [--content STR] [--force] [--open]
linnet open <note>                 # hand a linnet:// URI to the OS opener
linnet info [--json]               # vault path + note count
```

### Notes

- `search` is grep-like: it prints `rel:line: text`. `--regex` treats the query
  as a case-insensitive `RegExp`; otherwise it's a case-insensitive substring.
- `new` refuses to overwrite an existing note unless `--force`, sanitizes
  filesystem-hostile characters, and rejects path traversal (`..`).
- `open` emits `linnet://open?vault=…&note=…` to the OS. Linnet registers the
  `linnet://` scheme (and legacy `basalt://`), so a running app focuses and
  navigates to the note (and if it isn't running, launching it opens the link).
  Requires the bundled app — custom-scheme registration doesn't apply to
  `tauri dev`.

## Examples

```sh
export LINNET_VAULT=~/vaults/notes
linnet search "TODO" --limit 50
linnet cat 2026-07-12                     # today's daily note
linnet new "Meeting notes" --folder Journal --open
linnet ls --json | jq length
```
