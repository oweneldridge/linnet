// Linnet — local-first Markdown knowledge base.
// Copyright (C) 2026 Owen Eldridge
// Licensed under AGPL-3.0-or-later. See LICENSE.
//
// The desktop shell. All the vault file IO + hardened invariants live in the
// `linnet-core` crate; this file is the thin `#[tauri::command]` adapter layer
// plus the Tauri glue (per-window state, the filesystem watcher, deep links,
// and window lifecycle). Every command resolves the calling window's vault root
// from managed state (`current_root`) and delegates the actual work to
// `linnet_core`, so the webview can never name a location outside its own vault.
//
// Paths are matched between read_vault and the filesystem watcher by VAULT-
// RELATIVE path (not absolute), because macOS FSEvents reports firmlink/symlink-
// resolved absolute paths that won't string-match the dialog-derived path.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

use notify::{RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

/// The canonical vault root PER WINDOW (keyed by window label), set by
/// `open_vault`. Each window is an independent vault + workspace, so a command
/// validates its paths against the calling WINDOW's root — one window can never
/// name a location outside its own open vault, and never reach into another
/// window's vault.
struct VaultState(Mutex<HashMap<String, PathBuf>>);
/// The live vault watcher per window (kept alive so it isn't dropped, which
/// would stop watching).
struct WatcherState(Mutex<HashMap<String, notify::RecommendedWatcher>>);
/// Approved `(id, sha256)` plugins per window, cleared when switching vaults or
/// closing the window.
struct ApprovedPluginsState(Mutex<HashMap<String, linnet_core::ApprovedPlugins>>);
/// A `linnet://` (or legacy `basalt://`) URL the app was launched with, held until the frontend is
/// ready to consume it (via `take_pending_deep_link`). Deep links that arrive
/// while the app is already running are delivered by the `deep-link-open` event
/// instead.
struct PendingDeepLink(Mutex<Option<String>>);

/// Decision returned when requesting an application quit across guarded windows.
#[derive(Debug, PartialEq, Eq)]
enum ExitAction {
    Allow,
    AlreadyPending,
    Wait(u64, Vec<String>),
}

/// Coordinates graceful app quit across open Tauri windows so Cmd-Q flushes
/// pending saves and prompts on unsaved changes before exiting.
#[derive(Default)]
struct QuitCoordinator {
    guarded: HashSet<String>,
    seq: u64,
    pending: Option<(u64, HashSet<String>)>,
    allow_exit: bool,
}

impl QuitCoordinator {
    fn register(&mut self, label: String) {
        self.guarded.insert(label);
    }

    fn request_exit(&mut self, open_windows: &[String]) -> ExitAction {
        if self.allow_exit {
            return ExitAction::Allow;
        }
        if self.pending.is_some() {
            return ExitAction::AlreadyPending;
        }
        let mut targets: Vec<String> = open_windows
            .iter()
            .filter(|label| self.guarded.contains(*label))
            .cloned()
            .collect();
        targets.sort();
        if targets.is_empty() {
            return ExitAction::Allow;
        }
        self.seq += 1;
        let seq = self.seq;
        self.pending = Some((seq, targets.iter().cloned().collect()));
        ExitAction::Wait(seq, targets)
    }

    fn respond(&mut self, label: &str, seq: u64, allow: bool) -> bool {
        let Some((pending_seq, ref mut set)) = self.pending else {
            return false;
        };
        if pending_seq != seq {
            return false;
        }
        if !allow {
            self.pending = None;
            self.allow_exit = false;
            return false;
        }
        set.remove(label);
        if set.is_empty() {
            self.pending = None;
            self.allow_exit = true;
            return true;
        }
        false
    }

    fn window_destroyed(&mut self, label: &str) -> bool {
        self.guarded.remove(label);
        if let Some((_, ref mut set)) = self.pending {
            set.remove(label);
            if set.is_empty() {
                self.pending = None;
                self.allow_exit = true;
                return true;
            }
        }
        false
    }
}

#[derive(Default)]
struct QuitState(Mutex<QuitCoordinator>);

#[cfg(desktop)]
const QUIT_MENU_ID: &str = "linnet-quit";

fn begin_exit_check(app: &AppHandle) -> ExitAction {
    let open: Vec<String> = app.webview_windows().into_keys().collect();
    let Some(state) = app.try_state::<QuitState>() else {
        return ExitAction::Allow;
    };
    let Ok(mut coord) = state.0.lock() else {
        return ExitAction::Allow;
    };
    coord.request_exit(&open)
}

fn emit_quit_requests(app: &AppHandle, seq: u64, targets: Vec<String>) {
    for label in targets {
        if app.emit_to(label.as_str(), "app-quit-requested", seq).is_err() {
            let should_exit = app
                .try_state::<QuitState>()
                .and_then(|s| s.0.lock().ok().map(|mut q| q.window_destroyed(&label)))
                .unwrap_or(false);
            if should_exit {
                app.exit(0);
                return;
            }
        }
    }
}

#[cfg(desktop)]
fn request_app_quit(app: &AppHandle) {
    match begin_exit_check(app) {
        ExitAction::Allow => app.exit(0),
        ExitAction::AlreadyPending => {}
        ExitAction::Wait(seq, targets) => emit_quit_requests(app, seq, targets),
    }
}

#[cfg(desktop)]
fn build_app_menu(app_handle: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{
        AboutMetadata, Menu, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
    };
    #[cfg(not(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    )))]
    use tauri::menu::MenuItem;

    let pkg_info = app_handle.package_info();
    let config = app_handle.config();
    #[cfg(target_os = "macos")]
    let app_name = config.product_name.clone().unwrap_or_else(|| pkg_info.name.clone());
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    let window_menu = Submenu::with_id_and_items(
        app_handle,
        WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app_handle, None)?,
            &PredefinedMenuItem::maximize(app_handle, None)?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::close_window(app_handle, None)?,
        ],
    )?;

    let help_menu = Submenu::with_id_and_items(
        app_handle,
        HELP_SUBMENU_ID,
        "Help",
        true,
        &[
            #[cfg(not(target_os = "macos"))]
            &PredefinedMenuItem::about(app_handle, None, Some(about_metadata))?,
        ],
    )?;

    Menu::with_items(
        app_handle,
        &[
            #[cfg(target_os = "macos")]
            &Submenu::with_items(
                app_handle,
                app_name.clone(),
                true,
                &[
                    &PredefinedMenuItem::about(app_handle, None, Some(about_metadata))?,
                    &PredefinedMenuItem::separator(app_handle)?,
                    &PredefinedMenuItem::services(app_handle, None)?,
                    &PredefinedMenuItem::separator(app_handle)?,
                    &PredefinedMenuItem::hide(app_handle, None)?,
                    &PredefinedMenuItem::hide_others(app_handle, None)?,
                    &PredefinedMenuItem::separator(app_handle)?,
                    // Route Cmd-Q / Quit through a custom MenuItem so on_menu_event can
                    // flush saves before exiting (PredefinedMenuItem::quit invokes
                    // macOS NSApp.terminate:, bypassing CloseRequested and ExitRequested).
                    &MenuItem::with_id(
                        app_handle,
                        QUIT_MENU_ID,
                        format!("Quit {app_name}"),
                        true,
                        Some("CmdOrCtrl+Q"),
                    )?,
                ],
            )?,
            #[cfg(not(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "netbsd",
                target_os = "openbsd"
            )))]
            &Submenu::with_items(
                app_handle,
                "File",
                true,
                &[
                    &PredefinedMenuItem::close_window(app_handle, None)?,
                    #[cfg(not(target_os = "macos"))]
                    &MenuItem::with_id(app_handle, QUIT_MENU_ID, "Quit", true, Some("CmdOrCtrl+Q"))?,
                ],
            )?,
            &Submenu::with_items(
                app_handle,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app_handle, None)?,
                    &PredefinedMenuItem::redo(app_handle, None)?,
                    &PredefinedMenuItem::separator(app_handle)?,
                    &PredefinedMenuItem::cut(app_handle, None)?,
                    &PredefinedMenuItem::copy(app_handle, None)?,
                    &PredefinedMenuItem::paste(app_handle, None)?,
                    &PredefinedMenuItem::select_all(app_handle, None)?,
                ],
            )?,
            #[cfg(target_os = "macos")]
            &Submenu::with_items(
                app_handle,
                "View",
                true,
                &[&PredefinedMenuItem::fullscreen(app_handle, None)?],
            )?,
            &window_menu,
            &help_menu,
        ],
    )
}

/// The canonical root of the vault open in `label`'s window.
fn current_root(state: &State<VaultState>, label: &str) -> Result<PathBuf, String> {
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .get(label)
        .cloned()
        .ok_or_else(|| "no vault open".into())
}

/// Open a vault: canonicalize the root, store it in managed state, sweep stale
/// write temps, and return the canonical root (the path form every subsequent
/// command and event will use).
#[tauri::command]
fn open_vault(
    path: String,
    window: tauri::Window,
    state: State<VaultState>,
    watcher_state: State<WatcherState>,
    approved_state: State<ApprovedPluginsState>,
) -> Result<String, String> {
    let root = linnet_core::open_vault(&path)?;
    let label = window.label().to_string();
    // Switching vaults: stop watching the OLD root now so its watcher can't emit
    // stale events to this window against the new vault (start_watching installs
    // a fresh one). Drop the old watcher outside the lock.
    let old = watcher_state.0.lock().map_err(|e| e.to_string())?.remove(&label);
    drop(old);
    approved_state.0.lock().map_err(|e| e.to_string())?.remove(&label);
    state.0.lock().map_err(|e| e.to_string())?.insert(label, root.clone());
    Ok(root.to_string_lossy().to_string())
}

/// Open a NEW app window. If `vault` is given, that window's frontend opens it
/// (via a `?vault=` URL param); otherwise the new window shows the vault picker.
/// Each window gets a unique label and its own independent VaultState entry.
#[tauri::command]
fn open_new_window(app: AppHandle, vault: Option<String>, note: Option<String>) -> Result<String, String> {
    // Lowest free `w<n>` label. Reusing labels keeps per-window localStorage keys
    // (workspace layouts) bounded by the max concurrent window count instead of
    // growing forever, and the capability glob `w*` (capabilities/default.json)
    // covers all of them so their event/dialog/opener permissions are granted.
    let existing: std::collections::HashSet<String> = app.webview_windows().into_keys().collect();
    let mut n = 1u32;
    while existing.contains(&format!("w{n}")) {
        n += 1;
    }
    let label = format!("w{n}");
    let mut url = "index.html".to_string();
    if let Some(v) = vault {
        // percent-encode the path into the query so the frontend can read it.
        url = format!("index.html?vault={}", linnet_core::percent_encode(&v));
        // Optionally tell the new window which note (vault-relative path) to open.
        if let Some(n) = note {
            url = format!("{url}&note={}", linnet_core::percent_encode(&n));
        }
    }
    WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title("Linnet")
        .inner_size(1100.0, 760.0)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(label)
}

/// Return (and clear) the `linnet://` (or legacy `basalt://`) URL the app was launched with, if any.
/// The frontend calls this once on mount; live deep links use the event.
#[tauri::command]
fn take_pending_deep_link(state: State<PendingDeepLink>) -> Option<String> {
    state.0.lock().ok().and_then(|mut g| g.take())
}

/// Read every note in the open vault *with its content*, in one call. Powers
/// the frontend link/metadata index. Async so the walk stays off the main thread.
#[tauri::command]
async fn read_vault(window: tauri::Window, state: State<'_, VaultState>) -> Result<Vec<linnet_core::VaultNote>, String> {
    let root = current_root(&state, window.label())?;
    Ok(linnet_core::read_vault(&root))
}

/// Log a frontend diagnostic message to the dev terminal.
#[tauri::command]
fn debug_log(msg: String) {
    #[cfg(debug_assertions)]
    eprintln!("[linnet-js] {msg}");
    #[cfg(not(debug_assertions))]
    let _ = msg;
}

/// Read a note's contents as UTF-8. Errors on non-UTF8 rather than lossily
/// decoding, so that a later save can't silently re-encode and corrupt the file
/// — a deliberate data-safety stance (Obsidian vaults are UTF-8). Surfaces a
/// clear, actionable message for that case instead of a raw IO error.
#[tauri::command]
fn read_note(path: String, window: tauri::Window, state: State<VaultState>) -> Result<String, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::read_note(&root, path)
}

/// Atomically write a note's contents, only within the vault.
#[tauri::command]
fn write_note(
    path: String,
    content: String,
    expected: Option<String>,
    window: tauri::Window,
    state: State<VaultState>,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::write_note(&root, path, content, expected)
}

/// Atomically write a `.canvas` file (the editable JSON Canvas), only within the
/// vault. Extension-gated like write_note so this pipeline can only ever touch a
/// `.canvas` — never a note or another attachment.
#[tauri::command]
fn write_canvas(
    path: String,
    content: String,
    expected: Option<String>,
    window: tauri::Window,
    state: State<VaultState>,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::write_canvas(&root, path, content, expected)
}

/// Atomically write a `.base` file (the editable Bases definition YAML), only
/// within the vault. Extension-gated like write_canvas so this pipeline can only
/// ever touch a `.base`.
#[tauri::command]
fn write_base(
    path: String,
    content: String,
    expected: Option<String>,
    window: tauri::Window,
    state: State<VaultState>,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::write_base(&root, path, content, expected)
}

/// Create a new note holding `content` (empty if none), returning its
/// canonical path. `name` may be folder-qualified (`sub/New`); parent folders
/// are created.
#[tauri::command]
fn create_note(name: String, content: Option<String>, window: tauri::Window, state: State<VaultState>) -> Result<String, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::create_note(&root, name, content.as_deref().unwrap_or(""))
}

/// Move a note to `<vault>/.trash/` (Obsidian-compatible, recoverable). A name
/// collision in the trash gets a timestamp suffix.
#[tauri::command]
fn delete_note(path: String, window: tauri::Window, state: State<VaultState>) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::delete_note(&root, path)
}

/// Move a whole FOLDER (by vault-relative path) to the vault trash —
/// recoverable, like note deletion. Refuses the root and dot-folders
/// (.obsidian/.linnet/.basalt/.trash live outside the note tree).
#[tauri::command]
fn delete_folder(rel: String, window: tauri::Window, state: State<VaultState>) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::delete_folder(&root, rel)
}

/// Remove a folder ONLY if it is empty (recursively: empty subfolders count as
/// empty). Used to clean up after a folder rename moved every note out.
#[tauri::command]
fn remove_empty_folder(rel: String, window: tauri::Window, state: State<VaultState>) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::remove_empty_folder(&root, rel)
}

/// Every file under `rel` that is NOT a Markdown note (any extension, dotfiles
/// included; .DS_Store ignored) — a folder rename must refuse when these exist,
/// or the rename would silently split the folder. Capped at 20 entries.
#[tauri::command]
fn list_foreign_files(rel: String, window: tauri::Window, state: State<VaultState>) -> Result<Vec<String>, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::list_foreign_files(&root, rel)
}

/// Empty-inclusive list of every subfolder under `rel` (vault-relative paths),
/// so a folder rename can recreate structure the note moves alone wouldn't.
#[tauri::command]
fn list_subfolders(rel: String, window: tauri::Window, state: State<VaultState>) -> Result<Vec<String>, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::list_subfolders(&root, rel)
}

/// Create a folder (validated, vault-contained). Used to preserve empty
/// subfolder structure across a folder rename.
#[tauri::command]
fn create_folder(rel: String, window: tauri::Window, state: State<VaultState>) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::create_folder(&root, rel)
}

/// Move a whole FOLDER to a new vault-relative path in ONE `fs::rename` — every
/// note, attachment, and (empty or not) subfolder moves together with its
/// basename preserved verbatim, so a single link-rewrite pass on the frontend
/// fixes cross-folder links. Refuses the root, dot-folders, moving into itself,
/// and overwriting an existing target. Returns the canonical new absolute path.
#[tauri::command]
fn rename_folder(from_rel: String, to_rel: String, window: tauri::Window, state: State<VaultState>) -> Result<String, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::rename_folder(&root, from_rel, to_rel)
}

/// Rename/move a note to a new folder-qualified name (no `.md`), creating
/// parent folders. Refuses to overwrite. Returns the canonical new path.
#[tauri::command]
fn rename_note(path: String, new_name: String, window: tauri::Window, state: State<VaultState>) -> Result<String, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::rename_note(&root, path, new_name)
}

/// Rename/move an attachment, canvas or base to a new folder-qualified name
/// without its extension, which it keeps. Returns the canonical new path.
#[tauri::command]
fn rename_attachment(path: String, new_name: String, window: tauri::Window, state: State<VaultState>) -> Result<String, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::rename_attachment(&root, path, new_name)
}

/// Every folder in the open vault, empty ones included.
#[tauri::command]
async fn list_folders(window: tauri::Window, state: State<'_, VaultState>) -> Result<Vec<String>, String> {
    let root = current_root(&state, window.label())?;
    Ok(linnet_core::list_folders(&root))
}

/// List every attachment (non-md supported file) in the open vault.
#[tauri::command]
async fn list_attachments(window: tauri::Window, state: State<'_, VaultState>) -> Result<Vec<linnet_core::AttachmentEntry>, String> {
    let root = current_root(&state, window.label())?;
    Ok(linnet_core::list_attachments(&root))
}

/// List every visible non-Markdown regular file in the open vault.
#[tauri::command]
async fn list_non_md_files(window: tauri::Window, state: State<'_, VaultState>) -> Result<Vec<linnet_core::AttachmentEntry>, String> {
    let root = current_root(&state, window.label())?;
    Ok(linnet_core::list_non_md_files(&root))
}

/// Save a pasted/dropped attachment (base64 payload) into the configured
/// attachment folder, uniquifying the name. Returns the new entry.
#[tauri::command]
async fn write_attachment(
    name: String,
    data_b64: String,
    source_rel: String,
    window: tauri::Window, state: State<'_, VaultState>,
) -> Result<linnet_core::AttachmentEntry, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::write_attachment(&root, name, data_b64, source_rel)
}

#[tauri::command]
async fn begin_attachment(
    name: String,
    source_rel: String,
    window: tauri::Window, state: State<'_, VaultState>,
) -> Result<String, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::begin_attachment(&root, name, source_rel)
}

#[tauri::command]
async fn append_attachment(
    temp_rel: String,
    data_b64: String,
    window: tauri::Window, state: State<'_, VaultState>,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::append_attachment(&root, temp_rel, data_b64)
}

#[tauri::command]
async fn finish_attachment(
    temp_rel: String,
    name: String,
    source_rel: String,
    window: tauri::Window, state: State<'_, VaultState>,
) -> Result<linnet_core::AttachmentEntry, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::finish_attachment(&root, temp_rel, name, source_rel)
}

#[tauri::command]
async fn abort_attachment(
    temp_rel: String,
    window: tauri::Window, state: State<'_, VaultState>,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::abort_attachment(&root, temp_rel)
}

/// Ask where to save an export, then write it there. The path comes from the
/// native save dialog shown here, never from the webview, so page script can't
/// use this to write arbitrary files. Returns the chosen path, or None if the
/// user cancelled. Async so the blocking dialog runs off the main thread.
#[tauri::command]
async fn export_file(app: tauri::AppHandle, default_name: String, content: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_file_name(default_name)
        .add_filter("HTML", &["html"])
        .blocking_save_file();
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|e| e.to_string())?.to_string_lossy().to_string();
    linnet_core::export_file(path.clone(), content)?;
    Ok(Some(path))
}

/// Open a vault attachment (PDF, image, media) in the system's default app.
/// The opener runs from Rust after the core checks the path, instead of giving
/// the webview an unscoped open-path permission.
#[tauri::command]
fn open_attachment(path: String, app: tauri::AppHandle, window: tauri::Window, state: State<VaultState>) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let root = current_root(&state, window.label())?;
    let file = linnet_core::attachment_to_open(&root, &path)?;
    app.opener().open_path(file.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_obsidian_config(window: tauri::Window, state: State<VaultState>) -> Result<linnet_core::ObsidianConfig, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::read_obsidian_config(&root)
}

#[tauri::command]
fn read_obsidian_import(
    window: tauri::Window,
    state: State<VaultState>,
) -> Result<linnet_core::ObsidianImport, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::read_obsidian_import(&root)
}

/// Read `.obsidian/bookmarks.json` (Obsidian's Bookmarks core plugin),
/// flattened. Missing/unparseable file = no bookmarks (never an error).
#[tauri::command]
fn read_obsidian_bookmarks(window: tauri::Window, state: State<VaultState>) -> Result<Vec<linnet_core::Bookmark>, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::read_obsidian_bookmarks(&root)
}

/// Toggle a FILE bookmark for `path` in `.obsidian/bookmarks.json`, returning
/// the new state (true = now bookmarked). This is the ONE place Linnet writes
/// into `.obsidian/` — done data-safely: the file is parsed as an opaque
/// serde_json::Value so every group, nested item, and unknown field is
/// preserved; only a top-level `{type:"file", path}` entry is added or removed,
/// and the write is atomic (temp + fsync + rename) so a torn write can't corrupt
/// the bookmarks Obsidian shares.
#[tauri::command]
fn toggle_file_bookmark(
    path: String,
    window: tauri::Window,
    state: State<VaultState>,
) -> Result<bool, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::toggle_file_bookmark(&root, path)
}

/// Watch the open vault recursively. Markdown file changes emit `vault-changed`
/// with `{path, rel}` per note; directory-level changes (folder rename/delete,
/// which FSEvents reports only for the folder path) emit a payload-less
/// `vault-rescan` so the frontend reloads the whole index.
#[tauri::command]
fn start_watching(
    app: AppHandle,
    window: tauri::Window,
    state: State<VaultState>,
    watcher_state: State<WatcherState>,
) -> Result<(), String> {
    let label = window.label().to_string();
    let root = current_root(&state, &label)?;
    let handle = app.clone();
    let emit_label = label.clone();
    let root_for_closure = root.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else {
            return;
        };
        // Pure metadata events (times, xattrs, ownership; iCloud sends them
        // constantly) can't change text: classify_change reports a note's as
        // stats only, with no read and no rescan.
        let metadata_only = matches!(
            event.kind,
            notify::EventKind::Modify(notify::event::ModifyKind::Metadata(_))
        );
        let (changed, classified_rescan) = linnet_core::classify_change(&root_for_closure, metadata_only, &event.paths);
        // The OS queue overflowed (inotify): events were lost, so resync fully.
        let rescan = classified_rescan || event.need_rescan();
        // Target ONLY the owning window — a change in one window's vault must
        // not reach another window watching a different vault.
        if !changed.is_empty() {
            let _ = handle.emit_to(emit_label.as_str(), "vault-changed", changed);
        }
        if rescan {
            let _ = handle.emit_to(emit_label.as_str(), "vault-rescan", ());
        }
    })
    .map_err(|e| e.to_string())?;
    // Build-then-swap: fully construct AND .watch() the new watcher BEFORE
    // touching the map, so a build/watch failure (e.g. transient EMFILE) leaves
    // this window's existing watcher — and its conflict-detection safety net —
    // intact instead of leaving the window silently unwatched.
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    // Swap under the lock but drop the OLD watcher AFTER releasing it — a
    // watcher's Drop can block, and it must not stall other windows' commands.
    let old = watcher_state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .insert(label.clone(), watcher);
    drop(old);
    #[cfg(debug_assertions)]
    eprintln!("[linnet] window {label} watching {}", root.display());
    Ok(())
}

/// Resolve an image reference (relative to the note's folder, then the vault
/// root, then a bare-name search) and return it as a base64 `data:` URL.
#[tauri::command]
async fn read_image(
    target: String,
    source_rel: String,
    window: tauri::Window, state: State<'_, VaultState>,
) -> Result<String, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::read_image(&root, target, source_rel)
}

/// List the vault's CSS snippets (each capped at 1MB; non-.css files skipped).
#[tauri::command]
fn list_css_snippets(window: tauri::Window, state: State<VaultState>) -> Result<Vec<linnet_core::CssSnippet>, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::list_css_snippets(&root)
}

/// List installed Linnet plugins (each folder under `.linnet/plugins/` or
/// legacy `.basalt/plugins/` with a manifest.json + main.js). Missing/malformed
/// plugins are skipped, not fatal.
#[tauri::command]
fn list_plugins(window: tauri::Window, state: State<VaultState>) -> Result<Vec<linnet_core::PluginInfo>, String> {
    let root = current_root(&state, window.label())?;
    linnet_core::list_plugins(&root)
}

/// Persist a plugin's settings JSON to `.linnet/plugins/<id>/data.json`
/// (or legacy `.basalt/plugins/<id>/data.json`).
#[tauri::command]
fn write_plugin_data(
    id: String,
    data: String,
    window: tauri::Window,
    state: State<VaultState>,
) -> Result<(), String> {
    let root = current_root(&state, window.label())?;
    linnet_core::write_plugin_data(&root, id, data)
}

fn plugin_module_url(id: &str, hash: &str) -> String {
    if cfg!(any(windows, target_os = "android")) {
        format!("http://linnet-plugin.localhost/{id}/{hash}.js")
    } else {
        format!("linnet-plugin://localhost/{id}/{hash}.js")
    }
}

/// Approve `(id, hash)` for the calling window's current session and return the
/// scheme URL to load it from via dynamic `import()`.
#[tauri::command]
fn approve_plugin(
    id: String,
    hash: String,
    window: tauri::Window,
    state: State<VaultState>,
    approved: State<ApprovedPluginsState>,
) -> Result<String, String> {
    let label = window.label();
    let _root = current_root(&state, label)?;
    let mut map = approved.0.lock().map_err(|e| e.to_string())?;
    map.entry(label.to_string())
        .or_default()
        .approve(id.clone(), hash.clone())?;
    Ok(plugin_module_url(&id, &hash))
}

/// Revoke a plugin's module-serving approval for the calling window.
#[tauri::command]
fn revoke_plugin(
    id: String,
    window: tauri::Window,
    approved: State<ApprovedPluginsState>,
) -> Result<(), String> {
    let mut map = approved.0.lock().map_err(|e| e.to_string())?;
    if let Some(entry) = map.get_mut(window.label()) {
        entry.revoke(&id);
    }
    Ok(())
}

/// Replace the calling window's approved plugin set (called on vault open/refresh).
#[tauri::command]
fn set_approved_plugins(
    plugins: Vec<linnet_core::ApprovedPlugin>,
    window: tauri::Window,
    state: State<VaultState>,
    approved: State<ApprovedPluginsState>,
) -> Result<(), String> {
    let label = window.label();
    let _root = current_root(&state, label)?;
    let entries = plugins.into_iter().map(|p| (p.id, p.hash)).collect();
    let mut map = approved.0.lock().map_err(|e| e.to_string())?;
    map.entry(label.to_string()).or_default().replace(entries)
}

fn allowed_plugin_origin(origin: Option<&str>) -> Option<&'static str> {
    match origin {
        None => Some(if cfg!(any(windows, target_os = "android")) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        }),
        Some("tauri://localhost") => Some("tauri://localhost"),
        Some("http://tauri.localhost") => Some("http://tauri.localhost"),
        Some("https://tauri.localhost") => Some("https://tauri.localhost"),
        #[cfg(debug_assertions)]
        Some("http://localhost:1420") => Some("http://localhost:1420"),
        #[cfg(debug_assertions)]
        Some("http://127.0.0.1:1420") => Some("http://127.0.0.1:1420"),
        _ => None,
    }
}

fn plugin_not_found(origin: Option<&str>) -> tauri::http::Response<Vec<u8>> {
    let mut b = tauri::http::Response::builder()
        .status(tauri::http::StatusCode::NOT_FOUND)
        .header(tauri::http::header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(tauri::http::header::CACHE_CONTROL, "no-store")
        .header(tauri::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(tauri::http::header::VARY, "Origin");
    if let Some(o) = origin {
        b = b.header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, o);
    }
    b.body(Vec::new()).unwrap()
}

fn handle_plugin_scheme_request(
    root: Option<&std::path::Path>,
    approved: Option<&linnet_core::ApprovedPlugins>,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let origin = allowed_plugin_origin(
        request
            .headers()
            .get(tauri::http::header::ORIGIN)
            .and_then(|v| v.to_str().ok()),
    );
    let Some(origin_val) = origin else {
        return plugin_not_found(None);
    };
    if request.method() != tauri::http::Method::GET {
        return plugin_not_found(Some(origin_val));
    }
    let host_ok = request.uri().host().is_some_and(|h| {
        h.eq_ignore_ascii_case("localhost") || h.eq_ignore_ascii_case("linnet-plugin.localhost")
    });
    if !host_ok {
        return plugin_not_found(Some(origin_val));
    }
    let Some((id, hash)) = linnet_core::parse_plugin_path(request.uri().path()) else {
        return plugin_not_found(Some(origin_val));
    };
    let (Some(root), Some(approved)) = (root, approved) else {
        return plugin_not_found(Some(origin_val));
    };
    match linnet_core::serve_plugin_module(root, approved, id, hash) {
        Ok(js) => tauri::http::Response::builder()
            .status(tauri::http::StatusCode::OK)
            .header(tauri::http::header::CONTENT_TYPE, "text/javascript; charset=utf-8")
            .header(tauri::http::header::CACHE_CONTROL, "no-store")
            .header(tauri::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, origin_val)
            .header(tauri::http::header::VARY, "Origin")
            .body(js.into_bytes())
            .unwrap(),
        Err(_) => plugin_not_found(Some(origin_val)),
    }
}

/// Mark this window as protected by an active JS quit-guard listener.
#[tauri::command]
fn register_quit_guard(window: tauri::Window, state: State<QuitState>) -> Result<(), String> {
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .register(window.label().to_string());
    Ok(())
}

/// Reply from a window after flushing/confirming an `app-quit-requested` check.
#[tauri::command]
fn respond_quit(
    seq: u64,
    allow: bool,
    window: tauri::Window,
    app: AppHandle,
    state: State<QuitState>,
) -> Result<(), String> {
    let should_exit = {
        let mut coord = state.0.lock().map_err(|e| e.to_string())?;
        coord.respond(window.label(), seq, allow)
    };
    if should_exit {
        app.exit(0);
    }
    Ok(())
}

fn copy_dir_recursive(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    use std::fs;
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let target = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else if ft.is_file() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Copy `old` WebView storage to `new` once on first launch after renaming the
/// desktop identifier from `dev.basalt.desktop` to `md.linnet.app`, leaving `old`
/// intact and refusing to follow or overwrite symlinks.
fn migrate_dir_if_missing(old: &std::path::Path, new: &std::path::Path) -> std::io::Result<bool> {
    use std::fs;
    if fs::symlink_metadata(new).is_ok() {
        return Ok(false);
    }
    let Ok(meta) = fs::symlink_metadata(old) else {
        return Ok(false);
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Ok(false);
    }
    let parent = new
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing parent"))?;
    fs::create_dir_all(parent)?;
    let name = new
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing target name"))?;
    let staging = parent.join(format!(".{name}.migrating-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    if let Err(e) = copy_dir_recursive(old, &staging).and_then(|()| fs::rename(&staging, new)) {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }
    Ok(true)
}

#[cfg(target_os = "macos")]
fn legacy_webview_paths() -> Option<(PathBuf, PathBuf)> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let webkit = home.join("Library").join("WebKit");
    Some((
        webkit.join("dev.basalt.desktop").join("WebsiteData"),
        webkit.join("md.linnet.app").join("WebsiteData"),
    ))
}

#[cfg(target_os = "linux")]
fn legacy_webview_paths() -> Option<(PathBuf, PathBuf)> {
    let data = std::env::var_os("XDG_DATA_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".local/share")))?;
    Some((data.join("dev.basalt.desktop"), data.join("md.linnet.app")))
}

#[cfg(windows)]
fn legacy_webview_paths() -> Option<(PathBuf, PathBuf)> {
    let local = PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
    Some((
        local.join("dev.basalt.desktop").join("EBWebView"),
        local.join("md.linnet.app").join("EBWebView"),
    ))
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn legacy_webview_paths() -> Option<(PathBuf, PathBuf)> {
    None
}

fn migrate_legacy_webview_data() {
    if let Some((old, new)) = legacy_webview_paths() {
        let _ = migrate_dir_if_missing(&old, &new);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    migrate_legacy_webview_data();
    let mut builder = tauri::Builder::default();

    // Single-instance MUST be registered first: a second `linnet://…` (or legacy
    // `basalt://…`) launch routes into the running app (and, via the `deep-link`
    // feature, forwards the URL to on_open_url) instead of spawning a duplicate.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }));
        builder = builder
            .menu(build_app_menu)
            .on_menu_event(|app, event| {
                if event.id().as_ref() == QUIT_MENU_ID {
                    request_app_quit(app);
                }
            });
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .manage(VaultState(Mutex::new(HashMap::new())))
        .manage(WatcherState(Mutex::new(HashMap::new())))
        .manage(ApprovedPluginsState(Mutex::new(HashMap::new())))
        .manage(PendingDeepLink(Mutex::new(None)))
        .manage(QuitState::default())
        .register_asynchronous_uri_scheme_protocol("linnet-plugin", |ctx, request, responder| {
            let label = ctx.webview_label();
            let app = ctx.app_handle();
            let root = app
                .try_state::<VaultState>()
                .and_then(|s| s.0.lock().ok().and_then(|m| m.get(label).cloned()));
            let approved = app
                .try_state::<ApprovedPluginsState>()
                .and_then(|s| s.0.lock().ok().and_then(|m| m.get(label).cloned()));
            tauri::async_runtime::spawn_blocking(move || {
                let resp = handle_plugin_scheme_request(root.as_deref(), approved.as_ref(), &request);
                responder.respond(resp);
            });
        })
        .setup(|app| {
            use tauri_plugin_deep_link::DeepLinkExt;
            // A URL the app was launched with → stash for the frontend to take.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                if let Some(u) = urls.iter().find(|u| matches!(u.scheme(), "linnet" | "basalt")) {
                    if let Some(s) = app.try_state::<PendingDeepLink>() {
                        *s.0.lock().unwrap() = Some(u.as_str().to_string());
                    }
                }
            }
            // Links that arrive while running → focus main + emit to the frontend.
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    if !matches!(url.scheme(), "linnet" | "basalt") {
                        continue;
                    }
                    if let Some(w) = handle.get_webview_window("main") {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                    let _ = handle.emit("deep-link-open", url.as_str().to_string());
                }
            });
            // Custom schemes need runtime registration on Linux (and dev Windows).
            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                let _ = app.deep_link().register_all();
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // When a window closes, drop its vault + watcher entries so its state
            // can't be reused by a future window that happens to reuse the label.
            if let tauri::WindowEvent::Destroyed = event {
                let label = window.label().to_string();
                let app = window.app_handle();
                if let Some(s) = app.try_state::<VaultState>() {
                    if let Ok(mut m) = s.0.lock() {
                        m.remove(&label);
                    }
                }
                if let Some(s) = app.try_state::<WatcherState>() {
                    // Remove under the lock but drop the watcher (its Drop can
                    // block) only after releasing it, so a closing window can't
                    // stall another window's in-flight command.
                    let old = s.0.lock().ok().and_then(|mut m| m.remove(&label));
                    drop(old);
                }
                if let Some(s) = app.try_state::<ApprovedPluginsState>() {
                    if let Ok(mut m) = s.0.lock() {
                        m.remove(&label);
                    }
                }
                let should_exit = app
                    .try_state::<QuitState>()
                    .and_then(|s| s.0.lock().ok().map(|mut q| q.window_destroyed(&label)))
                    .unwrap_or(false);
                if should_exit {
                    app.exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            open_vault,
            open_new_window,
            take_pending_deep_link,
            read_vault,
            read_note,
            write_note,
            write_canvas,
            write_base,
            list_css_snippets,
            delete_folder,
            remove_empty_folder,
            list_foreign_files,
            list_subfolders,
            create_folder,
            rename_folder,
            create_note,
            delete_note,
            rename_note,
            rename_attachment,
            list_attachments,
            list_non_md_files,
            list_folders,
            write_attachment,
            begin_attachment,
            append_attachment,
            finish_attachment,
            abort_attachment,
            read_obsidian_config,
            read_obsidian_import,
            read_obsidian_bookmarks,
            toggle_file_bookmark,
            export_file,
            open_attachment,
            start_watching,
            read_image,
            list_plugins,
            write_plugin_data,
            approve_plugin,
            revoke_plugin,
            set_approved_plugins,
            register_quit_guard,
            respond_quit,
            debug_log
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    match begin_exit_check(app_handle) {
                        ExitAction::Allow => {}
                        ExitAction::AlreadyPending => api.prevent_exit(),
                        ExitAction::Wait(seq, targets) => {
                            api.prevent_exit();
                            emit_quit_requests(app_handle, seq, targets);
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{ExitAction, QuitCoordinator};

    #[test]
    fn exit_allowed_when_no_guarded_windows() {
        let mut q = QuitCoordinator::default();
        assert_eq!(q.request_exit(&["main".into()]), ExitAction::Allow);
    }

    #[test]
    fn single_guarded_window_waits_dedups_and_allows_after_approval() {
        let mut q = QuitCoordinator::default();
        q.register("main".into());
        assert_eq!(
            q.request_exit(&["main".into()]),
            ExitAction::Wait(1, vec!["main".into()])
        );
        assert_eq!(q.request_exit(&["main".into()]), ExitAction::AlreadyPending);
        assert!(q.respond("main", 1, true));
        assert_eq!(q.request_exit(&["main".into()]), ExitAction::Allow);
    }

    #[test]
    fn two_windows_wait_for_both_and_cancel_resets_pending() {
        let mut q = QuitCoordinator::default();
        q.register("w1".into());
        q.register("main".into());
        assert_eq!(
            q.request_exit(&["w1".into(), "main".into()]),
            ExitAction::Wait(1, vec!["main".into(), "w1".into()])
        );
        assert!(!q.respond("main", 1, true));
        assert!(!q.respond("w1", 1, false));
        assert_eq!(
            q.request_exit(&["w1".into(), "main".into()]),
            ExitAction::Wait(2, vec!["main".into(), "w1".into()])
        );
    }

    #[test]
    fn stale_seq_replies_are_ignored() {
        let mut q = QuitCoordinator::default();
        q.register("main".into());
        assert_eq!(
            q.request_exit(&["main".into()]),
            ExitAction::Wait(1, vec!["main".into()])
        );
        assert!(!q.respond("main", 1, false));
        // Stale seq 1 approval after cancel must not approve exit.
        assert!(!q.respond("main", 1, true));
        assert_eq!(
            q.request_exit(&["main".into()]),
            ExitAction::Wait(2, vec!["main".into()])
        );
        // Stale seq 1 approval while seq 2 is active must be ignored.
        assert!(!q.respond("main", 1, true));
        assert!(q.respond("main", 2, true));
    }

    #[test]
    fn window_destroyed_completes_pending_quit_for_last_window() {
        let mut q = QuitCoordinator::default();
        q.register("main".into());
        q.register("w1".into());
        assert_eq!(
            q.request_exit(&["main".into(), "w1".into()]),
            ExitAction::Wait(1, vec!["main".into(), "w1".into()])
        );
        assert!(!q.window_destroyed("main"));
        assert!(q.respond("w1", 1, true));

        let mut q2 = QuitCoordinator::default();
        q2.register("main".into());
        assert_eq!(
            q2.request_exit(&["main".into()]),
            ExitAction::Wait(1, vec!["main".into()])
        );
        assert!(q2.window_destroyed("main"));
        assert_eq!(q2.request_exit(&[]), ExitAction::Allow);
    }

    #[test]
    fn plugin_scheme_serves_approved_hash_and_rejects_invalid_requests() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("linnet-tauri-scheme-{}-{n}", std::process::id()));
        let pdir = root.join(".linnet/plugins/demo");
        fs::create_dir_all(&pdir).unwrap();
        let root = fs::canonicalize(&root).unwrap();
        let code = "const { Plugin } = require(\"linnet\");\nmodule.exports = class extends Plugin {};";
        fs::write(pdir.join("manifest.json"), r#"{"name":"Demo"}"#).unwrap();
        fs::write(pdir.join("main.js"), code).unwrap();
        let hash = linnet_core::sha256_hex(code.as_bytes());
        let wrong_hash = linnet_core::sha256_hex(b"other");

        // Legacy .basalt/plugins also serves when approved.
        let legacy_dir = root.join(".basalt/plugins/legacy");
        fs::create_dir_all(&legacy_dir).unwrap();
        let legacy_code = "const { Plugin } = require(\"basalt\");\nmodule.exports = class extends Plugin {};";
        fs::write(legacy_dir.join("manifest.json"), r#"{"name":"Legacy"}"#).unwrap();
        fs::write(legacy_dir.join("main.js"), legacy_code).unwrap();
        let legacy_hash = linnet_core::sha256_hex(legacy_code.as_bytes());

        let mut approved = linnet_core::ApprovedPlugins::default();
        let make_req = |method: tauri::http::Method, uri: &str, origin: Option<&str>| {
            let mut b = tauri::http::Request::builder().method(method).uri(uri);
            if let Some(o) = origin {
                b = b.header(tauri::http::header::ORIGIN, o);
            }
            b.body(Vec::new()).unwrap()
        };

        // Disabled/unapproved plugin -> 404.
        let r = super::handle_plugin_scheme_request(
            Some(&root),
            Some(&approved),
            &make_req(
                tauri::http::Method::GET,
                &format!("linnet-plugin://localhost/demo/{hash}.js?v=1"),
                Some("tauri://localhost"),
            ),
        );
        assert_eq!(r.status(), tauri::http::StatusCode::NOT_FOUND);

        // Enabled + matching hash -> 200 with ES module wrapper & CORS headers.
        approved.approve("demo".into(), hash.clone()).unwrap();
        approved.approve("legacy".into(), legacy_hash.clone()).unwrap();
        for uri in [
            format!("linnet-plugin://localhost/demo/{hash}.js?v=1"),
            format!("http://linnet-plugin.localhost/demo/{hash}.js"),
        ] {
            let r = super::handle_plugin_scheme_request(
                Some(&root),
                Some(&approved),
                &make_req(tauri::http::Method::GET, &uri, Some("tauri://localhost")),
            );
            assert_eq!(r.status(), tauri::http::StatusCode::OK, "uri={uri}");
            assert_eq!(
                r.headers().get(tauri::http::header::CONTENT_TYPE).unwrap(),
                "text/javascript; charset=utf-8"
            );
            assert_eq!(
                r.headers().get(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
                "tauri://localhost"
            );
            assert_eq!(r.headers().get(tauri::http::header::CACHE_CONTROL).unwrap(), "no-store");
            assert_eq!(
                String::from_utf8(r.into_body()).unwrap(),
                linnet_core::wrap_plugin_module("demo", code)
            );
        }
        let legacy_resp = super::handle_plugin_scheme_request(
            Some(&root),
            Some(&approved),
            &make_req(
                tauri::http::Method::GET,
                &format!("linnet-plugin://localhost/legacy/{legacy_hash}.js"),
                Some("tauri://localhost"),
            ),
        );
        assert_eq!(legacy_resp.status(), tauri::http::StatusCode::OK);
        assert_eq!(
            String::from_utf8(legacy_resp.into_body()).unwrap(),
            linnet_core::wrap_plugin_module("legacy", legacy_code)
        );

        // Wrong hash -> 404.
        let r = super::handle_plugin_scheme_request(
            Some(&root),
            Some(&approved),
            &make_req(
                tauri::http::Method::GET,
                &format!("linnet-plugin://localhost/demo/{wrong_hash}.js"),
                Some("tauri://localhost"),
            ),
        );
        assert_eq!(r.status(), tauri::http::StatusCode::NOT_FOUND);

        // Traversal, extra segments, wrong host, untrusted Origin, POST, no open vault -> 404.
        for req in [
            make_req(tauri::http::Method::GET, &format!("linnet-plugin://localhost/../demo/{hash}.js"), Some("tauri://localhost")),
            make_req(tauri::http::Method::GET, &format!("linnet-plugin://localhost/%2e%2e/demo/{hash}.js"), Some("tauri://localhost")),
            make_req(tauri::http::Method::GET, &format!("linnet-plugin://localhost/demo/sub/{hash}.js"), Some("tauri://localhost")),
            make_req(tauri::http::Method::GET, &format!("linnet-plugin://evil.example/demo/{hash}.js"), Some("tauri://localhost")),
            make_req(tauri::http::Method::GET, &format!("linnet-plugin://localhost/demo/{hash}.js"), Some("https://evil.example")),
            make_req(tauri::http::Method::POST, &format!("linnet-plugin://localhost/demo/{hash}.js"), Some("tauri://localhost")),
        ] {
            let resp = super::handle_plugin_scheme_request(Some(&root), Some(&approved), &req);
            assert_eq!(resp.status(), tauri::http::StatusCode::NOT_FOUND, "uri={}", req.uri());
        }
        let no_vault = super::handle_plugin_scheme_request(
            None,
            Some(&approved),
            &make_req(
                tauri::http::Method::GET,
                &format!("linnet-plugin://localhost/demo/{hash}.js"),
                Some("tauri://localhost"),
            ),
        );
        assert_eq!(no_vault.status(), tauri::http::StatusCode::NOT_FOUND);

        // Symlinked main.js -> 404.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = root.parent().unwrap().join(format!("outside-tauri-{n}.js"));
            fs::write(&outside, code).unwrap();
            let sym_dir = root.join(".linnet/plugins/sym");
            fs::create_dir_all(&sym_dir).unwrap();
            symlink(&outside, sym_dir.join("main.js")).unwrap();
            approved.approve("sym".into(), hash.clone()).unwrap();
            let r = super::handle_plugin_scheme_request(
                Some(&root),
                Some(&approved),
                &make_req(
                    tauri::http::Method::GET,
                    &format!("linnet-plugin://localhost/sym/{hash}.js"),
                    Some("tauri://localhost"),
                ),
            );
            assert_eq!(r.status(), tauri::http::StatusCode::NOT_FOUND);
            let _ = fs::remove_file(&outside);
        }

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn tauri_conf_csp_allows_plugin_scheme_without_unsafe_eval_or_blob() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["productName"], "Linnet");
        assert_eq!(conf["identifier"], "md.linnet.app");
        let schemes = conf["plugins"]["deep-link"]["desktop"]["schemes"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect::<Vec<_>>();
        assert_eq!(schemes, vec!["linnet", "basalt"]);
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        let script_src = csp
            .split(';')
            .map(str::trim)
            .find(|d| d.starts_with("script-src "))
            .expect("release CSP must define script-src");
        assert!(script_src.contains("'self'"));
        assert!(script_src.contains("linnet-plugin://localhost"));
        assert!(script_src.contains("http://linnet-plugin.localhost"));
        assert!(!script_src.contains("'unsafe-eval'"));
        assert!(!script_src.contains("blob:"));
    }

    #[test]
    fn migrate_dir_copies_once_preserves_existing_and_skips_symlinks() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("linnet-migrate-{}-{n}", std::process::id()));
        let old = root.join("dev.basalt.desktop/WebsiteData");
        let new = root.join("md.linnet.app/WebsiteData");
        fs::create_dir_all(old.join("LocalStorage")).unwrap();
        fs::write(old.join("LocalStorage/data.sqlite"), b"hello").unwrap();

        #[cfg(unix)]
        {
            let outside = root.join("secret.txt");
            fs::write(&outside, b"no").unwrap();
            std::os::unix::fs::symlink(&outside, old.join("link.txt")).unwrap();
        }

        // First launch copies directory and leaves legacy directory untouched.
        assert!(super::migrate_dir_if_missing(&old, &new).unwrap());
        assert_eq!(fs::read(new.join("LocalStorage/data.sqlite")).unwrap(), b"hello");
        assert!(!new.join("link.txt").exists());
        assert!(old.join("LocalStorage/data.sqlite").is_file());

        // Subsequent launch is a no-op and preserves existing data in `new`.
        fs::write(new.join("LocalStorage/data.sqlite"), b"updated").unwrap();
        assert!(!super::migrate_dir_if_missing(&old, &new).unwrap());
        assert_eq!(fs::read(new.join("LocalStorage/data.sqlite")).unwrap(), b"updated");

        let _ = fs::remove_dir_all(&root);
    }
}
