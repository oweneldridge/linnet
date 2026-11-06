// Whether the screen is locked. Prints JSON. A locked Mac shows System Events no windows and no frontmost app.
ObjC.import("CoreGraphics");
ObjC.import("Foundation");
function run() {
  const d = ObjC.castRefToObject($.CGSessionCopyCurrentDictionary());
  return JSON.stringify({ locked: ObjC.unwrap(d.objectForKey("CGSSessionScreenIsLocked")) === true });
}
