// What sits on top of the page in each Obsidian window, from the accessibility tree.
// Prints JSON: class names, roles and window layers only, so no note's words reach a log. Sends no keys.
ObjC.import("CoreGraphics");
ObjC.import("Foundation");
function run() {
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
      return String(el.attributes.byName("AXDOMClassList").value() || "");
    } catch (e) {
      return "";
    }
  };
  // The page hangs off a short chain of native views. Stopping at its top level takes under a second; the whole tree takes 14.
  const webArea = (el, depth) => {
    if (role(el) === "AXWebArea") return el;
    if (depth > 12) return null;
    for (const k of kids(el)) {
      const found = webArea(k, depth + 1);
      if (found) return found;
    }
    return null;
  };
  const windows = proc.windows().map((w) => {
    let minimized = false;
    try {
      minimized = w.attributes.byName("AXMinimized").value() === true;
    } catch (e) {}
    const area = webArea(w, 0);
    return { minimized, sheet: kids(w).some((k) => role(k) === "AXSheet"), top: area ? kids(area).map(classes) : null };
  });
  // A native menu is a window of its own above layer 0. The accessibility tree shows one only some of the time.
  const onScreen = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID)));
  const menus = onScreen.filter((w) => w.kCGWindowOwnerName === "Obsidian" && w.kCGWindowLayer !== 0).length;
  return JSON.stringify({ windows, menus });
}
