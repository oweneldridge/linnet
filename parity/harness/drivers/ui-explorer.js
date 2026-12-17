// Reads visible file explorer folders and files from the accessibility tree.
// Prints JSON `{ items: [...] }` or `{ error: "..." }`. Read-only: sends no keys, clicks, or pointer events.
function run(argv) {
  const [suffix] = argv;
  const proc = Application("System Events").processes.byName("Obsidian");
  try {
    proc.attributes.byName("AXManualAccessibility").value = true;
  } catch (e) {}
  const kids = (el) => {
    try {
      return el.uiElements();
    } catch (e) {
      return [];
    }
  };
  const role = (el) => {
    try {
      return el.role();
    } catch (e) {
      return "";
    }
  };
  const classes = (el) => {
    try {
      return String(el.attributes.byName("AXDOMClassList").value() || "").split(",");
    } catch (e) {
      return [];
    }
  };
  const webArea = (el, depth) => {
    if (role(el) === "AXWebArea") return el;
    if (depth > 12) return null;
    for (const k of kids(el)) {
      const found = webArea(k, depth + 1);
      if (found) return found;
    }
    return null;
  };
  const findByClass = (el, target, depth) => {
    if (classes(el).includes(target)) return el;
    if (depth > 25) return null;
    for (const k of kids(el)) {
      const found = findByClass(k, target, depth + 1);
      if (found) return found;
    }
    return null;
  };
  const staticTexts = (el, depth, out = []) => {
    if (depth > 8) return out;
    if (role(el) === "AXStaticText") {
      let t = "";
      try {
        t = String(el.value() ?? "").replace(/\u200b/g, "");
      } catch (e) {}
      if (t) out.push(t);
      return out;
    }
    for (const k of kids(el)) staticTexts(k, depth + 1, out);
    return out;
  };
  const rectOf = (el) => {
    try {
      const p = el.position();
      const s = el.size();
      return { x: p[0], y: p[1], w: s[0], h: s[1] };
    } catch (e) {
      return { x: 0, y: 0, w: 0, h: 0 };
    }
  };

  const windows = proc.windows().filter((w) => {
    const t = String(w.name() || "");
    return t === suffix || t.endsWith(" - " + suffix);
  });
  if (windows.length !== 1) return JSON.stringify({ error: `${windows.length} fixture windows are open, not 1` });
  const area = webArea(windows[0], 0);
  if (!area) return JSON.stringify({ error: "can't see the page in the fixture window" });
  const nav = findByClass(area, "nav-files-container", 0);
  if (!nav) return JSON.stringify({ error: "no file explorer in the fixture window" });

  const items = [];
  const isCollapsed = (titleEl, parentClasses) => {
    if (classes(titleEl).includes("is-collapsed") || parentClasses.includes("is-collapsed")) return true;
    const iconEl = findByClass(titleEl, "collapse-icon", 0);
    return iconEl ? classes(iconEl).includes("is-collapsed") : false;
  };
  const contentX = (titleEl, contentClass) => {
    const contentEl = findByClass(titleEl, contentClass, 0);
    const r = rectOf(contentEl ?? titleEl);
    return r.w > 0 ? r.x : rectOf(titleEl).x;
  };
  const emitFile = (titleEl, parentClasses, prefix) => {
    const c = classes(titleEl);
    const contentEl = findByClass(titleEl, "nav-file-title-content", 0);
    const tagEl = findByClass(titleEl, "nav-file-tag", 0);
    const stem = staticTexts(contentEl ?? titleEl, 0).join("").trim();
    if (!stem) return;
    const ext = tagEl ? staticTexts(tagEl, 0).join("").trim().toLowerCase() : "";
    const name = ext ? `${stem}.${ext}` : /\.md$/i.test(stem) ? stem : `${stem}.md`;
    const r = rectOf(titleEl);
    items.push({
      path: `${prefix}${name}`,
      kind: "file",
      selected: c.includes("is-selected") || parentClasses.includes("is-selected"),
      active: c.includes("is-active") || parentClasses.includes("is-active"),
      ...r,
    });
  };
  const emitFolder = (titleEl, parentClasses, prefix) => {
    const contentEl = findByClass(titleEl, "nav-folder-title-content", 0);
    const name = staticTexts(contentEl ?? titleEl, 0).join("").trim();
    if (!name) return null;
    const collapsed = isCollapsed(titleEl, parentClasses);
    const r = rectOf(titleEl);
    items.push({
      path: `${prefix}${name}`,
      kind: "folder",
      collapsed,
      ...r,
    });
    return { prefix: `${prefix}${name}/`, collapsed };
  };
  const walkChildren = (el, basePrefix, depth) => {
    if (depth > 20) return;
    let pendingFolder = null;
    const flatStack = [];
    const activePrefix = (cx) => {
      while (flatStack.length && cx > 0 && cx <= flatStack[flatStack.length - 1].cx + 4) {
        flatStack.pop();
      }
      return flatStack.length ? flatStack[flatStack.length - 1].prefix : basePrefix;
    };
    for (const k of kids(el)) {
      const c = classes(k);
      if (c.includes("nav-folder") && !c.includes("nav-folder-title") && !c.includes("nav-folder-children")) {
        pendingFolder = null;
        flatStack.length = 0;
        const titleEl = findByClass(k, "nav-folder-title", 0);
        const info = titleEl ? emitFolder(titleEl, c, basePrefix) : null;
        const childrenEl = findByClass(k, "nav-folder-children", 0);
        if (childrenEl && info) walkChildren(childrenEl, info.prefix, depth + 1);
      } else if (c.includes("nav-folder-title")) {
        const cx = contentX(k, "nav-folder-title-content");
        const info = emitFolder(k, c, activePrefix(cx));
        pendingFolder = info ? info.prefix : null;
        if (info && !info.collapsed && cx > 0) flatStack.push({ prefix: info.prefix, cx });
      } else if (c.includes("nav-folder-children")) {
        if (pendingFolder) walkChildren(k, pendingFolder, depth + 1);
        pendingFolder = null;
        flatStack.length = 0;
      } else if (c.includes("nav-file") && !c.includes("nav-file-title")) {
        pendingFolder = null;
        flatStack.length = 0;
        const titleEl = findByClass(k, "nav-file-title", 0);
        if (titleEl) emitFile(titleEl, c, basePrefix);
      } else if (c.includes("nav-file-title")) {
        pendingFolder = null;
        const cx = contentX(k, "nav-file-title-content");
        emitFile(k, c, activePrefix(cx));
      } else {
        pendingFolder = null;
        walkChildren(k, activePrefix(0), depth + 1);
      }
    }
  };
  walkChildren(nav, "", 0);
  return JSON.stringify({ items });
}
