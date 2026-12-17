// Linnet web backend.
// Copyright (C) 2026 Owen Eldridge. AGPL-3.0-or-later.
//
// Serves the Linnet web app + the vault over HTTP/SSE, using the SAME
// `linnet-core` vault engine (and its hardened path/atomic-write invariants) as
// the desktop app. One security-critical file layer, two front-ends.
//
// Transport contract (identical to the desktop's Tauri IPC, so the frontend's
// platform shim is a thin invoke/listen swap):
//   POST /api/invoke   {cmd, args}         -> {result} | {error}
//   GET  /api/events   (SSE)               -> data: {"event","payload"}\n\n
//   GET  /api/vault-root                   -> {root}
//   GET  /* (fallback)                     -> the built web app (dist/)
//
// Single-vault per process (the root is fixed at boot). Meant to sit behind
// Tailscale Serve (tailnet-only); optional HTTP Basic auth is defence in depth.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::sse::{Event, KeepAlive, Sse},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use notify::{RecursiveMode, Watcher};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{broadcast, Semaphore};
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::{Stream, StreamExt};
use tower_http::compression::CompressionLayer;
use tower_http::CompressionLevel;
use tower_http::services::{ServeDir, ServeFile};

struct AppState {
    root: PathBuf,
    /// Watcher → SSE fan-out. Each frame is a serialized `{"event","payload"}`.
    tx: broadcast::Sender<String>,
    /// Caps concurrent (blocking, memory-heavy) command execution so a burst of
    /// read_vault calls can't amplify to an OOM.
    sem: Semaphore,
    /// Session-scoped `(id, sha256)` plugin approvals registered by the client.
    approved: std::sync::Mutex<linnet_core::ApprovedPlugins>,
}

/// Largest request body accepted (a whole vault file can be written in one).
const BODY_LIMIT: usize = 128 * 1024 * 1024;

#[derive(Deserialize)]
struct InvokeReq {
    cmd: String,
    #[serde(default)]
    args: Value,
}

fn cli_arg(flag: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1).cloned())
}

fn resolve_env_with_legacy<F>(get: F, new_name: &str, old_name: &str) -> (Option<String>, bool)
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(val) = get(new_name) {
        return (Some(val), false);
    }
    match get(old_name) {
        Some(val) => (Some(val), true),
        None => (None, false),
    }
}

fn env_var_with_legacy(new_name: &str, old_name: &str) -> Option<String> {
    let (val, used_legacy) = resolve_env_with_legacy(|k| std::env::var(k).ok(), new_name, old_name);
    if used_legacy {
        eprintln!("[linnet-server] warning: {old_name} is deprecated; set {new_name} instead");
    }
    val
}

#[tokio::main]
async fn main() {
    let vault = cli_arg("--vault")
        .or_else(|| env_var_with_legacy("LINNET_VAULT", "BASALT_VAULT"))
        .unwrap_or_else(|| {
            eprintln!("usage: linnet-server --vault <path>   (or set LINNET_VAULT)");
            std::process::exit(1);
        });
    // Reuse the core's open_vault: canonicalize + is_dir + sweep stale temps.
    let root = linnet_core::open_vault(&vault).unwrap_or_else(|e| {
        eprintln!("vault: {e}");
        std::process::exit(1);
    });
    let port: u16 = env_var_with_legacy("LINNET_PORT", "BASALT_PORT")
        .and_then(|s| s.parse().ok())
        .unwrap_or(8799);
    let web_dir = PathBuf::from(env_var_with_legacy("LINNET_WEB_DIR", "BASALT_WEB_DIR").unwrap_or_else(|| "dist".into()));
    // LINNET_AUTH="user:pass" (or legacy BASALT_AUTH) enables HTTP Basic auth.
    // Unset or empty = none (behind an SSO proxy, or the tailnet boundary alone),
    // and then only localhost-addressed requests are answered. Present but
    // malformed (no ':') is a misconfiguration: fail closed (exit) rather than boot without it.
    let auth = match env_var_with_legacy("LINNET_AUTH", "BASALT_AUTH") {
        Some(s) if s.is_empty() => None,
        Some(s) => match s.split_once(':') {
            Some((u, p)) if !u.is_empty() && !p.is_empty() => Some((u.to_string(), p.to_string())),
            _ => {
                eprintln!("LINNET_AUTH must be 'user:pass' with both parts set; refusing to start with auth misconfigured");
                std::process::exit(1);
            }
        },
        None => None,
    };

    // Bounded fan-out channel; slow/absent SSE clients just lag and get dropped
    // frames (the frontend reconciles from disk on the next event anyway).
    let (tx, _rx) = broadcast::channel::<String>(256);
    // Keep the watcher alive for the life of the process (drop = stop watching).
    let _watcher = start_watcher(root.clone(), tx.clone()).unwrap_or_else(|e| {
        eprintln!("watch: {e}");
        std::process::exit(1);
    });

    let state = Arc::new(AppState {
        root: root.clone(),
        tx,
        sem: Semaphore::new(16),
        approved: std::sync::Mutex::new(linnet_core::ApprovedPlugins::default()),
    });

    let index = web_dir.join("index.html");
    let mut app = Router::new()
        .route("/api/invoke", post(invoke))
        .route("/api/events", get(events))
        .route("/api/vault-root", get(vault_root))
        .route("/api/plugin/*rest", get(serve_plugin))
        .route("/api/plugin", get(plugin_not_found))
        .route("/api/plugin/", get(plugin_not_found))
        // SPA fallback: unknown paths serve index.html so client routing works.
        .fallback_service(ServeDir::new(&web_dir).fallback(ServeFile::new(index)))
        .with_state(state)
        // gzip level 3: a 48 MB read_vault comes to 11.7 MB in about 60% of
        // the time the default level takes for 11.3 MB, so pages load sooner.
        .layer(CompressionLayer::new().quality(CompressionLevel::Precise(3)))
        // Room for base64 attachment writes (desktop has no limit; axum's 2MB
        // default would reject routine screenshot pastes with an opaque 413).
        .layer(DefaultBodyLimit::max(BODY_LIMIT));
    // NO CORS layer: the app is same-origin in prod (server serves dist/) and in
    // dev (vite proxies /api), so it never needs cross-origin access. Permissive
    // CORS would only let a drive-by website read/destroy the vault — the
    // browser's same-origin policy is the intended barrier and we keep it.

    if let Some((u, p)) = &auth {
        // Outermost layer → checked first. NOTE: browser EventSource can't set an
        // Authorization header, but once the page load prompts + the browser
        // caches Basic creds for the origin, it sends them on the SSE request too
        // (same-origin prod). Leave auth unset for the cross-origin dev setup.
        let expected = Arc::new(format!("Basic {}", b64(format!("{u}:{p}").as_bytes())));
        app = app.layer(middleware::from_fn_with_state(expected, basic_auth));
        println!("[linnet-server] HTTP Basic auth: ON");
    } else {
        // Without auth the only barrier is the Host header: a DNS-rebinding page
        // reaches this port as its own origin and would otherwise be same-origin.
        let mut allowed: Vec<String> = vec!["localhost".into(), "127.0.0.1".into(), "::1".into()];
        if let Some(extra) = env_var_with_legacy("LINNET_ALLOWED_HOSTS", "BASALT_ALLOWED_HOSTS") {
            allowed.extend(extra.split(',').map(|h| h.trim().to_string()).filter(|h| !h.is_empty()));
        }
        app = app.layer(middleware::from_fn_with_state(Arc::new(allowed), local_host_only));
        println!("[linnet-server] HTTP Basic auth: OFF (set LINNET_AUTH=user:pass to enable)");
    }

    // Outermost, so 401s and every other response carry it too.
    app = app.layer(middleware::from_fn(security_headers));

    // Bind host: default 127.0.0.1 (safe on bare metal — only localhost or a
    // reverse proxy like Tailscale Serve can reach it). In Docker, set
    // LINNET_HOST=0.0.0.0 so the container's published port (bound to 127.0.0.1
    // on the host) can forward into it; the LAN still can't reach it.
    let host: std::net::IpAddr = env_var_with_legacy("LINNET_HOST", "BASALT_HOST")
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| std::net::IpAddr::from([127, 0, 0, 1]));
    let addr = SocketAddr::new(host, port);
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .unwrap_or_else(|e| {
            eprintln!("bind {addr}: {e}");
            std::process::exit(1);
        });
    println!("[linnet-server] vault {} on http://{addr}", root.display());
    axum::serve(listener, app).await.unwrap();
}

/// A filesystem watcher on the vault root that fans changes out to SSE clients,
/// reusing the core's exact classification (metadata-skip, `.md` → changed,
/// dir/attachment → rescan).
fn start_watcher(root: PathBuf, tx: broadcast::Sender<String>) -> notify::Result<notify::RecommendedWatcher> {
    let root_for_cb = root.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        let metadata_only = matches!(
            event.kind,
            notify::EventKind::Modify(notify::event::ModifyKind::Metadata(_))
        );
        let (changed, classified_rescan) = linnet_core::classify_change(&root_for_cb, metadata_only, &event.paths);
        // The OS queue overflowed (inotify): events were lost, so resync fully.
        let rescan = classified_rescan || event.need_rescan();
        if !changed.is_empty() {
            if let Ok(payload) = serde_json::to_value(&changed) {
                let _ = tx.send(frame("vault-changed", payload));
            }
        }
        if rescan {
            let _ = tx.send(frame("vault-rescan", Value::Null));
        }
    })?;
    watcher.watch(&root, RecursiveMode::Recursive)?;
    Ok(watcher)
}

fn frame(event: &str, payload: Value) -> String {
    json!({ "event": event, "payload": payload }).to_string()
}

/// Defense in depth for the web app: scripts only from this server, nothing
/// may frame it, and no `<base>`, form or plugin-object tricks. Plugins load
/// as hash-verified ES modules from `/api/plugin/<id>/<sha256>.js` (covered by
/// `'self'`); `'unsafe-eval'` stays solely for `dataviewjs` (per-block
/// hash-gated in `src/lib/plugins.ts`) and `templater-lite` note/template
/// scripts until we decide whether to drop it on web (DESIGN-plugin-loading.md).
/// Remote https images follow the app's own setting.
const CSP: &str = "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; \
img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; media-src 'self' data: blob:; \
object-src 'self' data: blob:; frame-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async fn security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    // Note paths in URLs never reach the hosts of remote images.
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    res
}

/// HTTP Basic auth as a small middleware we control (tower-http 0.6 dropped
/// `ValidateRequestHeaderLayer::basic`). Compares the whole `Authorization`
/// header to the precomputed `Basic <b64(user:pass)>`; a 401 with a
/// `WWW-Authenticate` challenge makes the browser prompt (and then cache creds,
/// which is what lets same-origin EventSource carry them).
async fn basic_auth(State(expected): State<Arc<String>>, req: Request, next: Next) -> Response {
    let provided = req.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    // The scheme name is case-insensitive (RFC 7235); compare the rest exactly.
    let normalized = provided.and_then(|p| p.split_once(' ')).map(|(_, cred)| format!("Basic {}", cred.trim()));
    if normalized.is_some_and(|p| ct_eq(p.as_bytes(), expected.as_bytes())) {
        next.run(req).await
    } else {
        (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Basic realm=\"Linnet\"")],
            "Unauthorized\n",
        )
            .into_response()
    }
}

/// Auth-off guard: answer only requests addressed to an allowed host name.
async fn local_host_only(State(allowed): State<Arc<Vec<String>>>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(String::from)
        .or_else(|| req.uri().authority().map(|a| a.to_string()))
        .unwrap_or_default();
    let name = host_name(&host);
    if allowed.iter().any(|a| a.eq_ignore_ascii_case(name)) {
        next.run(req).await
    } else {
        (StatusCode::FORBIDDEN, "Host not allowed (set LINNET_ALLOWED_HOSTS)\n").into_response()
    }
}

/// `example.com:8799` → `example.com`, `[::1]:8799` → `::1`.
fn host_name(host: &str) -> &str {
    if let Some(rest) = host.strip_prefix('[') {
        return rest.split(']').next().unwrap_or("");
    }
    host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host)
}

/// Length-checked, content-constant-time byte compare (no early-out on the
/// first differing byte) so the auth check doesn't leak how many leading bytes
/// of the credential matched.
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn b64(data: &[u8]) -> String {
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

async fn vault_root(State(app): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "root": app.root.to_string_lossy() }))
}

fn not_found_response() -> Response {
    (
        StatusCode::NOT_FOUND,
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        "",
    )
        .into_response()
}

async fn plugin_not_found() -> Response {
    not_found_response()
}

fn serve_plugin_from_path(
    root: &Path,
    approved: &linnet_core::ApprovedPlugins,
    rest: &str,
) -> Result<String, &'static str> {
    let path = format!("/{rest}");
    let (id, hash) = linnet_core::parse_plugin_path(&path).ok_or("invalid plugin path")?;
    linnet_core::serve_plugin_module(root, approved, id, hash)
}

async fn serve_plugin(
    State(app): State<Arc<AppState>>,
    axum::extract::Path(rest): axum::extract::Path<String>,
) -> Response {
    let approved = {
        let Ok(g) = app.approved.lock() else {
            return not_found_response();
        };
        g.clone()
    };
    let root = app.root.clone();
    let out = tokio::task::spawn_blocking(move || serve_plugin_from_path(&root, &approved, &rest)).await;
    match out {
        Ok(Ok(js)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            js,
        )
            .into_response(),
        _ => not_found_response(),
    }
}

async fn events(State(app): State<Arc<AppState>>) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = app.tx.subscribe();
    let stream = BroadcastStream::new(rx).map(|msg| match msg {
        Ok(s) => Ok(Event::default().data(s)),
        // A lagged client fell behind the channel and MISSED frames. Don't drop
        // them silently (the missed change could later be clobbered by autosave)
        // — tell it to fully resync from disk.
        Err(BroadcastStreamRecvError::Lagged(_)) => Ok(Event::default().data(frame("vault-rescan", Value::Null))),
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

async fn invoke(State(app): State<Arc<AppState>>, request: Request) -> Response {
    // Only JSON bodies: a cross-site form can't send one without a preflight,
    // so cached Basic-auth credentials can't be used to post commands.
    let is_json = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"));
    if !is_json {
        return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "expected application/json").into_response();
    }
    // Cap concurrent commands (read_vault is ~150MB peak), and take the permit
    // before reading the body, so queued requests don't each buffer a large one.
    let _permit = app.sem.acquire().await;
    let req: InvokeReq = match axum::body::to_bytes(request.into_body(), BODY_LIMIT).await {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(r) => r,
            Err(e) => return (StatusCode::BAD_REQUEST, format!("bad request: {e}")).into_response(),
        },
        Err(_) => return (StatusCode::PAYLOAD_TOO_LARGE, "request too large").into_response(),
    };
    let state = Arc::clone(&app);
    // Every core op is blocking fs work — keep it off the async worker threads.
    let out = tokio::task::spawn_blocking(move || dispatch(&state, &req.cmd, &req.args)).await;
    match out {
        Ok(Ok(v)) => Json(json!({ "result": v })).into_response(),
        Ok(Err(e)) => Json(json!({ "error": e })).into_response(),
        Err(e) => Json(json!({ "error": format!("task failed: {e}") })).into_response(),
    }
}

fn to_val<T: serde::Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

/// Map an `{cmd, args}` request to a `linnet_core` call. This is the whole
/// command surface the frontend depends on. Arg key names match src/lib/vault.ts.
fn dispatch(app: &AppState, cmd: &str, a: &Value) -> Result<Value, String> {
    let root = app.root.as_path();
    let s = |k: &str| {
        a.get(k)
            .and_then(|v| v.as_str())
            .map(String::from)
            .ok_or_else(|| format!("missing string arg: {k}"))
    };
    let opt = |k: &str| a.get(k).and_then(|v| v.as_str()).map(String::from);
    match cmd {
        // Single-vault server: open_vault returns the fixed root (the path arg is
        // ignored — the web app can only ever reach this one vault).
        "open_vault" => Ok(json!(root.to_string_lossy())),
        "read_vault" => to_val(linnet_core::read_vault(root)),
        "list_attachments" => to_val(linnet_core::list_attachments(root)),
        "list_non_md_files" => to_val(linnet_core::list_non_md_files(root)),
        "list_folders" => to_val(linnet_core::list_folders(root)),
        "read_note" => linnet_core::read_note(root, s("path")?).map(|x| json!(x)),
        "write_note" => linnet_core::write_note(root, s("path")?, s("content")?, opt("expected")).map(|_| Value::Null),
        "write_canvas" => linnet_core::write_canvas(root, s("path")?, s("content")?, opt("expected")).map(|_| Value::Null),
        "write_base" => linnet_core::write_base(root, s("path")?, s("content")?, opt("expected")).map(|_| Value::Null),
        "create_note" => linnet_core::create_note(root, s("name")?, &opt("content").unwrap_or_default()).map(|x| json!(x)),
        "delete_note" => linnet_core::delete_note(root, s("path")?).map(|_| Value::Null),
        "rename_note" => linnet_core::rename_note(root, s("path")?, s("newName")?).map(|x| json!(x)),
        "rename_attachment" => linnet_core::rename_attachment(root, s("path")?, s("newName")?).map(|x| json!(x)),
        "delete_folder" => linnet_core::delete_folder(root, s("rel")?).map(|_| Value::Null),
        "remove_empty_folder" => linnet_core::remove_empty_folder(root, s("rel")?).map(|_| Value::Null),
        "list_foreign_files" => linnet_core::list_foreign_files(root, s("rel")?).and_then(to_val),
        "list_subfolders" => linnet_core::list_subfolders(root, s("rel")?).and_then(to_val),
        "create_folder" => linnet_core::create_folder(root, s("rel")?).map(|_| Value::Null),
        "rename_folder" => linnet_core::rename_folder(root, s("fromRel")?, s("toRel")?).map(|x| json!(x)),
        "write_attachment" => {
            linnet_core::write_attachment(root, s("name")?, s("dataB64")?, s("sourceRel")?).and_then(to_val)
        }
        "begin_attachment" => linnet_core::begin_attachment(root, s("name")?, s("sourceRel")?).map(|x| json!(x)),
        "append_attachment" => linnet_core::append_attachment(root, s("tempRel")?, s("dataB64")?).map(|_| Value::Null),
        "finish_attachment" => {
            linnet_core::finish_attachment(root, s("tempRel")?, s("name")?, s("sourceRel")?).and_then(to_val)
        }
        "abort_attachment" => linnet_core::abort_attachment(root, s("tempRel")?).map(|_| Value::Null),
        "read_obsidian_config" => linnet_core::read_obsidian_config(root).and_then(to_val),
        "read_obsidian_import" => linnet_core::read_obsidian_import(root).and_then(to_val),
        "read_obsidian_bookmarks" => linnet_core::read_obsidian_bookmarks(root).and_then(to_val),
        "toggle_file_bookmark" => linnet_core::toggle_file_bookmark(root, s("path")?).map(|b| json!(b)),
        "read_image" => linnet_core::read_image(root, s("target")?, s("sourceRel")?).map(|x| json!(x)),
        "list_css_snippets" => linnet_core::list_css_snippets(root).and_then(to_val),
        "list_plugins" => linnet_core::list_plugins(root).and_then(to_val),
        "write_plugin_data" => linnet_core::write_plugin_data(root, s("id")?, s("data")?).map(|_| Value::Null),
        "approve_plugin" => {
            let id = s("id")?;
            let hash = s("hash")?;
            app.approved
                .lock()
                .map_err(|e| e.to_string())?
                .approve(id.clone(), hash.clone())?;
            Ok(json!(format!("/api/plugin/{id}/{hash}.js")))
        }
        "revoke_plugin" => {
            let id = s("id")?;
            app.approved.lock().map_err(|e| e.to_string())?.revoke(&id);
            Ok(Value::Null)
        }
        "set_approved_plugins" => {
            let raw = a
                .get("plugins")
                .cloned()
                .ok_or_else(|| "missing plugins arg".to_string())?;
            let plugins: Vec<linnet_core::ApprovedPlugin> =
                serde_json::from_value(raw).map_err(|e| format!("invalid plugins arg: {e}"))?;
            let entries = plugins.into_iter().map(|p| (p.id, p.hash)).collect();
            app.approved
                .lock()
                .map_err(|e| e.to_string())?
                .replace(entries)?;
            Ok(Value::Null)
        }
        // The watcher already runs from boot, so this is a no-op success.
        "start_watching" => Ok(Value::Null),
        // Deep links / multi-window are desktop-only; keep the frontend happy.
        "take_pending_deep_link" => Ok(Value::Null),
        "debug_log" => {
            eprintln!("[linnet-web-js] {}", s("msg").unwrap_or_default());
            Ok(Value::Null)
        }
        // SECURITY: never let a remote client write an arbitrary server-side path.
        // (Desktop export uses a native save dialog; the web equivalent is a
        // browser download, handled on the frontend later — see Phase C notes.)
        "export_file" => Err("Exporting to a file isn't available in the web app yet.".into()),
        "open_new_window" => Err("Opening a second window isn't available in the web app.".into()),
        other => Err(format!("unknown command: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn test_state(tag: &str) -> AppState {
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("linnet-server-{tag}-{}-{n}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        let (tx, _rx) = broadcast::channel(8);
        AppState {
            root,
            tx,
            sem: Semaphore::new(4),
            approved: std::sync::Mutex::new(linnet_core::ApprovedPlugins::default()),
        }
    }

    #[test]
    fn env_var_with_legacy_prefers_linnet_and_falls_back_to_basalt() {
        let map = std::collections::HashMap::from([
            ("LINNET_HOST", "127.0.0.1"),
            ("BASALT_HOST", "0.0.0.0"),
            ("BASALT_PORT", "9999"),
        ]);
        let lookup = |k: &str| map.get(k).map(|v| (*v).to_string());
        assert_eq!(
            resolve_env_with_legacy(lookup, "LINNET_HOST", "BASALT_HOST"),
            (Some("127.0.0.1".into()), false)
        );
        assert_eq!(
            resolve_env_with_legacy(lookup, "LINNET_PORT", "BASALT_PORT"),
            (Some("9999".into()), true)
        );
        assert_eq!(
            resolve_env_with_legacy(lookup, "LINNET_AUTH", "BASALT_AUTH"),
            (None, false)
        );
    }

    #[test]
    fn dispatch_approve_revoke_set_and_serve_plugin_checks() {
        let app = test_state("plugins");
        let pdir = app.root.join(".linnet/plugins/demo");
        fs::create_dir_all(&pdir).unwrap();
        let code = "const { Plugin } = require(\"linnet\");\nmodule.exports = class extends Plugin {};";
        fs::write(pdir.join("manifest.json"), r#"{"name":"Demo"}"#).unwrap();
        fs::write(pdir.join("main.js"), code).unwrap();
        let hash = linnet_core::sha256_hex(code.as_bytes());
        let wrong_hash = linnet_core::sha256_hex(b"wrong");

        // Legacy .basalt/plugins also serves when approved.
        let legacy_dir = app.root.join(".basalt/plugins/legacy");
        fs::create_dir_all(&legacy_dir).unwrap();
        let legacy_code = "const { Plugin } = require(\"basalt\");\nmodule.exports = class extends Plugin {};";
        fs::write(legacy_dir.join("manifest.json"), r#"{"name":"Legacy"}"#).unwrap();
        fs::write(legacy_dir.join("main.js"), legacy_code).unwrap();
        let legacy_hash = linnet_core::sha256_hex(legacy_code.as_bytes());

        // Reject invalid id / hash in dispatch.
        assert!(dispatch(&app, "approve_plugin", &json!({ "id": "../bad", "hash": hash })).is_err());
        assert!(dispatch(&app, "approve_plugin", &json!({ "id": "demo", "hash": "not-sha256" })).is_err());

        // Disabled/unapproved -> serve fails.
        let path = format!("demo/{hash}.js");
        {
            let guard = app.approved.lock().unwrap();
            assert!(serve_plugin_from_path(&app.root, &guard, &path).is_err());
        }

        // Approve -> returns web path and serves wrapped module (for .linnet and legacy .basalt).
        let url = dispatch(&app, "approve_plugin", &json!({ "id": "demo", "hash": hash })).unwrap();
        assert_eq!(url, json!(format!("/api/plugin/demo/{hash}.js")));
        let legacy_url = dispatch(&app, "approve_plugin", &json!({ "id": "legacy", "hash": legacy_hash })).unwrap();
        assert_eq!(legacy_url, json!(format!("/api/plugin/legacy/{legacy_hash}.js")));
        {
            let guard = app.approved.lock().unwrap();
            let served = serve_plugin_from_path(&app.root, &guard, &path).unwrap();
            assert_eq!(served, linnet_core::wrap_plugin_module("demo", code));
            let legacy_served = serve_plugin_from_path(&app.root, &guard, &format!("legacy/{legacy_hash}.js")).unwrap();
            assert_eq!(legacy_served, linnet_core::wrap_plugin_module("legacy", legacy_code));
            assert!(serve_plugin_from_path(&app.root, &guard, &format!("demo/{wrong_hash}.js")).is_err());
            assert!(serve_plugin_from_path(&app.root, &guard, &format!("../demo/{hash}.js")).is_err());
            assert!(serve_plugin_from_path(&app.root, &guard, &format!("demo/extra/{hash}.js")).is_err());
        }

        // Revoke -> fails again.
        dispatch(&app, "revoke_plugin", &json!({ "id": "demo" })).unwrap();
        {
            let guard = app.approved.lock().unwrap();
            assert!(serve_plugin_from_path(&app.root, &guard, &path).is_err());
        }

        // Replace via set_approved_plugins.
        dispatch(
            &app,
            "set_approved_plugins",
            &json!({ "plugins": [{ "id": "demo", "hash": hash }] }),
        )
        .unwrap();
        {
            let guard = app.approved.lock().unwrap();
            assert!(serve_plugin_from_path(&app.root, &guard, &path).is_ok());
        }

        // Symlinked main.js -> fails even if approved.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = app
                .root
                .parent()
                .unwrap()
                .join(format!("outside-server-{}.js", std::process::id()));
            fs::write(&outside, code).unwrap();
            let sym_dir = app.root.join(".linnet/plugins/sym");
            fs::create_dir_all(&sym_dir).unwrap();
            symlink(&outside, sym_dir.join("main.js")).unwrap();
            dispatch(&app, "approve_plugin", &json!({ "id": "sym", "hash": hash })).unwrap();
            let guard = app.approved.lock().unwrap();
            assert!(serve_plugin_from_path(&app.root, &guard, &format!("sym/{hash}.js")).is_err());
            let _ = fs::remove_file(&outside);
        }

        fs::remove_dir_all(&app.root).unwrap();
    }
}
