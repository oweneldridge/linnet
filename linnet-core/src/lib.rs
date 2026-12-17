// Linnet — local-first Markdown knowledge base.
// Copyright (C) 2026 Owen Eldridge
// Licensed under AGPL-3.0-or-later. See LICENSE.
//
// The vault is a plain folder of Markdown files (Obsidian-compatible). All file
// IO lives here in Rust rather than being exposed to the webview. The canonical
// vault root is held in managed state, set once by `open_vault`; every other
// command validates its paths against that root, so the webview can never name
// an arbitrary filesystem location. All writes are atomic (temp + fsync +
// rename), and symlinks are never followed or created through.
//
// Paths are matched between read_vault and the filesystem watcher by VAULT-
// RELATIVE path (not absolute), because macOS FSEvents reports firmlink/symlink-
// resolved absolute paths that won't string-match the dialog-derived path.

use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// A note plus its full content — returned in bulk so the frontend can build
/// its link/metadata index in a single IPC round-trip. File stats (ms epoch /
/// bytes; 0 when unavailable) feed Bases' file.mtime/ctime/size.
#[derive(Serialize, Clone)]
pub struct VaultNote {
    path: String,
    rel: String,
    name: String,
    content: String,
    mtime: u64,
    ctime: u64,
    size: u64,
}

/// (mtime ms, ctime ms, size bytes) for a file, all 0 on error — stat data is
/// display metadata, never worth failing a vault scan over.
fn file_stats(md: Option<&fs::Metadata>) -> (u64, u64, u64) {
    let Some(m) = md else { return (0, 0, 0) };
    let to_ms = |t: std::io::Result<SystemTime>| -> u64 {
        t.ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    };
    (to_ms(m.modified()), to_ms(m.created()), m.len())
}

/// A changed note reported by the watcher: absolute path (for reading) plus the
/// vault-relative path (the stable key the frontend matches on), and its stats
/// as the change left them (0 when unavailable).
#[derive(Serialize, Clone)]
pub struct ChangedNote {
    path: String,
    rel: String,
    mtime: u64,
    ctime: u64,
    size: u64,
    /// Only its times or attributes changed, so its text needn't be read.
    #[serde(rename = "statsOnly", skip_serializing_if = "std::ops::Not::not")]
    stats_only: bool,
}

static WRITE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// User-visible product name and vault config/temp prefixes (keeping legacy
/// `.basalt` / `.basalt-tmp-` compatibility for existing vaults).
pub const APP_NAME: &str = "Linnet";
pub const CONFIG_DIR: &str = ".linnet";
pub const LEGACY_CONFIG_DIR: &str = ".basalt";
pub const TEMP_PREFIX: &str = ".linnet-tmp-";
pub const LEGACY_TEMP_PREFIX: &str = ".basalt-tmp-";

/// Notes larger than this are listed without content (the editor still opens
/// them on demand via read_note); keeps the bulk IPC message bounded.
const MAX_INDEXED_NOTE_BYTES: u64 = 5_000_000;
/// A plugin's main.js larger than this is skipped (a plugin is code, not data).
const MAX_PLUGIN_BYTES: u64 = 10_000_000;

/// Directories we never descend into. `.obsidian` keeps Linnet and Obsidian
/// able to share a vault without fighting over config.
fn is_ignored_dir(name: &str) -> bool {
    matches!(name, ".obsidian" | ".git" | ".trash" | "node_modules") || name.starts_with('.')
}

/// Windows reserved device names — rejected on every platform for portability.
fn is_reserved_name(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let bytes = upper.as_bytes();
    if upper.len() == 4 && (upper.starts_with("COM") || upper.starts_with("LPT")) {
        let d = bytes[3];
        return d.is_ascii_digit() && d != b'0';
    }
    false
}

/// Compute `p` relative to the vault `root`, tolerating macOS firmlink prefixes
/// that FSEvents may prepend to the watched path.
fn rel_under(root: &Path, p: &Path) -> Option<String> {
    if let Ok(r) = p.strip_prefix(root) {
        return Some(r.to_string_lossy().to_string());
    }
    let ps = p.to_string_lossy();
    for prefix in ["/System/Volumes/Data", "/private"] {
        if let Some(rest) = ps.strip_prefix(prefix) {
            if let Ok(r) = Path::new(rest).strip_prefix(root) {
                return Some(r.to_string_lossy().to_string());
            }
        }
    }
    None
}

/// True if any component of the (relative) path is dotted/ignored.
fn rel_has_ignored_component(rel: &str) -> bool {
    Path::new(rel)
        .components()
        .any(|c| is_ignored_dir(&c.as_os_str().to_string_lossy()))
}

/// Resolve `path` and confirm it lives inside `root`. For not-yet-existing
/// files, the parent is canonicalized and the final segment must not be a
/// symlink (a dangling symlink would otherwise let a write escape the vault).
fn ensure_in_vault(root: &Path, path: &str) -> Result<PathBuf, String> {
    let target = PathBuf::from(path);
    if lexically_within(root, &target) {
        return resolve_in_vault(root, &target);
    }
    // Another spelling of a vault path (through a symlinked parent such as
    // macOS's /var) still works, but every failure reads the same, so the reply
    // never reveals what exists outside the vault.
    resolve_in_vault(root, &target).map_err(|_| "path escapes vault".to_string())
}

fn resolve_in_vault(root: &Path, target: &Path) -> Result<PathBuf, String> {
    let resolved = if target.exists() {
        fs::canonicalize(target).map_err(|e| format!("path: {e}"))?
    } else {
        let is_dangling_symlink = fs::symlink_metadata(target)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        if is_dangling_symlink {
            return Err("path is a symlink".into());
        }
        let parent = target.parent().ok_or("invalid path")?;
        let cparent = fs::canonicalize(parent).map_err(|e| format!("path: {e}"))?;
        let name = target.file_name().ok_or("invalid path")?;
        cparent.join(name)
    };
    if resolved.starts_with(root) {
        Ok(resolved)
    } else {
        Err("path escapes vault".into())
    }
}

/// Whether `target`, with `.` and `..` resolved as text, sits under `root`.
fn lexically_within(root: &Path, target: &Path) -> bool {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in target.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return false;
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.starts_with(root)
}

/// Atomically replace `path` with `content`: write a hidden non-`.md` temp in
/// the same directory, fsync it, then rename over the target. A crash mid-write
/// can no longer truncate the note, and we never write through a symlink.
/// Normalize a file's line endings to LF for the in-memory / editor
/// representation (CodeMirror does this anyway — its Text always joins with LF —
/// so the whole frontend works in LF and content comparisons stay consistent).
/// Disk fidelity is preserved separately: `write_note` re-applies the file's
/// existing EOL, so a CRLF file round-trips CRLF on disk.
fn to_lf(s: &str) -> String {
    if s.contains('\r') {
        s.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        s.to_string()
    }
}

/// The dominant line ending of an existing file (`"\r\n"` vs `"\n"`), read from
/// a prefix and decided by MAJORITY (so a lone CRLF/LF first line, or a very
/// long first line, doesn't flip the whole file's convention). LF when the file
/// is absent, has no break in the prefix, or is unreadable — so new notes are
/// created LF (Obsidian's default).
fn existing_eol(path: &Path) -> &'static str {
    use std::io::Read;
    let Ok(mut f) = fs::File::open(path) else {
        return "\n";
    };
    let mut buf = vec![0u8; 65536];
    let n = f.read(&mut buf).unwrap_or(0);
    let bytes = &buf[..n];
    let lf = bytes.iter().filter(|&&b| b == b'\n').count();
    if lf == 0 {
        return "\n";
    }
    let crlf = bytes.windows(2).filter(|w| w == b"\r\n").count();
    let lone_lf = lf - crlf;
    if crlf > 0 && crlf >= lone_lf {
        "\r\n"
    } else {
        "\n"
    }
}

/// Re-apply a file's existing line endings to editor output (which is always
/// LF): CRLF files round-trip CRLF, new/LF files stay LF. Shared by the note,
/// canvas, and base write paths.
fn preserve_eol(resolved: &Path, content: &str) -> Vec<u8> {
    let lf = to_lf(content);
    if existing_eol(resolved) == "\r\n" {
        lf.replace('\n', "\r\n").into_bytes()
    } else {
        lf.into_bytes()
    }
}

fn atomic_write(path: &Path, content: &[u8]) -> Result<(), String> {
    if fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("refusing to write through a symlink".into());
    }
    let parent = path.parent().ok_or("invalid path")?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = WRITE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp = parent.join(format!("{TEMP_PREFIX}{nanos}-{n}.tmp"));
    let original = fs::metadata(path).ok();
    let mut created = false;
    let result = (|| -> Result<(), String> {
        // A fresh file only: never follow or reuse something already at the path.
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| format!("temp: {e}"))?;
        created = true;
        f.write_all(content).map_err(|e| format!("write: {e}"))?;
        // The rename replaces the file, so carry over what Obsidian and Dataview
        // read from it: permissions and the creation time (file.ctime/cday).
        if let Some(m) = &original {
            keep_owner(&f, m);
            let _ = f.set_permissions(m.permissions());
            keep_created(&f, m);
            keep_xattrs(path, &temp);
        }
        f.sync_all().map_err(|e| format!("fsync: {e}"))?;
        fs::rename(&temp, path).map_err(|e| format!("rename: {e}"))
    })();
    // Clean up only a temp this call made, never a file that was already there.
    if result.is_err() && created {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Write a new file at `path` in one step: a temp file linked into place, which
/// fails if anything is there. Where hard links aren't supported it's created
/// in place instead, still never over an existing file.
fn create_whole(path: &Path, content: &[u8]) -> Result<(), String> {
    create_whole_with(path, content, |from, to| fs::hard_link(from, to))
}

fn create_whole_with(path: &Path, content: &[u8], link: impl FnOnce(&Path, &Path) -> std::io::Result<()>) -> Result<(), String> {
    let exists = |e: std::io::Error| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            "note already exists".to_string()
        } else {
            format!("create: {e}")
        }
    };
    let parent = path.parent().ok_or("invalid path")?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = WRITE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp = parent.join(format!("{TEMP_PREFIX}{nanos}-{n}.tmp"));
    let written = (|| -> Result<(), String> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| format!("temp: {e}"))?;
        f.write_all(content).map_err(|e| format!("write: {e}"))?;
        f.sync_all().map_err(|e| format!("fsync: {e}"))
    })();
    let linked = written.map(|()| link(&temp, path));
    let _ = fs::remove_file(&temp);
    match linked? {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(exists(e)),
        // No hard links here (some network and FAT drives).
        Err(_) => create_in_place(path, |f| f.write_all(content).and_then(|()| f.sync_all())),
    }
}

/// Make a new file at `path` and write it with `write`, taking it away again
/// if that fails, so no empty or partial note is left.
fn create_in_place(path: &Path, write: impl FnOnce(&mut fs::File) -> std::io::Result<()>) -> Result<(), String> {
    let mut f = fs::OpenOptions::new().write(true).create_new(true).open(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            "note already exists".to_string()
        } else {
            format!("create: {e}")
        }
    })?;
    let written = write(&mut f).map_err(|e| format!("write: {e}"));
    if written.is_err() {
        drop(f);
        let _ = fs::remove_file(path);
    }
    written
}

/// A server running as root (the Docker image) must not hand the note to root:
/// a sync tool running as the vault's owner, like unison, could no longer read
/// a 0600 note. Anyone else can't change owners, and doesn't need to.
#[cfg(unix)]
fn keep_owner(f: &fs::File, m: &fs::Metadata) {
    use std::os::unix::fs::MetadataExt;
    let _ = std::os::unix::fs::fchown(f, Some(m.uid()), Some(m.gid()));
}

#[cfg(not(unix))]
fn keep_owner(_f: &fs::File, _m: &fs::Metadata) {}

#[cfg(target_os = "macos")]
fn keep_created(f: &fs::File, m: &fs::Metadata) {
    use std::os::macos::fs::FileTimesExt;
    if let Ok(created) = m.created() {
        let _ = f.set_times(fs::FileTimes::new().set_created(created));
    }
}

#[cfg(windows)]
fn keep_created(f: &fs::File, m: &fs::Metadata) {
    use std::os::windows::fs::FileTimesExt;
    if let Ok(created) = m.created() {
        let _ = f.set_times(fs::FileTimes::new().set_created(created));
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn keep_created(_f: &fs::File, _m: &fs::Metadata) {}

/// Finder tags, "Open with" and other extended attributes (and any ACL) belong
/// to the file the rename replaces, so copy them to the new one.
#[cfg(target_os = "macos")]
fn keep_xattrs(from: &Path, to: &Path) {
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::os::unix::ffi::OsStrExt;
    extern "C" {
        fn copyfile(from: *const c_char, to: *const c_char, state: *mut c_void, flags: u32) -> c_int;
    }
    const COPYFILE_ACL: u32 = 1 << 0;
    const COPYFILE_XATTR: u32 = 1 << 2;
    const COPYFILE_NOFOLLOW_SRC: u32 = 1 << 18;
    const COPYFILE_NOFOLLOW_DST: u32 = 1 << 19;
    let (Ok(from), Ok(to)) = (
        CString::new(from.as_os_str().as_bytes()),
        CString::new(to.as_os_str().as_bytes()),
    ) else {
        return;
    };
    // SAFETY: both are NUL-terminated paths that outlive the call; a null state is allowed.
    unsafe {
        copyfile(
            from.as_ptr(),
            to.as_ptr(),
            std::ptr::null_mut(),
            COPYFILE_ACL | COPYFILE_XATTR | COPYFILE_NOFOLLOW_SRC | COPYFILE_NOFOLLOW_DST,
        );
    }
}

#[cfg(not(target_os = "macos"))]
fn keep_xattrs(_from: &Path, _to: &Path) {}

/// Remove stale atomic-write temp files (left by a crash) under `dir`.
fn sweep_temps(dir: &Path, depth: usize) {
    if depth > 32 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if ft.is_dir() {
            if !is_ignored_dir(&name) {
                sweep_temps(&entry.path(), depth + 1);
            }
        } else if name.starts_with(TEMP_PREFIX) || name.starts_with(LEGACY_TEMP_PREFIX) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn collect_vault(dir: &Path, root: &Path, out: &mut Vec<VaultNote>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().to_string();
        if ft.is_dir() {
            if !is_ignored_dir(&file_name) {
                collect_vault(&path, root, out);
            }
        } else if path.extension().and_then(|s| s.to_str()) == Some("md") {
            // Cap what we inline: oversized notes are listed with empty content
            // (still openable via read_note); lossily decode non-UTF8 rather
            // than blanking; skip on a hard IO error.
            let md = entry.metadata().ok();
            let too_big = md
                .as_ref()
                .map(|m| m.len() > MAX_INDEXED_NOTE_BYTES)
                .unwrap_or(false);
            let content = if too_big {
                String::new()
            } else {
                match fs::read(&path) {
                    // Normalize to LF for the index (consistent with read_note).
                    Ok(bytes) => to_lf(&String::from_utf8_lossy(&bytes)),
                    Err(_) => continue,
                }
            };
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .to_string();
            let name = path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| file_name.clone());
            let (mtime, ctime, size) = file_stats(md.as_ref());
            out.push(VaultNote {
                path: path.to_string_lossy().to_string(),
                rel,
                name,
                content,
                mtime,
                ctime,
                size,
            });
        }
    }
}

/// Open a vault: canonicalize the root, store it in managed state, sweep stale
/// write temps, and return the canonical root (the path form every subsequent
/// command and event will use).
pub fn open_vault(path: &str) -> Result<PathBuf, String> {
    let root = fs::canonicalize(path).map_err(|e| format!("vault: {e}"))?;
    if !root.is_dir() {
        return Err("vault is not a directory".into());
    }
    sweep_temps(&root, 0);
    Ok(root)
}

/// Minimal percent-encoding for a URL query value (path → ?vault=…).
pub fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Read every note in the open vault *with its content*, in one call. Powers
/// the frontend link/metadata index. Async so the walk stays off the main thread.
pub fn read_vault(root: &Path) -> Vec<VaultNote> {
    let mut out = Vec::new();
    collect_vault(root, root, &mut out);
    out.sort_by_key(|a| a.rel.to_lowercase());
    out
}

/// Read a note's contents as UTF-8. Errors on non-UTF8 rather than lossily
/// decoding, so that a later save can't silently re-encode and corrupt the file
/// — a deliberate data-safety stance (Obsidian vaults are UTF-8). Surfaces a
/// clear, actionable message for that case instead of a raw IO error.
pub fn read_note(root: &Path, path: String) -> Result<String, String> {
    let resolved = ensure_in_vault(root, &path)?;
    match fs::read_to_string(&resolved) {
        // Normalize to LF for the editor; write_note re-applies the file's EOL.
        Ok(raw) => Ok(to_lf(&raw)),
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            let name = resolved.file_name().and_then(|n| n.to_str()).unwrap_or("This file");
            Err(format!(
                "“{name}” isn't UTF-8 encoded, so {APP_NAME} won't open it — editing could corrupt it. \
                 Re-save it as UTF-8 in another editor first."
            ))
        }
        Err(e) => Err(format!("read {}: {e}", resolved.display())),
    }
}

/// Returned when the file no longer holds what the caller last read. The
/// frontend matches this exact text and raises its "Changed on disk" conflict.
pub const WRITE_CONFLICT: &str = "Changed on disk since Linnet last read it";

/// Held across check_unchanged and the write it guards, so two concurrent
/// writers (web clients share one server process) can't both pass the check.
static WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Compare-and-swap guard for writes: with `expected` set, refuse unless the
/// file still holds that content (or already holds `content`). A missing file
/// fails the check, so a save can't bring back a note renamed or deleted
/// elsewhere. A file that isn't UTF-8 is never replaced, even unchecked: its
/// text was only ever shown decoded lossily, so a write would corrupt it.
fn check_unchanged(path: &Path, expected: Option<&str>, content: &str) -> Result<(), String> {
    let current = match fs::read(path) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(text) => to_lf(&text),
            Err(_) => {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("This file");
                return Err(format!(
                    "“{name}” isn't UTF-8 encoded, so {APP_NAME} won't overwrite it. \
                     Re-save it as UTF-8 in another editor first."
                ));
            }
        },
        Err(_) if expected.is_none() => return Ok(()),
        // Renamed or deleted since it was read: writing would bring it back.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(WRITE_CONFLICT.into()),
        Err(e) => return Err(format!("read {}: {e}", path.display())),
    };
    let Some(expected) = expected else { return Ok(()) };
    if current == to_lf(expected) || current == to_lf(content) {
        Ok(())
    } else {
        Err(WRITE_CONFLICT.into())
    }
}

/// Atomically write a note's contents, only within the vault.
pub fn write_note(root: &Path, path: String, content: String, expected: Option<String>) -> Result<(), String> {
    let resolved = ensure_in_vault(root, &path)?;
    // Defense in depth: write_note IS the Markdown-note pipeline, so it must only
    // ever touch a `.md` file. This turns the "never write back a .canvas (or any
    // attachment) opened in a read-only viewer" rule — otherwise enforced only by
    // frontend discipline (isMarkdownPath) — into a hard filesystem boundary that
    // a future regression can't bypass.
    let is_md = resolved
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
    if !is_md {
        return Err(format!(
            "write_note refuses a non-Markdown path: {}",
            resolved.display()
        ));
    }
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    check_unchanged(&resolved, expected.as_deref(), &content)?;
    // Preserve the file's existing line endings: the editor works in LF, so a
    // CRLF note would otherwise be silently rewritten to LF on first save.
    atomic_write(&resolved, &preserve_eol(&resolved, &content))
}

/// Atomically write a `.canvas` file (the editable JSON Canvas), only within the
/// vault. Extension-gated like write_note so this pipeline can only ever touch a
/// `.canvas` — never a note or another attachment.
pub fn write_canvas(root: &Path, path: String, content: String, expected: Option<String>) -> Result<(), String> {
    let resolved = ensure_in_vault(root, &path)?;
    let is_canvas = resolved
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("canvas"));
    if !is_canvas {
        return Err(format!(
            "write_canvas refuses a non-.canvas path: {}",
            resolved.display()
        ));
    }
    // The file must already exist — canvas editing only modifies canvases opened
    // from the vault; it never creates arbitrary files.
    if !resolved.is_file() {
        return Err("canvas file does not exist".into());
    }
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    check_unchanged(&resolved, expected.as_deref(), &content)?;
    // Preserve the file's line endings like write_note (canvas/base are
    // normally LF, but never silently flip them).
    atomic_write(&resolved, &preserve_eol(&resolved, &content))
}

/// Atomically write a `.base` file (the editable Bases definition YAML), only
/// within the vault. Extension-gated like write_canvas so this pipeline can only
/// ever touch a `.base`.
pub fn write_base(root: &Path, path: String, content: String, expected: Option<String>) -> Result<(), String> {
    let resolved = ensure_in_vault(root, &path)?;
    let is_base = resolved
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("base"));
    if !is_base {
        return Err(format!("write_base refuses a non-.base path: {}", resolved.display()));
    }
    if !resolved.is_file() {
        return Err("base file does not exist".into());
    }
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    check_unchanged(&resolved, expected.as_deref(), &content)?;
    // Preserve the file's line endings like write_note (canvas/base are
    // normally LF, but never silently flip them).
    atomic_write(&resolved, &preserve_eol(&resolved, &content))
}

/// Build `<root>/<name>.md` from a folder-qualified note name, sanitizing each
/// segment and rejecting `..`/absolute/dot-leading/reserved segments.
fn build_note_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    build_vault_path(root, name, "md")
}

/// `<root>/<name>.<ext>`, built as `build_note_path` builds a note's path.
fn build_vault_path(root: &Path, name: &str, ext: &str) -> Result<PathBuf, String> {
    let segments: Vec<String> = name
        .split(['/', '\\'])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return Err("invalid note name".into());
    }
    let mut path = root.to_path_buf();
    let last = segments.len() - 1;
    for (i, seg) in segments.iter().enumerate() {
        // These characters are link syntax — a name containing them can't be
        // round-tripped through [[wikilinks]], so reject rather than mangle.
        if seg.chars().any(|c| matches!(c, '#' | '^' | '[' | ']' | '|')) {
            return Err("note names cannot contain # ^ [ ] |".into());
        }
        let safe: String = seg
            .chars()
            .filter(|c| !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|') && !c.is_control())
            .collect();
        let safe = safe.trim().trim_end_matches('.');
        if safe.is_empty() || safe.starts_with('.') {
            return Err("invalid note name".into());
        }
        if is_reserved_name(safe) {
            return Err(format!("'{safe}' is a reserved name"));
        }
        if safe.len() > 200 {
            return Err("note name is too long".into());
        }
        if i == last {
            path.push(format!("{safe}.{ext}"));
        } else {
            path.push(safe);
        }
    }
    Ok(path)
}

/// True if a file/symlink already occupies `path`.
fn occupied(path: &Path) -> bool {
    path.exists()
        || fs::symlink_metadata(path)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
}

/// Confirm every existing directory component between `root` and `dir` is a
/// real (non-symlink) directory contained in `root` BEFORE `create_dir_all` or
/// file creation runs, so a symlinked vault subfolder cannot create directories
/// or transient files outside the vault (or inside dot-folders).
fn ensure_ancestors_in_vault(root: &Path, dir: &Path, escape_err: &str) -> Result<(), String> {
    let rel = dir.strip_prefix(root).map_err(|_| escape_err.to_string())?;
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        match comp {
            Component::CurDir => continue,
            Component::Normal(seg) => cur.push(seg),
            _ => return Err(escape_err.to_string()),
        }
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(escape_err.to_string());
                }
                if !meta.file_type().is_dir() {
                    return Err(format!("not a directory: {}", cur.display()));
                }
                let canon = fs::canonicalize(&cur).map_err(|e| e.to_string())?;
                if !canon.starts_with(root) {
                    return Err(escape_err.to_string());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

/// Create a new note holding `content`, returning its canonical path. `name`
/// may be folder-qualified (`sub/New`); parent folders are created. The note
/// appears whole, and never in place of a file already there.
pub fn create_note(root: &Path, name: String, content: &str) -> Result<String, String> {
    let path = build_note_path(root, &name)?;
    if let Some(parent) = path.parent() {
        ensure_ancestors_in_vault(root, parent, "path escapes vault")?;
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    if occupied(&path) {
        return Err("note already exists".into());
    }
    create_whole(&path, to_lf(content).as_bytes())?;
    let canonical = fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if !canonical.starts_with(root) {
        let _ = fs::remove_file(&canonical);
        return Err("path escapes vault".into());
    }
    Ok(canonical.to_string_lossy().to_string())
}

/// Move a note to `<vault>/.trash/` (Obsidian-compatible, recoverable). A name
/// collision in the trash gets a timestamp suffix.
pub fn delete_note(root: &Path, path: String) -> Result<(), String> {
    let resolved = ensure_in_vault(root, &path)?;
    if !resolved.is_file() {
        return Err("not a file".into());
    }
    let trash = root.join(".trash");
    fs::create_dir_all(&trash).map_err(|e| format!("trash: {e}"))?;
    let name = resolved
        .file_name()
        .ok_or("invalid path")?
        .to_string_lossy()
        .to_string();
    let mut dest = trash.join(&name);
    if occupied(&dest) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        // Keep the real extension so a trashed .canvas or image stays openable.
        dest = match name.rfind('.') {
            Some(i) if i > 0 => trash.join(format!("{} {nanos}{}", &name[..i], &name[i..])),
            _ => trash.join(format!("{name} {nanos}")),
        };
    }
    fs::rename(&resolved, &dest).map_err(|e| format!("trash move: {e}"))
}

/// Resolve a vault-relative folder to its canonical path, refusing the root,
/// `..`/absolute forms, and anything whose real location is outside the vault
/// or under a dot-folder (a symlink can alias `.obsidian` or point outside).
fn contained_folder(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let r = rel.trim().trim_matches(['/', '\\']);
    if r.is_empty() {
        return Err("invalid folder path".into());
    }
    let rp = Path::new(r);
    if rp.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("invalid folder path".into());
    }
    let canon = fs::canonicalize(root.join(rp)).map_err(|e| e.to_string())?;
    if !canon.starts_with(root) || !canon.is_dir() {
        return Err("not a folder in the vault".into());
    }
    let crel = canon.strip_prefix(root).map_err(|_| "path escapes vault")?;
    if crel.as_os_str().is_empty()
        || crel
            .components()
            .any(|c| matches!(c, Component::Normal(s) if s.to_string_lossy().starts_with('.')))
    {
        return Err("invalid folder path".into());
    }
    Ok(canon)
}

/// Deepest folder nesting the recursive walkers will descend.
const MAX_WALK_DEPTH: usize = 64;

/// Move a whole FOLDER (by vault-relative path) to the vault trash —
/// recoverable, like note deletion. Refuses the root and dot-folders
/// (.obsidian/.linnet/.basalt/.trash live outside the note tree).
pub fn delete_folder(root: &Path, rel: String) -> Result<(), String> {
    let r = rel.trim().trim_matches(['/', '\\']);
    if r.is_empty() {
        return Err("cannot delete the vault root".into());
    }
    let rp = Path::new(r);
    if rp.components().any(|c| !matches!(c, Component::Normal(_)))
        || rp.components().any(|c| {
            matches!(c, Component::Normal(s) if s.to_string_lossy().starts_with('.'))
        })
    {
        return Err("invalid folder path".into());
    }
    let resolved = root.join(rp);
    let canon = fs::canonicalize(&resolved).map_err(|e| e.to_string())?;
    if !canon.starts_with(root) || !canon.is_dir() {
        return Err("not a folder in the vault".into());
    }
    // Re-validate the RESOLVED location too (a symlink could alias a dot-folder).
    let crel = canon.strip_prefix(root).map_err(|_| "path escapes vault")?;
    if crel.as_os_str().is_empty()
        || crel.components().any(|c| {
            matches!(c, Component::Normal(s) if s.to_string_lossy().starts_with('.'))
        })
    {
        return Err("invalid folder path".into());
    }
    let trash = root.join(".trash");
    fs::create_dir_all(&trash).map_err(|e| format!("trash: {e}"))?;
    let name = canon.file_name().ok_or("invalid path")?.to_string_lossy().to_string();
    let mut dest = trash.join(&name);
    if occupied(&dest) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        dest = trash.join(format!("{name} {nanos}"));
    }
    fs::rename(&canon, &dest).map_err(|e| format!("trash move: {e}"))
}

/// Remove a folder ONLY if it is empty (recursively: empty subfolders count as
/// empty). Used to clean up after a folder rename moved every note out.
pub fn remove_empty_folder(root: &Path, rel: String) -> Result<(), String> {
    let r = rel.trim().trim_matches(['/', '\\']);
    if r.is_empty() {
        return Err("cannot remove the vault root".into());
    }
    let rp = Path::new(r);
    if rp.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("invalid folder path".into());
    }
    let canon = contained_folder(root, r)?;
    // Bottom-up remove_dir: each removal fails atomically with ENOTEMPTY if
    // anything appeared since we looked — no TOCTOU window can delete content.
    // A symlink counts as content: never descend through one.
    fn remove_if_empty(dir: &Path, depth: usize) -> Result<(), String> {
        if depth > MAX_WALK_DEPTH {
            return Err("folder is nested too deeply".into());
        }
        let entries = fs::read_dir(dir).map_err(|e| e.to_string())?;
        for e in entries.flatten() {
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir {
                remove_if_empty(&e.path(), depth + 1)?;
            } else {
                return Err("folder is not empty".into());
            }
        }
        fs::remove_dir(dir).map_err(|e| format!("remove: {e}"))
    }
    remove_if_empty(&canon, 0)
}

/// Every file under `rel` that is NOT a Markdown note (any extension, dotfiles
/// included; .DS_Store ignored) — a folder rename must refuse when these exist,
/// or the rename would silently split the folder. Capped at 20 entries.
pub fn list_foreign_files(root: &Path, rel: String) -> Result<Vec<String>, String> {
    let r = rel.trim().trim_matches(['/', '\\']);
    if r.is_empty() {
        return Err("invalid folder path".into());
    }
    let rp = Path::new(r);
    if rp.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("invalid folder path".into());
    }
    let canon = contained_folder(root, r)?;
    let mut out = Vec::new();
    fn walk(dir: &Path, root: &Path, out: &mut Vec<String>, depth: usize) {
        if depth > MAX_WALK_DEPTH {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            if out.len() >= 20 {
                return;
            }
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            // file_type() doesn't follow symlinks: a linked dir is listed, not walked.
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                walk(&p, root, out, depth + 1);
            } else if name != ".DS_Store"
                && !p.extension().and_then(|x| x.to_str()).is_some_and(|x| x.eq_ignore_ascii_case("md"))
            {
                if let Ok(rp) = p.strip_prefix(root) {
                    out.push(rp.to_string_lossy().to_string());
                }
            }
        }
    }
    walk(&canon, root, &mut out, 0);
    Ok(out)
}

/// Empty-inclusive list of every subfolder under `rel` (vault-relative paths),
/// so a folder rename can recreate structure the note moves alone wouldn't.
pub fn list_subfolders(root: &Path, rel: String) -> Result<Vec<String>, String> {
    let r = rel.trim().trim_matches(['/', '\\']);
    if r.is_empty() {
        return Err("invalid folder path".into());
    }
    let rp = Path::new(r);
    if rp.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("invalid folder path".into());
    }
    let canon = contained_folder(root, r)?;
    let mut out = Vec::new();
    fn walk(dir: &Path, root: &Path, out: &mut Vec<String>, depth: usize) {
        if depth > MAX_WALK_DEPTH {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue; // files, and symlinks (never followed)
            }
            let p = e.path();
            if let Ok(rp) = p.strip_prefix(root) {
                out.push(rp.to_string_lossy().to_string());
            }
            walk(&p, root, out, depth + 1);
        }
    }
    walk(&canon, root, &mut out, 0);
    Ok(out)
}

/// Every folder in the vault, empty ones included, as the file tree lists
/// them: dot-folders such as `.obsidian` stay out, and links aren't followed.
pub fn list_folders(root: &Path) -> Vec<String> {
    fn walk(dir: &Path, root: &Path, out: &mut Vec<String>, depth: usize) {
        if depth > MAX_WALK_DEPTH {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            if is_ignored_dir(&e.file_name().to_string_lossy()) {
                continue;
            }
            let p = e.path();
            if let Ok(rp) = p.strip_prefix(root) {
                out.push(rp.to_string_lossy().to_string());
            }
            walk(&p, root, out, depth + 1);
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out, 0);
    out.sort_by_key(|a| a.to_lowercase());
    out
}

/// Create a folder (validated, vault-contained). Used to preserve empty
/// subfolder structure across a folder rename.
pub fn create_folder(root: &Path, rel: String) -> Result<(), String> {
    let r = rel.trim().trim_matches(['/', '\\']);
    if r.is_empty() {
        return Err("invalid folder path".into());
    }
    let rp = Path::new(r);
    if rp.components().any(|c| !matches!(c, Component::Normal(_)))
        || rp.components().any(|c| {
            matches!(c, Component::Normal(s) if s.to_string_lossy().starts_with('.'))
        })
    {
        return Err("invalid folder path".into());
    }
    let target = root.join(rp);
    ensure_ancestors_in_vault(root, &target, "path escapes vault")?;
    // Parent-canonicalized containment (the dir may not exist yet).
    let parent = target.parent().ok_or("invalid path")?;
    fs::create_dir_all(parent).map_err(|e| format!("mkdir: {e}"))?;
    let cparent = fs::canonicalize(parent).map_err(|e| e.to_string())?;
    if !cparent.starts_with(root) {
        return Err("path escapes vault".into());
    }
    fs::create_dir_all(&target).map_err(|e| format!("mkdir: {e}"))
}

/// Move a whole FOLDER to a new vault-relative path in ONE `fs::rename` — every
/// note, attachment, and (empty or not) subfolder moves together with its
/// basename preserved verbatim, so a single link-rewrite pass on the frontend
/// fixes cross-folder links. Refuses the root, dot-folders, moving into itself,
/// and overwriting an existing target. Returns the canonical new absolute path.
pub fn rename_folder(root: &Path, from_rel: String, to_rel: String) -> Result<String, String> {
    let clean = |r: &str| -> Result<PathBuf, String> {
        let t = r.trim().trim_matches(['/', '\\']);
        if t.is_empty() {
            return Err("cannot name the vault root".into());
        }
        let rp = Path::new(t);
        if rp.components().any(|c| !matches!(c, Component::Normal(_)))
            || rp.components().any(|c| matches!(c, Component::Normal(s) if s.to_string_lossy().starts_with('.')))
        {
            return Err("invalid folder path".into());
        }
        Ok(rp.to_path_buf())
    };
    let fromp = clean(&from_rel)?;
    let top = clean(&to_rel)?;
    // Refuse moving a folder into itself or its own descendant. Compare case-
    // insensitively too so a self-nesting rename on a case-insensitive FS gives
    // our clear error rather than the kernel's.
    // By path components, so "Notes" can still become "Notes old".
    let lower = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
    if top == fromp || top.starts_with(&fromp) || lower(&top).starts_with(lower(&fromp)) {
        return Err("cannot move a folder into itself".into());
    }
    let from_abs = root.join(&fromp);
    // A symlink alias would move whatever it points at (e.g. `.obsidian`).
    if from_abs.symlink_metadata().map(|m| m.file_type().is_symlink()).unwrap_or(false) {
        return Err("invalid folder path".into());
    }
    let from_canon = contained_folder(root, &from_rel)?;
    let to_abs = root.join(&top);
    // Confirm existing destination ancestors are real directories inside the
    // vault BEFORE creating any directories or touching the filesystem.
    if let Some(parent) = to_abs.parent() {
        ensure_ancestors_in_vault(root, parent, "path escapes vault")?;
    }
    // Refuse overwriting anything already at the destination (a case-only rename
    // on a case-insensitive FS resolves to the same dir — the frontend routes
    // those away, so a hit here is a genuine collision).
    if to_abs.symlink_metadata().is_ok() {
        return Err("a file or folder already exists at the destination".into());
    }
    // Create the destination's PARENT (now known contained), then move.
    let parent = to_abs.parent().ok_or("invalid path")?;
    fs::create_dir_all(parent).map_err(|e| format!("mkdir: {e}"))?;
    let cparent = fs::canonicalize(parent).map_err(|e| e.to_string())?;
    if !cparent.starts_with(root) {
        return Err("path escapes vault".into());
    }
    fs::rename(&from_canon, &to_abs).map_err(|e| format!("move folder: {e}"))?;
    let final_canon = fs::canonicalize(&to_abs).map_err(|e| e.to_string())?;
    Ok(final_canon.to_string_lossy().to_string())
}

/// Rename/move a note to a new folder-qualified name (no `.md`), creating
/// parent folders. Refuses to overwrite. Returns the canonical new path.
pub fn rename_note(root: &Path, path: String, new_name: String) -> Result<String, String> {
    let from = ensure_in_vault(root, &path)?;
    if !from.is_file() {
        return Err("not a file".into());
    }
    let to = build_note_path(root, &new_name)?;
    move_file(root, from, to, "a note with that name already exists")
}

/// Rename or move an attachment (image, PDF, audio, video, canvas, base) to a
/// folder-qualified name without its extension, which it keeps. Refuses to
/// overwrite. Returns the canonical new path.
pub fn rename_attachment(root: &Path, path: String, new_name: String) -> Result<String, String> {
    let from = attachment_to_open(root, &path)?;
    let ext = from.extension().and_then(|e| e.to_str()).ok_or("not an attachment in this vault")?.to_string();
    let to = build_vault_path(root, &new_name, &ext)?;
    move_file(root, from, to, "a file with that name already exists")
}

/// Move a file to `to`, creating its folders, refusing to overwrite another file.
fn move_file(root: &Path, from: PathBuf, to: PathBuf, taken: &str) -> Result<String, String> {
    if to == from {
        return Ok(from.to_string_lossy().to_string());
    }
    if let Some(parent) = to.parent() {
        ensure_ancestors_in_vault(root, parent, "path escapes vault")?;
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        // Validate the destination BEFORE moving (a symlinked subfolder would
        // otherwise carry the file outside the vault).
        let cparent = fs::canonicalize(parent).map_err(|e| e.to_string())?;
        if !cparent.starts_with(root) {
            return Err("path escapes vault".into());
        }
    }
    // Case-only rename on a case-insensitive filesystem: `to` stats the SAME
    // file, so occupied() would falsely refuse. Detect same-file and go through
    // a dot-prefixed temp (ignored by the watcher) in two steps.
    let same_file = fs::canonicalize(&to)
        .ok()
        .is_some_and(|c| fs::canonicalize(&from).ok() == Some(c));
    if same_file {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let temp = from
            .parent()
            .ok_or("invalid path")?
            .join(format!("{TEMP_PREFIX}{nanos}-case.tmp"));
        fs::rename(&from, &temp).map_err(|e| format!("rename: {e}"))?;
        fs::rename(&temp, &to).map_err(|e| format!("rename: {e}"))?;
    } else {
        if occupied(&to) {
            return Err(taken.into());
        }
        fs::rename(&from, &to).map_err(|e| format!("rename: {e}"))?;
    }
    let canonical = fs::canonicalize(&to).map_err(|e| e.to_string())?;
    if !canonical.starts_with(root) {
        let _ = fs::rename(&canonical, &from); // undo
        return Err("path escapes vault".into());
    }
    Ok(canonical.to_string_lossy().to_string())
}

/// Non-Markdown file types surfaced in the tree and addressable by links.
const ATTACHMENT_EXTS: [&str; 20] = [
    "png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "avif", "ico", "pdf", "mp3", "wav", "m4a",
    "ogg", "flac", "mp4", "mov", "webm", "canvas", "base",
];

fn is_attachment_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| ATTACHMENT_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// The checked path of a vault attachment to hand to the OS for opening: an
/// existing file inside the vault with a known attachment extension, so the
/// caller can't be used to launch an arbitrary program.
pub fn attachment_to_open(root: &Path, path: &str) -> Result<PathBuf, String> {
    let resolved = ensure_in_vault(root, path)?;
    if !resolved.is_file() || !is_attachment_ext(&resolved) {
        return Err("not an attachment in this vault".into());
    }
    Ok(resolved)
}

/// A non-Markdown vault file (no content shipped; opened via the OS). Stats
/// (ms epoch / bytes; 0 when unavailable) feed Bases' file.mtime/ctime/size.
#[derive(Serialize, Clone)]
pub struct AttachmentEntry {
    path: String,
    rel: String,
    name: String,
    mtime: u64,
    ctime: u64,
    size: u64,
}

fn collect_files(
    dir: &Path,
    root: &Path,
    out: &mut Vec<AttachmentEntry>,
    depth: usize,
    include: &impl Fn(&Path, &str) -> bool,
) {
    if depth > 32 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().to_string();
        if ft.is_dir() {
            if !is_ignored_dir(&file_name) {
                collect_files(&path, root, out, depth + 1, include);
            }
        } else if ft.is_file() && include(&path, &file_name) {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .to_string();
            let (mtime, ctime, size) = file_stats(entry.metadata().ok().as_ref());
            out.push(AttachmentEntry {
                path: path.to_string_lossy().to_string(),
                rel,
                name: file_name,
                mtime,
                ctime,
                size,
            });
        }
    }
}

/// List every attachment (non-md supported file) in the open vault.
pub fn list_attachments(root: &Path) -> Vec<AttachmentEntry> {
    let mut out = Vec::new();
    collect_files(root, root, &mut out, 0, &|p, _| is_attachment_ext(p));
    out.sort_by_key(|a| a.rel.to_lowercase());
    out
}

fn is_non_md_vault_file(path: &Path, file_name: &str) -> bool {
    file_name != ".DS_Store"
        && !file_name.starts_with('.')
        && !path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("md"))
}

/// List every visible non-Markdown regular file in the open vault so folder
/// renames update links to `.csv`, `.zip`, `.txt`, and any other linked files.
pub fn list_non_md_files(root: &Path) -> Vec<AttachmentEntry> {
    let mut out = Vec::new();
    collect_files(root, root, &mut out, 0, &is_non_md_vault_file);
    out.sort_by_key(|a| a.rel.to_lowercase());
    out
}

fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    fn val(c: u8) -> Result<u32, String> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a' + 26) as u32),
            b'0'..=b'9' => Ok((c - b'0' + 52) as u32),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("invalid base64".into()),
        }
    }
    let bytes: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for chunk in bytes.chunks(4) {
        if chunk.len() < 2 {
            return Err("invalid base64".into());
        }
        let pad = chunk.iter().filter(|&&c| c == b'=').count();
        if pad > 0 && chunk.len() < 4 {
            return Err("invalid base64".into());
        }
        let n = val(chunk[0])? << 18
            | val(chunk[1])? << 12
            | if chunk.len() > 2 && chunk[2] != b'=' { val(chunk[2])? << 6 } else { 0 }
            | if chunk.len() > 3 && chunk[3] != b'=' { val(chunk[3])? } else { 0 };
        out.push((n >> 16) as u8);
        if chunk.len() > 2 && pad < 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 && pad < 1 {
            out.push(n as u8);
        }
    }
    Ok(out)
}

/// Where Obsidian's `attachmentFolderPath` setting says new attachments go:
/// absent or "/" = vault root; "./" = the note's folder; "./sub" = a subfolder
/// of the note's folder; anything else = that vault folder.
fn attachment_dir(root: &Path, source_rel: &str) -> PathBuf {
    let setting = fs::read_to_string(root.join(".obsidian/app.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.get("attachmentFolderPath").and_then(|p| p.as_str().map(String::from)));
    let source_folder = Path::new(source_rel)
        .parent()
        .map(|p| root.join(p))
        .unwrap_or_else(|| root.to_path_buf());
    match setting.as_deref() {
        None | Some("/") | Some("") => root.to_path_buf(),
        Some("./") | Some(".") => source_folder,
        Some(rest) if rest.starts_with("./") => source_folder.join(&rest[2..]),
        Some(folder) => root.join(folder.trim_start_matches(['/', '\\'])),
    }
}

fn attachment_entry(root: &Path, dest: &Path) -> Result<AttachmentEntry, String> {
    let canonical = fs::canonicalize(dest).map_err(|e| e.to_string())?;
    let rel = canonical
        .strip_prefix(root)
        .map_err(|_| "path escapes vault")?
        .to_string_lossy()
        .to_string();
    let fname = canonical
        .file_name()
        .ok_or("invalid path")?
        .to_string_lossy()
        .to_string();
    let (mtime, ctime, size) = file_stats(fs::metadata(&canonical).ok().as_ref());
    Ok(AttachmentEntry {
        path: canonical.to_string_lossy().to_string(),
        rel,
        name: fname,
        mtime,
        ctime,
        size,
    })
}

fn resolve_attachment_target(root: &Path, name: &str, source_rel: &str) -> Result<(PathBuf, String), String> {
    // Single path segment only; reuse the note-name sanitation rules.
    if name.contains('/') || name.contains('\\') {
        return Err("invalid attachment name".into());
    }
    let safe: String = name
        .chars()
        .filter(|c| !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|' | '#' | '^' | '[' | ']') && !c.is_control())
        .collect();
    let safe = safe.trim().trim_start_matches('.').trim_end_matches('.');
    if safe.is_empty() {
        return Err("invalid attachment name".into());
    }
    if safe.len() > 200 {
        return Err("attachment name is too long".into());
    }
    let stem_for_check = safe.split('.').next().unwrap_or(safe);
    if is_reserved_name(stem_for_check) {
        return Err(format!("'{stem_for_check}' is a reserved name"));
    }

    let dir = attachment_dir(root, source_rel);
    // Lexical containment BEFORE creating anything: no `..`, no escape, and no
    // dot-prefixed folder (every reader skips those — the file would be
    // invisible and its embed broken immediately).
    if dir
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
        || !dir.starts_with(root)
    {
        return Err("attachment folder escapes vault".into());
    }
    if let Ok(rel_dir) = dir.strip_prefix(root) {
        let rel_str = rel_dir.to_string_lossy();
        if !rel_str.is_empty() && rel_has_ignored_component(&rel_str) {
            return Err(
                "attachmentFolderPath points at a hidden (dot-prefixed) folder; choose a visible one"
                    .into(),
            );
        }
    }
    ensure_ancestors_in_vault(root, &dir, "attachment folder escapes vault")?;
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {e}"))?;
    let cdir = fs::canonicalize(&dir).map_err(|e| e.to_string())?;
    if !cdir.starts_with(root) {
        return Err("attachment folder escapes vault".into());
    }
    Ok((cdir, safe.to_string()))
}

fn resolve_attachment_temp(root: &Path, temp_rel: &str) -> Result<PathBuf, String> {
    if temp_rel.is_empty() || temp_rel.contains('\\') {
        return Err("invalid temp path".into());
    }
    let rel = Path::new(temp_rel);
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err("invalid temp path".into());
    }
    let fname = rel.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if !(fname.starts_with(TEMP_PREFIX) || fname.starts_with(LEGACY_TEMP_PREFIX)) || !fname.ends_with(".tmp") {
        return Err("invalid temp file".into());
    }
    let parent = rel.parent().unwrap_or_else(|| Path::new(""));
    let parent_str = parent.to_string_lossy();
    if !parent_str.is_empty() && rel_has_ignored_component(&parent_str) {
        return Err("invalid temp folder".into());
    }
    let dir = if parent_str.is_empty() { root.to_path_buf() } else { root.join(parent) };
    let cdir = fs::canonicalize(&dir).map_err(|e| format!("temp dir: {e}"))?;
    if !cdir.starts_with(root) {
        return Err("temp path escapes vault".into());
    }
    let temp = cdir.join(fname);
    let meta = fs::symlink_metadata(&temp).map_err(|e| format!("temp: {e}"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err("invalid temp file".into());
    }
    Ok(temp)
}

fn reserve_attachment_path(
    cdir: &Path,
    safe: &str,
    mut try_claim: impl FnMut(&Path) -> std::io::Result<()>,
) -> Result<PathBuf, String> {
    let (stem, ext) = match safe.rfind('.') {
        Some(i) if i > 0 => (&safe[..i], &safe[i..]),
        _ => (safe, ""),
    };
    for counter in 0..=1000 {
        let candidate = if counter == 0 {
            cdir.join(safe)
        } else {
            cdir.join(format!("{stem} {counter}{ext}"))
        };
        match try_claim(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("create: {e}")),
        }
    }
    Err("could not find a free attachment name".into())
}

/// Save a pasted/dropped attachment (base64 payload) into the configured
/// attachment folder, uniquifying the name. Returns the new entry.
pub fn write_attachment(
    root: &Path,
    name: String,
    data_b64: String,
    source_rel: String,
) -> Result<AttachmentEntry, String> {
    let bytes = base64_decode(&data_b64)?; // decode before any filesystem effects
    let (cdir, safe) = resolve_attachment_target(root, &name, &source_rel)?;
    // Uniquify by atomically RESERVING the name (create_new) — a plain
    // exists-then-write check races with concurrent pastes and would silently
    // overwrite the first file.
    let mut file = None;
    let dest = reserve_attachment_path(&cdir, &safe, |candidate| {
        file = Some(fs::OpenOptions::new().write(true).create_new(true).open(candidate)?);
        Ok(())
    })?;
    let mut file = file.expect("claimed attachment file");
    if let Err(e) = file.write_all(&bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&dest);
        return Err(format!("write: {e}"));
    }
    drop(file);
    attachment_entry(root, &dest)
}

/// Start a chunked attachment write by creating a fresh temp file in the
/// configured attachment folder. Returns the vault-relative temp path.
pub fn begin_attachment(root: &Path, name: String, source_rel: String) -> Result<String, String> {
    let (cdir, _safe) = resolve_attachment_target(root, &name, &source_rel)?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = WRITE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let fname = format!("{TEMP_PREFIX}{nanos}-{n}.tmp");
    let temp = cdir.join(&fname);
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| format!("temp: {e}"))?;
    let rel = match cdir.strip_prefix(root) {
        Ok(p) if !p.as_os_str().is_empty() => format!("{}/{}", p.to_string_lossy().replace('\\', "/"), fname),
        _ => fname,
    };
    Ok(rel)
}

/// Append a base64 chunk to an in-progress attachment temp file.
pub fn append_attachment(root: &Path, temp_rel: String, data_b64: String) -> Result<(), String> {
    let bytes = base64_decode(&data_b64)?;
    let temp = resolve_attachment_temp(root, &temp_rel)?;
    let mut f = fs::OpenOptions::new()
        .append(true)
        .open(&temp)
        .map_err(|e| format!("temp: {e}"))?;
    f.write_all(&bytes).map_err(|e| format!("write: {e}"))
}

/// Finalize a chunked attachment write: fsync the temp file, atomically claim a
/// unique final name without overwriting existing files, and remove the temp.
pub fn finish_attachment(
    root: &Path,
    temp_rel: String,
    name: String,
    source_rel: String,
) -> Result<AttachmentEntry, String> {
    let (cdir, safe) = resolve_attachment_target(root, &name, &source_rel)?;
    let temp = resolve_attachment_temp(root, &temp_rel)?;
    if temp.parent() != Some(cdir.as_path()) {
        return Err("temp file folder mismatch".into());
    }
    let f = fs::File::open(&temp).map_err(|e| format!("temp: {e}"))?;
    f.sync_all().map_err(|e| format!("fsync: {e}"))?;
    drop(f);
    let dest = reserve_attachment_path(&cdir, &safe, |candidate| match fs::hard_link(&temp, candidate) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(e),
        Err(_) => {
            let mut out = fs::OpenOptions::new().write(true).create_new(true).open(candidate)?;
            let res = fs::File::open(&temp).and_then(|mut src| {
                std::io::copy(&mut src, &mut out)?;
                out.sync_all()
            });
            if let Err(e) = res {
                drop(out);
                let _ = fs::remove_file(candidate);
                return Err(e);
            }
            Ok(())
        }
    })?;
    let _ = fs::remove_file(&temp);
    attachment_entry(root, &dest)
}

/// Remove a chunked attachment temp file on cancellation or write failure.
pub fn abort_attachment(root: &Path, temp_rel: String) -> Result<(), String> {
    let temp = resolve_attachment_temp(root, &temp_rel)?;
    let _ = fs::remove_file(temp);
    Ok(())
}

/// Write a user-chosen export file. The path comes from the OS save dialog, so
/// it is user-authorized and may live outside the vault (no containment check).
/// Written atomically (temp + rename) so a failed/partial export can't leave a
/// half-written file in place of an existing one.
pub fn export_file(path: String, content: String) -> Result<(), String> {
    let dest = PathBuf::from(&path);
    // The export dialog targets .html; refuse to overwrite an existing Markdown
    // note or any known attachment (incl. .canvas), so a mistyped Save-As name
    // can't truncate a real vault file.
    if dest.exists() {
        if let Some(ext) = dest.extension().and_then(|e| e.to_str()) {
            let ext = ext.to_ascii_lowercase();
            if ext == "md" || ATTACHMENT_EXTS.contains(&ext.as_str()) {
                return Err(format!(
                    "refusing to overwrite a vault file ({}): {}",
                    ext,
                    dest.display()
                ));
            }
        }
    }
    atomic_write(&dest, content.as_bytes())
}

/// Read-only view of the Obsidian settings Linnet honors. Linnet never writes
/// `.obsidian/` — the shared vault's config belongs to Obsidian.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ObsidianConfig {
    /// "shortest" | "relative" | "absolute"
    new_link_format: Option<String>,
    use_markdown_links: Option<bool>,
    /// Reading view: only a line ending in two spaces or a backslash breaks.
    strict_line_breaks: Option<bool>,
    /// Ask before deleting a file (Obsidian's default is to ask).
    prompt_delete: Option<bool>,
    /// Line numbers in the editor.
    show_line_number: Option<bool>,
    /// Text kept to a readable width.
    readable_line_length: Option<bool>,
    /// What to open with the vault: "daily" opens today's daily note.
    open_behavior: Option<String>,
    /// Templater's "Trigger on new file creation".
    templater_on_create: Option<bool>,
    attachment_folder_path: Option<String>,
    daily_notes_folder: Option<String>,
    daily_notes_format: Option<String>,
    daily_notes_template: Option<String>,
    /// Folder holding templates (core Templates plugin, or Templater's setting).
    templates_folder: Option<String>,
    /// Core Templates plugin `{{date}}` / `{{time}}` default formats.
    templates_date_format: Option<String>,
    templates_time_format: Option<String>,
}

pub fn read_obsidian_config(root: &Path) -> Result<ObsidianConfig, String> {
    let mut cfg = ObsidianConfig::default();
    if let Ok(raw) = fs::read_to_string(root.join(".obsidian/app.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            cfg.new_link_format = v.get("newLinkFormat").and_then(|x| x.as_str()).map(String::from);
            cfg.use_markdown_links = v.get("useMarkdownLinks").and_then(|x| x.as_bool());
            cfg.strict_line_breaks = v.get("strictLineBreaks").and_then(|x| x.as_bool());
            cfg.prompt_delete = v.get("promptDelete").and_then(|x| x.as_bool());
            cfg.show_line_number = v.get("showLineNumber").and_then(|x| x.as_bool());
            cfg.readable_line_length = v.get("readableLineLength").and_then(|x| x.as_bool());
            cfg.open_behavior = v.get("openBehavior").and_then(|x| x.as_str()).map(String::from);
            cfg.attachment_folder_path =
                v.get("attachmentFolderPath").and_then(|x| x.as_str()).map(String::from);
        }
    }
    // Honor daily-notes.json only when the core plugin isn't explicitly
    // disabled (core-plugins.json: old schema = array of enabled ids, new
    // schema = id -> bool map). Missing/unparseable file = default-enabled.
    let daily_enabled = match fs::read_to_string(root.join(".obsidian/core-plugins.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
    {
        Some(serde_json::Value::Array(ids)) => {
            ids.iter().any(|v| v.as_str() == Some("daily-notes"))
        }
        Some(serde_json::Value::Object(map)) => map
            .get("daily-notes")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        _ => true,
    };
    // With Daily notes off, Obsidian has no daily note to open.
    if !daily_enabled && cfg.open_behavior.as_deref() == Some("daily") {
        cfg.open_behavior = None;
    }
    if daily_enabled {
        if let Ok(raw) = fs::read_to_string(root.join(".obsidian/daily-notes.json")) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                cfg.daily_notes_folder = v.get("folder").and_then(|x| x.as_str()).map(String::from);
                cfg.daily_notes_format = v.get("format").and_then(|x| x.as_str()).map(String::from);
                cfg.daily_notes_template =
                    v.get("template").and_then(|x| x.as_str()).map(String::from);
            }
        }
    }
    // Templates folder: prefer Templater's setting, then the core Templates
    // plugin's. Linnet reuses whichever the vault already configured.
    let templater = fs::read_to_string(root.join(".obsidian/plugins/templater-obsidian/data.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    cfg.templater_on_create = templater.as_ref().and_then(|v| v.get("trigger_on_file_creation")).and_then(|x| x.as_bool());
    cfg.templates_folder = templater
        .as_ref()
        .and_then(|v| v.get("templates_folder").and_then(|x| x.as_str()).map(String::from))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            fs::read_to_string(root.join(".obsidian/templates.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                .and_then(|v| v.get("folder").and_then(|x| x.as_str()).map(String::from))
                .filter(|s| !s.is_empty())
        });
    // Core Templates plugin date/time formats (Moment tokens).
    if let Ok(raw) = fs::read_to_string(root.join(".obsidian/templates.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            let s = |k: &str| v.get(k).and_then(|x| x.as_str()).filter(|s| !s.is_empty()).map(String::from);
            cfg.templates_date_format = s("dateFormat");
            cfg.templates_time_format = s("timeFormat");
        }
    }
    Ok(cfg)
}

/// Raw `.obsidian/` config for the "Import from Obsidian" flow: the appearance
/// and hotkeys files verbatim (parsed on the frontend) + the enabled community
/// plugin ids (a report — Linnet can't run Obsidian plugins).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsidianImport {
    appearance: Option<String>,
    hotkeys: Option<String>,
    community_plugins: Vec<String>,
    /// The active community theme's CSS (appearance.cssTheme →
    /// themes/<name>/theme.css), for the palette bridge. Capped at 4 MB.
    theme_css: Option<String>,
}

pub fn read_obsidian_import(root: &Path) -> Result<ObsidianImport, String> {
    let appearance = fs::read_to_string(root.join(".obsidian/appearance.json")).ok();
    let hotkeys = fs::read_to_string(root.join(".obsidian/hotkeys.json")).ok();
    let community_plugins = fs::read_to_string(root.join(".obsidian/community-plugins.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default();
    // Read the active theme's CSS, if any (name comes from appearance.cssTheme).
    let theme_css = appearance
        .as_deref()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .and_then(|v| v.get("cssTheme").and_then(|x| x.as_str()).map(String::from))
        .filter(|s| !s.is_empty())
        // Theme name is user data — refuse path escapes before joining it.
        .filter(|name| !name.contains('/') && !name.contains('\\') && !name.contains(".."))
        .and_then(|name| fs::read_to_string(root.join(".obsidian/themes").join(name).join("theme.css")).ok())
        .filter(|css| css.len() <= 4 * 1024 * 1024);
    Ok(ObsidianImport {
        appearance,
        hotkeys,
        community_plugins,
        theme_css,
    })
}

/// One flattened entry from `.obsidian/bookmarks.json`. Obsidian nests
/// bookmarks in `group` items; we flatten them, carrying the group title for
/// display. `path` is vault-relative; `subpath` is a `#heading`/`#^block` ref.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    #[serde(rename = "type")]
    kind: String,
    title: String,
    path: Option<String>,
    subpath: Option<String>,
    query: Option<String>,
    group: Option<String>,
}

static BOOKMARKS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn bookmark_default_title(kind: &str, path: Option<&str>, subpath: Option<&str>, query: Option<&str>) -> String {
    match kind {
        "file" => {
            let base = path
                .and_then(|p| Path::new(p).file_stem().or_else(|| Path::new(p).file_name()))
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.unwrap_or("").to_string());
            match subpath {
                Some(s) if !s.is_empty() => format!("{base}{s}"),
                _ => base,
            }
        }
        "folder" => path
            .and_then(|p| Path::new(p).file_name().map(|s| s.to_string_lossy().into_owned()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| path.unwrap_or("Folder").to_string()),
        "search" => query.filter(|q| !q.is_empty()).unwrap_or("Search").to_string(),
        "graph" => "Graph".to_string(),
        _ => path
            .or(query)
            .filter(|s| !s.is_empty())
            .unwrap_or(kind)
            .to_string(),
    }
}

fn collect_bookmarks(items: &[serde_json::Value], group: Option<String>, out: &mut Vec<Bookmark>) {
    for item in items {
        let Some(kind) = item.get("type").and_then(|v| v.as_str()) else {
            continue;
        };
        if kind == "group" {
            let gtitle = item
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty());
            let next_group = match (&group, gtitle) {
                (Some(parent), Some(child)) => Some(format!("{parent} / {child}")),
                (None, Some(child)) => Some(child.to_string()),
                _ => group.clone(),
            };
            if let Some(children) = item.get("items").and_then(|v| v.as_array()) {
                collect_bookmarks(children, next_group, out);
            }
            continue;
        }

        let path = item.get("path").and_then(|v| v.as_str()).map(|s| s.to_string());
        let subpath = item.get("subpath").and_then(|v| v.as_str()).map(|s| s.to_string());
        let query = item.get("query").and_then(|v| v.as_str()).map(|s| s.to_string());
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                bookmark_default_title(kind, path.as_deref(), subpath.as_deref(), query.as_deref())
            });

        out.push(Bookmark {
            kind: kind.to_string(),
            title,
            path,
            subpath,
            query,
            group: group.clone(),
        });
    }
}

pub fn read_obsidian_bookmarks(root: &Path) -> Result<Vec<Bookmark>, String> {
    let obs = root.join(".obsidian");
    let bm = obs.join("bookmarks.json");
    if fs::symlink_metadata(&bm).is_err() {
        return Ok(Vec::new());
    }
    let resolved = ensure_in_vault(root, &bm.to_string_lossy())?;
    let raw = fs::read_to_string(&resolved).map_err(|e| format!("read bookmarks: {e}"))?;
    let val: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("invalid bookmarks.json: {e}"))?;
    let Some(obj) = val.as_object() else {
        return Err("invalid bookmarks.json: expected JSON object".into());
    };
    let mut out = Vec::new();
    match obj.get("items") {
        None => Ok(out),
        Some(serde_json::Value::Array(items)) => {
            collect_bookmarks(items, None, &mut out);
            Ok(out)
        }
        Some(_) => Err("invalid bookmarks.json: items must be an array".into()),
    }
}

fn bookmark_rel_path(root: &Path, path: &str) -> Result<String, String> {
    let p = Path::new(path);
    let candidate = if p.is_absolute() {
        path.to_string()
    } else {
        if p.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err("path escapes vault".into());
        }
        root.join(p).to_string_lossy().into_owned()
    };
    let resolved = ensure_in_vault(root, &candidate)?;
    let rel = rel_under(root, &resolved).ok_or_else(|| "path escapes vault".to_string())?;
    let norm = rel.replace('\\', "/").trim_start_matches('/').to_string();
    if norm.is_empty() {
        return Err("invalid bookmark path".into());
    }
    Ok(norm)
}

pub fn toggle_file_bookmark(root: &Path, path: String) -> Result<bool, String> {
    let rel = bookmark_rel_path(root, &path)?;
    let _guard = BOOKMARKS_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let obs = root.join(".obsidian");
    ensure_in_vault(root, &obs.to_string_lossy())?;
    if !obs.exists() {
        fs::create_dir_all(&obs).map_err(|e| format!("mkdir .obsidian: {e}"))?;
    }
    let bm = ensure_in_vault(root, &obs.join("bookmarks.json").to_string_lossy())?;

    let mut doc = if bm.exists() {
        let raw = fs::read_to_string(&bm).map_err(|e| format!("read bookmarks: {e}"))?;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("invalid bookmarks.json: {e}"))?
    } else {
        serde_json::json!({ "items": [] })
    };

    let added = toggle_bookmark_in_value(&mut doc, &rel)?;
    let mut encoded =
        serde_json::to_string_pretty(&doc).map_err(|e| format!("serialize bookmarks: {e}"))?;
    encoded.push('\n');
    atomic_write(&bm, encoded.as_bytes())?;
    Ok(added)
}

fn is_whole_file_bookmark(it: &serde_json::Value, rel: &str) -> bool {
    let kind_ok = it.get("type").and_then(|v| v.as_str()) == Some("file");
    let path_ok = it.get("path").and_then(|v| v.as_str()) == Some(rel);
    let no_subpath = match it.get("subpath") {
        None | Some(serde_json::Value::Null) => true,
        Some(serde_json::Value::String(s)) => s.is_empty(),
        Some(_) => false,
    };
    kind_ok && path_ok && no_subpath
}

fn remove_file_bookmark(items: &mut Vec<serde_json::Value>, rel: &str) -> bool {
    let mut removed = false;
    let mut i = 0;
    while i < items.len() {
        if is_whole_file_bookmark(&items[i], rel) {
            items.remove(i);
            removed = true;
            continue;
        }
        if items[i].get("type").and_then(|v| v.as_str()) == Some("group") {
            if let Some(children) = items[i].get_mut("items").and_then(|v| v.as_array_mut()) {
                if remove_file_bookmark(children, rel) {
                    removed = true;
                }
            }
        }
        i += 1;
    }
    removed
}

fn toggle_bookmark_in_value(doc: &mut serde_json::Value, rel: &str) -> Result<bool, String> {
    let obj = doc
        .as_object_mut()
        .ok_or_else(|| "invalid bookmarks.json: expected JSON object".to_string())?;
    if !obj.contains_key("items") {
        obj.insert("items".to_string(), serde_json::Value::Array(Vec::new()));
    }
    let items = obj
        .get_mut("items")
        .and_then(|v| v.as_array_mut())
        .ok_or_else(|| "invalid bookmarks.json: items must be an array".to_string())?;

    if remove_file_bookmark(items, rel) {
        return Ok(false);
    }

    let ctime = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    items.push(serde_json::json!({
        "type": "file",
        "ctime": ctime,
        "path": rel,
    }));
    Ok(true)
}

/// Classify a filesystem watch event into changed Markdown notes plus whether a
/// full rescan is needed: the pure core of the vault watcher. Each path is made
/// vault-relative (ignored components skipped), `.md` files become ChangedNotes,
/// and directory-level (no-extension) or attachment paths trigger a rescan.
/// `metadata_only` events (times, xattrs, ownership; iCloud sends them
/// constantly) can't change text: a note's comes through as stats only, so its
/// dates update without a read, and nothing is rescanned for them.
pub fn classify_change(root: &Path, metadata_only: bool, paths: &[PathBuf]) -> (Vec<ChangedNote>, bool) {
    let mut changed: Vec<ChangedNote> = Vec::new();
    let mut rescan = false;
    for p in paths {
        let Some(rel) = rel_under(root, p) else {
            continue;
        };
        if rel_has_ignored_component(&rel) {
            continue;
        }
        if p.extension().and_then(|s| s.to_str()) == Some("md") {
            let (mtime, ctime, size) = file_stats(fs::metadata(p).ok().as_ref());
            changed.push(ChangedNote {
                path: p.to_string_lossy().to_string(),
                rel,
                mtime,
                ctime,
                size,
                stats_only: metadata_only,
            });
        } else if !metadata_only && (p.extension().is_none() || is_attachment_ext(p) || p.is_dir()) {
            // No extension, or an existing directory (a folder name can contain
            // a dot): a directory event (folder create/rename/delete). An attachment (.canvas/image/pdf…)
            // created/edited/deleted/renamed: the file tree, the attachment
            // list, and any open .canvas viewer pane must refresh. A full
            // rescan keeps the index honest and prunes panes for a file
            // that's now gone.
            rescan = true;
        }
    }
    (changed, rescan)
}

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("avif") => "image/avif",
        Some("ico") => "image/x-icon",
        // Media embeds (audio/video/PDF players in notes).
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") | Some("oga") => "audio/ogg",
        Some("m4a") => "audio/mp4",
        Some("flac") => "audio/flac",
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("pdf") => "application/pdf",
        _ => "application/octet-stream",
    }
}

fn base64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// Recursively find the first file named `name` (case-insensitive) under `dir`.
/// Every file under `dir` whose vault-relative path (lowercased, `/`-joined)
/// ends with `suffix` at a path boundary, as (rel, path) pairs.
fn files_ending_with(root: &Path, dir: &Path, suffix: &str, depth: usize, out: &mut Vec<(String, PathBuf)>) {
    if depth > 16 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            if !is_ignored_dir(&entry.file_name().to_string_lossy()) {
                files_ending_with(root, &path, suffix, depth + 1, out);
            }
            continue;
        }
        let Ok(rel) = path.strip_prefix(root) else { continue };
        let rel = rel.to_string_lossy().replace('\\', "/").to_lowercase();
        if rel == suffix || rel.ends_with(&format!("/{suffix}")) {
            out.push((rel, path));
        }
    }
}

/// Resolve an image reference the way Obsidian resolves a link path: `./` and
/// `../` from the note's folder, then the note's folder, then the vault root
/// (a leading `/` means only that), then any file whose path ends with the
/// target, preferring the note's own folder and then the shortest path. Returns
/// it as a base64 `data:` URL.
pub fn read_image(root: &Path, target: String, source_rel: String) -> Result<String, String> {
    let t = target.trim().replace('\\', "/");
    if t.is_empty() {
        return Err("empty image target".into());
    }
    if Path::new(&t).components().any(|c| matches!(c, Component::Prefix(_))) {
        return Err("invalid image target".into());
    }
    let folder = Path::new(&source_rel).parent().map(Path::to_path_buf).unwrap_or_default();
    let mut found: Option<PathBuf> = None;
    if let Some(abs) = t.strip_prefix('/') {
        let c = root.join(abs);
        if c.is_file() {
            found = Some(c);
        }
    } else if t.starts_with("./") || t.starts_with("../") {
        // Walk the components from the note's folder; climbing above the vault fails.
        let mut at: Vec<String> = folder.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
        let mut ok = true;
        for c in Path::new(&t).components() {
            match c {
                Component::CurDir => {}
                Component::ParentDir => ok &= at.pop().is_some(),
                Component::Normal(n) => at.push(n.to_string_lossy().into_owned()),
                _ => ok = false,
            }
        }
        if ok {
            let c = root.join(at.join("/"));
            if c.is_file() {
                found = Some(c);
            }
        }
    } else {
        if Path::new(&t).components().any(|c| matches!(c, Component::ParentDir)) {
            return Err("invalid image target".into());
        }
        let c = root.join(&folder).join(&t);
        if c.is_file() {
            found = Some(c);
        }
        if found.is_none() {
            let c = root.join(&t);
            if c.is_file() {
                found = Some(c);
            }
        }
        if found.is_none() {
            let mut hits = Vec::new();
            files_ending_with(root, root, &t.to_lowercase(), 0, &mut hits);
            let near = folder.to_string_lossy().replace('\\', "/").to_lowercase();
            let in_folder = |rel: &str| near.is_empty() || rel.starts_with(&format!("{near}/"));
            hits.sort_by(|a, b| {
                (!in_folder(&a.0), a.0.len(), &a.0).cmp(&(!in_folder(&b.0), b.0.len(), &b.0))
            });
            found = hits.into_iter().next().map(|(_, p)| p);
        }
    }

    let path = found.ok_or_else(|| format!("image not found: {t}"))?;
    let canon = fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if !canon.starts_with(root) {
        return Err("path escapes vault".into());
    }
    let meta = fs::metadata(&canon).map_err(|e| e.to_string())?;
    if meta.len() > 25_000_000 {
        return Err("image too large".into());
    }
    let bytes = fs::read(&canon).map_err(|e| format!("read {}: {e}", canon.display()))?;
    Ok(format!("data:{};base64,{}", mime_for(&canon), base64_encode(&bytes)))
}

/// A Linnet plugin discovered under `.linnet/plugins/<id>/` (or legacy
/// `.basalt/plugins/<id>/`). `code` is the raw main.js the webview will execute
/// (Linnet plugins are trusted in-webview JS — the user installs only plugins
/// they trust). `data` is its persisted settings JSON (data.json), if any.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    id: String,
    name: String,
    version: String,
    description: String,
    author: String,
    min_app_version: String,
    code: String,
    data: Option<String>,
}

/// A plugin id must be a single safe path segment (no traversal, no separators).
pub fn valid_plugin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id != "."
        && id != ".."
        && !id.contains('/')
        && !id.contains('\\')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && !id.starts_with('.')
}

/// True when `hash` is a 64-character lowercase SHA-256 hex digest.
pub fn valid_sha256_hex(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Compute lowercase 64-character SHA-256 hex digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn ct_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| !m.file_type().is_symlink() && m.file_type().is_dir())
        .unwrap_or(false)
}

/// An approved plugin `(id, sha256)` pair registered by the frontend host.
#[derive(Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ApprovedPlugin {
    pub id: String,
    pub hash: String,
}

/// Session-scoped registry of enabled plugins and the SHA-256 hash approved
/// for each plugin id.
#[derive(Default, Clone, Debug)]
pub struct ApprovedPlugins {
    by_id: std::collections::HashMap<String, String>,
}

impl ApprovedPlugins {
    /// Record `hash` as the approved SHA-256 digest for plugin `id`.
    pub fn approve(&mut self, id: String, hash: String) -> Result<(), String> {
        if !valid_plugin_id(&id) {
            return Err("invalid plugin id".into());
        }
        if !valid_sha256_hex(&hash) {
            return Err("invalid plugin hash".into());
        }
        self.by_id.insert(id, hash);
        Ok(())
    }

    /// Remove any active approval for plugin `id`.
    pub fn revoke(&mut self, id: &str) {
        self.by_id.remove(id);
    }

    /// Atomically replace the approved set after validating every entry.
    pub fn replace(&mut self, entries: Vec<(String, String)>) -> Result<(), String> {
        let mut next = std::collections::HashMap::with_capacity(entries.len());
        for (id, hash) in entries {
            if !valid_plugin_id(&id) {
                return Err("invalid plugin id".into());
            }
            if !valid_sha256_hex(&hash) {
                return Err("invalid plugin hash".into());
            }
            next.insert(id, hash);
        }
        self.by_id = next;
        Ok(())
    }

    /// Clear every approved plugin (e.g. when switching vaults).
    pub fn clear(&mut self) {
        self.by_id.clear();
    }

    /// True if `id` is currently approved for `hash`.
    pub fn is_approved(&self, id: &str, hash: &str) -> bool {
        self.by_id
            .get(id)
            .is_some_and(|expected| ct_eq_bytes(expected.as_bytes(), hash.as_bytes()))
    }
}

/// Parse `/<id>/<sha256>.js` into `(id, sha256)` after strict validation.
pub fn parse_plugin_path(path: &str) -> Option<(&str, &str)> {
    let rest = path.strip_prefix('/')?;
    let (id, file) = rest.split_once('/')?;
    if file.contains('/') {
        return None;
    }
    let hash = file.strip_suffix(".js")?;
    if valid_plugin_id(id) && valid_sha256_hex(hash) {
        Some((id, hash))
    } else {
        None
    }
}

/// Wrap a CommonJS plugin's `main.js` source as an ES module with a default export.
pub fn wrap_plugin_module(id: &str, code: &str) -> String {
    let quoted_id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "const module = {{ exports: {{}} }};\n\
         const exports = module.exports;\n\
         const require = (n) => globalThis.__linnetRequire({quoted_id}, n);\n\
         {code}\n\
         export default module.exports;\n"
    )
}

/// Locate `<vault>/{CONFIG_DIR,.basalt}/plugins/<id>` with symlink and vault
/// containment verification. `.linnet` takes precedence over `.basalt`, and a
/// symlink or non-directory config/plugins/plugin entry fails closed.
fn resolve_plugin_dir(root: &Path, id: &str) -> Result<PathBuf, &'static str> {
    if !valid_plugin_id(id) {
        return Err("invalid plugin id");
    }
    let Ok(canon_root) = fs::canonicalize(root) else {
        return Err("invalid vault root");
    };
    for cfg_name in [CONFIG_DIR, LEGACY_CONFIG_DIR] {
        let cfg_dir = root.join(cfg_name);
        match fs::symlink_metadata(&cfg_dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err("plugin directory not found"),
            Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => {
                return Err("plugin directory not found");
            }
            Ok(_) => {}
        }
        let plugins_dir = cfg_dir.join("plugins");
        match fs::symlink_metadata(&plugins_dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err("plugin directory not found"),
            Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => {
                return Err("plugin directory not found");
            }
            Ok(_) => {}
        }
        let plugin_dir = plugins_dir.join(id);
        match fs::symlink_metadata(&plugin_dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err("plugin directory not found"),
            Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => {
                return Err("plugin directory not found");
            }
            Ok(_) => {}
        }
        let Ok(canon_plugins) = fs::canonicalize(&plugins_dir) else {
            return Err("plugin directory not found");
        };
        let Ok(canon_plugin) = fs::canonicalize(&plugin_dir) else {
            return Err("plugin directory not found");
        };
        if !canon_plugins.starts_with(&canon_root)
            || !canon_plugin.starts_with(&canon_plugins)
            || canon_plugin != canon_plugins.join(id)
        {
            return Err("plugin path escapes vault");
        }
        return Ok(canon_plugin);
    }
    Err("plugin directory not found")
}

/// Validate approval, vault containment, non-symlink paths, and SHA-256 hash,
/// returning the wrapped ES module text for `.linnet/plugins/<id>/main.js`
/// (or legacy `.basalt/plugins/<id>/main.js`).
pub fn serve_plugin_module(
    root: &Path,
    approved: &ApprovedPlugins,
    id: &str,
    expected_hash: &str,
) -> Result<String, &'static str> {
    if !valid_plugin_id(id) || !valid_sha256_hex(expected_hash) {
        return Err("invalid plugin request");
    }
    if !approved.is_approved(id, expected_hash) {
        return Err("plugin not approved");
    }
    let canon_plugin = resolve_plugin_dir(root, id)?;
    let main_path = canon_plugin.join("main.js");
    let Ok(meta) = fs::symlink_metadata(&main_path) else {
        return Err("plugin main.js not found");
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > MAX_PLUGIN_BYTES {
        return Err("plugin main.js invalid");
    }
    let Ok(canon_main) = fs::canonicalize(&main_path) else {
        return Err("plugin main.js not found");
    };
    if !canon_main.starts_with(&canon_plugin) || canon_main != canon_plugin.join("main.js") {
        return Err("plugin path escapes vault");
    }
    let Ok(bytes) = fs::read(&canon_main) else {
        return Err("plugin main.js unreadable");
    };
    if bytes.len() as u64 > MAX_PLUGIN_BYTES {
        return Err("plugin main.js too large");
    }
    let Ok(code) = String::from_utf8(bytes) else {
        return Err("plugin main.js not UTF-8");
    };
    if !ct_eq_bytes(sha256_hex(code.as_bytes()).as_bytes(), expected_hash.as_bytes()) {
        return Err("plugin hash mismatch");
    }
    Ok(wrap_plugin_module(id, &code))
}

/// A CSS snippet from `.linnet/snippets/*.css`, `.basalt/snippets/*.css`, or
/// `.obsidian/snippets/*.css` (name = the file stem). Obsidian's own snippets
/// carry whether Obsidian has them switched on, so a vault opened here looks
/// the way it does there.
#[derive(Serialize)]
pub struct CssSnippet {
    name: String,
    css: String,
    #[serde(rename = "fromObsidian")]
    from_obsidian: bool,
    #[serde(rename = "enabledInObsidian")]
    enabled_in_obsidian: bool,
}

/// List the vault's CSS snippets (each capped at 1MB; non-.css files skipped).
pub fn list_css_snippets(root: &Path) -> Result<Vec<CssSnippet>, String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let enabled_in_obsidian: std::collections::HashSet<String> = fs::read_to_string(root.join(".obsidian").join("appearance.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.get("enabledCssSnippets").and_then(|a| a.as_array()).cloned())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    // Linnet's own snippets, legacy `.basalt` snippets, plus an existing
    // Obsidian vault's snippets. On a name clash, .linnet > .basalt > .obsidian.
    for (from_obsidian, dir) in [
        (false, root.join(CONFIG_DIR).join("snippets")),
        (false, root.join(LEGACY_CONFIG_DIR).join("snippets")),
        (true, root.join(".obsidian").join("snippets")),
    ] {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue; // folder may not exist
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || path.extension().and_then(|e| e.to_str()).map(|e| !e.eq_ignore_ascii_case("css")).unwrap_or(true) {
                continue;
            }
            if fs::metadata(&path).map(|m| m.len() > 1_000_000).unwrap_or(true) {
                continue;
            }
            let name = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            if !seen.insert(name.clone()) {
                continue; // already loaded from .linnet or .basalt
            }
            let Ok(css) = fs::read_to_string(&path) else {
                continue;
            };
            let enabled = from_obsidian && enabled_in_obsidian.contains(&name);
            out.push(CssSnippet { name, css, from_obsidian, enabled_in_obsidian: enabled });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// List installed Linnet plugins (each folder under `.linnet/plugins/` or
/// legacy `.basalt/plugins/` with a manifest.json + main.js; `.linnet` wins).
pub fn list_plugins(root: &Path) -> Result<Vec<PluginInfo>, String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for cfg_name in [CONFIG_DIR, LEGACY_CONFIG_DIR] {
        let cfg_dir = root.join(cfg_name);
        let dir = cfg_dir.join("plugins");
        if !is_real_dir(&cfg_dir) || !is_real_dir(&dir) {
            continue; // no plugins folder yet, or symlinked
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let id = entry.file_name().to_string_lossy().to_string();
            if !valid_plugin_id(&id) || seen.contains(&id) {
                continue;
            }
            let pdir = entry.path();
            let Ok(manifest_raw) = fs::read_to_string(pdir.join("manifest.json")) else {
                continue;
            };
            let Ok(m) = serde_json::from_str::<serde_json::Value>(&manifest_raw) else {
                continue;
            };
            // Skip symlinked or implausibly large main.js rather than reading it into memory.
            let main = pdir.join("main.js");
            if fs::symlink_metadata(&main)
                .map(|md| md.file_type().is_symlink() || !md.file_type().is_file() || md.len() > MAX_PLUGIN_BYTES)
                .unwrap_or(true)
            {
                continue;
            }
            let Ok(code) = fs::read_to_string(&main) else {
                continue;
            };
            seen.insert(id.clone());
            let get = |k: &str| m.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
            out.push(PluginInfo {
                id: id.clone(),
                name: {
                    let n = get("name");
                    if n.is_empty() {
                        id
                    } else {
                        n
                    }
                },
                version: get("version"),
                description: get("description"),
                author: get("author"),
                min_app_version: get("minAppVersion"),
                code,
                data: fs::read_to_string(pdir.join("data.json")).ok(),
            });
        }
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    Ok(out)
}

/// Persist a plugin's settings JSON to `.linnet/plugins/<id>/data.json`
/// (or legacy `.basalt/plugins/<id>/data.json`).
pub fn write_plugin_data(root: &Path, id: String, data: String) -> Result<(), String> {
    let canon = resolve_plugin_dir(root, &id).map_err(str::to_string)?;
    atomic_write(&canon.join("data.json"), data.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bookmark_toggle_preserves_groups_and_unknown_fields() {
        let dir = scratch_vault("bm-preserve");
        fs::create_dir_all(dir.join(".obsidian")).unwrap();
        fs::write(dir.join("Two.md"), "x").unwrap();
        let seed = r#"{
  "extraTop": 42,
  "items": [
    {
      "type": "group",
      "title": "G",
      "extraGroup": "keep",
      "items": [
        {
          "type": "file",
          "ctime": 1000,
          "path": "One.md",
          "custom": true
        }
      ]
    }
  ]
}
"#;
        fs::write(dir.join(".obsidian/bookmarks.json"), seed).unwrap();
        assert!(toggle_file_bookmark(&dir, "Two.md".into()).unwrap());
        let after: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join(".obsidian/bookmarks.json")).unwrap()).unwrap();
        assert_eq!(after["extraTop"], 42);
        assert_eq!(after["items"][0]["extraGroup"], "keep");
        assert_eq!(after["items"][0]["items"][0]["custom"], true);
        assert_eq!(after["items"][1]["path"], "Two.md");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bookmark_toggle_writes_obsidians_format() {
        let dir = scratch_vault("bm-format");
        fs::write(dir.join("Alpha.md"), "x").unwrap();
        assert!(toggle_file_bookmark(&dir, "Alpha.md".into()).unwrap());
        let raw = fs::read_to_string(dir.join(".obsidian/bookmarks.json")).unwrap();
        assert!(raw.ends_with("\n"));
        let val: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let item = &val["items"][0];
        assert_eq!(item["type"], "file");
        assert_eq!(item["path"], "Alpha.md");
        assert!(item["ctime"].as_u64().is_some());
        assert!(!toggle_file_bookmark(&dir, "Alpha.md".into()).unwrap());
        assert!(read_obsidian_bookmarks(&dir).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bookmark_toggle_seeds_missing_items() {
        let dir = scratch_vault("bm-seed");
        fs::create_dir_all(dir.join(".obsidian")).unwrap();
        fs::write(dir.join("Note.md"), "x").unwrap();
        fs::write(dir.join(".obsidian/bookmarks.json"), r#"{"version": 1}"#).unwrap();
        assert!(toggle_file_bookmark(&dir, "Note.md".into()).unwrap());
        let val: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join(".obsidian/bookmarks.json")).unwrap()).unwrap();
        assert_eq!(val["version"], 1);
        assert_eq!(val["items"][0]["path"], "Note.md");
        assert!(read_obsidian_bookmarks(&dir).is_ok());
        // Malformed bookmarks.json returns an error rather than overwriting data.
        fs::write(dir.join(".obsidian/bookmarks.json"), "{broken").unwrap();
        assert!(read_obsidian_bookmarks(&dir).is_err());
        assert!(toggle_file_bookmark(&dir, "Note.md".into()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bookmark_toggle_removes_a_group_nested_file_no_duplicate() {
        let dir = scratch_vault("bm-nested");
        fs::create_dir_all(dir.join(".obsidian")).unwrap();
        fs::write(dir.join("InGroup.md"), "x").unwrap();
        fs::write(
            dir.join(".obsidian/bookmarks.json"),
            r#"{"items":[{"type":"group","title":"G","items":[{"type":"file","path":"InGroup.md"}]}]}"#,
        )
        .unwrap();
        assert!(!toggle_file_bookmark(&dir, "InGroup.md".into()).unwrap());
        assert!(read_obsidian_bookmarks(&dir).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bookmark_toggle_leaves_heading_and_block_bookmarks_alone() {
        let dir = scratch_vault("bm-subpath");
        fs::create_dir_all(dir.join(".obsidian")).unwrap();
        fs::write(dir.join("Doc.md"), "# H\n\npara ^blk\n").unwrap();
        fs::write(
            dir.join(".obsidian/bookmarks.json"),
            r##"{"items":[{"type":"file","path":"Doc.md","subpath":"#H"},{"type":"file","path":"Doc.md","subpath":"#^blk"}]}"##,
        )
        .unwrap();
        assert!(toggle_file_bookmark(&dir, "Doc.md".into()).unwrap());
        assert_eq!(read_obsidian_bookmarks(&dir).unwrap().len(), 3);
        assert!(!toggle_file_bookmark(&dir, "Doc.md".into()).unwrap());
        let remaining = read_obsidian_bookmarks(&dir).unwrap();
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining[0].subpath.as_deref(), Some("#H"));
        assert_eq!(remaining[1].subpath.as_deref(), Some("#^blk"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn to_lf_normalizes_crlf_and_lone_cr() {
        assert_eq!(to_lf("a\r\nb\r\nc"), "a\nb\nc");
        assert_eq!(to_lf("a\rb"), "a\nb"); // classic-Mac lone CR
        assert_eq!(to_lf("a\nb\nc"), "a\nb\nc"); // pure LF untouched
        assert_eq!(to_lf("no breaks"), "no breaks");
    }

    #[test]
    fn eol_detect_and_preserve_roundtrip() {
        let dir = std::env::temp_dir().join(format!("linnet-eol-{}", WRITE_COUNTER.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::create_dir_all(&dir);
        let crlf = dir.join("crlf.md");
        fs::write(&crlf, b"one\r\ntwo\r\nthree").unwrap();
        let lf = dir.join("lf.md");
        fs::write(&lf, b"one\ntwo").unwrap();
        assert_eq!(existing_eol(&crlf), "\r\n");
        assert_eq!(existing_eol(&lf), "\n");
        assert_eq!(existing_eol(&dir.join("absent.md")), "\n"); // new note → LF
        // Majority wins: a lone CRLF first line in an otherwise-LF file is LF.
        let mixed = dir.join("mixed.md");
        fs::write(&mixed, b"first\r\ntwo\nthree\nfour").unwrap();
        assert_eq!(existing_eol(&mixed), "\n"); // 1 CRLF vs 2 lone LF → LF

        // preserve_eol re-applies the file's EOL to LF editor output.
        let edited = "one\ntwo\nthree\nfour"; // what the editor (always LF) produces
        fs::write(&crlf, preserve_eol(&crlf, edited)).unwrap();
        let back = fs::read_to_string(&crlf).unwrap();
        assert!(back.contains("\r\n") && !back.contains("\n\n"), "CRLF preserved: {back:?}");
        assert_eq!(to_lf(&back), edited); // and read_note normalizes it back to LF
        // An LF file stays LF.
        fs::write(&lf, preserve_eol(&lf, edited)).unwrap();
        assert!(!fs::read_to_string(&lf).unwrap().contains('\r'));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn percent_encode_escapes_url_significant_and_reserved_chars() {
        // '#' MUST be encoded (a raw '#' in ?vault= would start a URL fragment
        // and truncate the path); so must space, '/', '&', '?', and non-ASCII.
        assert_eq!(percent_encode("/Users/o/My Vault#2&x"), "%2FUsers%2Fo%2FMy%20Vault%232%26x");
        assert_eq!(percent_encode("a?b=c"), "a%3Fb%3Dc");
        assert_eq!(percent_encode("Notes-2024_v.1~x"), "Notes-2024_v.1~x"); // unreserved kept
        assert_eq!(percent_encode("café"), "caf%C3%A9"); // UTF-8 bytes, uppercase hex
    }

    #[test]
    fn collect_bookmarks_flattens_groups_and_derives_titles() {
        let items: Vec<serde_json::Value> = serde_json::from_str(
            r##"[
                {"type": "file", "path": "Folder/Note.md"},
                {"type": "group", "title": "Work", "items": [
                    {"type": "file", "path": "A.md", "subpath": "#Sec", "title": "Custom"},
                    {"type": "folder", "path": "Projects"},
                    {"type": "search", "query": "tag:#todo"},
                    {"type": "graph"}
                ]}
            ]"##,
        )
        .unwrap();
        let mut out = Vec::new();
        collect_bookmarks(&items, None, &mut out);
        assert_eq!(out.len(), 5);
        assert_eq!(out[0].title, "Note");
        assert_eq!(out[0].group, None);
        assert_eq!(out[1].title, "Custom");
        assert_eq!(out[1].subpath.as_deref(), Some("#Sec"));
        assert_eq!(out[1].group.as_deref(), Some("Work"));
        assert_eq!(out[2].title, "Projects");
        assert_eq!(out[3].title, "tag:#todo");
        assert_eq!(out[4].title, "Graph");
    }

    #[test]
    fn atomic_write_roundtrip_tmp() {
        let dir = std::env::temp_dir().join(format!("linnet-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("note.md");
        atomic_write(&f, b"hello").expect("atomic_write failed");
        assert_eq!(fs::read_to_string(&f).unwrap(), "hello");
        atomic_write(&f, b"replaced").expect("overwrite failed");
        assert_eq!(fs::read_to_string(&f).unwrap(), "replaced");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn atomic_write_keeps_extended_attributes() {
        use std::process::Command;
        let root = scratch_vault("xattr");
        let f = root.join("Tagged.md");
        fs::write(&f, "one\n").unwrap();
        let set = |k: &str, v: &str| assert!(Command::new("xattr").args(["-w", k, v]).arg(&f).status().unwrap().success());
        let get = |k: &str| {
            let out = Command::new("xattr").args(["-p", k]).arg(&f).output().unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        set("com.apple.metadata:_kMDItemUserTags", "Red");
        set("com.apple.LaunchServices.OpenWith", "Typora");
        atomic_write(&f, b"two\n").unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "two\n");
        assert_eq!(get("com.apple.metadata:_kMDItemUserTags"), "Red");
        assert_eq!(get("com.apple.LaunchServices.OpenWith"), "Typora");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_in_vault_gives_one_answer_outside_the_vault() {
        let root = scratch_vault("oracle");
        let outside = std::env::temp_dir();
        for p in [
            outside.join("linnet-no-such-dir-x9/note.md"),
            outside.join("linnet-no-such-file-x9.md"),
            root.join("../escape.md"),
            PathBuf::from("/etc/hosts"),
        ] {
            assert_eq!(ensure_in_vault(&root, &p.to_string_lossy()).unwrap_err(), "path escapes vault", "{p:?}");
        }
        fs::create_dir_all(root.join("sub")).unwrap();
        let inside = ensure_in_vault(&root, &root.join("sub/../a.md").to_string_lossy()).unwrap();
        assert_eq!(inside, root.join("a.md"));
        // A path through a symlinked parent of the vault still resolves inside it.
        #[cfg(unix)]
        {
            let alias = std::env::temp_dir().join(format!("linnet-alias-{}", std::process::id()));
            let _ = fs::remove_file(&alias);
            std::os::unix::fs::symlink(&root, &alias).unwrap();
            assert_eq!(ensure_in_vault(&root, &alias.join("a.md").to_string_lossy()).unwrap(), root.join("a.md"));
            let _ = fs::remove_file(&alias);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_keeps_owner() {
        use std::os::unix::fs::MetadataExt;
        let root = scratch_vault("owner");
        let note = root.join("O.md");
        fs::write(&note, "v1\n").unwrap();
        // As root (the Docker server), the note belongs to someone else first.
        let as_root = fs::metadata(&note).unwrap().uid() == 0;
        if as_root {
            std::os::unix::fs::chown(&note, Some(1000), Some(1000)).unwrap();
        }
        let before = fs::metadata(&note).unwrap();
        write_note(&root, note.to_string_lossy().into(), "v2\n".into(), None).unwrap();
        let after = fs::metadata(&note).unwrap();
        assert_eq!((after.uid(), after.gid()), (before.uid(), before.gid()));
        if as_root {
            assert_eq!(after.uid(), 1000);
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn obsidian_config_reads_strict_line_breaks() {
        let root = scratch_vault("cfg");
        fs::create_dir_all(root.join(".obsidian")).unwrap();
        let strict = |root: &Path| serde_json::to_value(read_obsidian_config(root).unwrap()).unwrap()["strictLineBreaks"].clone();
        assert_eq!(strict(&root), serde_json::Value::Null);
        fs::write(root.join(".obsidian/app.json"), r#"{"strictLineBreaks": true, "promptDelete": false, "showLineNumber": true, "readableLineLength": false}"#).unwrap();
        assert_eq!(strict(&root), serde_json::Value::Bool(true));
        let cfg = serde_json::to_value(read_obsidian_config(&root).unwrap()).unwrap();
        assert_eq!(cfg["promptDelete"], serde_json::Value::Bool(false));
        assert_eq!(cfg["showLineNumber"], serde_json::Value::Bool(true));
        assert_eq!(cfg["readableLineLength"], serde_json::Value::Bool(false));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn obsidian_config_opens_the_daily_note_only_with_daily_notes_on() {
        let root = scratch_vault("cfg-open");
        fs::create_dir_all(root.join(".obsidian")).unwrap();
        let open = |root: &Path| serde_json::to_value(read_obsidian_config(root).unwrap()).unwrap()["openBehavior"].clone();
        fs::write(root.join(".obsidian/app.json"), r#"{"openBehavior": "daily"}"#).unwrap();
        assert_eq!(open(&root), serde_json::Value::String("daily".into()));
        fs::write(root.join(".obsidian/core-plugins.json"), r#"{"daily-notes": false}"#).unwrap();
        assert_eq!(open(&root), serde_json::Value::Null);
        fs::write(root.join(".obsidian/app.json"), r#"{"openBehavior": "file"}"#).unwrap();
        assert_eq!(open(&root), serde_json::Value::String("file".into()));
        fs::create_dir_all(root.join(".obsidian/plugins/templater-obsidian")).unwrap();
        fs::write(root.join(".obsidian/plugins/templater-obsidian/data.json"), r#"{"trigger_on_file_creation": true, "templates_folder": "T"}"#).unwrap();
        let cfg = serde_json::to_value(read_obsidian_config(&root).unwrap()).unwrap();
        assert_eq!(cfg["templaterOnCreate"], serde_json::Value::Bool(true));
        assert_eq!(cfg["templatesFolder"], serde_json::Value::String("T".into()));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn list_folders_includes_empty_ones_but_not_dot_folders() {
        let root = scratch_vault("folders");
        fs::create_dir_all(root.join("Empty")).unwrap();
        fs::create_dir_all(root.join("A/B/C")).unwrap();
        fs::create_dir_all(root.join(".obsidian/plugins")).unwrap();
        fs::create_dir_all(root.join("A/.hidden")).unwrap();
        fs::write(root.join("A/note.md"), "x").unwrap();
        assert_eq!(list_folders(&root), vec!["A", "A/B", "A/B/C", "Empty"]);
    }

    #[test]
    fn read_image_resolves_link_paths_as_obsidian_does() {
        let root = scratch_vault("img");
        let png = |rel: &str| {
            let p = root.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, b"\x89PNG").unwrap();
        };
        png("A/Topic/assets/pic.png");
        png("A/up.png");
        png("Far/x/assets/two.png");
        png("A/Topic/deeper/assets/two.png");
        let ok = |t: &str, from: &str| read_image(&root, t.into(), from.into()).is_ok();
        // A note moved out of Topic/ still finds `assets/pic.png` by the end of its path.
        assert!(ok("assets/pic.png", "A/Moved.md"));
        assert!(ok("assets/pic.png", "A/Topic/Note.md"));
        assert!(ok("../up.png", "A/Topic/Note.md"));
        assert!(ok("./assets/pic.png", "A/Topic/Note.md"));
        assert!(ok("/A/up.png", "Elsewhere/N.md"));
        assert!(!ok("/up.png", "A/N.md")); // a leading / means the vault root only
        assert!(!ok("../../../etc/passwd", "A/N.md"));
        assert!(!ok("../../up.png", "A/N.md")); // climbs above the vault
        // The note's own folder wins over a shorter path elsewhere.
        fs::write(root.join("Far/x/assets/two.png"), b"\x89PNGfar").unwrap();
        let near = read_image(&root, "/A/Topic/deeper/assets/two.png".into(), "".into()).unwrap();
        assert_eq!(read_image(&root, "assets/two.png".into(), "A/Topic/N.md".into()).unwrap(), near);
        let far = read_image(&root, "/Far/x/assets/two.png".into(), "".into()).unwrap();
        assert_eq!(read_image(&root, "assets/two.png".into(), "B/N.md".into()).unwrap(), far);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn create_note_writes_its_content_whole_and_never_over_a_file() {
        let root = scratch_vault("create");
        let made = create_note(&root, "Daily/Today".into(), "# Today\r\nfrom the template\r\n").unwrap();
        assert_eq!(fs::read_to_string(&made).unwrap(), "# Today\nfrom the template\n");
        fs::write(&made, "mine").unwrap();
        assert_eq!(create_note(&root, "Daily/Today".into(), "again").unwrap_err(), "note already exists");
        assert_eq!(fs::read_to_string(&made).unwrap(), "mine");
        // No temp file is left behind either way.
        let left: Vec<_> = fs::read_dir(root.join("Daily")).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name()).collect();
        assert_eq!(left.len(), 1);
        // Nor over a file that turns up between the check and the write.
        let path = root.join("Raced.md");
        fs::write(&path, "theirs").unwrap();
        assert_eq!(create_whole(&path, b"ours").unwrap_err(), "note already exists");
        assert_eq!(fs::read_to_string(&path).unwrap(), "theirs");
        // Made in place, a write that fails leaves nothing behind.
        let half = root.join("Half.md");
        let err = create_in_place(&half, |f| {
            f.write_all(b"part")?;
            Err(std::io::Error::other("disk full"))
        });
        assert!(err.unwrap_err().contains("disk full"));
        assert!(!half.exists());
        assert_eq!(create_in_place(&path, |_| Ok(())).unwrap_err(), "note already exists");
        // Without hard links (FAT, some network drives) it's made in place, whole.
        let fat = root.join("Fat.md");
        let unsupported = |_: &Path, _: &Path| Err(std::io::Error::from(std::io::ErrorKind::Unsupported));
        create_whole_with(&fat, b"all of it", unsupported).unwrap();
        assert_eq!(fs::read(&fat).unwrap(), b"all of it");
        assert_eq!(create_whole_with(&fat, b"again", unsupported).unwrap_err(), "note already exists");
        assert_eq!(fs::read(&fat).unwrap(), b"all of it");
        let left = fs::read_dir(&root).unwrap().filter_map(|e| e.ok()).filter(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            n.contains("linnet-tmp") || n.contains("basalt-tmp")
        }).count();
        assert_eq!(left, 0);
        let _ = fs::remove_dir_all(&root);
    }

    fn scratch_vault(tag: &str) -> PathBuf {
        let n = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("linnet-core-{tag}-{}-{n}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn write_note_compare_and_swap() {
        let root = scratch_vault("cas");
        let note = root.join("N.md");
        let p = || note.to_string_lossy().to_string();
        fs::write(&note, "base\n").unwrap();

        write_note(&root, p(), "mine\n".into(), Some("base\n".into())).unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), "mine\n");

        // Someone else wrote after our last read: refuse, leave their text.
        fs::write(&note, "theirs\n").unwrap();
        let err = write_note(&root, p(), "mine again\n".into(), Some("mine\n".into())).unwrap_err();
        assert_eq!(err, WRITE_CONFLICT);
        assert_eq!(fs::read_to_string(&note).unwrap(), "theirs\n");

        // Disk already holds what we're writing: not a conflict.
        write_note(&root, p(), "theirs\n".into(), Some("stale\n".into())).unwrap();

        // No expectation means an explicit overwrite (Keep mine).
        write_note(&root, p(), "forced\n".into(), None).unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), "forced\n");

        // Renamed or deleted since it was read: a save mustn't bring the old file
        // back. The app keeps the text and asks; Keep mine writes it back.
        fs::remove_file(&note).unwrap();
        let err = write_note(&root, p(), "back\n".into(), Some("forced\n".into())).unwrap_err();
        assert_eq!(err, WRITE_CONFLICT);
        assert!(!note.exists());
        write_note(&root, p(), "back\n".into(), None).unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), "back\n");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn concurrent_writes_from_one_base_let_exactly_one_through() {
        let root = scratch_vault("cas-race");
        let note = root.join("R.md");
        for round in 0..20 {
            fs::write(&note, "base\n").unwrap();
            let handles: Vec<_> = (0..8)
                .map(|i| {
                    let (root, path) = (root.clone(), note.to_string_lossy().to_string());
                    std::thread::spawn(move || write_note(&root, path, format!("writer {i}\n"), Some("base\n".into())).is_ok())
                })
                .collect();
            let wins = handles.into_iter().map(|h| h.join().unwrap()).filter(|ok| *ok).count();
            assert_eq!(wins, 1, "round {round}");
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn write_note_compare_and_swap_ignores_line_endings() {
        let root = scratch_vault("cas-crlf");
        let note = root.join("W.md");
        fs::write(&note, "a\r\nb\r\n").unwrap();
        write_note(&root, note.to_string_lossy().into(), "a\nb\nc\n".into(), Some("a\nb\n".into())).unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), "a\r\nb\r\nc\r\n");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn write_canvas_and_base_compare_and_swap() {
        let root = scratch_vault("cas-viewers");
        let canvas = root.join("B.canvas");
        let base = root.join("V.base");
        fs::write(&canvas, "{\"nodes\":[]}").unwrap();
        fs::write(&base, "views: []\n").unwrap();
        let e1 = write_canvas(&root, canvas.to_string_lossy().into(), "{}".into(), Some("old".into())).unwrap_err();
        let e2 = write_base(&root, base.to_string_lossy().into(), "x: 1\n".into(), Some("old".into())).unwrap_err();
        assert_eq!((e1.as_str(), e2.as_str()), (WRITE_CONFLICT, WRITE_CONFLICT));
        write_canvas(&root, canvas.to_string_lossy().into(), "{}".into(), Some("{\"nodes\":[]}".into())).unwrap();
        assert_eq!(fs::read_to_string(&canvas).unwrap(), "{}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_folder_can_be_renamed_to_a_name_starting_with_its_own() {
        let root = scratch_vault("folder-prefix");
        fs::create_dir_all(root.join("Notes/sub")).unwrap();
        fs::write(root.join("Notes/sub/a.md"), "x").unwrap();
        rename_folder(&root, "Notes".into(), "Notes old".into()).unwrap();
        assert!(root.join("Notes old/sub/a.md").is_file());
        assert!(rename_folder(&root, "Notes old".into(), "Notes old/inner".into()).is_err());
        assert!(rename_folder(&root, "Notes old".into(), "notes OLD/inner".into()).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn bookmark_toggles_at_once_keep_every_bookmark() {
        let dir = scratch_vault("bm-conc");
        let paths: Vec<String> = (0..8).map(|i| format!("Note{i}.md")).collect();
        for p in &paths {
            fs::write(dir.join(p), "# x\n").unwrap();
        }
        std::thread::scope(|s| {
            for p in &paths {
                s.spawn(|| {
                    assert!(toggle_file_bookmark(&dir, p.clone()).unwrap());
                });
            }
        });
        let list = read_obsidian_bookmarks(&dir).unwrap();
        assert_eq!(list.len(), paths.len());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_never_replace_a_file_that_isnt_utf8() {
        let root = scratch_vault("not-utf8");
        let note = root.join("Lat.md");
        let latin1 = b"# caf\xE9\n\nline\n".to_vec();
        fs::write(&note, &latin1).unwrap();
        let p: String = note.to_string_lossy().into();
        let lossy = String::from_utf8_lossy(&latin1).to_string();
        assert!(write_note(&root, p.clone(), "x".into(), Some(lossy)).is_err());
        assert!(write_note(&root, p.clone(), "x".into(), None).is_err());
        assert_eq!(fs::read(&note).unwrap(), latin1);
        let canvas = root.join("C.canvas");
        fs::write(&canvas, b"{\"t\":\"\xE9\"}").unwrap();
        assert!(write_canvas(&root, canvas.to_string_lossy().into(), "{}".into(), None).is_err());
        // A new note, and a UTF-8 one, still save.
        write_note(&root, root.join("New.md").to_string_lossy().into(), "ok".into(), None).unwrap();
        write_note(&root, root.join("New.md").to_string_lossy().into(), "ok 2".into(), Some("ok".into())).unwrap();
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn folder_walkers_never_follow_symlinks() {
        use std::os::unix::fs::symlink;
        let root = scratch_vault("walk");
        let outside = scratch_vault("walk-outside");
        fs::create_dir_all(outside.join("emptyA/emptyB")).unwrap();
        fs::write(outside.join("secret.txt"), "x").unwrap();
        fs::create_dir_all(root.join("sub")).unwrap();
        symlink(&outside, root.join("sub/link")).unwrap();
        fs::create_dir_all(root.join("loop/a")).unwrap();
        symlink(root.join("loop"), root.join("loop/a/back")).unwrap();

        assert_eq!(list_subfolders(&root, "sub".into()).unwrap(), Vec::<String>::new());
        assert_eq!(list_subfolders(&root, "loop".into()).unwrap(), vec!["loop/a".to_string()]);
        let foreign = list_foreign_files(&root, "sub".into()).unwrap();
        assert!(foreign.iter().all(|f| !f.contains("secret")), "{foreign:?}");

        // The symlink counts as content, so nothing outside is removed.
        assert!(remove_empty_folder(&root, "sub".into()).is_err());
        assert!(outside.join("emptyA/emptyB").is_dir());
        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn folder_ops_refuse_a_symlink_alias_of_a_dot_folder() {
        use std::os::unix::fs::symlink;
        let root = scratch_vault("alias");
        fs::create_dir_all(root.join(".obsidian")).unwrap();
        fs::write(root.join(".obsidian/app.json"), "{}").unwrap();
        symlink(root.join(".obsidian"), root.join("obsalias")).unwrap();
        assert!(rename_folder(&root, "obsalias".into(), "moved".into()).is_err());
        assert!(delete_folder(&root, "obsalias".into()).is_err());
        assert!(list_subfolders(&root, "obsalias".into()).is_err());
        assert!(root.join(".obsidian/app.json").is_file());
        assert!(!root.join("moved").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn atomic_write_keeps_permissions_and_creation_time() {
        let root = scratch_vault("meta");
        let note = root.join("M.md");
        fs::write(&note, "v1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&note, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let before = fs::metadata(&note).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        write_note(&root, note.to_string_lossy().into(), "v2\n".into(), None).unwrap();
        let after = fs::metadata(&note).unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), "v2\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(after.permissions().mode() & 0o777, 0o600);
        }
        #[cfg(any(target_os = "macos", windows))]
        assert_eq!(after.created().unwrap(), before.created().unwrap());
        let _ = before;
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn trash_collision_keeps_the_extension() {
        let root = scratch_vault("trash");
        fs::create_dir_all(root.join(".trash")).unwrap();
        fs::write(root.join(".trash/Board.canvas"), "{}").unwrap();
        fs::write(root.join("Board.canvas"), "{\"nodes\":[]}").unwrap();
        delete_note(&root, root.join("Board.canvas").to_string_lossy().into()).unwrap();
        let names: Vec<String> = fs::read_dir(root.join(".trash")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
        assert_eq!(names.len(), 2);
        assert!(names.iter().all(|n| n.ends_with(".canvas")), "{names:?}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_change_to_a_notes_times_comes_through_as_stats_only() {
        let root = scratch_vault("touch");
        let note = root.join("Old.md");
        fs::write(&note, "x").unwrap();
        let (changed, rescan) = classify_change(&root, true, &[note.clone(), root.join("Folder"), root.join("pic.png")]);
        assert!(!rescan);
        assert_eq!(changed.len(), 1);
        assert!(changed[0].stats_only && changed[0].size == 1 && changed[0].mtime > 0);
        let (changed, _) = classify_change(&root, false, &[note]);
        assert!(!changed[0].stats_only);
        assert!(!serde_json::to_string(&changed[0]).unwrap().contains("statsOnly"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_folder_with_a_dot_in_its_name_triggers_a_rescan() {
        let root = scratch_vault("dotted");
        let dir = root.join("Vol.2");
        fs::create_dir_all(&dir).unwrap();
        let (changed, rescan) = classify_change(&root, false, &[dir]);
        assert!(changed.is_empty() && rescan);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn obsidian_snippets_report_whether_obsidian_enables_them() {
        let root = scratch_vault("snips");
        fs::create_dir_all(root.join(".obsidian/snippets")).unwrap();
        fs::create_dir_all(root.join(".linnet/snippets")).unwrap();
        fs::create_dir_all(root.join(".basalt/snippets")).unwrap();
        fs::write(root.join(".obsidian/snippets/on.css"), "a{}").unwrap();
        fs::write(root.join(".obsidian/snippets/off.css"), "b{}").unwrap();
        fs::write(root.join(".basalt/snippets/legacy.css"), "l{}").unwrap();
        fs::write(root.join(".basalt/snippets/shared.css"), "old{}").unwrap();
        fs::write(root.join(".linnet/snippets/shared.css"), "new{}").unwrap();
        fs::write(root.join(".linnet/snippets/mine.css"), "c{}").unwrap();
        fs::write(root.join(".obsidian/appearance.json"), r#"{"enabledCssSnippets":["on"]}"#).unwrap();
        let list = list_css_snippets(&root).unwrap();
        let got: Vec<(String, bool, bool)> = list
            .iter()
            .map(|s| (s.name.clone(), s.from_obsidian, s.enabled_in_obsidian))
            .collect();
        assert_eq!(
            got,
            vec![
                ("legacy".into(), false, false),
                ("mine".into(), false, false),
                ("off".into(), true, false),
                ("on".into(), true, true),
                ("shared".into(), false, false),
            ]
        );
        let shared = list.iter().find(|s| s.name == "shared").unwrap();
        assert_eq!(shared.css, "new{}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn only_vault_attachments_can_be_opened() {
        let root = scratch_vault("open");
        fs::write(root.join("doc.pdf"), "x").unwrap();
        fs::write(root.join("run.command"), "x").unwrap();
        fs::write(root.join("note.md"), "x").unwrap();
        let p = |n: &str| root.join(n).to_string_lossy().to_string();
        assert!(attachment_to_open(&root, &p("doc.pdf")).is_ok());
        assert!(attachment_to_open(&root, &p("run.command")).is_err());
        assert!(attachment_to_open(&root, &p("note.md")).is_err());
        assert!(attachment_to_open(&root, "/bin/sh").is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn attachments_rename_keeping_their_extension() {
        let root = scratch_vault("att-rename");
        fs::write(root.join("pic.png"), "img").unwrap();
        fs::write(root.join("taken.png"), "other").unwrap();
        fs::write(root.join("note.md"), "x").unwrap();
        let p = |n: &str| root.join(n).to_string_lossy().to_string();
        let moved = rename_attachment(&root, p("pic.png"), "media/Photo".into()).unwrap();
        assert!(moved.ends_with("media/Photo.png"));
        assert_eq!(fs::read_to_string(root.join("media/Photo.png")).unwrap(), "img");
        assert!(!root.join("pic.png").exists());
        assert!(rename_attachment(&root, p("media/Photo.png"), "taken".into()).is_err());
        assert_eq!(fs::read_to_string(root.join("taken.png")).unwrap(), "other");
        assert!(rename_attachment(&root, p("media/Photo.png"), "../out".into()).is_err());
        assert!(rename_attachment(&root, p("media/Photo.png"), ".obsidian/x".into()).is_err());
        assert!(rename_attachment(&root, p("media/Photo.png"), "a#b".into()).is_err());
        assert!(rename_attachment(&root, p("note.md"), "moved".into()).is_err());
        assert!(root.join("note.md").is_file());
        rename_attachment(&root, p("media/Photo.png"), "media/photo".into()).unwrap();
        let names: Vec<String> = fs::read_dir(root.join("media"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["photo.png".to_string()]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn chunked_attachment_roundtrip_uniquifies_and_aborts() {
        let root = scratch_vault("att-chunk");
        fs::create_dir_all(root.join(".obsidian")).unwrap();
        fs::write(root.join(".obsidian/app.json"), r#"{"attachmentFolderPath":"Assets"}"#).unwrap();

        let temp = begin_attachment(&root, "Rec.webm".into(), "Note.md".into()).unwrap();
        assert!(temp.starts_with("Assets/.linnet-tmp-") && temp.ends_with(".tmp"), "{temp}");
        append_attachment(&root, temp.clone(), "aGVsbG8=".into()).unwrap(); // "hello"
        append_attachment(&root, temp.clone(), "IHdvcmxk".into()).unwrap(); // " world"
        let first = finish_attachment(&root, temp.clone(), "Rec.webm".into(), "Note.md".into()).unwrap();
        assert_eq!(first.rel, "Assets/Rec.webm");
        assert_eq!(first.size, 11);
        assert_eq!(fs::read(root.join("Assets/Rec.webm")).unwrap(), b"hello world");
        assert!(!root.join(&temp).exists());

        // Collision creates "Rec 1.webm" without overwriting the first.
        let temp2 = begin_attachment(&root, "Rec.webm".into(), "Note.md".into()).unwrap();
        append_attachment(&root, temp2.clone(), "dHdv".into()).unwrap(); // "two"
        let second = finish_attachment(&root, temp2, "Rec.webm".into(), "Note.md".into()).unwrap();
        assert_eq!(second.rel, "Assets/Rec 1.webm");
        assert_eq!(fs::read(root.join("Assets/Rec.webm")).unwrap(), b"hello world");
        assert_eq!(fs::read(root.join("Assets/Rec 1.webm")).unwrap(), b"two");

        // Abort removes temp; security rejects traversal and non-temp paths.
        let temp3 = begin_attachment(&root, "Rec.webm".into(), "Note.md".into()).unwrap();
        abort_attachment(&root, temp3.clone()).unwrap();
        assert!(!root.join(&temp3).exists());
        assert!(append_attachment(&root, "../.linnet-tmp-1-0.tmp".into(), "YQ==".into()).is_err());
        assert!(append_attachment(&root, "Assets/Rec.webm".into(), "YQ==".into()).is_err());
        assert!(abort_attachment(&root, ".obsidian/.linnet-tmp-1-0.tmp".into()).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = root.parent().unwrap().join("outside-att.txt");
            fs::write(&outside, "x").unwrap();
            let link = root.join("Assets/.linnet-tmp-999-0.tmp");
            symlink(&outside, &link).unwrap();
            assert!(append_attachment(&root, "Assets/.linnet-tmp-999-0.tmp".into(), "YQ==".into()).is_err());
            let _ = fs::remove_file(&outside);
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn list_non_md_files_includes_data_files_and_skips_md_dotfiles_and_symlinks() {
        let root = scratch_vault("non-md");
        fs::create_dir_all(root.join("Attachments")).unwrap();
        fs::create_dir_all(root.join(".obsidian")).unwrap();
        fs::write(root.join("Note.md"), "x").unwrap();
        fs::write(root.join("Attachments/d.csv"), "a,b").unwrap();
        fs::write(root.join("Attachments/a.zip"), "zip").unwrap();
        fs::write(root.join("Attachments/t.txt"), "txt").unwrap();
        fs::write(root.join("Attachments/pic.png"), "png").unwrap();
        fs::write(root.join("Attachments/.DS_Store"), "ds").unwrap();
        fs::write(root.join("Attachments/.secret"), "sec").unwrap();
        fs::write(root.join(".obsidian/app.json"), "{}").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(root.join("Note.md"), root.join("Attachments/sym.csv")).unwrap();
        }

        let att_rels: Vec<String> = list_attachments(&root).into_iter().map(|a| a.rel).collect();
        assert_eq!(att_rels, vec!["Attachments/pic.png".to_string()]);

        let all_rels: Vec<String> = list_non_md_files(&root).into_iter().map(|a| a.rel).collect();
        assert_eq!(
            all_rels,
            vec![
                "Attachments/a.zip".to_string(),
                "Attachments/d.csv".to_string(),
                "Attachments/pic.png".to_string(),
                "Attachments/t.txt".to_string(),
            ]
        );
        fs::remove_dir_all(&root).unwrap();
    }

    /// Set LINNET_TEST_VAULT (or legacy BASALT_TEST_VAULT) to a real vault path
    /// to exercise these on a cloud-synced filesystem (they skip when unset).
    fn test_vault() -> Option<PathBuf> {
        std::env::var("LINNET_TEST_VAULT")
            .ok()
            .or_else(|| std::env::var("BASALT_TEST_VAULT").ok())
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
    }

    #[test]
    fn atomic_write_on_real_vault() {
        let Some(vault) = test_vault() else { return };
        let root = fs::canonicalize(&vault).expect("canonicalize vault");
        let test = root.join(".linnet-write-test.md");
        let resolved = ensure_in_vault(&root, &test.to_string_lossy()).expect("ensure_in_vault failed");
        atomic_write(&resolved, b"test").expect("atomic_write on icloud failed");
        assert_eq!(fs::read_to_string(&resolved).unwrap(), "test");
        fs::remove_file(&resolved).unwrap();
    }

    #[test]
    fn ensure_in_vault_existing_note_real_vault() {
        let Some(vault) = test_vault() else { return };
        let root = fs::canonicalize(&vault).unwrap();
        // find any real .md note and validate it the way write_note would
        let mut notes = Vec::new();
        collect_vault(&root, &root, &mut notes);
        if let Some(n) = notes.first() {
            ensure_in_vault(&root, &n.path).expect("existing note failed containment");
        }
    }

    #[test]
    fn wrap_plugin_module_wraps_cjs_and_trailing_comment() {
        let wrapped = wrap_plugin_module("my-plugin", "module.exports = { ok: true }; // comment");
        assert!(wrapped.starts_with(
            "const module = { exports: {} };\n\
             const exports = module.exports;\n\
             const require = (n) => globalThis.__linnetRequire(\"my-plugin\", n);\n"
        ));
        assert!(wrapped.contains("module.exports = { ok: true }; // comment\nexport default module.exports;\n"));
    }

    #[test]
    fn parse_plugin_path_validates_segments_and_hash() {
        let hash = sha256_hex(b"hello");
        let valid = format!("/demo/{hash}.js");
        assert_eq!(parse_plugin_path(&valid), Some(("demo", hash.as_str())));

        assert_eq!(parse_plugin_path(&format!("demo/{hash}.js")), None);
        assert_eq!(parse_plugin_path(&format!("/../{hash}.js")), None);
        assert_eq!(parse_plugin_path(&format!("/%2e%2e/{hash}.js")), None);
        assert_eq!(parse_plugin_path(&format!("/.hidden/{hash}.js")), None);
        assert_eq!(parse_plugin_path(&format!("/demo/sub/{hash}.js")), None);
        assert_eq!(parse_plugin_path(&format!("/demo/{hash}.mjs")), None);
        assert_eq!(parse_plugin_path(&format!("/demo/{}", hash.to_uppercase() + ".js")), None);
        assert_eq!(parse_plugin_path("/demo/abcd.js"), None);
    }

    #[test]
    fn serve_plugin_module_checks_approval_hash_traversal_and_symlinks() {
        let root = scratch_vault("serve-plugin");
        let pdir = root.join(".linnet/plugins/demo");
        fs::create_dir_all(&pdir).unwrap();
        let code = "const { Plugin } = require(\"linnet\");\nmodule.exports = class extends Plugin {};";
        fs::write(pdir.join("manifest.json"), r#"{"name":"Demo"}"#).unwrap();
        fs::write(pdir.join("main.js"), code).unwrap();
        let hash = sha256_hex(code.as_bytes());
        let wrong_hash = sha256_hex(b"different");

        // Legacy .basalt/plugins also loads, and .linnet wins on id collisions.
        let legacy_only = root.join(".basalt/plugins/legacy");
        let shadowed = root.join(".basalt/plugins/demo");
        fs::create_dir_all(&legacy_only).unwrap();
        fs::create_dir_all(&shadowed).unwrap();
        let legacy_code = "const { Plugin } = require(\"basalt\");\nmodule.exports = class extends Plugin {};";
        fs::write(legacy_only.join("manifest.json"), r#"{"name":"Legacy"}"#).unwrap();
        fs::write(legacy_only.join("main.js"), legacy_code).unwrap();
        fs::write(shadowed.join("manifest.json"), r#"{"name":"Demo Shadowed"}"#).unwrap();
        fs::write(shadowed.join("main.js"), "module.exports = { shadowed: true };").unwrap();
        let legacy_hash = sha256_hex(legacy_code.as_bytes());

        let listed_names: Vec<(String, String)> = list_plugins(&root)
            .unwrap()
            .into_iter()
            .map(|p| (p.id, p.name))
            .collect();
        assert_eq!(
            listed_names,
            vec![
                ("demo".to_string(), "Demo".to_string()),
                ("legacy".to_string(), "Legacy".to_string()),
            ]
        );

        let mut approved = ApprovedPlugins::default();
        // Disabled/unapproved plugin fails.
        assert!(serve_plugin_module(&root, &approved, "demo", &hash).is_err());

        approved.approve("demo".into(), hash.clone()).unwrap();
        approved.approve("legacy".into(), legacy_hash.clone()).unwrap();
        let served = serve_plugin_module(&root, &approved, "demo", &hash).unwrap();
        assert_eq!(served, wrap_plugin_module("demo", code));
        let served_legacy = serve_plugin_module(&root, &approved, "legacy", &legacy_hash).unwrap();
        assert_eq!(served_legacy, wrap_plugin_module("legacy", legacy_code));

        // write_plugin_data persists to whichever config dir owns the plugin.
        write_plugin_data(&root, "demo".into(), "{\"k\":1}".into()).unwrap();
        assert_eq!(fs::read_to_string(pdir.join("data.json")).unwrap(), "{\"k\":1}");
        assert!(!shadowed.join("data.json").exists());
        write_plugin_data(&root, "legacy".into(), "{\"old\":true}".into()).unwrap();
        assert_eq!(fs::read_to_string(legacy_only.join("data.json")).unwrap(), "{\"old\":true}");

        // Wrong hash fails.
        assert!(serve_plugin_module(&root, &approved, "demo", &wrong_hash).is_err());
        // Traversal id fails.
        assert!(serve_plugin_module(&root, &approved, "../demo", &hash).is_err());

        // On-disk modification after approval fails even though hash was approved earlier.
        fs::write(pdir.join("main.js"), "module.exports = { tampered: true };").unwrap();
        assert!(serve_plugin_module(&root, &approved, "demo", &hash).is_err());
        fs::write(pdir.join("main.js"), code).unwrap();

        // Revoking disables serving.
        approved.revoke("demo");
        assert!(serve_plugin_module(&root, &approved, "demo", &hash).is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = root.parent().unwrap().join(format!("outside-plugin-{}.js", std::process::id()));
            fs::write(&outside, code).unwrap();

            // Symlinked main.js is rejected by both serve_plugin_module and list_plugins.
            let sym_dir = root.join(".linnet/plugins/symfile");
            fs::create_dir_all(&sym_dir).unwrap();
            fs::write(sym_dir.join("manifest.json"), r#"{"name":"SymFile"}"#).unwrap();
            symlink(&outside, sym_dir.join("main.js")).unwrap();
            let mut sym_approved = ApprovedPlugins::default();
            sym_approved.approve("symfile".into(), hash.clone()).unwrap();
            assert!(serve_plugin_module(&root, &sym_approved, "symfile", &hash).is_err());
            let listed_ids: Vec<String> = list_plugins(&root).unwrap().into_iter().map(|p| p.id).collect();
            assert_eq!(listed_ids, vec!["demo".to_string(), "legacy".to_string()]);

            // Symlinked plugin directory in .linnet fails closed even if .basalt also has it.
            let outside_dir = root.parent().unwrap().join(format!("outside-pdir-{}", std::process::id()));
            fs::create_dir_all(&outside_dir).unwrap();
            fs::write(outside_dir.join("main.js"), code).unwrap();
            symlink(&outside_dir, root.join(".linnet/plugins/symdir")).unwrap();
            sym_approved.approve("symdir".into(), hash.clone()).unwrap();
            assert!(serve_plugin_module(&root, &sym_approved, "symdir", &hash).is_err());

            // Symlinked .linnet/plugins directory fails closed without falling back to .basalt.
            let real_plugins = root.join(".linnet/plugins");
            let moved_plugins = root.join(".linnet/plugins-real");
            fs::rename(&real_plugins, &moved_plugins).unwrap();
            symlink(&moved_plugins, &real_plugins).unwrap();
            sym_approved.approve("demo".into(), hash.clone()).unwrap();
            sym_approved.approve("legacy".into(), legacy_hash.clone()).unwrap();
            assert!(serve_plugin_module(&root, &sym_approved, "demo", &hash).is_err());
            assert!(serve_plugin_module(&root, &sym_approved, "legacy", &legacy_hash).is_err());

            let _ = fs::remove_file(&outside);
            let _ = fs::remove_dir_all(&outside_dir);
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn sweep_temps_cleans_both_linnet_and_legacy_basalt_temps() {
        let root = scratch_vault("sweep-temps");
        fs::create_dir_all(root.join("sub")).unwrap();
        let linnet_tmp = root.join(".linnet-tmp-1-0.tmp");
        let basalt_tmp = root.join("sub/.basalt-tmp-2-0.tmp");
        let keep = root.join("Note.md");
        fs::write(&linnet_tmp, "x").unwrap();
        fs::write(&basalt_tmp, "y").unwrap();
        fs::write(&keep, "keep").unwrap();
        sweep_temps(&root, 0);
        assert!(!linnet_tmp.exists());
        assert!(!basalt_tmp.exists());
        assert!(keep.is_file());
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn create_and_move_never_mkdir_or_write_through_symlink() {
        use std::os::unix::fs::symlink;
        let root = scratch_vault("sym-ancestors");
        let outside = scratch_vault("sym-ancestors-outside");
        symlink(&outside, root.join("sym")).unwrap();
        fs::create_dir_all(root.join(".obsidian")).unwrap();
        symlink(root.join(".obsidian"), root.join("obs")).unwrap();
        let existing_note = root.join("Exist.md");
        fs::write(&existing_note, "hi\n").unwrap();
        let existing_att = root.join("Pic.png");
        fs::write(&existing_att, b"\x89PNG").unwrap();

        assert!(create_note(&root, "sym/sub/Note".into(), "secret").is_err());
        assert!(create_folder(&root, "sym/sub/dir".into()).is_err());
        assert!(rename_note(&root, existing_note.to_string_lossy().into(), "sym/sub/Moved".into()).is_err());
        assert!(rename_attachment(&root, existing_att.to_string_lossy().into(), "sym/sub/MovedImg".into()).is_err());
        fs::write(root.join(".obsidian/app.json"), r#"{"attachmentFolderPath":"sym/sub"}"#).unwrap();
        assert!(write_attachment(&root, "Att.png".into(), "aGk=".into(), "Exist.md".into()).is_err());
        assert!(!outside.join("sub").exists());

        assert!(create_note(&root, "obs/sub/Note".into(), "secret").is_err());
        assert!(!root.join(".obsidian/sub").exists());

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }
}
