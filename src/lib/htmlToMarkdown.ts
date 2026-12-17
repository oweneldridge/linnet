// Converts pasted HTML into Obsidian-flavored Markdown using DOMParser.
// Keeps plain text unescaped (Obsidian leaves Markdown syntax characters as typed).

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "TITLE", "HEAD"]);
const SEMANTIC_TAGS = new Set([
  "H1", "H2", "H3", "H4", "H5", "H6",
  "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "CODE",
  "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "TD", "TH",
  "A", "IMG", "HR", "STRONG", "EM", "DEL", "S", "STRIKE", "MARK", "SUB", "SUP",
]);
const BLOCK_TAGS = new Set([
  "P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV",
  "FIGURE", "FIGCAPTION", "ADDRESS", "DETAILS", "SUMMARY",
  "H1", "H2", "H3", "H4", "H5", "H6",
  "UL", "OL", "BLOCKQUOTE", "PRE", "TABLE", "HR",
]);

function collapseAsciiSpace(s: string): string {
  return s.replace(/[ \t\r\n]+/g, " ");
}

function styleProp(el: Element, prop: string): string {
  const raw = el.getAttribute("style");
  if (!raw) return "";
  const want = prop.toLowerCase();
  for (const part of raw.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    if (part.slice(0, colon).trim().toLowerCase() === want) return part.slice(colon + 1).trim().toLowerCase();
  }
  return "";
}

function isBoldEl(el: Element): boolean {
  const tag = el.tagName;
  const fw = styleProp(el, "font-weight");
  if (fw) {
    if (fw === "bold" || fw === "bolder") return true;
    const n = Number(fw);
    if (Number.isFinite(n)) return n >= 600;
    if (fw === "normal" || fw === "lighter") return false;
  }
  return tag === "B" || tag === "STRONG";
}

function isItalicEl(el: Element): boolean {
  const tag = el.tagName;
  const fs = styleProp(el, "font-style");
  if (fs) {
    if (fs === "italic" || fs === "oblique") return true;
    if (fs === "normal") return false;
  }
  return tag === "I" || tag === "EM";
}

function isEditorCodeWrapper(body: HTMLElement): boolean {
  const first = body.children.length === 1 ? body.children[0] : body;
  const ff = styleProp(first, "font-family");
  const ws = styleProp(first, "white-space");
  const looksMono = /\b(monospace|menlo|monaco|consolas|courier|jetbrains|fira\s*code|sf\s*mono|source\s*code)\b/i.test(ff);
  if (!looksMono || !ws.startsWith("pre")) return false;
  for (const el of body.querySelectorAll("*")) {
    if (SEMANTIC_TAGS.has(el.tagName)) return false;
  }
  return true;
}

/** True when pasted HTML carries meaningful structure or inline formatting beyond plain text. */
export function pastedHtmlMatters(html: string): boolean {
  if (!html || !html.trim()) return false;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const body = doc.body;
  if (!body) return false;
  if (isEditorCodeWrapper(body)) return false;

  for (const el of body.querySelectorAll("*")) {
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) continue;
    if (tag === "A") {
      if (el.getAttribute("href")) return true;
      continue;
    }
    if (tag === "IMG") {
      if (el.getAttribute("src")) return true;
      continue;
    }
    if (SEMANTIC_TAGS.has(tag)) return true;
    if (isBoldEl(el) || isItalicEl(el)) return true;
  }
  return false;
}

function isSafeUrl(raw: string): boolean {
  const cleaned = raw.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  return !cleaned.startsWith("javascript:") && !cleaned.startsWith("vbscript:") && !cleaned.startsWith("data:text/html");
}

function encodeLinkUrl(raw: string): string {
  return raw.trim().replace(/ /g, "%20").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function maxBacktickRun(s: string): number {
  let max = 0;
  let cur = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 96) {
      cur++;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

function wrapInlineCode(raw: string): string {
  const text = collapseAsciiSpace(raw);
  if (!text) return "";
  const fence = "`".repeat(maxBacktickRun(text) + 1);
  const needsPad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text));
  return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function wrapMarker(inner: string, open: string, close = open): string {
  if (!inner) return "";
  let lead = 0;
  while (lead < inner.length && inner[lead] === " ") lead++;
  let trail = inner.length;
  while (trail > lead && inner[trail - 1] === " ") trail--;
  const core = inner.slice(lead, trail);
  if (!core) return inner.slice(0, lead);
  return `${inner.slice(0, lead)}${open}${core}${close}${inner.slice(trail)}`;
}

function preRawText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  const tag = el.tagName;
  if (SKIP_TAGS.has(tag)) return "";
  if (tag === "BR") return "\n";
  if (tag === "DIV" || tag === "P") {
    let inner = "";
    for (const child of el.childNodes) inner += preRawText(child);
    return inner.endsWith("\n") ? inner : inner + "\n";
  }
  let out = "";
  for (const child of el.childNodes) out += preRawText(child);
  return out;
}

function preLang(el: Element): string {
  const check = (node: Element | null) => {
    const cls = node?.getAttribute("class") ?? "";
    const m = /(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)/i.exec(cls);
    return m ? m[1] : "";
  };
  return check(el) || check(el.querySelector("code"));
}

function convertPre(el: Element): string {
  let code = preRawText(el);
  if (code.endsWith("\n")) code = code.slice(0, -1);
  const lang = preLang(el);
  const fence = "`".repeat(Math.max(3, maxBacktickRun(code) + 1));
  return code ? `${fence}${lang}\n${code}\n${fence}` : `${fence}${lang}\n${fence}`;
}

function inlineText(nodes: Iterable<Node>, inTable: boolean): string {
  let out = "";
  for (const node of nodes) out += convertInlineNode(node, inTable);
  return out;
}

function convertInlineNode(node: Node, inTable: boolean): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return collapseAsciiSpace(node.textContent ?? "");
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  const tag = el.tagName;
  if (SKIP_TAGS.has(tag)) return "";
  if (tag === "BR") return inTable ? "<br>" : "\n";
  if (tag === "HR") return inTable ? " " : "---";
  if (tag === "PRE") return inTable ? collapseAsciiSpace(el.textContent ?? "") : convertPre(el);
  if (tag === "CODE") return wrapInlineCode(el.textContent ?? "");
  if (tag === "IMG") {
    const src = el.getAttribute("src") ?? "";
    if (!src || !isSafeUrl(src)) return "";
    const alt = collapseAsciiSpace(el.getAttribute("alt") ?? "").trim();
    return `![${alt}](${encodeLinkUrl(src)})`;
  }
  if (tag === "A") {
    const inner = inlineText(el.childNodes, inTable);
    const href = el.getAttribute("href");
    if (!href || !href.trim() || !isSafeUrl(href)) return inner;
    let lead = 0;
    while (lead < inner.length && inner[lead] === " ") lead++;
    let trail = inner.length;
    while (trail > lead && inner[trail - 1] === " ") trail--;
    const label = inner.slice(lead, trail);
    const title = el.getAttribute("title")?.trim();
    const url = encodeLinkUrl(href) + (title ? ` "${title.replace(/"/g, '\\"')}"` : "");
    return `${inner.slice(0, lead)}[${label}](${url})${inner.slice(trail)}`;
  }
  if (tag === "TABLE") {
    if (inTable) return flattenTableForCell(el);
    return convertTable(el);
  }
  if (tag === "INPUT" && (el as HTMLInputElement).type === "checkbox") {
    return (el as HTMLInputElement).checked ? "[x] " : "[ ] ";
  }

  let out = inlineText(el.childNodes, inTable);
  const bold = isBoldEl(el);
  const italic = isItalicEl(el);
  if (tag === "DEL" || tag === "S" || tag === "STRIKE") out = wrapMarker(out, "~~");
  if (tag === "MARK") out = wrapMarker(out, "==");
  if (italic && bold) {
    out = wrapMarker(out, "***");
  } else if (bold) {
    out = wrapMarker(out, "**");
  } else if (italic) {
    out = wrapMarker(out, "*");
  }
  return out;
}

function trimAsciiSpaces(s: string): string {
  let a = 0;
  while (a < s.length && s[a] === " ") a++;
  let b = s.length;
  while (b > a && s[b - 1] === " ") b--;
  return s.slice(a, b);
}

function tidyInlineSpaces(s: string): string {
  return trimAsciiSpaces(s);
}

function flattenTableForCell(table: Element): string {
  const parts: string[] = [];
  for (const child of table.children) {
    if (child.tagName === "CAPTION" || !["THEAD", "TBODY", "TFOOT", "TR", "COLGROUP", "COL"].includes(child.tagName)) {
      const text = tidyInlineSpaces(inlineText([child], true)).replace(/\|/g, "\\|");
      if (text) parts.push(text);
    }
  }
  for (const node of table.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = tidyInlineSpaces(collapseAsciiSpace(node.textContent ?? "")).replace(/\|/g, "\\|");
      if (t) parts.push(t);
    }
  }
  for (const tr of ownTableRows(table)) {
    const cells: string[] = [];
    for (const child of tr.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const t = tidyInlineSpaces(collapseAsciiSpace(child.textContent ?? "")).replace(/\|/g, "\\|");
        if (t) cells.push(t);
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as Element;
        const text =
          el.tagName === "TD" || el.tagName === "TH"
            ? tidyInlineSpaces(convertCellContent(el)).replace(/\|/g, "\\|")
            : tidyInlineSpaces(inlineText([el], true)).replace(/\|/g, "\\|");
        if (text) cells.push(text);
      }
    }
    if (cells.length) parts.push(cells.join(" "));
  }
  return parts.join("<br>");
}

function ownTableRows(table: Element): Element[] {
  const rows: Element[] = [];
  const visit = (el: Element) => {
    for (const child of el.children) {
      if (child.tagName === "TABLE") continue;
      if (child.tagName === "TR") rows.push(child);
      else visit(child);
    }
  };
  visit(table);
  return rows;
}

function cellAlign(cell: Element): "left" | "center" | "right" | "" {
  const a = (cell.getAttribute("align") || styleProp(cell, "text-align")).toLowerCase();
  if (a === "left" || a === "center" || a === "right") return a;
  return "";
}

function delimCell(align: "left" | "center" | "right" | ""): string {
  if (align === "left") return ":---";
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  return "---";
}

function convertTable(table: Element): string {
  const captions: string[] = [];
  const strayBlocks: string[] = [];
  for (const child of table.children) {
    if (child.tagName === "CAPTION") {
      const cap = convertBlocks(child.childNodes).trim();
      if (cap) captions.push(cap);
    } else if (!["THEAD", "TBODY", "TFOOT", "TR", "COLGROUP", "COL"].includes(child.tagName)) {
      const t = convertBlocks([child]).trim();
      if (t) strayBlocks.push(t);
    }
  }
  for (const node of table.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = trimAsciiSpaces(collapseAsciiSpace(node.textContent ?? ""));
      if (t) strayBlocks.push(t);
    }
  }

  const trs = ownTableRows(table);
  const matrix: string[][] = [];
  const aligns: ("left" | "center" | "right" | "")[] = [];
  let maxCols = 0;

  for (let r = 0; r < trs.length; r++) {
    const tr = trs[r];
    const row: string[] = [];
    for (const node of tr.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        const t = trimAsciiSpaces(collapseAsciiSpace(node.textContent ?? ""));
        if (t) strayBlocks.push(t);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const cell = node as Element;
      if (cell.tagName !== "TH" && cell.tagName !== "TD") {
        const t = convertBlocks([cell]).trim();
        if (t) strayBlocks.push(t);
        continue;
      }
      const spanRaw = parseInt(cell.getAttribute("colspan") ?? "1", 10);
      const span = Number.isFinite(spanRaw) && spanRaw > 1 ? Math.min(spanRaw, 64) : 1;
      const text = tidyInlineSpaces(convertCellContent(cell)).replace(/\|/g, "\\|");
      if (r === 0 && !aligns[row.length]) aligns[row.length] = cellAlign(cell);
      row.push(text);
      for (let k = 1; k < span; k++) {
        if (r === 0 && !aligns[row.length]) aligns[row.length] = "";
        row.push("");
      }
    }
    if (row.length > maxCols) maxCols = row.length;
    matrix.push(row);
  }

  const parts: string[] = [];
  if (captions.length) parts.push(captions.join("\n\n"));
  if (matrix.length && maxCols > 0) {
    const pad = (row: string[]) => {
      const cells = [...row];
      while (cells.length < maxCols) cells.push("");
      return `| ${cells.join(" | ")} |`;
    };
    const header = pad(matrix[0]);
    const delim = `| ${Array.from({ length: maxCols }, (_, i) => delimCell(aligns[i] ?? "")).join(" | ")} |`;
    const body = matrix.slice(1).map(pad);
    parts.push([header, delim, ...body].join("\n"));
  }
  if (strayBlocks.length) parts.push(strayBlocks.join("\n\n"));
  return parts.join("\n\n");
}

function convertCellContent(cell: Element): string {
  const pieces: string[] = [];
  let inlineBuf = "";
  const flushInline = () => {
    const clean = tidyInlineSpaces(inlineBuf);
    if (clean) pieces.push(clean);
    inlineBuf = "";
  };
  for (const child of cell.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      if (el.tagName === "TABLE") {
        flushInline();
        const nested = flattenTableForCell(el);
        if (nested) pieces.push(nested);
        continue;
      }
      if (BLOCK_TAGS.has(el.tagName) || el.tagName === "LI") {
        flushInline();
        const inner = tidyInlineSpaces(convertCellContent(el));
        if (inner) pieces.push(inner);
        continue;
      }
    }
    inlineBuf += convertInlineNode(child, true);
  }
  flushInline();
  return pieces.join("<br>");
}

type BlockPiece = { text: string; kind: "para" | "list" | "code" | "quote" | "other" };

function hasBlockDescendant(el: Element): boolean {
  for (const child of el.children) {
    if (BLOCK_TAGS.has(child.tagName) || child.tagName === "LI") return true;
    if (hasBlockDescendant(child)) return true;
  }
  return false;
}

function indentLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.length ? `\t${line}` : ""))
    .join("\n");
}

function convertListItem(li: Element, marker: string): string {
  const pieces: BlockPiece[] = [];
  let inlineBuf = "";
  let taskDone: boolean | null = null;
  let checkedFirst = false;

  const flush = () => {
    const text = tidyInlineSpaces(inlineBuf);
    if (text) pieces.push({ text, kind: "para" });
    inlineBuf = "";
  };

  for (const child of li.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      if (SKIP_TAGS.has(el.tagName)) continue;
      if (!checkedFirst && el.tagName === "INPUT" && (el as HTMLInputElement).type === "checkbox") {
        taskDone = (el as HTMLInputElement).checked;
        checkedFirst = true;
        continue;
      }
      checkedFirst = true;
      if (el.tagName === "UL" || el.tagName === "OL") {
        flush();
        const nested = convertList(el);
        if (nested) pieces.push({ text: nested, kind: "list" });
        continue;
      }
      if (el.tagName === "PRE") {
        flush();
        pieces.push({ text: convertPre(el), kind: "code" });
        continue;
      }
      if (el.tagName === "BLOCKQUOTE") {
        flush();
        const q = convertBlockquote(el);
        if (q) pieces.push({ text: q, kind: "quote" });
        continue;
      }
      if (el.tagName === "TABLE") {
        flush();
        const tbl = convertTable(el);
        if (tbl) pieces.push({ text: tbl, kind: "other" });
        continue;
      }
      if (BLOCK_TAGS.has(el.tagName)) {
        flush();
        pieces.push(...collectBlockPieces([el]));
        continue;
      }
    } else if (child.nodeType === Node.TEXT_NODE) {
      const t = child.textContent ?? "";
      if (t.trim()) checkedFirst = true;
    }
    inlineBuf += convertInlineNode(child, false);
  }
  flush();

  const prefix = taskDone !== null ? `${marker} [${taskDone ? "x" : " "}] ` : `${marker} `;
  if (!pieces.length) return prefix.trimEnd();

  let out = prefix + pieces[0].text;
  for (let i = 1; i < pieces.length; i++) {
    const prev = pieces[i - 1];
    const cur = pieces[i];
    const sep = prev.kind === "para" && cur.kind === "para" ? "\n\n" : "\n";
    out += sep + indentLines(cur.text);
  }
  return out;
}

function convertList(listEl: Element): string {
  const ordered = listEl.tagName === "OL";
  const rawStart = listEl.getAttribute("start");
  const parsedStart = rawStart !== null ? parseInt(rawStart, 10) : 1;
  let index = Number.isFinite(parsedStart) ? Math.trunc(parsedStart) : 1;
  const rows: string[] = [];

  const appendChildNodes = (nodes: NodeListOf<ChildNode>) => {
    for (const child of nodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = tidyInlineSpaces(collapseAsciiSpace(child.textContent ?? ""));
        if (text) {
          const marker = ordered ? `${index++}.` : "-";
          rows.push(`${marker} ${text}`);
        }
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      if (SKIP_TAGS.has(el.tagName)) continue;
      if (el.tagName === "LI") {
        const marker = ordered ? `${index++}.` : "-";
        rows.push(convertListItem(el, marker));
        continue;
      }
      if (el.tagName === "UL" || el.tagName === "OL") {
        const nested = convertList(el);
        if (nested) {
          if (rows.length) rows[rows.length - 1] += "\n" + indentLines(nested);
          else rows.push(nested);
        }
        continue;
      }
      if (el.querySelector("li")) {
        appendChildNodes(el.childNodes);
        continue;
      }
      const fallback = convertBlocks([el]).trim();
      if (fallback) {
        const marker = ordered ? `${index++}.` : "-";
        rows.push(`${marker} ${fallback}`);
      }
    }
  };

  appendChildNodes(listEl.childNodes);
  return rows.join("\n");
}

function convertBlockquote(el: Element): string {
  const inner = convertBlocks(el.childNodes);
  if (!inner) return "";
  return inner
    .split("\n")
    .map((line) => (line.length ? `> ${line}` : ">"))
    .join("\n");
}

function collectBlockPieces(nodes: Iterable<Node>): BlockPiece[] {
  const pieces: BlockPiece[] = [];
  let inlineBuf = "";

  const flushInline = () => {
    const text = tidyInlineSpaces(inlineBuf);
    if (text) pieces.push({ text, kind: "para" });
    inlineBuf = "";
  };

  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      inlineBuf += collapseAsciiSpace(node.textContent ?? "");
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) continue;

    if (/^H[1-6]$/.test(tag)) {
      flushInline();
      const level = Number(tag[1]);
      const text = tidyInlineSpaces(inlineText(el.childNodes, false));
      if (text) pieces.push({ text: `${"#".repeat(level)} ${text}`, kind: "other" });
      continue;
    }
    if (tag === "HR") {
      flushInline();
      pieces.push({ text: "---", kind: "other" });
      continue;
    }
    if (tag === "PRE") {
      flushInline();
      pieces.push({ text: convertPre(el), kind: "code" });
      continue;
    }
    if (tag === "BLOCKQUOTE") {
      flushInline();
      const q = convertBlockquote(el);
      if (q) pieces.push({ text: q, kind: "quote" });
      continue;
    }
    if (tag === "UL" || tag === "OL") {
      flushInline();
      const list = convertList(el);
      if (list) pieces.push({ text: list, kind: "list" });
      continue;
    }
    if (tag === "TABLE") {
      flushInline();
      const tbl = convertTable(el);
      if (tbl) pieces.push({ text: tbl, kind: "other" });
      continue;
    }
    if (tag === "LI") {
      flushInline();
      pieces.push({ text: convertListItem(el, "-"), kind: "list" });
      continue;
    }
    if (BLOCK_TAGS.has(tag) || hasBlockDescendant(el)) {
      flushInline();
      pieces.push(...collectBlockPieces(el.childNodes));
      continue;
    }
    inlineBuf += convertInlineNode(el, false);
  }

  flushInline();
  return pieces;
}

function convertBlocks(nodes: Iterable<Node>): string {
  return collectBlockPieces(nodes)
    .map((p) => p.text)
    .filter(Boolean)
    .join("\n\n");
}

/** Convert an HTML clipboard fragment into Obsidian-flavored Markdown. */
export function htmlToMarkdown(html: string): string {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc.body) return "";
  return convertBlocks(doc.body.childNodes);
}
