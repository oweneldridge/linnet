import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  installHost,
  loadPlugin,
  unloadPlugin,
  unloadAll,
  pluginCommands,
  codeBlockProcessor,
  hasCodeBlockProcessor,
  isLoaded,
  loadEnabled,
  saveEnabled,
  rememberPluginCode,
  vetEnabledPlugins,
  emitVaultEvent,
  emitWorkspaceEvent,
  listensFor,
  isStarted,
  pluginSettingTabs,
  pluginRightViews,
  pluginRibbonItems,
  pluginStatusBarItems,
  pluginEditorExtensions,
  normalizeBlockSource,
  loadTrustedBlockHashes,
  isTrustedBlock,
  trustBlockSource,
  clearTrustedBlocks,
  trustedBlocksVersion,
  renderPluginBlock,
  wrapPluginModule,
  appendReloadVersion,
  sha256Hex,
  codeHash,
  UNLOAD_WAIT_MS,
  type HostDeps,
  type PluginInfo,
} from "./plugins";

function info(over: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: "sample",
    name: "Sample",
    version: "1.0.0",
    description: "",
    author: "",
    minAppVersion: "",
    code: "",
    data: null,
    ...over,
  };
}

function fakeHost(over: Partial<HostDeps> = {}): { host: HostDeps; notices: string[]; saved: Record<string, string> } {
  const notices: string[] = [];
  const saved: Record<string, string> = {};
  const host: HostDeps = {
    getMarkdownFiles: () => [{ path: "A.md", name: "A" }],
    readNote: async () => "content",
    createNote: async () => {},
    modifyNote: async () => {},
    deleteNote: async () => {},
    renameNote: async () => {},
    createFolder: async () => {},
    getActiveNotePath: () => "A.md",
    openNote: () => {},
    vaultName: () => "Vault",
    savePluginData: async (id, json) => {
      saved[id] = json;
    },
    notice: (m) => notices.push(m),
    getFileCache: (path) =>
      path === "A.md" ? { tags: ["todo"], links: ["B"], headings: [{ heading: "H", level: 1 }], frontmatter: { title: "A" } } : null,
    onRegistryChanged: () => {},
    ...over,
  };
  return { host, notices, saved };
}

beforeEach(async () => {
  await unloadAll();
  installHost(null);
});

describe("plugin host", () => {
  it("loads a class plugin, registers a command + processor, and fires onload", async () => {
    const { host, notices } = fakeHost();
    installHost(host);
    const code = `
      const { Plugin, Notice } = require("linnet");
      module.exports = class extends Plugin {
        async onload() {
          new Notice("loaded " + this.app.vault.getName());
          this.addCommand({ id: "hi", name: "Say hi", callback: () => new Notice("hi") });
          this.registerMarkdownCodeBlockProcessor("greet", (src, el) => { el.textContent = "G:" + src; });
        }
      };
    `;
    await loadPlugin(info({ id: "p1", code }));
    expect(isLoaded("p1")).toBe(true);
    expect(notices).toEqual(["loaded Vault"]);
    const cmds = pluginCommands();
    expect(cmds.map((c) => c.id)).toEqual(["p1:hi"]);
    // run the command
    cmds[0].callback();
    expect(notices).toEqual(["loaded Vault", "hi"]);
    // the processor renders (node env: a minimal element stub)
    expect(hasCodeBlockProcessor("greet")).toBe(true);
    const el = { textContent: "" } as unknown as HTMLElement;
    codeBlockProcessor("GREET")!("world", el, { notePath: "A.md" });
    expect(el.textContent).toBe("G:world");
  });

  it("unload removes commands, processors, and runs onunload + cleanups", async () => {
    const { host, notices } = fakeHost();
    installHost(host);
    const code = `
      const { Plugin, Notice } = require("linnet");
      module.exports = class extends Plugin {
        onload() {
          this.addCommand({ id: "c", name: "C", callback: () => {} });
          this.registerMarkdownCodeBlockProcessor("x", () => {});
          this.register(() => new Notice("cleanup"));
        }
        onunload() { new Notice("bye"); }
      };
    `;
    await loadPlugin(info({ id: "p2", code }));
    expect(pluginCommands()).toHaveLength(1);
    expect(hasCodeBlockProcessor("x")).toBe(true);
    await unloadPlugin("p2");
    expect(isLoaded("p2")).toBe(false);
    expect(pluginCommands()).toHaveLength(0);
    expect(hasCodeBlockProcessor("x")).toBe(false);
    expect(notices).toEqual(["bye", "cleanup"]); // onunload, then cleanups (LIFO)
  });

  it("an unloaded plugin's leftovers can't change the vault, but its onunload saves", async () => {
    const made: string[] = [];
    const inserted: string[] = [];
    const { host, saved } = fakeHost({
      createNote: async (p) => void made.push(p),
      openDailyNote: async () => void made.push("daily"),
      hasDailyNote: () => false,
      insertAtCursor: (t) => void inserted.push(t),
    });
    installHost(host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() { globalThis.__left = this; }
        async onunload() { await this.saveData({ bye: 1 }); }
      };
    `;
    await loadPlugin(info({ id: "left", code }));
    const p = (globalThis as unknown as { __left: { app: any; saveData: (d: unknown) => Promise<void> } }).__left;
    await p.app.vault.create("Before.md", "x");
    await unloadPlugin("left");
    expect(saved.left).toBe('{"bye":1}');
    const tries = [
      p.app.vault.create("After.md", "x"),
      p.app.vault.modify("A.md", "x"),
      p.app.vault.process("A.md", () => "y"),
      p.app.vault.delete("A.md"),
      p.app.vault.rename("A.md", "B"),
      p.app.vault.createFolder("F"),
      p.app.dailyNotes.open(new Date()),
      p.saveData({ late: 1 }),
    ];
    for (const t of await Promise.allSettled(tries)) expect(t).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: "Plugin left is unloaded" }) });
    p.app.workspace.activeEditor?.editor.insertAtCursor("late");
    p.app.workspace.openLinkText("A");
    expect(made).toEqual(["Before.md"]);
    expect(inserted).toEqual([]);
    expect(saved.left).toBe('{"bye":1}');
  });

  it("an onunload that never finishes doesn't hold up unloading", async () => {
    vi.useFakeTimers();
    try {
      const { host, notices } = fakeHost();
      installHost(host);
      const code = `
        const { Plugin, Notice } = require("linnet");
        module.exports = class extends Plugin {
          onload() { this.register(() => new Notice("cleaned")); }
          onunload() { return new Promise(() => {}); }
        };
      `;
      await loadPlugin(info({ id: "stuck", code }));
      let done = false;
      const unloading = unloadPlugin("stuck").then(() => (done = true));
      await vi.advanceTimersByTimeAsync(UNLOAD_WAIT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await unloading;
      expect(notices).toEqual(["cleaned"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unloading everything waits for an unload already under way", async () => {
    const { host } = fakeHost();
    installHost(host);
    let finish = () => {};
    (globalThis as any).__slowBye = new Promise<void>((r) => (finish = r));
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin { onunload() { return globalThis.__slowBye; } };
    `;
    await loadPlugin(info({ id: "slow-bye", code }));
    void unloadPlugin("slow-bye");
    let all = false;
    const done = unloadAll().then(() => (all = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(all).toBe(false);
    finish();
    await done;
    expect(all).toBe(true);
  });

  it("a plugin stopped mid-onload registers nothing after", async () => {
    const { host } = fakeHost();
    installHost(host);
    vi.stubGlobal("document", { createElement: () => ({ className: "", remove() {} }) });
    let go = () => {};
    let entered = () => {};
    const onEnter = new Promise<void>((r) => (entered = r));
    const g = globalThis as any;
    g.__entered = () => entered();
    g.__late = new Promise<void>((r) => (go = r));
    g.__el = new EventTarget();
    g.__hits = [];
    g.__cleaned = [];
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        async onload() {
          globalThis.__entered();
          await globalThis.__late;
          const hit = (what) => () => globalThis.__hits.push(what);
          this.addCommand({ id: "c", name: "C", callback: () => {} });
          this.registerMarkdownCodeBlockProcessor("late", () => {});
          this.registerEditorExtension({ late: true });
          this.addSettingTab({ containerEl: {}, display: () => {} });
          this.addRibbonIcon("L", "Late", () => {});
          this.registerView("late-view", "Late", () => {});
          globalThis.__item = this.addStatusBarItem();
          this.register(() => globalThis.__cleaned.push("register"));
          this.registerEvent({ off: () => globalThis.__cleaned.push("event") });
          this.registerDomEvent(globalThis.__el, "late", hit("dom"));
          globalThis.__iv = this.registerInterval(hit("interval"), 5);
          this.app.vault.on("modify", hit("vault"));
          this.app.workspace.on("file-open", hit("workspace"));
        }
      };
    `;
    const loading = loadPlugin(info({ id: "late", code }));
    await onEnter;
    await unloadPlugin("late");
    go();
    await loading;
    await new Promise((r) => setTimeout(r, 30));
    g.__el.dispatchEvent(new Event("late"));
    emitVaultEvent("modify", { path: "A.md", name: "A" });
    emitWorkspaceEvent("file-open", { path: "A.md", name: "A" });
    expect(pluginCommands()).toEqual([]);
    expect(hasCodeBlockProcessor("late")).toBe(false);
    expect(pluginEditorExtensions()).toEqual([]);
    expect(pluginSettingTabs()).toEqual([]);
    expect(pluginRibbonItems()).toEqual([]);
    expect(pluginRightViews()).toEqual([]);
    expect(pluginStatusBarItems()).toEqual([]);
    expect(g.__item).toBeTruthy();
    expect(g.__iv).toBe(0);
    expect(listensFor("late", "modify")).toBe(false);
    expect(g.__hits).toEqual([]);
    expect(g.__cleaned).toEqual(["register", "event"]);
    vi.unstubAllGlobals();
  });

  it("a plugin acts only on the vault it was loaded for", async () => {
    let open: string | null = "/v/one";
    const made: string[] = [];
    const { host, saved } = fakeHost({
      vaultPath: () => open,
      createNote: async (p) => void made.push(p),
      readNote: async () => "text",
      getFolders: () => ["F"],
      openDailyNote: async () => void made.push("daily"),
      hasDailyNote: () => true,
      resolvedLinks: () => ({ "A.md": { "B.md": 1 } }),
      unresolvedLinks: () => ({ "A.md": { X: 1 } }),
    });
    installHost(host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin { onload() { globalThis.__mine = this; } };
    `;
    await loadPlugin(info({ id: "mine", code }));
    const p = (globalThis as any).__mine;
    const looks = () => [
      p.app.vault.getMarkdownFiles().length,
      p.app.vault.getFiles().length,
      p.app.vault.getAllLoadedFiles().length,
      p.app.metadataCache.getFileCache("A.md") !== null,
      Object.keys(p.app.metadataCache.resolvedLinks).length,
      Object.keys(p.app.metadataCache.unresolvedLinks).length,
      p.app.workspace.getActiveFile() !== null,
      p.app.workspace.activeEditor !== null,
      p.app.dailyNotes.has(new Date()),
    ];
    expect(looks()).toEqual([1, 1, 3, true, 1, 1, true, true, true]);
    await expect(p.app.vault.read("A.md")).resolves.toBe("text");
    open = "/v/two";
    expect(looks()).toEqual([0, 0, 1, false, 0, 0, false, false, false]);
    let processed: string | undefined;
    const tries = [
      p.app.vault.read("A.md"),
      p.app.vault.cachedRead("A.md"),
      p.app.vault.process("A.md", (t: string) => ((processed = t), "y")),
      p.app.vault.create("New.md", "x"),
      p.app.dailyNotes.open(new Date()),
      p.saveData({ x: 1 }),
    ];
    for (const t of await Promise.allSettled(tries)) expect(t).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/another vault/) }) });
    expect(processed).toBeUndefined();
    expect(made).toEqual([]);
    expect(saved.mine).toBeUndefined();
    open = "/v/one";
    await unloadPlugin("mine");
    await expect(p.app.vault.read("A.md")).rejects.toThrow("Plugin mine is unloaded");
    await expect(p.app.vault.cachedRead("A.md")).rejects.toThrow("Plugin mine is unloaded");
    expect(looks()).toEqual([0, 0, 1, false, 0, 0, false, false, false]);
  });

  it("supports a plain-object module and loadData/saveData", async () => {
    const { host, saved } = fakeHost();
    installHost(host);
    const code = `
      module.exports = {
        async onload() {},
      };
    `;
    await loadPlugin(info({ id: "obj", code }));
    expect(isLoaded("obj")).toBe(true);

    // a plugin that persists data
    const code2 = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        async onload() {
          const d = await this.loadData();
          await this.saveData({ count: (d?.count ?? 0) + 1 });
        }
      };
    `;
    await loadPlugin(info({ id: "counter", code: code2, data: JSON.stringify({ count: 4 }) }));
    expect(JSON.parse(saved["counter"])).toEqual({ count: 5 });
  });

  it("require of anything other than 'linnet'/'basalt' throws (bubbles as a load error)", async () => {
    installHost(fakeHost().host);
    const code = `const fs = require("fs");`;
    await expect(loadPlugin(info({ id: "bad", code }))).rejects.toThrow(/not available/);
    expect(isLoaded("bad")).toBe(false);
  });

  it("a throwing onload rolls back atomically — no dangling command, not loaded", async () => {
    installHost(fakeHost().host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() { this.addCommand({ id: "x", name: "X", callback: () => {} }); throw new Error("boom"); }
      };
    `;
    await expect(loadPlugin(info({ id: "throwing", code }))).rejects.toThrow(/boom/);
    // the partial registration was rolled back and the plugin is not loaded
    expect(pluginCommands()).toHaveLength(0);
    expect(isLoaded("throwing")).toBe(false);
  });

  it("a plugin cannot register a reserved (built-in) code-block language", async () => {
    const { host, notices } = fakeHost();
    installHost(host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() {
          this.registerMarkdownCodeBlockProcessor("mermaid", () => {});
          this.registerMarkdownCodeBlockProcessor("dataview", () => {});
          this.registerMarkdownCodeBlockProcessor("chart", () => {});
        }
      };
    `;
    await loadPlugin(info({ id: "r", code }));
    expect(hasCodeBlockProcessor("mermaid")).toBe(false);
    expect(hasCodeBlockProcessor("dataview")).toBe(false);
    expect(hasCodeBlockProcessor("chart")).toBe(true); // non-reserved is fine
    expect(notices.some((n) => /built-in/.test(n))).toBe(true);
  });
});

describe("enabled-plugin persistence", () => {
  it("round-trips per vault and dedupes", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    });
    saveEnabled("/v", ["a", "b", "a"]);
    expect(loadEnabled("/v").sort()).toEqual(["a", "b"]);
    expect(loadEnabled("/other")).toEqual([]);
    vi.unstubAllGlobals();
  });
});

describe("plugin events", () => {
  it("delivers vault + workspace events to a subscribed plugin and cleans up on unload", async () => {
    const { host } = fakeHost();
    installHost(host);
    (globalThis as any).__events = [];
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() {
          this.registerEvent(this.app.vault.on("modify", (f) => globalThis.__events.push(["modify", f.path])));
          this.registerEvent(this.app.vault.on("rename", (f, old) => globalThis.__events.push(["rename", f.path, old])));
          this.registerEvent(this.app.workspace.on("file-open", (f) => globalThis.__events.push(["open", f && f.path])));
        }
      };
    `;
    await loadPlugin(info({ id: "ev", code }));
    emitVaultEvent("modify", { path: "A.md", name: "A" });
    emitVaultEvent("rename", { path: "B.md", name: "B" }, "A.md");
    emitWorkspaceEvent("file-open", { path: "C.md", name: "C" });
    expect((globalThis as any).__events).toEqual([
      ["modify", "A.md"],
      ["rename", "B.md", "A.md"],
      ["open", "C.md"],
    ]);
    // Unload removes the subscriptions.
    await unloadPlugin("ev");
    (globalThis as any).__events = [];
    emitVaultEvent("modify", { path: "A.md", name: "A" });
    expect((globalThis as any).__events).toEqual([]);
  });

  it("a stopped plugin, or one whose vault has gone, hears nothing and does nothing in the next vault", async () => {
    let open = "/v/one";
    const opened: string[] = [];
    const inserted: string[] = [];
    installHost(
      fakeHost({
        vaultPath: () => open,
        vaultName: () => open.split("/").pop()!,
        openNote: (t) => void opened.push(t),
        insertAtCursor: (t) => void inserted.push(t),
      }).host,
    );
    const g = globalThis as any;
    g.__heard = [];
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin { onload() {
        globalThis["__" + this.manifest.id] = this;
        this.app.vault.on("create", (f) => globalThis.__heard.push(this.manifest.id + ":" + f.path));
        this.app.workspace.on("file-open", (f) => globalThis.__heard.push(this.manifest.id + ":open:" + f.path));
      } };`;
    await loadPlugin(info({ id: "left", code }));
    await loadPlugin(info({ id: "gone", code }));
    emitVaultEvent("create", { path: "Mine.md", name: "Mine" });
    expect(g.__heard).toEqual(["left:Mine.md", "gone:Mine.md"]);
    const editors = [g.__left, g.__gone].map((p) => p.app.workspace.activeEditor.editor);
    await unloadPlugin("gone");
    open = "/v/two";
    g.__heard = [];
    emitVaultEvent("create", { path: "Secret.md", name: "Secret" });
    emitWorkspaceEvent("file-open", { path: "Secret.md", name: "Secret" });
    expect(g.__heard).toEqual([]);
    expect(listensFor("gone", "create")).toBe(false);
    for (const p of [g.__left, g.__gone]) {
      expect(p.app.vault.getName()).toBe("one");
      p.app.workspace.openLinkText("Secret");
    }
    for (const e of editors) {
      e.insertAtCursor("x");
      e.replaceSelection("x");
    }
    expect(opened).toEqual([]);
    expect(inserted).toEqual([]);
    open = "/v/one";
    emitVaultEvent("create", { path: "Back.md", name: "Back" });
    expect(g.__heard).toEqual(["left:Back.md"]);
    const once = g.__left.app.vault.on("modify", () => {});
    once.off();
    once.off();
    g.__left.app.vault.on("modify", () => {});
    expect(listensFor("left", "modify")).toBe(true);
  });

  it("tells which plugins listen for a vault event, until they unload or let go", async () => {
    installHost(fakeHost().host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() {
          this.registerEvent(this.app.vault.on("create", () => {}));
          const once = this.app.vault.on("modify", () => {});
          once.off();
          once.off();
        }
      };
    `;
    await loadPlugin(info({ id: "tpl", code }));
    expect(listensFor("tpl", "create")).toBe(true);
    expect(listensFor("tpl", "modify")).toBe(false); // let go, and twice counts once
    expect(listensFor("other", "create")).toBe(false);
    await unloadPlugin("tpl");
    expect(listensFor("tpl", "create")).toBe(false);
  });

  it("counts one callback subscribed twice as two subscriptions, as Obsidian runs it", async () => {
    installHost(fakeHost().host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() {
          const cb = () => { globalThis.__twice = (globalThis.__twice ?? 0) + 1; };
          const a = this.app.vault.on("create", cb);
          globalThis.__second = this.app.vault.on("create", cb);
          a.off();
        }
      };
    `;
    (globalThis as any).__twice = 0;
    await loadPlugin(info({ id: "twice", code }));
    expect(listensFor("twice", "create")).toBe(true);
    emitVaultEvent("create", { path: "A.md", name: "A" });
    expect((globalThis as any).__twice).toBe(1);
    (globalThis as any).__second.off();
    expect(listensFor("twice", "create")).toBe(false);
    emitVaultEvent("create", { path: "B.md", name: "B" });
    expect((globalThis as any).__twice).toBe(1);
    await unloadPlugin("twice");
  });

  it("runs a workspace callback subscribed twice twice, and each off() ends one", async () => {
    installHost(fakeHost().host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() {
          const cb = () => { globalThis.__opened = (globalThis.__opened ?? 0) + 1; };
          globalThis.__first = this.app.workspace.on("file-open", cb);
          this.registerEvent(this.app.workspace.on("file-open", cb));
        }
      };
    `;
    (globalThis as any).__opened = 0;
    await loadPlugin(info({ id: "ws-twice", code }));
    emitWorkspaceEvent("file-open", null);
    expect((globalThis as any).__opened).toBe(2);
    (globalThis as any).__first.off();
    emitWorkspaceEvent("file-open", null);
    expect((globalThis as any).__opened).toBe(3);
    await unloadPlugin("ws-twice");
  });

  it("isn't started until its onload has finished", async () => {
    installHost(fakeHost().host);
    let finish = () => {};
    (globalThis as any).__gate = new Promise<void>((r) => (finish = r));
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin { async onload() { await globalThis.__gate; } };
    `;
    const loading = loadPlugin(info({ id: "slow-start", code }));
    await Promise.resolve();
    expect(isStarted("slow-start")).toBe(false);
    finish();
    await loading;
    expect(isStarted("slow-start")).toBe(true);
    await unloadPlugin("slow-start");
    expect(isStarted("slow-start")).toBe(false);
  });

  it("registerInterval + registerDomEvent are cleared on unload", async () => {
    const { host } = fakeHost();
    installHost(host);
    (globalThis as any).__domhits = 0;
    (globalThis as any).__el = new EventTarget();
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() {
          this.registerDomEvent(globalThis.__el, "linnet-test-evt", () => globalThis.__domhits++);
        }
      };
    `;
    await loadPlugin(info({ id: "iv", code }));
    (globalThis as any).__el.dispatchEvent(new Event("linnet-test-evt"));
    expect((globalThis as any).__domhits).toBe(1);
    await unloadPlugin("iv");
    (globalThis as any).__el.dispatchEvent(new Event("linnet-test-evt"));
    expect((globalThis as any).__domhits).toBe(1); // no further hits after unload
  });
});

describe("plugin settings tabs", () => {
  it("registers a settings tab and removes it on unload", async () => {
    const { host } = fakeHost();
    installHost(host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() { this.addSettingTab({ containerEl: { tagName: "DIV" }, display: () => {} }); }
      };
    `;
    await loadPlugin(info({ id: "st", name: "ST", code }));
    expect(pluginSettingTabs().map((t) => t.pluginId)).toEqual(["st"]);
    expect(pluginSettingTabs()[0].name).toBe("ST");
    await unloadPlugin("st");
    expect(pluginSettingTabs()).toEqual([]);
  });
});

describe("plugin metadata cache", () => {
  it("exposes app.metadataCache.getFileCache", async () => {
    const { host } = fakeHost();
    installHost(host);
    (globalThis as any).__cache = null;
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() { globalThis.__cache = this.app.metadataCache.getFileCache("A.md"); }
      };
    `;
    await loadPlugin(info({ id: "mc", code }));
    expect((globalThis as any).__cache).toEqual({
      tags: ["todo"],
      links: ["B"],
      headings: [{ heading: "H", level: 1 }],
      frontmatter: { title: "A" },
    });
  });
});

describe("plugin registerView", () => {
  it("registers a right-panel view and removes it on unload", async () => {
    const { host } = fakeHost();
    installHost(host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() { this.registerView("v1", "My View", (el) => { el.textContent = "hi"; }); }
      };
    `;
    await loadPlugin(info({ id: "vp", code }));
    const views = pluginRightViews();
    expect(views.map((v) => v.id)).toEqual(["v1"]);
    expect(views[0].name).toBe("My View");
    await unloadPlugin("vp");
    expect(pluginRightViews()).toHaveLength(0);
  });
});

describe("plugin vault mutations", () => {
  it("delete / rename / createFolder call through to the host", async () => {
    const calls: string[] = [];
    const { host } = fakeHost({
      deleteNote: async (pth) => { calls.push("delete:" + pth); },
      renameNote: async (pth, np) => { calls.push("rename:" + pth + "->" + np); },
      createFolder: async (pth) => { calls.push("mkdir:" + pth); },
    });
    installHost(host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        async onload() {
          await this.app.vault.delete("A.md");
          await this.app.vault.rename("A.md", "B.md");
          await this.app.vault.createFolder("Folder");
        }
      };
    `;
    await loadPlugin(info({ id: "vmut", code }));
    expect(calls).toEqual(["delete:A.md", "rename:A.md->B.md", "mkdir:Folder"]);
  });

  it("process writes only over the text it read, and not at all when unchanged", async () => {
    const writes: [string, string, string | undefined][] = [];
    const { host } = fakeHost({
      readNote: async () => "old text",
      modifyNote: async (pth, content, expected) => { writes.push([pth, content, expected]); },
    });
    installHost(host);
    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        async onload() {
          await this.app.vault.process("A.md", (s) => s.toUpperCase());
          await this.app.vault.process("A.md", (s) => s);
        }
      };
    `;
    await loadPlugin(info({ id: "vproc", code }));
    expect(writes).toEqual([["A.md", "OLD TEXT", "old text"]]);
  });
});

describe("enabled plugins are tied to their code", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  const plugin = (code: string): PluginInfo => ({ id: "p", name: "P", version: "1", description: "", author: "", minAppVersion: "", code, data: null });

  it("runs the enabled code, and switches a plugin off when its code changes", async () => {
    store.clear();
    saveEnabled("/v", ["p"]);
    await rememberPluginCode("/v", plugin("v1"));
    expect((await vetEnabledPlugins("/v", [plugin("v1")])).run.map((p) => p.id)).toEqual(["p"]);
    const swapped = await vetEnabledPlugins("/v", [plugin("v2 from a sync peer")]);
    expect(swapped.run).toEqual([]);
    expect(swapped.changed.map((p) => p.id)).toEqual(["p"]);
    expect(loadEnabled("/v")).toEqual([]);
  });

  it("trusts a plugin enabled before hashes existed, once", async () => {
    store.clear();
    saveEnabled("/v", ["p"]);
    expect((await vetEnabledPlugins("/v", [plugin("old")])).run).toHaveLength(1);
    expect((await vetEnabledPlugins("/v", [plugin("new")])).changed).toHaveLength(1);
  });

  it("migrates legacy basalt.plugins.* keys to linnet.plugins.* on read", async () => {
    store.clear();
    store.set("basalt.plugins.enabled./v", JSON.stringify(["p"]));
    expect(loadEnabled("/v")).toEqual(["p"]);
    expect(store.get("linnet.plugins.enabled./v")).toBe(JSON.stringify(["p"]));

    const oldHash = sha256Hex("old");
    store.set("basalt.plugins.hashes./v", JSON.stringify({ p: oldHash }));
    expect((await vetEnabledPlugins("/v", [plugin("old")])).run.map((p) => p.id)).toEqual(["p"]);
    expect((await vetEnabledPlugins("/v", [plugin("tampered")])).changed.map((p) => p.id)).toEqual(["p"]);
  });
});

describe("dataviewjs per-block approval gate", () => {
  interface StubEl {
    tag: string;
    type: string;
    className: string;
    textContent: string;
    disabled: boolean;
    children: StubEl[];
    attrs: Record<string, string>;
    listeners: Record<string, Array<(ev: { stopPropagation?: () => void }) => void>>;
    classList: { add(c: string): void; remove(c: string): void };
    setAttribute(k: string, v: string): void;
    appendChild(c: StubEl): StubEl;
    append(...c: StubEl[]): void;
    replaceChildren(...c: StubEl[]): void;
    addEventListener(type: string, cb: (ev: { stopPropagation?: () => void }) => void): void;
    click(): void;
  }
  const makeStub = (tag = "div"): StubEl => {
    const classes = new Set<string>();
    const el: StubEl = {
      tag,
      type: "",
      className: "",
      textContent: "",
      disabled: false,
      children: [],
      attrs: {},
      listeners: {},
      classList: {
        add: (c) => void classes.add(c),
        remove: (c) => void classes.delete(c),
      },
      setAttribute: (k, v) => {
        el.attrs[k] = v;
      },
      appendChild: (c) => {
        el.children.push(c);
        return c;
      },
      append: (...c) => void el.children.push(...c),
      replaceChildren: (...c) => {
        el.children = [...c];
      },
      addEventListener: (t, cb) => {
        (el.listeners[t] ??= []).push(cb);
      },
      click: () => {
        for (const cb of el.listeners.click ?? []) cb({ stopPropagation: () => {} });
      },
    };
    return el;
  };
  const findClass = (root: StubEl, cls: string): StubEl | null => {
    if (root.className.split(/\s+/).includes(cls)) return root;
    for (const c of root.children) {
      const hit = findClass(c, cls);
      if (hit) return hit;
    }
    return null;
  };

  const store = new Map<string, string>();
  const flush = () => new Promise((r) => setTimeout(r, 10));

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.stubGlobal("document", { createElement: (t: string) => makeStub(t) });
  });

  it("normalizes CRLF and trailing newlines so Live Preview and Reading view share hashes", async () => {
    expect(normalizeBlockSource("a\r\nb\r\n\n")).toBe("a\nb");
    await trustBlockSource("/v1", "dv.paragraph('ok')\r\n\r\n");
    expect(await isTrustedBlock("/v1", "dv.paragraph('ok')")).toBe(true);
    expect(await isTrustedBlock("/v1", "dv.paragraph('ok')\n")).toBe(true);
    expect(await isTrustedBlock("/v1", "dv.paragraph('changed')")).toBe(false);
    expect(await isTrustedBlock("/v2", "dv.paragraph('ok')")).toBe(false);
  });

  it("gates unapproved dataviewjs blocks while running non-gated processors immediately", async () => {
    let dvRuns = 0;
    let greetRuns = 0;
    let registryBumps = 0;
    const { host } = fakeHost({
      vaultPath: () => "/v1",
      onRegistryChanged: () => {
        registryBumps++;
      },
    });
    installHost(host);
    await loadPlugin(
      info({
        id: "dv-and-greet",
        code: `
          const { Plugin } = require("linnet");
          module.exports = class extends Plugin {
            onload() {
              this.registerMarkdownCodeBlockProcessor("dataviewjs", (src, el) => {
                globalThis.__dvHit(src, el);
              });
              this.registerMarkdownCodeBlockProcessor("greet", (src, el) => {
                globalThis.__greetHit(src, el);
              });
            }
          };
        `,
      }),
    );
    (globalThis as Record<string, unknown>).__dvHit = (src: string, el: StubEl) => {
      dvRuns++;
      el.textContent = "RAN:" + src;
    };
    (globalThis as Record<string, unknown>).__greetHit = (src: string, el: StubEl) => {
      greetRuns++;
      el.textContent = "HI:" + src;
    };

    // Non-gated processor executes synchronously without gating.
    const greetBox = makeStub();
    expect(renderPluginBlock("greet", "world", greetBox as unknown as HTMLElement, { notePath: "A.md" }, "err")).toBe(true);
    expect(greetRuns).toBe(1);
    expect(greetBox.textContent).toBe("HI:world");

    // Unapproved dataviewjs block renders the gate and does NOT execute.
    const dvBox = makeStub();
    expect(
      renderPluginBlock("dataviewjs", "dv.paragraph(1)", dvBox as unknown as HTMLElement, { notePath: "A.md" }, "err"),
    ).toBe(true);
    await flush();
    expect(dvRuns).toBe(0);
    expect(findClass(dvBox, "plugin-block-gate")).not.toBeNull();
    expect(loadTrustedBlockHashes("/v1")).toEqual([]);

    // Clicking "Run once" executes without storing a hash.
    findClass(dvBox, "plugin-block-once")!.click();
    expect(dvRuns).toBe(1);
    expect(dvBox.textContent).toBe("RAN:dv.paragraph(1)");
    expect(loadTrustedBlockHashes("/v1")).toEqual([]);

    // Rendering again still gates.
    const dvBox2 = makeStub();
    renderPluginBlock("dataviewjs", "dv.paragraph(1)", dvBox2 as unknown as HTMLElement, { notePath: "A.md" }, "err");
    await flush();
    expect(dvRuns).toBe(1);
    expect(findClass(dvBox2, "plugin-block-gate")).not.toBeNull();

    // Clicking "Run & trust" persists the hash, bumps trustRev + notifies host.
    const revBefore = trustedBlocksVersion();
    const bumpsBefore = registryBumps;
    findClass(dvBox2, "plugin-block-trust")!.click();
    await flush();
    expect(loadTrustedBlockHashes("/v1")).toHaveLength(1);
    expect(trustedBlocksVersion()).toBe(revBefore + 1);
    expect(registryBumps).toBe(bumpsBefore + 1);

    // Identical source (even in another note) now executes immediately without a gate.
    const dvBox3 = makeStub();
    renderPluginBlock("dataviewjs", "dv.paragraph(1)\n", dvBox3 as unknown as HTMLElement, { notePath: "B.md" }, "err");
    expect(dvRuns).toBe(2);
    expect(dvBox3.textContent).toBe("RAN:dv.paragraph(1)\n");
    expect(findClass(dvBox3, "plugin-block-gate")).toBeNull();

    // Edited source requires fresh approval.
    const editedBox = makeStub();
    renderPluginBlock("dataviewjs", "dv.paragraph(2)", editedBox as unknown as HTMLElement, { notePath: "B.md" }, "err");
    await flush();
    expect(dvRuns).toBe(2);
    expect(findClass(editedBox, "plugin-block-gate")).not.toBeNull();

    // Revoking clears stored hashes and increments trustRev; old block gates again.
    clearTrustedBlocks("/v1");
    expect(loadTrustedBlockHashes("/v1")).toEqual([]);
    expect(trustedBlocksVersion()).toBe(revBefore + 2);
    const afterRevoke = makeStub();
    renderPluginBlock("dataviewjs", "dv.paragraph(1)", afterRevoke as unknown as HTMLElement, { notePath: "A.md" }, "err");
    await flush();
    expect(dvRuns).toBe(2);
    expect(findClass(afterRevoke, "plugin-block-gate")).not.toBeNull();
  });
});

describe("ES module plugin loader and SHA-256 fallback", () => {
  it("wraps CommonJS exports, require('linnet'), and trailing comments into a working ES module", async () => {
    const { host } = fakeHost();
    installHost(host);
    const code = `
      const { Plugin } = require("linnet");
      exports.helper = (x) => x + 1;
      class Wrapped extends Plugin {}
      module.exports = Object.assign(Wrapped, { helper: exports.helper });
      // trailing comment without newline`;
    const wrapped = wrapPluginModule("wrap-test", code);
    expect(wrapped).toContain('globalThis.__linnetRequire("wrap-test", n)');
    expect(wrapped).toContain("// trailing comment without newline\nexport default module.exports;\n");

    const url = `data:text/javascript;base64,${Buffer.from(wrapped, "utf8").toString("base64")}`;
    await expect(import(/* @vite-ignore */ url)).rejects.toThrow(/host API is not available/);

    await loadPlugin(info({ id: "wrap-test", code }));
    expect(isLoaded("wrap-test")).toBe(true);
    await unloadPlugin("wrap-test");

    const exportsOnly = `
      const { Notice } = require("linnet");
      exports.onload = () => { new Notice("via-exports"); };
    `;
    const { host: host2, notices } = fakeHost();
    installHost(host2);
    await loadPlugin(info({ id: "exports-only", code: exportsOnly }));
    expect(notices).toEqual(["via-exports"]);

    const legacyCode = `
      const { Notice } = require("basalt");
      module.exports = class { onload() { new Notice("legacy-compat"); } };
    `;
    const { host: host3, notices: notices3 } = fakeHost();
    installHost(host3);
    await loadPlugin(info({ id: "legacy-compat", code: legacyCode }));
    expect(notices3).toEqual(["legacy-compat"]);
    expect((globalThis as Record<string, unknown>).__basaltRequire).toBe((globalThis as Record<string, unknown>).__linnetRequire);
  });

  it("uses loadPluginModule/revokePluginModule, handles reload cache-busting, and cancels cleanly mid-import", async () => {
    const seenLoads: { id: string; hash: string; seq: number }[] = [];
    const revoked: string[] = [];
    const { host } = fakeHost({
      loadPluginModule: async (p, hash, seq) => {
        seenLoads.push({ id: p.id, hash, seq });
        const wrapped = `${wrapPluginModule(p.id, p.code)}// seq:${seq}\n`;
        return `data:text/javascript;base64,${Buffer.from(wrapped, "utf8").toString("base64")}`;
      },
      revokePluginModule: (id) => {
        revoked.push(id);
      },
    });
    installHost(host);

    const code = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() { globalThis.__modRuns = (globalThis.__modRuns ?? 0) + 1; }
      };
    `;
    (globalThis as Record<string, unknown>).__modRuns = 0;
    const expectedHash = sha256Hex(code);

    await loadPlugin(info({ id: "mod", code }));
    await unloadPlugin("mod");
    await loadPlugin(info({ id: "mod", code }));
    await unloadPlugin("mod");

    expect(seenLoads).toHaveLength(2);
    expect(seenLoads[0].id).toBe("mod");
    expect(seenLoads[0].hash).toBe(expectedHash);
    expect(seenLoads[1].hash).toBe(expectedHash);
    expect(seenLoads[1].seq).toBeGreaterThan(seenLoads[0].seq);
    expect(revoked).toEqual(["mod", "mod"]);
    expect((globalThis as Record<string, unknown>).__modRuns).toBe(2);

    // Cache-buster query param helper adds ?v=<seq> for scheme/http URLs and skips blob:/data:.
    expect(appendReloadVersion("linnet-plugin://localhost/mod/abc.js", 3)).toBe("linnet-plugin://localhost/mod/abc.js?v=3");
    expect(appendReloadVersion("/api/plugin/mod/abc.js", 4)).toBe("/api/plugin/mod/abc.js?v=4");
    expect(appendReloadVersion("http://linnet-plugin.localhost/mod/abc.js?x=1", 5)).toBe(
      "http://linnet-plugin.localhost/mod/abc.js?x=1&v=5",
    );
    expect(appendReloadVersion("blob:http://localhost/123", 6)).toBe("blob:http://localhost/123");
    expect(appendReloadVersion("data:text/javascript;base64,QQ==", 7)).toBe("data:text/javascript;base64,QQ==");

    // Cancelling mid-import leaves nothing loaded, never calls onload, and revokes cleanly.
    let resolveUrl = (_u: string) => {};
    let enteredMid = false;
    const midRevoked: string[] = [];
    installHost(
      fakeHost({
        loadPluginModule: () => new Promise<string>((r) => (resolveUrl = r)),
        revokePluginModule: (id) => {
          midRevoked.push(id);
        },
      }).host,
    );
    const midCode = `
      const { Plugin } = require("linnet");
      module.exports = class extends Plugin {
        onload() { globalThis.__midOnload = true; }
      };
    `;
    (globalThis as Record<string, unknown>).__midOnload = false;
    const loadingMid = loadPlugin(info({ id: "mid", code: midCode })).then(() => {
      enteredMid = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    await unloadPlugin("mid");
    const wrappedMid = wrapPluginModule("mid", midCode);
    resolveUrl(`data:text/javascript;base64,${Buffer.from(wrappedMid, "utf8").toString("base64")}`);
    await loadingMid;
    expect(enteredMid).toBe(true);
    expect(isLoaded("mid")).toBe(false);
    expect((globalThis as Record<string, unknown>).__midOnload).toBe(false);
    expect(midRevoked).toEqual(["mid"]);
  });

  it("pure-JS sha256Hex and codeHash fallback match NIST vectors and WebCrypto", async () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const utf8Sample = "é—🚀 linnet plugin code";
    const subtleHash = await codeHash(utf8Sample);
    expect(sha256Hex(utf8Sample)).toBe(subtleHash);

    vi.stubGlobal("crypto", {});
    try {
      expect(await codeHash(utf8Sample)).toBe(subtleHash);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
