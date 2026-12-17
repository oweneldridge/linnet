// Linnet's plugin system. Plugins are Linnet's OWN API (not Obsidian's), but —
// per the user's chosen model — they run as trusted in-webview JavaScript: a
// plugin's main.js is executed here with full webview access. That is powerful
// and, like Obsidian, means you install only plugins you trust. Loading is
// OFF by default and each plugin is enabled explicitly in Settings.
//
// A plugin's main.js is a CommonJS module:
//   const { Plugin, Notice } = require("linnet"); // require("basalt") also works
//   module.exports = class extends Plugin {
//     async onload() {
//       this.addCommand({ id: "hi", name: "Say hi", callback: () => new Notice("hi") });
//       this.registerMarkdownCodeBlockProcessor("chart", (src, el) => { el.textContent = src; });
//     }
//   };

import type { Extension } from "@codemirror/state";
import { APP_NAME } from "./appName";
import { getStored, removeStored, setStored } from "./storage";

/** What a plugin main.js exports (a class extending Plugin, or a plain object). */
type PluginModule =
  | (new (ctx: PluginContext) => PluginInstance)
  | ((ctx: PluginContext) => PluginInstance)
  | PluginInstance;

interface PluginInstance {
  onload?: () => void | Promise<void>;
  onunload?: () => void | Promise<void>;
}

/** Raw plugin as read from disk by the Rust `list_plugins` command. */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  minAppVersion: string;
  code: string;
  data: string | null;
}

/** A markdown code-block processor: render `source` into `el` for a fenced
 * block of the registered language. `ctx` carries the host note's path. */
export type CodeBlockProcessor = (
  source: string,
  el: HTMLElement,
  ctx: { notePath: string },
) => void;

/** Parsed metadata for one note (Obsidian's metadataCache.getFileCache). */
export interface FileCache {
  /** Tags in the note (frontmatter + inline `#tag`), each without the `#`. */
  tags: string[];
  /** Resolved-or-not outgoing link targets. */
  links: string[];
  /** Headings, in document order. */
  headings: { heading: string; level: number }[];
  /** Parsed YAML frontmatter (empty object if none). */
  frontmatter: Record<string, unknown>;
}

/** The concrete capabilities App wires into the host. Keeping the host UI- and
 * Tauri-agnostic makes it unit-testable and keeps the trust surface explicit. */
export interface HostDeps {
  /** A note's text as the app last saw it on disk, without a round trip
   * (null when it doesn't hold it, e.g. a note over the index cap). */
  cachedRead?: (rel: string) => string | null;
  /** Vault notes. `ctime`/`mtime` are epoch-ms (for Dataview-style file dates);
   * older callers may omit them. */
  getMarkdownFiles: () => { path: string; name: string; ctime?: number; mtime?: number }[];
  /** Every file in the vault, notes and attachments (vault-relative paths). */
  getFiles?: () => { path: string; ctime?: number; mtime?: number; size?: number }[];
  /** Every folder in the vault (vault-relative paths). */
  getFolders?: () => string[];
  readNote: (path: string) => Promise<string>;
  createNote: (path: string, content: string) => Promise<void>;
  /** With `expected`, the write is refused unless the note still reads so. */
  modifyNote: (path: string, content: string, expected?: string) => Promise<void>;
  /** Move a note (by vault-relative path) to the vault trash. */
  deleteNote: (path: string) => Promise<void>;
  /** Rename/move a note; `newPath` is a vault-relative path (with or without .md). */
  renameNote: (path: string, newPath: string) => Promise<void>;
  /** Create a folder (by vault-relative path). */
  createFolder: (path: string) => Promise<void>;
  getActiveNotePath: () => string | null;
  openNote: (target: string) => void;
  vaultName: () => string;
  /** The open vault's path; a plugin acts only on the vault it was loaded for. */
  vaultPath?: () => string | null;
  savePluginData: (id: string, json: string) => Promise<void>;
  notice: (message: string, timeoutMs?: number) => void;
  /** Parsed metadata for a note (by vault-relative path), or null if unknown. */
  getFileCache: (path: string) => FileCache | null;
  /** Obsidian's resolvedLinks: source note → the files it links to → count. */
  resolvedLinks?: () => Record<string, Record<string, number>>;
  /** Obsidian's unresolvedLinks: source note → names it links to that aren't
   * in the vault → count. */
  unresolvedLinks?: () => Record<string, Record<string, number>>;
  /** Insert text at the focused editor's caret (replacing any selection); place
   * the caret `caretOffset` chars into the inserted text. No-op if no editor.
   * Optional so older host wirings still satisfy the type. */
  insertAtCursor?: (text: string, caretOffset?: number) => void;
  /** Open (creating if needed) the daily note for a date, using the vault's
   * Daily notes settings: folder, date format and template. `folderIfUnset` is
   * used only when the vault has no Daily notes settings. */
  openDailyNote?: (date: Date, folderIfUnset?: string) => Promise<void>;
  /** Whether the daily note for a date exists. */
  hasDailyNote?: (date: Date, folderIfUnset?: string) => boolean;
  /** Approve `(id, hash)` on the backend and return the module URL to import(). */
  loadPluginModule?: (info: PluginInfo, hash: string, reloadSeq: number) => Promise<string>;
  /** Revoke backend module-serving approval when unloading `id`. */
  revokePluginModule?: (id: string) => Promise<void> | void;
  /** Re-render open editors/reading views after processors/commands change. */
  onRegistryChanged: () => void;
}

// ---------------------------------------------------------------------------
// Registries (shared with the command palette + the code-block renderers).

export interface PluginCommand {
  id: string; // namespaced: "<pluginId>:<id>"
  name: string;
  callback: () => void;
}

// Languages Linnet renders itself — a plugin can't shadow them.
const RESERVED_LANGS = new Set(["mermaid", "dataview", "query", "linnet-query", "basalt-query", "base"]);

const commands = new Map<string, PluginCommand>();
const processors = new Map<string, { pluginId: string; fn: CodeBlockProcessor }>();
const editorExtensions: { pluginId: string; ext: Extension }[] = [];

// ---------------------------------------------------------------------------
// Event bus. Plugins subscribe via app.vault.on / app.workspace.on; the host
// (App) emits with emitVaultEvent / emitWorkspaceEvent. A subscription returns
// an EventRef the plugin should pass to registerEvent() for auto-cleanup.

export type VaultEventName = "create" | "delete" | "rename" | "modify";
export type WorkspaceEventName = "file-open" | "active-leaf-change";
/** A minimal file handle passed to event callbacks. */
export interface PluginFile {
  path: string;
  name: string;
}
export interface EventRef {
  off: () => void;
}
type Listener = (...args: unknown[]) => void;

const vaultListeners = new Map<string, Set<Listener>>();
const workspaceListeners = new Map<string, Set<Listener>>();
// Live vault subscriptions per plugin and event ("id:event"), so the host can
// tell whether a plugin will act on a note it makes.
const listening = new Map<string, number>();

/** Whether plugin `id` is subscribed to vault event `name` right now. */
export function listensFor(id: string, name: VaultEventName): boolean {
  return (listening.get(`${id}:${name}`) ?? 0) > 0;
}

function subscribe(map: Map<string, Set<Listener>>, name: string, cb: Listener): EventRef {
  let set = map.get(name);
  if (!set) {
    set = new Set();
    map.set(name, set);
  }
  set.add(cb);
  return { off: () => map.get(name)?.delete(cb) };
}
function emit(map: Map<string, Set<Listener>>, name: string, args: unknown[]): void {
  const set = map.get(name);
  if (!set) return;
  for (const h of [...set]) {
    try {
      h(...args);
    } catch (e) {
      console.error(`plugin ${name} handler failed:`, e);
    }
  }
}
export function emitVaultEvent(name: VaultEventName, ...args: unknown[]): void {
  emit(vaultListeners, name, args);
}
export function emitWorkspaceEvent(name: WorkspaceEventName, ...args: unknown[]): void {
  emit(workspaceListeners, name, args);
}

export function pluginCommands(): PluginCommand[] {
  return [...commands.values()];
}
export function codeBlockProcessor(lang: string): CodeBlockProcessor | null {
  return processors.get(lang.toLowerCase())?.fn ?? null;
}
export function hasCodeBlockProcessor(lang: string): boolean {
  return processors.has(lang.toLowerCase());
}
export function pluginEditorExtensions(): Extension[] {
  return editorExtensions.map((e) => e.ext);
}

/** A plugin settings panel: the plugin owns `containerEl` and fills it in
 * `display()`; the Settings UI mounts it on demand. */
export interface SettingTab {
  containerEl: HTMLElement;
  display: () => void;
  hide?: () => void;
}
const settingTabs = new Map<string, SettingTab>(); // pluginId -> tab
export function pluginSettingTabs(): { pluginId: string; name: string; tab: SettingTab }[] {
  return [...settingTabs.entries()].map(([pluginId, tab]) => ({
    pluginId,
    name: loaded.get(pluginId)?.info.name ?? pluginId,
    tab,
  }));
}

// Plugin-owned status bar items (a <span> per addStatusBarItem call). The status
// bar mounts them; the plugin fills/updates them.
const statusBarItems: { pluginId: string; el: HTMLElement }[] = [];
export function pluginStatusBarItems(): HTMLElement[] {
  return statusBarItems.map((s) => s.el);
}

// Plugin-contributed ribbon icons.
export interface RibbonItem {
  pluginId: string;
  icon: string;
  title: string;
  callback: () => void;
}
const ribbonItems: RibbonItem[] = [];
export function pluginRibbonItems(): RibbonItem[] {
  return [...ribbonItems];
}

// Plugin-contributed right-panel views. `mount` receives a container the plugin
// fills; its optional return is a cleanup run when the view is hidden/unloaded.
export interface PluginView {
  pluginId: string;
  id: string;
  name: string;
  mount: (container: HTMLElement) => (() => void) | void;
}
const pluginViews = new Map<string, PluginView>(); // keyed by view id
export function pluginRightViews(): PluginView[] {
  return [...pluginViews.values()];
}

// ---------------------------------------------------------------------------
// Host.

let deps: HostDeps | null = null;
export function installHost(d: HostDeps | null): void {
  deps = d;
}

interface LoadedPlugin {
  info: PluginInfo;
  instance: PluginInstance;
  ctx: PluginContext;
}
const loaded = new Map<string, LoadedPlugin>();

/** True if a plugin currently seems to be enabled (loaded). */
export function isLoaded(id: string): boolean {
  return loaded.has(id);
}
// Plugins whose onload hasn't finished.
const starting = new Set<string>();
/** Whether a plugin is loaded and its onload has finished. */
export function isStarted(id: string): boolean {
  return loaded.has(id) && !starting.has(id);
}
export function loadedIds(): string[] {
  return [...loaded.keys()];
}

class PluginContext {
  cleanups: (() => void)[] = [];
  /** Its event subscriptions, registered or not: none outlives it. */
  subscriptions = new Set<() => void>();
  /** Unloaded: its leftover timers and promises can't change the vault. */
  stopped = false;
  constructor(
    public readonly info: PluginInfo,
    public readonly vault: string | null,
  ) {}
}

/** How long unloading waits for a plugin's onunload. */
export const UNLOAD_WAIT_MS = 3000;

/** The module returned to plugins via `require("linnet")` (or legacy `require("basalt")`). */
function makeLinnetApi(ctx: PluginContext, host: HostDeps) {
  const here = () => !host.vaultPath || host.vaultPath() === ctx.vault;
  const live = <T,>(act: () => Promise<T>): Promise<T> =>
    ctx.stopped
      ? Promise.reject(new Error(`Plugin ${ctx.info.id} is unloaded`))
      : !here()
        ? Promise.reject(new Error(`Not done: ${APP_NAME} opened another vault meanwhile`))
        : act();
  // What a stopped plugin, or one whose vault has gone, sees of the vault.
  const seen = <T,>(none: T, get: () => T): T => (ctx.stopped || !here() ? none : get());
  const ownName = host.vaultName();
  // A handler that runs only in the plugin's own vault, and ends with it.
  const listen = (map: Map<string, Set<Listener>>, name: string, cb: (...args: unknown[]) => void, ended?: () => void): EventRef => {
    const ref = subscribe(map, name, (...args: unknown[]) => {
      if (here()) cb(...args);
    });
    const off = () => {
      if (!ctx.subscriptions.delete(off)) return;
      ref.off();
      ended?.();
    };
    ctx.subscriptions.add(off);
    return { off };
  };
  class Notice {
    constructor(message: string, timeoutMs = 4000) {
      host.notice(String(message), timeoutMs);
    }
  }

  // Base class for a plugin settings panel. The plugin overrides display() to
  // populate `containerEl`; Settings mounts it on demand.
  class PluginSettingTab {
    app = app;
    plugin: unknown;
    containerEl: HTMLElement = document.createElement("div");
    constructor(_app?: unknown, plugin?: unknown) {
      this.plugin = plugin;
    }
    display(): void {
      /* override */
    }
    hide(): void {
      /* override */
    }
  }

  // Files and folders shaped like Obsidian's TFile and TFolder.
  const fileOf = (f: { path: string; ctime?: number; mtime?: number; size?: number }) => {
    const name = f.path.split("/").pop() ?? f.path;
    const dot = name.lastIndexOf(".");
    return {
      path: f.path,
      name,
      basename: dot > 0 ? name.slice(0, dot) : name,
      extension: dot > 0 ? name.slice(dot + 1) : "",
      stat: { ctime: f.ctime ?? 0, mtime: f.mtime ?? 0, size: f.size ?? 0 },
    };
  };
  const allFiles = () => seen([], () => host.getFiles?.() ?? host.getMarkdownFiles().map((f) => ({ ...f, path: f.path }))).map(fileOf);
  type Folder = { path: string; name: string; children: unknown[]; parent: Folder | null };
  const allLoaded = () => {
    const root: Folder = { path: "/", name: "", children: [], parent: null };
    const folders = new Map<string, Folder>([["", root]]);
    for (const rel of [...seen([], () => host.getFolders?.() ?? [])].sort()) {
      folders.set(rel, { path: rel, name: rel.split("/").pop() ?? rel, children: [], parent: null });
    }
    const parentOf = (path: string) => folders.get(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "") ?? root;
    for (const [rel, folder] of folders) {
      if (!rel) continue;
      folder.parent = parentOf(rel);
      folder.parent.children.push(folder);
    }
    const files = allFiles().map((f) => {
      const parent = parentOf(f.path);
      const file = { ...f, parent };
      parent.children.push(file);
      return file;
    });
    return [...folders.values(), ...files];
  };

  const app = {
    vault: {
      getName: () => seen(ownName, () => host.vaultName()),
      getMarkdownFiles: () => seen([], () => host.getMarkdownFiles()),
      /** Every file, notes and attachments, as Obsidian's TFile. */
      getFiles: () => allLoaded().filter((f) => !("children" in f)),
      /** Every file and folder, the vault's root first, as Obsidian gives them. */
      getAllLoadedFiles: () => allLoaded(),
      read: (file: { path: string } | string) =>
        live(() => host.readNote(typeof file === "string" ? file : file.path)),
      /** Obsidian's cachedRead: the app's copy when it has one, else a read. */
      cachedRead: async (file: { path: string } | string) => {
        const rel = typeof file === "string" ? file : file.path;
        return live(async () => host.cachedRead?.(rel) ?? host.readNote(rel));
      },
      create: (path: string, content: string) => live(() => host.createNote(path, content)),
      modify: (file: { path: string } | string, content: string) =>
        live(() => host.modifyNote(typeof file === "string" ? file : file.path, content)),
      /** Obsidian's process: change a note from its current text in one step;
       * refused if the note changes between the read and the write. */
      process: async (file: { path: string } | string, fn: (data: string) => string) => {
        const rel = typeof file === "string" ? file : file.path;
        const current = await live(() => host.readNote(rel));
        const next = fn(current);
        if (next !== current) await live(() => host.modifyNote(rel, next, current));
        return next;
      },
      delete: (file: { path: string } | string) =>
        live(() => host.deleteNote(typeof file === "string" ? file : file.path)),
      rename: (file: { path: string } | string, newPath: string) =>
        live(() => host.renameNote(typeof file === "string" ? file : file.path, newPath)),
      createFolder: (path: string) => live(() => host.createFolder(path)),
      /** Subscribe to a vault event: create/delete/modify → (file); rename →
       * (file, oldPath). Pass the returned ref to plugin.registerEvent(). */
      on: (name: VaultEventName, cb: (...args: unknown[]) => void): EventRef => {
        if (ctx.stopped) return { off: () => {} };
        const key = `${ctx.info.id}:${name}`;
        // Its own handler each time, so subscribing twice runs it twice (as in
        // Obsidian) and each off() ends one subscription.
        listening.set(key, (listening.get(key) ?? 0) + 1);
        return listen(vaultListeners, name, cb, () => listening.set(key, (listening.get(key) ?? 1) - 1));
      },
    },
    /** Daily notes as the vault's Daily notes settings define them. Absent on
     * hosts that don't provide them. */
    dailyNotes:
      host.openDailyNote && host.hasDailyNote
        ? {
            open: (date: Date, folderIfUnset?: string) => live(() => host.openDailyNote!(date, folderIfUnset)),
            has: (date: Date, folderIfUnset?: string) => seen(false, () => host.hasDailyNote!(date, folderIfUnset)),
          }
        : undefined,
    metadataCache: {
      /** Parsed metadata for a note (accepts a `{path}` or a rel string). */
      getFileCache: (file: { path: string } | string): FileCache | null =>
        seen(null, () => host.getFileCache(typeof file === "string" ? file : file.path)),
      /** Each note's resolved links, as Obsidian's `resolvedLinks`. */
      get resolvedLinks(): Record<string, Record<string, number>> {
        return seen({}, () => host.resolvedLinks?.() ?? {});
      },
      /** Each note's links to files that aren't there, as Obsidian's `unresolvedLinks`. */
      get unresolvedLinks(): Record<string, Record<string, number>> {
        return seen({}, () => host.unresolvedLinks?.() ?? {});
      },
    },
    workspace: {
      getActiveFile: () => {
        const p = seen(null, () => host.getActiveNotePath());
        return p ? { path: p } : null;
      },
      openLinkText: (target: string) => {
        if (!ctx.stopped && here()) host.openNote(target);
      },
      /** The focused editor (Obsidian-shaped: `activeEditor.editor`), or null.
       * The editor exposes replaceSelection + a Linnet insertAtCursor that can
       * place the caret inside the inserted text. */
      get activeEditor() {
        return seen(null, () => host.getActiveNotePath()) ? { editor } : null;
      },
      /** Subscribe to a workspace event: file-open → (file|null);
       * active-leaf-change → (file|null). */
      on: (name: WorkspaceEventName, cb: (...args: unknown[]) => void): EventRef =>
        ctx.stopped ? { off: () => {} } : listen(workspaceListeners, name, cb), // each its own, as vault.on
    },
  };

  const editor = {
    replaceSelection: (text: string) => {
      if (!ctx.stopped && here()) host.insertAtCursor?.(String(text));
    },
    insertAtCursor: (text: string, caretOffset?: number) => {
      if (!ctx.stopped && here()) host.insertAtCursor?.(String(text), caretOffset);
    },
  };

  class Plugin {
    app = app;
    manifest = ctx.info;
    /** Register a command in the palette; auto-removed on unload. */
    addCommand(cmd: { id: string; name: string; callback: () => void }) {
      if (ctx.stopped) return;
      const id = `${ctx.info.id}:${cmd.id}`;
      commands.set(id, { id, name: cmd.name, callback: cmd.callback });
      ctx.cleanups.push(() => commands.delete(id));
      host.onRegistryChanged();
    }
    registerMarkdownCodeBlockProcessor(lang: string, fn: CodeBlockProcessor) {
      if (ctx.stopped) return;
      const key = lang.toLowerCase();
      if (RESERVED_LANGS.has(key)) {
        host.notice(`Plugin ${ctx.info.id}: "${key}" is a built-in block and can't be overridden`);
        return;
      }
      processors.set(key, { pluginId: ctx.info.id, fn });
      ctx.cleanups.push(() => {
        if (processors.get(key)?.pluginId === ctx.info.id) processors.delete(key);
      });
      host.onRegistryChanged();
    }
    registerEditorExtension(ext: Extension) {
      if (ctx.stopped) return;
      const entry = { pluginId: ctx.info.id, ext };
      editorExtensions.push(entry);
      ctx.cleanups.push(() => {
        const i = editorExtensions.indexOf(entry);
        if (i >= 0) editorExtensions.splice(i, 1);
      });
      host.onRegistryChanged();
    }
    /** Register a settings panel shown under this plugin in Settings. */
    addSettingTab(tab: SettingTab) {
      if (ctx.stopped) return;
      settingTabs.set(ctx.info.id, tab);
      ctx.cleanups.push(() => {
        if (settingTabs.get(ctx.info.id) === tab) settingTabs.delete(ctx.info.id);
      });
      host.onRegistryChanged();
    }
    /** Add a ribbon icon (an emoji/text glyph + tooltip) that runs `callback`. */
    addRibbonIcon(icon: string, title: string, callback: () => void) {
      if (ctx.stopped) return;
      const entry: RibbonItem = { pluginId: ctx.info.id, icon, title, callback };
      ribbonItems.push(entry);
      ctx.cleanups.push(() => {
        const i = ribbonItems.indexOf(entry);
        if (i >= 0) ribbonItems.splice(i, 1);
      });
      host.onRegistryChanged();
    }
    /** Register a custom right-panel view (shown as an extra tab). `mount` fills
     * the given container and may return a cleanup run when the view hides. */
    registerView(id: string, name: string, mount: (container: HTMLElement) => (() => void) | void) {
      if (ctx.stopped) return;
      const view: PluginView = { pluginId: ctx.info.id, id, name, mount };
      pluginViews.set(id, view);
      ctx.cleanups.push(() => {
        if (pluginViews.get(id) === view) pluginViews.delete(id);
      });
      host.onRegistryChanged();
    }
    /** Add an item to the status bar; returns the element to fill. */
    addStatusBarItem(): HTMLElement {
      const el = document.createElement("span");
      el.className = "status-bar-item plugin-status-item";
      if (ctx.stopped) return el;
      const entry = { pluginId: ctx.info.id, el };
      statusBarItems.push(entry);
      ctx.cleanups.push(() => {
        const i = statusBarItems.indexOf(entry);
        if (i >= 0) statusBarItems.splice(i, 1);
        el.remove();
      });
      host.onRegistryChanged();
      return el;
    }
    /** Register an arbitrary cleanup run on unload. */
    register(cleanup: () => void) {
      if (ctx.stopped) cleanup();
      else ctx.cleanups.push(cleanup);
    }
    /** Track an event subscription so it's removed on unload. */
    registerEvent(ref: EventRef) {
      if (ctx.stopped) ref.off();
      else ctx.cleanups.push(() => ref.off());
    }
    /** Add a DOM listener that's removed on unload. */
    registerDomEvent(el: EventTarget, type: string, cb: (ev: Event) => void) {
      if (ctx.stopped) return;
      el.addEventListener(type, cb);
      ctx.cleanups.push(() => el.removeEventListener(type, cb));
    }
    /** Start an interval cleared on unload; returns the id. */
    registerInterval(cb: () => void, ms: number): number {
      if (ctx.stopped) return 0;
      const id = setInterval(cb, ms) as unknown as number;
      ctx.cleanups.push(() => clearInterval(id));
      return id;
    }
    async loadData(): Promise<unknown> {
      if (!ctx.info.data) return null;
      try {
        return JSON.parse(ctx.info.data);
      } catch {
        return null;
      }
    }
    async saveData(data: unknown): Promise<void> {
      const json = JSON.stringify(data ?? null);
      ctx.info.data = json;
      await live(() => host.savePluginData(ctx.info.id, json));
    }
  }

  return { Plugin, Notice, PluginSettingTab, app };
}

type LinnetApi = ReturnType<typeof makeLinnetApi>;
const activeApis = new Map<string, { ctx: PluginContext; api: LinnetApi }>();
let loadSeq = 0;

declare global {
  var __linnetRequire: ((id: string, name: string) => LinnetApi) | undefined;
  var __basaltRequire: ((id: string, name: string) => LinnetApi) | undefined;
}

function ensureLinnetRequire(): void {
  const req = (id: string, name: string): LinnetApi => {
    if (name !== "linnet" && name !== "basalt") {
      throw new Error(`Plugin ${id}: require("${name}") is not available`);
    }
    const entry = activeApis.get(id);
    if (!entry) {
      throw new Error(`Plugin ${id}: host API is not available`);
    }
    return entry.api;
  };
  globalThis.__linnetRequire = req;
  globalThis.__basaltRequire = req;
}
ensureLinnetRequire();

/** Wrap a CommonJS plugin's main.js source as an ES module with a default export. */
export function wrapPluginModule(id: string, code: string): string {
  return (
    `const module = { exports: {} };\n` +
    `const exports = module.exports;\n` +
    `const require = (n) => globalThis.__linnetRequire(${JSON.stringify(id)}, n);\n` +
    `${code}\n` +
    `export default module.exports;\n`
  );
}

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function appendReloadVersion(url: string, seq: number): string {
  if (url.startsWith("blob:") || url.startsWith("data:")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}v=${seq}`;
}

/** Import a plugin's main.js as an ES module and return its default export. */
async function importPluginModule(
  ctx: PluginContext,
  host: HostDeps,
  precomputedHash?: string,
): Promise<PluginModule | null> {
  ensureLinnetRequire();
  const hash = precomputedHash ?? (await codeHash(ctx.info.code));
  if (ctx.stopped) return null;
  const seq = ++loadSeq;
  let url: string;
  if (host.loadPluginModule) {
    const base = await host.loadPluginModule(ctx.info, hash, seq);
    if (ctx.stopped) return null;
    url = appendReloadVersion(base, seq);
  } else {
    const wrapped = `${wrapPluginModule(ctx.info.id, ctx.info.code)}// linnet-load:${seq}\n`;
    url = `data:text/javascript;base64,${toBase64Utf8(wrapped)}`;
  }
  const ns = (await import(/* @vite-ignore */ url)) as { default?: PluginModule };
  if (ctx.stopped) return null;
  return (ns.default ?? {}) as PluginModule;
}

function instantiate(mod: PluginModule, ctx: PluginContext): PluginInstance {
  if (typeof mod === "function") {
    // class or factory — try `new`, fall back to calling it.
    try {
      return new (mod as new (c: PluginContext) => PluginInstance)(ctx);
    } catch {
      return (mod as (c: PluginContext) => PluginInstance)(ctx);
    }
  }
  return mod as PluginInstance;
}

/** Load and start a single plugin. ATOMIC: if importing/instantiating/onload
 * throws, everything the plugin registered before failing is rolled back and it
 * is NOT left in the loaded set. Throws on failure (caller reports). */
export async function loadPlugin(info: PluginInfo, precomputedHash?: string): Promise<void> {
  if (!deps) throw new Error("plugin host not installed");
  if (loaded.has(info.id)) return;
  const host = deps;
  const ctx = new PluginContext(info, host.vaultPath?.() ?? null);
  const entry: LoadedPlugin = { info, instance: {}, ctx };
  activeApis.set(info.id, { ctx, api: makeLinnetApi(ctx, host) });
  loaded.set(info.id, entry);
  starting.add(info.id);
  try {
    const mod = await importPluginModule(ctx, host, precomputedHash);
    if (mod === null || ctx.stopped) return;
    entry.instance = instantiate(mod, ctx);
    await entry.instance.onload?.();
  } catch (e) {
    if (ctx.stopped) return;
    await unloadPlugin(info.id); // undo any partial registrations
    throw e;
  } finally {
    const cur = loaded.get(info.id);
    if (!cur || cur.ctx === ctx) starting.delete(info.id);
    if (ctx.stopped && activeApis.get(info.id)?.ctx === ctx) {
      activeApis.delete(info.id);
    }
  }
  if (!ctx.stopped) host.onRegistryChanged();
}

// Unloads under way, so unloading everything waits for them too.
const unloading = new Set<Promise<void>>();

/** Stop and unregister a plugin. Never throws. */
export function unloadPlugin(id: string): Promise<void> {
  const lp = loaded.get(id);
  if (!lp) return Promise.resolve();
  loaded.delete(id);
  const run = stop(id, lp);
  unloading.add(run);
  void run.then(() => unloading.delete(run));
  return run;
}

async function stop(id: string, lp: LoadedPlugin): Promise<void> {
  let revoke: Promise<unknown> | undefined;
  if (deps?.revokePluginModule && !loaded.has(id)) {
    try {
      revoke = Promise.resolve(deps.revokePluginModule(id)).catch(() => {});
    } catch {
      /* never throw */
    }
  }
  if (!lp.instance.onunload) lp.ctx.stopped = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // One that never finishes doesn't hold up the rest, or a vault switch.
    await Promise.race([lp.instance.onunload?.(), new Promise((r) => (timer = setTimeout(r, UNLOAD_WAIT_MS)))]);
  } catch (e) {
    console.error(`Plugin ${id} onunload failed:`, e);
  } finally {
    clearTimeout(timer);
  }
  lp.ctx.stopped = true;
  if (activeApis.get(id)?.ctx === lp.ctx) activeApis.delete(id);
  for (const off of [...lp.ctx.subscriptions]) off();
  for (const c of lp.ctx.cleanups.splice(0).reverse()) {
    try {
      c();
    } catch (e) {
      console.error(`Plugin ${id} cleanup failed:`, e);
    }
  }
  if (revoke) await revoke;
  deps?.onRegistryChanged();
}

export async function unloadAll(): Promise<void> {
  for (const id of [...loaded.keys()]) await unloadPlugin(id);
  await Promise.all(unloading);
}

// ---------------------------------------------------------------------------
// Enabled-plugin persistence (per vault, in localStorage — keeps it out of the
// synced vault; enabling runs code, so it stays a local, explicit choice).

const enabledKey = (vault: string) => `linnet.plugins.enabled.${vault}`;
const legacyEnabledKey = (vault: string) => `basalt.plugins.enabled.${vault}`;

export function loadEnabled(vault: string): string[] {
  try {
    const raw = getStored(enabledKey(vault), legacyEnabledKey(vault));
    const arr = raw ? (JSON.parse(raw) as string[]) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function saveEnabled(vault: string, ids: string[]): void {
  setStored(enabledKey(vault), legacyEnabledKey(vault), JSON.stringify([...new Set(ids)]));
}

// A plugin is enabled for the code the user agreed to run: its main.js hash is
// recorded on enable, and changed code (a sync peer replacing the file) stays
// off until the user turns it on again.
const hashesKey = (vault: string) => `linnet.plugins.hashes.${vault}`;
const legacyHashesKey = (vault: string) => `basalt.plugins.hashes.${vault}`;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous FIPS 180-4 SHA-256 hex digest over UTF-8 bytes (used when
 * WebCrypto is unavailable over plain HTTP and in synchronous mocks). */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

export async function codeHash(code: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const buf = await subtle.digest("SHA-256", new TextEncoder().encode(code));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256Hex(code);
}

function loadHashes(vault: string): Record<string, string> {
  try {
    const raw = getStored(hashesKey(vault), legacyHashesKey(vault));
    const v = raw ? (JSON.parse(raw) as unknown) : {};
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveHashes(vault: string, hashes: Record<string, string>): void {
  setStored(hashesKey(vault), legacyHashesKey(vault), JSON.stringify(hashes));
}

/** Record the code the user just enabled, returning its SHA-256 hash. */
export async function rememberPluginCode(vault: string, info: PluginInfo): Promise<string> {
  const hashes = loadHashes(vault);
  const h = await codeHash(info.code);
  hashes[info.id] = h;
  saveHashes(vault, hashes);
  return h;
}

/** Split the enabled plugins into those safe to run and those whose code
 * changed since they were enabled (which get switched off). A plugin enabled
 * before hashes were recorded is trusted once and recorded now. */
export async function vetEnabledPlugins(
  vault: string,
  infos: PluginInfo[],
): Promise<{ run: PluginInfo[]; changed: PluginInfo[]; hashes: Record<string, string> }> {
  const enabled = new Set(loadEnabled(vault));
  const hashes = loadHashes(vault);
  const run: PluginInfo[] = [];
  const changed: PluginInfo[] = [];
  const vettedHashes: Record<string, string> = {};
  for (const info of infos) {
    if (!enabled.has(info.id)) continue;
    const h = await codeHash(info.code);
    if (hashes[info.id] === undefined || hashes[info.id] === h) {
      hashes[info.id] = h;
      vettedHashes[info.id] = h;
      run.push(info);
    } else {
      changed.push(info);
      enabled.delete(info.id);
    }
  }
  saveHashes(vault, hashes);
  if (changed.length) saveEnabled(vault, [...enabled]);
  return { run, changed, hashes: vettedHashes };
}

// Code-block languages that execute arbitrary JavaScript embedded in notes.
// Each distinct block source hash requires explicit approval on this device
// before running on render.
const GATED_BLOCK_LANGS = new Set(["dataviewjs"]);
const trustedBlocksKey = (vault: string) => `linnet.plugins.trustedBlocks.${vault}`;
const legacyTrustedBlocksKey = (vault: string) => `basalt.plugins.trustedBlocks.${vault}`;
const blockHashCache = new Map<string, string>();
let trustRev = 0;

export function isGatedBlockLang(lang: string): boolean {
  return GATED_BLOCK_LANGS.has(lang.toLowerCase());
}

export function normalizeBlockSource(source: string): string {
  return source.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

/** Monotonic counter bumped whenever per-vault trusted block hashes change. */
export function trustedBlocksVersion(): number {
  return trustRev;
}

export function loadTrustedBlockHashes(vault: string): string[] {
  if (!vault) return [];
  try {
    const raw = getStored(trustedBlocksKey(vault), legacyTrustedBlocksKey(vault));
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveTrustedBlockHashes(vault: string, hashes: string[]): void {
  if (!vault) return;
  const unique = [...new Set(hashes)];
  if (unique.length === 0) removeStored(trustedBlocksKey(vault), legacyTrustedBlocksKey(vault));
  else setStored(trustedBlocksKey(vault), legacyTrustedBlocksKey(vault), JSON.stringify(unique));
}

export async function blockSourceHash(source: string): Promise<string> {
  const norm = normalizeBlockSource(source);
  const cached = blockHashCache.get(norm);
  if (cached !== undefined) return cached;
  const h = await codeHash(norm);
  if (blockHashCache.size >= 2048) blockHashCache.clear();
  blockHashCache.set(norm, h);
  return h;
}

export async function isTrustedBlock(vault: string, source: string): Promise<boolean> {
  if (!vault) return false;
  const h = await blockSourceHash(source);
  return loadTrustedBlockHashes(vault).includes(h);
}

export async function trustBlockSource(vault: string, source: string): Promise<string> {
  const h = await blockSourceHash(source);
  if (vault) {
    const existing = loadTrustedBlockHashes(vault);
    if (!existing.includes(h)) saveTrustedBlockHashes(vault, [...existing, h]);
  }
  trustRev++;
  deps?.onRegistryChanged();
  return h;
}

export function clearTrustedBlocks(vault: string): void {
  if (!vault) return;
  saveTrustedBlockHashes(vault, []);
  trustRev++;
  deps?.onRegistryChanged();
}

/** Render a plugin-registered code block into `el`. Returns false if no
 * processor is registered for `lang`. Gated languages (e.g. dataviewjs) prompt
 * for per-block approval on this device before executing unless already
 * trusted for the open vault. */
export function renderPluginBlock(
  lang: string,
  source: string,
  el: HTMLElement,
  ctx: { notePath: string },
  errorClass: string,
): boolean {
  const fn = codeBlockProcessor(lang);
  if (!fn) return false;
  const invoke = () => {
    el.classList?.remove(errorClass);
    try {
      fn(source, el, ctx);
    } catch (e) {
      el.classList?.add(errorClass);
      el.textContent = `Plugin block error: ${e instanceof Error ? e.message : e}`;
    }
  };
  if (!isGatedBlockLang(lang)) {
    invoke();
    return true;
  }

  const vault = deps?.vaultPath?.() ?? "";
  const cached = blockHashCache.get(normalizeBlockSource(source));
  if (vault && cached && loadTrustedBlockHashes(vault).includes(cached)) {
    invoke();
    return true;
  }

  let cancelled = false;
  void blockSourceHash(source).then((h) => {
    if (cancelled || ("isConnected" in el && el.isConnected === false)) return;
    if (vault && loadTrustedBlockHashes(vault).includes(h)) {
      invoke();
      return;
    }

    const gate = document.createElement("div");
    gate.className = "plugin-block-gate";
    gate.setAttribute?.("role", "region");
    gate.setAttribute?.("aria-label", `${lang} block requires approval`);

    const msg = document.createElement("div");
    msg.className = "plugin-block-gate-msg";
    msg.textContent = `This ${lang} block hasn't been approved on this device. Note scripts run with full vault access.`;

    const actions = document.createElement("div");
    actions.className = "plugin-block-gate-actions";

    const trustBtn = document.createElement("button");
    trustBtn.type = "button";
    trustBtn.className = "plugin-block-trust";
    trustBtn.textContent = "Run & trust";

    const onceBtn = document.createElement("button");
    onceBtn.type = "button";
    onceBtn.className = "plugin-block-once";
    onceBtn.textContent = "Run once";

    trustBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      cancelled = true;
      trustBtn.disabled = true;
      onceBtn.disabled = true;
      void trustBlockSource(vault, source).then(() => {
        // Without a host re-render loop, run directly in this element.
        if (!deps || !vault) {
          if (!("isConnected" in el) || el.isConnected !== false) {
            el.replaceChildren();
            invoke();
          }
        }
      });
    });

    onceBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      cancelled = true;
      el.replaceChildren();
      invoke();
    });

    actions.append(trustBtn, onceBtn);

    const preview = document.createElement("details");
    preview.className = "plugin-block-preview";
    const summary = document.createElement("summary");
    summary.textContent = "Show code";
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = source;
    pre.appendChild(code);
    preview.append(summary, pre);

    gate.append(msg, actions, preview);
    el.replaceChildren(gate);
  });

  return true;
}

