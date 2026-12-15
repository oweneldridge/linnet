// The general pasteboard, through stdin and stdout only: "save" prints every item's types and data as base64,
// "restore" puts that back, and "set" puts { text, html } on it with nothing else.
ObjC.import("AppKit");
function run(argv) {
  const [mode] = argv;
  const pb = $.NSPasteboard.generalPasteboard;
  const input = () => $.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, $.NSUTF8StringEncoding).js;
  if (mode === "save") {
    const items = [];
    const all = pb.pasteboardItems;
    for (let i = 0; i < all.count; i++) {
      const item = all.objectAtIndex(i);
      const out = {};
      for (let j = 0; j < item.types.count; j++) {
        const type = item.types.objectAtIndex(j).js;
        const data = item.dataForType(type);
        // A promise the app that copied it can no longer keep comes back empty.
        if (!data.isNil()) out[type] = data.base64EncodedStringWithOptions(0).js;
      }
      items.push(out);
    }
    return JSON.stringify(items);
  }
  if (mode === "restore") {
    const items = JSON.parse(input());
    pb.clearContents;
    const objects = $.NSMutableArray.array;
    for (const saved of items) {
      const item = $.NSPasteboardItem.alloc.init;
      for (const [type, data] of Object.entries(saved)) item.setDataForType($.NSData.alloc.initWithBase64EncodedStringOptions(data, 0), type);
      objects.addObject(item);
    }
    if (items.length && !pb.writeObjects(objects)) throw new Error("the pasteboard refused the saved items");
    return "";
  }
  if (mode === "set") {
    const { text, html } = JSON.parse(input());
    pb.clearContents;
    if (html !== undefined && !pb.setStringForType(html, "public.html")) throw new Error("the pasteboard refused the HTML");
    if (!pb.setStringForType(text, "public.utf8-plain-text")) throw new Error("the pasteboard refused the text");
    return "";
  }
  throw new Error(`no clipboard mode "${mode}"`);
}
