// Reading view's visible text, from the accessibility tree. Prints JSON. Reads only: no keys, no devtools.
function run(argv) {
  const proc = Application("System Events").processes.byName("Obsidian");
  try {
    proc.attributes.byName("AXManualAccessibility").value = true;
  } catch (e) {}
  delay(0.5);
  const classes = (el) => {
    try {
      return String(el.attributes.byName("AXDOMClassList").value() || "").split(",");
    } catch (e) {
      return [];
    }
  };
  const kids = (el) => {
    try {
      return el.uiElements();
    } catch (e) {
      return [];
    }
  };
  const views = [];
  const find = (el, depth) => {
    if (depth > 30) return;
    if (classes(el).includes("markdown-preview-view")) return void views.push(el);
    for (const k of kids(el)) find(k, depth + 1);
  };
  find(proc.windows[0], 0);
  if (argv[0] === "count") return JSON.stringify({ views: views.length });
  if (views.length !== 1) return JSON.stringify({ error: `${views.length} Reading views on screen` });
  const runs = [];
  const walk = (el) => {
    // The note's name above the text isn't the note, and Basalt has no such line.
    if (classes(el).some((c) => c === "inline-title" || c === "metadata-container")) return;
    let role = "";
    try {
      role = el.role();
    } catch (e) {}
    if (role === "AXStaticText") {
      const [x, y] = el.position();
      const [w, h] = el.size();
      runs.push({ text: String(el.value() ?? ""), x, y, w, h });
    }
    // A table lists its cells under rows, columns and a header too. Rows alone read each cell once.
    if (role === "AXColumn") return;
    const inner = kids(el);
    const rows = role === "AXTable" ? inner.filter((k) => k.role() === "AXRow") : inner;
    for (const k of rows) walk(k);
  };
  walk(views[0]);
  return JSON.stringify({ runs });
}
