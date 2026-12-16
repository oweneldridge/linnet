// Reads the active editor's .cm-content box and .cm-line text runs from the accessibility tree.
// Prints JSON `{ box, lines }` or `{ error: "..." }`. Read-only: sends no keys, clicks, or pointer events.
ObjC.import("AppKit");

function run(argv) {
  const [suffix] = argv;
  const measureFont = $.NSFont.systemFontOfSize(16);
  const measureAttrs = $.NSDictionary.dictionaryWithObjectForKey(measureFont, $.NSFontAttributeName);
  const charXs = (text, x, w) => {
    if (!text.length || text.length > 500 || !(w > 0)) return null;
    const total = $(text).sizeWithAttributes(measureAttrs).width;
    if (!(total > 0)) return null;
    const xs = [x];
    for (let i = 1; i < text.length; i++) {
      const pre = $(text.slice(0, i)).sizeWithAttributes(measureAttrs).width;
      xs.push(Number((x + (w * pre) / total).toFixed(2)));
    }
    xs.push(x + w);
    return xs;
  };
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
  const findContent = (el, depth) => {
    if (classes(el).includes("cm-content")) return el;
    if (depth > 25) return null;
    for (const k of kids(el)) {
      const found = findContent(k, depth + 1);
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
  const content = findContent(area, 0);
  if (!content) return JSON.stringify({ error: "no editor content in the fixture window" });

  let pos = [0, 0];
  let size = [0, 0];
  try {
    pos = content.position();
    size = content.size();
  } catch (e) {}
  const box = { x: pos[0], y: pos[1], w: size[0], h: size[1] };

  const lines = [];
  const collectRuns = (el, depth, runs) => {
    if (depth > 10) return;
    if (role(el) === "AXStaticText") {
      let text = "";
      let rpos = [0, 0];
      let rsize = [0, 0];
      try {
        text = String(el.value() ?? "").replace(/\u200b/g, "");
        rpos = el.position();
        rsize = el.size();
      } catch (e) {}
      if (text.length > 0 && rsize[0] > 0) {
        const xs = charXs(text, rpos[0], rsize[0]);
        runs.push(xs ? { text, x: rpos[0], y: rpos[1], w: rsize[0], h: rsize[1], xs } : { text, x: rpos[0], y: rpos[1], w: rsize[0], h: rsize[1] });
      }
      return;
    }
    for (const k of kids(el)) collectRuns(k, depth + 1, runs);
  };
  const walkLines = (el, depth) => {
    if (depth > 10) return;
    if (classes(el).includes("cm-line")) {
      let lpos = [0, 0];
      let lsize = [0, 0];
      try {
        lpos = el.position();
        lsize = el.size();
      } catch (e) {}
      const runs = [];
      collectRuns(el, 0, runs);
      lines.push({ x: lpos[0], y: lpos[1], w: lsize[0], h: lsize[1], runs });
      return;
    }
    for (const k of kids(el)) walkLines(k, depth + 1);
  };
  walkLines(content, 0);
  return JSON.stringify({ box, lines });
}
