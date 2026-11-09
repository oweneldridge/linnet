// Presses one button, by its label, in the dialog on top of the fixture's window. With no label it lists the labels.
// AXPress goes to that element and nowhere else, so no key is sent. Prints JSON: button labels only, no note text.
function run(argv) {
  const [suffix, label] = argv;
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
  const title = (el) => {
    try {
      return String(el.title() || "").trim();
    } catch (e) {
      return "";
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
  const say = (o) => JSON.stringify(o);

  const windows = proc.windows().filter((w) => {
    const t = String(w.name() || "");
    return t === suffix || t.endsWith(" - " + suffix);
  });
  if (windows.length !== 1) return say({ error: `${windows.length} fixture windows are open, not 1` });
  const area = webArea(windows[0], 0);
  if (!area) return say({ error: "can't see the page in the fixture window" });
  const dialogs = kids(area).filter((k) => classes(k).includes("modal-container"));
  if (!dialogs.length) return say({ error: "no dialog is open" });

  const buttons = [];
  const collect = (el, depth) => {
    if (role(el) === "AXButton") buttons.push(el);
    if (depth < 12) for (const k of kids(el)) collect(k, depth + 1);
  };
  collect(dialogs[dialogs.length - 1], 0);
  const labels = buttons.map(title);
  if (label === undefined) return say({ labels });
  const hits = buttons.filter((_, i) => labels[i] === label);
  if (hits.length !== 1) return say({ labels });
  hits[0].actions.byName("AXPress").perform();
  return say({ pressed: true });
}
