// Guarded pointer helper for Obsidian's fixture window: click, option-click, option-drag.
// Checks screen unlock, frontmost Obsidian, single-vault fixture windows, and window bounds before any CGEvent.
ObjC.import("CoreGraphics");
ObjC.import("Foundation");

function run(argv) {
  const [suffix, mode, x1s, y1s, x2s, y2s] = argv;
  if (!["click", "option-click", "option-drag"].includes(mode)) {
    return JSON.stringify({ error: `unknown mouse mode "${mode}"` });
  }
  const x1 = Number(x1s);
  const y1 = Number(y1s);
  const x2 = mode === "option-drag" ? Number(x2s) : x1;
  const y2 = mode === "option-drag" ? Number(y2s) : y1;
  if (![x1, y1, x2, y2].every(Number.isFinite)) {
    return JSON.stringify({ error: "mouse coordinates must be finite numbers" });
  }

  const sess = ObjC.castRefToObject($.CGSessionCopyCurrentDictionary());
  if (ObjC.unwrap(sess.objectForKey("CGSSessionScreenIsLocked")) === true) {
    return JSON.stringify({ error: "the screen is locked. Unlock it and leave it unlocked for the run", halt: true });
  }

  const se = Application("System Events");
  let frontApp = "";
  try {
    frontApp = String(se.processes.whose({ frontmost: true }).name()[0] || "");
  } catch (e) {}
  if (frontApp !== "Obsidian") {
    return JSON.stringify({ error: `the frontmost app is ${frontApp}, not Obsidian`, halt: true });
  }

  const obs = se.processes.byName("Obsidian");
  let wins = [];
  try {
    wins = obs.windows();
  } catch (e) {}
  if (!wins.length) {
    return JSON.stringify({ error: "Obsidian shows no windows", halt: true });
  }
  let fxWin = null;
  for (const w of wins) {
    const t = String(w.name() || "");
    if (!(t === suffix || t.endsWith(" - " + suffix))) {
      return JSON.stringify({ error: "an Obsidian window other than the fixture is open", halt: true });
    }
    fxWin = w;
  }

  const [wx, wy] = fxWin.position();
  const [ww, wh] = fxWin.size();
  const inside = (x, y) => x >= wx && x <= wx + ww && y >= wy && y <= wy + wh;
  if (!inside(x1, y1) || !inside(x2, y2)) {
    return JSON.stringify({ error: `coordinates (${x1},${y1})..(${x2},${y2}) lie outside the fixture window` });
  }

  const post = (ev) => {
    $.CGEventPost($.kCGHIDEventTap, ev);
  };
  const postMouse = (type, x, y, flags) => {
    const ev = $.CGEventCreateMouseEvent(null, type, $.CGPointMake(x, y), $.kCGMouseButtonLeft);
    if (flags) $.CGEventSetFlags(ev, flags);
    post(ev);
  };
  const postKey = (code, down) => {
    const ev = $.CGEventCreateKeyboardEvent(null, code, down);
    post(ev);
  };

  const withAlt = mode !== "click";
  const flags = withAlt ? $.kCGEventFlagMaskAlternate : 0;
  try {
    if (withAlt) {
      postKey(58, true);
      delay(0.03);
    }
    postMouse($.kCGEventMouseMoved, x1, y1, flags);
    delay(0.03);
    postMouse($.kCGEventLeftMouseDown, x1, y1, flags);
    if (mode === "option-drag") {
      delay(0.04);
      const steps = 5;
      for (let i = 1; i <= steps; i++) {
        const ix = x1 + ((x2 - x1) * i) / steps;
        const iy = y1 + ((y2 - y1) * i) / steps;
        postMouse($.kCGEventLeftMouseDragged, ix, iy, flags);
        delay(0.02);
      }
    } else {
      delay(0.03);
    }
    postMouse($.kCGEventLeftMouseUp, x2, y2, flags);
    delay(0.03);
  } finally {
    if (withAlt) postKey(58, false);
  }
  return JSON.stringify({ ok: true });
}
