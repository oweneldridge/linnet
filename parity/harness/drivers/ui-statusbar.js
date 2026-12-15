// Reads the fixture window's status bar items from the accessibility tree.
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
    if (depth > 20) return null;
    for (const k of kids(el)) {
      const found = findByClass(k, target, depth + 1);
      if (found) return found;
    }
    return null;
  };

  const windows = proc.windows().filter((w) => {
    const t = String(w.name() || "");
    return t === suffix || t.endsWith(" - " + suffix);
  });
  if (windows.length !== 1) return JSON.stringify({ error: `${windows.length} fixture windows are open, not 1` });
  const area = webArea(windows[0], 0);
  if (!area) return JSON.stringify({ error: "can't see the page in the fixture window" });
  const bar = findByClass(area, "status-bar", 0);
  if (!bar) return JSON.stringify({ error: "no status bar in the fixture window" });

  const items = [];
  const collect = (el, depth) => {
    if (depth > 12) return;
    if (role(el) === "AXStaticText") {
      let text = "";
      try {
        text = String(el.value() ?? "");
      } catch (e) {}
      text = text.replace(/\u200b/g, "").replace(/\s+/g, " ").trim();
      if (text) items.push(text);
      return;
    }
    for (const k of kids(el)) collect(k, depth + 1);
  };
  collect(bar, 0);
  return JSON.stringify({ items });
}
