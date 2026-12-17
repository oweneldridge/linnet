// YAML frontmatter editing with a faithful round-trip. The cardinal rule for a
// shared vault: NEVER rewrite a key the user didn't edit. We parse the block
// just enough to locate each simple property's LINE SPAN; an edit replaces only
// that span and copies every other line — comments, blank lines, block scalars,
// anchors, nested objects — verbatim. Values the user types are re-serialized
// with conservative quoting (quote when in doubt; correct beats compact).
//
// This deliberately understands only the property shapes Obsidian's Properties
// UI produces — `key: scalar`, `key: [a, b]`, and `key:` + `- item` lists.
// Anything else is preserved but not offered for structured editing (edit the
// raw YAML instead).

import { isMap, parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";

// "complex" = a value the simple model can't safely round-trip (block scalar
// `|`/`>`, nested map, flow map, anchor/alias/tag). The UI shows it read-only.
export type PropKind = "scalar" | "inline" | "list" | "empty" | "complex";
/** Inferred YAML type of a scalar value — drives the typed Properties widget. */
export type PropType = "boolean" | "number" | "date" | "text";

export interface FmProp {
  key: string;
  values: string[];
  kind: PropKind;
  /** For scalar props: the value's inferred YAML type (checkbox/number/date/text). */
  type?: PropType;
  /** 0-based line indices within the BODY (between the `---` fences), inclusive. */
  start: number;
  end: number;
}

/** Infer a scalar's YAML type from its RAW (pre-unquote) text: an explicitly
 * quoted value is text; otherwise a bare bool / number / ISO date is typed. */
export function scalarType(rawVal: string): PropType {
  const t = rawVal.trim();
  if (/^["']/.test(t)) return "text";
  // YAML 1.1 booleans (Obsidian normalizes these to true/false on toggle).
  if (/^(true|false|yes|no|on|off)$/i.test(t)) return "boolean";
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return "number";
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return "date";
  return "text";
}

/** True when a bare YAML boolean scalar is truthy (true/yes/on). */
export function boolValue(rawVal: string): boolean {
  return /^(true|yes|on)$/i.test(rawVal.trim());
}

export interface ParsedFm {
  open: string; // opening fence line (without line terminator)
  close: string; // closing fence line
  body: string[]; // lines between the fences (CR-stripped)
  trailing: string[]; // lines after the closing fence (the note body)
  nl: string; // the file's line terminator ("\n" or "\r\n"), for faithful re-emit
  props: FmProp[];
}

/** Decode a double-quoted YAML scalar's escapes in a single pass (so `\\n`
 * stays backslash-n while `\n` becomes a newline — a naive global replace
 * conflates them). */
function decodeDoubleQuoted(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const n = inner[++i];
      out += n === "n" ? "\n" : n === "t" ? "\t" : n; // \\→\, \"→", \n→newline
    } else {
      out += inner[i];
    }
  }
  return out;
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t[0] === '"' && t.endsWith('"')) return decodeDoubleQuoted(t.slice(1, -1));
  if (t.length >= 2 && t[0] === "'" && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/** True if `source` opens with a `---` fence and has a closing `---`/`...`. */
export function hasFrontmatter(source: string): boolean {
  const lines = source.split("\n");
  if (lines.length < 2 || lines[0].replace(/^\uFEFF/, "").trim() !== "---") return false;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") return true;
  }
  return false;
}

/** Parse the leading frontmatter block. Returns null if there isn't one.
 * CRLF-tolerant: lines are CR-stripped for parsing and the terminator is
 * remembered so a rebuild re-emits the file's own newline style. */
export function parseFm(source: string): ParsedFm | null {
  const nl = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines.length < 2 || lines[0].replace(/^\uFEFF/, "").trim() !== "---") return null;
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;

  const open = lines[0];
  const close = lines[closeIdx];
  const body = lines.slice(1, closeIdx);
  const trailing = lines.slice(closeIdx + 1); // the note body — preserved verbatim

  // Consume the indented continuation of a block scalar / nested map starting
  // after line `i`; returns the last consumed line index. A blank line only
  // continues the block if an indented line follows it.
  const consumeIndented = (i: number): number => {
    let end = i;
    for (let j = i + 1; j < body.length; j++) {
      if (/^\s+\S/.test(body[j])) {
        end = j;
        continue;
      }
      if (body[j].trim() === "") {
        let k = j + 1;
        while (k < body.length && body[k].trim() === "") k++;
        if (k < body.length && /^\s+\S/.test(body[k])) {
          end = k;
          j = k;
          continue;
        }
      }
      break;
    }
    return end;
  };

  // True if the next non-blank line after `i` is indented (an empty-valued key's
  // value can be a nested map / block scalar separated by a blank line).
  const nextNonBlankIndented = (i: number): boolean => {
    for (let j = i + 1; j < body.length; j++) {
      if (body[j].trim() === "") continue;
      return /^\s+\S/.test(body[j]);
    }
    return false;
  };

  // Detect whether `val` opens a quote on line `i` without closing it on the same line.
  const hasUnclosedQuote = (val: string): '"' | "'" | null => {
    if (val.startsWith('"')) {
      for (let k = 1; k < val.length; k++) {
        if (val[k] === "\\") k++;
        else if (val[k] === '"') return null;
      }
      return '"';
    }
    if (val.startsWith("'")) {
      for (let k = 1; k < val.length; k++) {
        if (val[k] === "'" && val[k + 1] === "'") k++;
        else if (val[k] === "'") return null;
      }
      return "'";
    }
    return null;
  };

  // Consume indented continuation lines of a multi-line scalar (ignoring comment lines).
  const consumeScalarContinuation = (i: number): number => {
    let end = i;
    for (let j = i + 1; j < body.length; j++) {
      if (/^\s+\S/.test(body[j]) && !/^\s*#/.test(body[j])) {
        end = j;
        continue;
      }
      if (body[j].trim() === "") {
        let k = j + 1;
        while (k < body.length && body[k].trim() === "") k++;
        if (k < body.length && /^\s+\S/.test(body[k]) && !/^\s*#/.test(body[k])) {
          end = k;
          j = k;
          continue;
        }
      }
      break;
    }
    return end;
  };

  // Consume lines until a multi-line quoted scalar closes; if never closed, fall
  // back to indented continuations so malformed YAML doesn't swallow later keys.
  const consumeQuoted = (start: number, quote: '"' | "'"): number => {
    const colon = body[start].indexOf(":");
    const openPos = body[start].indexOf(quote, colon + 1);
    for (let j = start; j < body.length; j++) {
      const line = body[j];
      let pos = j === start ? openPos + 1 : 0;
      let escaped = false;
      for (; pos < line.length; pos++) {
        const ch = line[pos];
        if (quote === '"') {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') return j;
        } else if (ch === "'") {
          if (pos + 1 < line.length && line[pos + 1] === "'") pos++;
          else return j;
        }
      }
    }
    return consumeScalarContinuation(start);
  };

  // Consume lines until a flow `[...]` / `{...}` collection returns to depth 0.
  const consumeFlow = (start: number, open: "[" | "{", close: "]" | "}"): number => {
    const colon = body[start].indexOf(":");
    const openPos = body[start].indexOf(open, colon + 1);
    let depth = 0;
    let quote: '"' | "'" | null = null;
    for (let j = start; j < body.length; j++) {
      const line = body[j];
      let pos = j === start ? Math.max(0, openPos) : 0;
      let escaped = false;
      for (; pos < line.length; pos++) {
        const ch = line[pos];
        if (quote === '"') {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') quote = null;
        } else if (quote === "'") {
          if (ch === "'" && line[pos + 1] === "'") pos++;
          else if (ch === "'") quote = null;
        } else if (ch === "#" && (pos === 0 || /\s/.test(line[pos - 1]))) {
          break; // comment to end of line
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === open) {
          depth++;
        } else if (ch === close) {
          depth--;
          if (depth === 0) return j;
        }
      }
    }
    return consumeIndented(start);
  };

  const props: FmProp[] = [];
  for (let i = 0; i < body.length; i++) {
    const raw = body[i];
    if (/^\s*#/.test(raw) || raw.trim() === "") continue; // comment / blank: loose
    // A quoted key may legitimately contain a colon (`"a: b": v`); the simple kv
    // split would mangle it, so preserve such props verbatim (read-only).
    const quoted = /^\s*(["']).*?\1\s*:/.exec(raw);
    if (quoted) {
      const prop: FmProp = { key: raw.trim(), values: [], kind: "complex", start: i, end: i };
      if (/:\s*$/.test(raw) && nextNonBlankIndented(i)) prop.end = consumeIndented(i);
      i = prop.end;
      props.push(prop);
      continue;
    }
    const kv = /^([^:\s][^:]*?):\s*(.*)$/.exec(raw);
    if (!kv) continue; // a stray `- item` or unrecognized line: loose, preserved
    const key = kv[1].trim();
    const val = kv[2].trim();
    const prop: FmProp = { key, values: [], kind: "empty", start: i, end: i };

    if (val === "") {
      // Block list, block scalar / nested map (incl. blank-line-separated), or
      // a truly empty value.
      if (i + 1 < body.length && /^\s*-\s+/.test(body[i + 1])) {
        // A plain list only if every item is a scalar. Items that are maps
        // (`- name: Ann` + indented keys), flow collections or multi-line make
        // it complex, since list edits would rewrite them as strings.
        let complex = false;
        for (let j = i + 1; j < body.length; j++) {
          const li = /^\s*-\s+(.*)$/.exec(body[j]);
          if (li) {
            const v = li[1].trim();
            if (/^[[{]/.test(v) || /^[^"'][^:]*:(\s|$)/.test(v)) complex = true;
            prop.values.push(unquote(li[1]));
            prop.end = j;
          } else if (body[j].trim() !== "" && /^\s+\S/.test(body[j])) {
            complex = true;
            prop.end = j;
          } else break;
        }
        prop.kind = complex ? "complex" : "list";
        i = prop.end;
      } else if (nextNonBlankIndented(i)) {
        prop.kind = "complex"; // nested map / block scalar body (maybe after a blank)
        prop.end = consumeIndented(i);
        i = prop.end;
      }
      // else: stays kind "empty"
    } else if (/^[|>]/.test(val)) {
      prop.kind = "complex"; // block scalar header
      prop.end = consumeIndented(i);
      i = prop.end;
    } else if (val.startsWith("[") && val.endsWith("]")) {
      // Inline array. Only offer structured editing when it splits cleanly on
      // commas (no quotes / nested brackets) — otherwise a naive split would
      // lose values, so keep it verbatim/read-only.
      const inner = val.slice(1, -1);
      if (/["'[\]{}]/.test(inner)) {
        prop.kind = "complex";
        prop.values = [val];
      } else {
        prop.kind = "inline";
        prop.values = inner
          .split(",")
          .map((s) => unquote(s))
          .filter((s) => s.length > 0);
      }
    } else if (val.startsWith("[")) {
      prop.kind = "complex";
      prop.end = consumeFlow(i, "[", "]");
      prop.values = [val];
      i = prop.end;
    } else if (val.startsWith("{")) {
      prop.kind = "complex"; // flow map
      prop.end = val.endsWith("}") ? i : consumeFlow(i, "{", "}");
      prop.values = [val];
      i = prop.end;
    } else if (/^[&*!]/.test(val)) {
      prop.kind = "complex"; // anchor, alias, or tag
      prop.end = consumeScalarContinuation(i);
      prop.values = [val];
      i = prop.end;
    } else {
      const q = hasUnclosedQuote(val);
      const end = q ? consumeQuoted(i, q) : consumeScalarContinuation(i);
      if (end > i) {
        prop.end = end;
        i = end;
        let parsedVal: unknown;
        try {
          const obj = parseYaml(body.slice(prop.start, prop.end + 1).join("\n"));
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsedVal = (obj as Record<string, unknown>)[key];
          }
        } catch {
          parsedVal = undefined;
        }
        if (typeof parsedVal === "string" && !parsedVal.includes("\n")) {
          prop.kind = "scalar";
          prop.values = [parsedVal];
          prop.type = "text";
        } else {
          prop.kind = "complex";
          prop.values = [typeof parsedVal === "string" ? parsedVal : val];
        }
      } else {
        prop.kind = "scalar";
        prop.values = [unquote(val)];
        prop.type = scalarType(val);
      }
    }
    props.push(prop);
  }

  // Duplicate keys are malformed (last-wins) but appear in real vaults. Editing
  // one by key name would hit the wrong span, so mark every occurrence complex
  // (read-only) — the structured editor never rewrites them.
  const counts = new Map<string, number>();
  for (const p of props) counts.set(p.key, (counts.get(p.key) ?? 0) + 1);
  for (const p of props) if ((counts.get(p.key) ?? 0) > 1) p.kind = "complex";

  return { open, close, body, trailing, nl, props };
}

/** Does a bare (unquoted) scalar value need quoting to round-trip safely? Errs
 * toward quoting — a needlessly-quoted value is harmless; an under-quoted one
 * corrupts the file. */
export function needsQuote(v: string): boolean {
  if (v === "") return true;
  if (/^\s|\s$/.test(v)) return true; // leading/trailing space
  if (/[\n"\\\t]/.test(v)) return true; // forces double-quoted + escaping
  if (/^[-?:,[\]{}#&*!|>'"%@`=]/.test(v)) return true; // YAML indicator at start
  if (/:(\s|$)/.test(v)) return true; // ": " maps to a mapping
  if (/\s#/.test(v)) return true; // " #" starts a comment
  // Bare words that YAML would read as a non-string (1.1 and 1.2 schemas — the
  // interop target, Obsidian, and downstream tools span both).
  if (/^(true|false|yes|no|on|off|null|~|y|n)$/i.test(v)) return true; // bools (incl. 1.1 y/n)
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v)) return true; // decimal number
  if (/^[+-]?0(x[0-9a-fA-F_]+|o[0-7_]+|b[01_]+)$/.test(v)) return true; // hex / octal / binary
  if (/^[+-]?\.(inf|nan)$/i.test(v)) return true; // ±.inf / .nan
  if (/^[+-]?[0-9]+(:[0-5]?[0-9])+$/.test(v)) return true; // sexagesimal (12:34, 1:2:3)
  return false;
}

/** Serialize one scalar value, quoting (double-quoted with escapes) when needed. */
export function serializeScalar(v: string): string {
  if (!needsQuote(v)) return v;
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

/** The body line(s) for a property, in Obsidian's style: a single value is a
 * scalar; multiple values are a block list. An empty value is `key:` (null). */
export function serializeProp(key: string, values: string[], multi: boolean, raw = false): string[] {
  const clean = values.filter((v) => v.length > 0);
  if (clean.length === 0) return [`${key}:`];
  const scalar = (v: string) => (raw ? v : serializeScalar(v));
  if (!multi && clean.length === 1) return [`${key}: ${scalar(clean[0])}`];
  return [`${key}:`, ...clean.map((v) => `  - ${scalar(v)}`)];
}

function rebuild(parsed: ParsedFm, body: string[]): string {
  return [parsed.open, ...body, parsed.close, ...parsed.trailing].join(parsed.nl);
}

/**
 * Set (or add) a property, replacing ONLY its line span. `multi` forces block-
 * list output (used for properties Obsidian always lists, like tags/aliases).
 * Returns the new frontmatter source, or the original if there's no block.
 */
export function setProp(
  source: string,
  key: string,
  values: string[],
  multi = false,
  raw = false,
): string {
  const parsed = parseFm(source);
  if (!parsed) return source;
  const newLines = serializeProp(key, values, multi, raw);
  const existing = parsed.props.find((p) => p.key === key);
  const body = parsed.body.slice();
  if (existing) {
    body.splice(existing.start, existing.end - existing.start + 1, ...newLines);
  } else {
    body.push(...newLines);
  }
  return rebuild(parsed, body);
}

/** Remove a property and its line span. No-op if the key isn't a simple prop. */
export function deleteProp(source: string, key: string): string {
  const parsed = parseFm(source);
  if (!parsed) return source;
  const existing = parsed.props.find((p) => p.key === key);
  if (!existing) return source;
  const body = parsed.body.slice();
  body.splice(existing.start, existing.end - existing.start + 1);
  return rebuild(parsed, body);
}

/** A template's properties and body, split the way Obsidian's Templates plugin
 * splits one before inserting it anywhere but the very top of a note.
 * `offset` is where the body starts in `text`. Null without frontmatter. */
const LIST_MERGE_KEYS = new Set(["tags", "aliases", "cssclasses"]);

function hasYamlMappingStructure(doc: ReturnType<typeof parseDocument>): boolean {
  if (doc.errors.length > 0) return false;
  if (doc.contents === null || doc.contents === undefined) return true;
  return isMap(doc.contents);
}

/**
 * Split a template into its leading frontmatter property lines and trailing body.
 * Returns null when the template has no frontmatter block or begins with a
 * non-mapping horizontal-rule section (`---\nText\n---`).
 */
export function splitTemplate(text: string): { props: string[]; body: string; offset: number } | null {
  const firstNl = text.indexOf("\n");
  if (firstNl < 0) return null;
  const firstLine = text.slice(0, firstNl).replace(/\r$/, "").replace(/^\uFEFF/, "");
  if (firstLine.trim() !== "---") return null;

  const props: string[] = [];
  let pos = firstNl + 1;
  while (pos <= text.length) {
    const nextNl = text.indexOf("\n", pos);
    const rawLine = (nextNl < 0 ? text.slice(pos) : text.slice(pos, nextNl)).replace(/\r$/, "");
    const t = rawLine.trim();
    if (t === "---" || t === "...") {
      const offset = nextNl < 0 ? text.length : nextNl + 1;
      const body = text.slice(offset);
      const joined = props.join("\n");
      if (joined.trim().length > 0) {
        const doc = parseDocument(joined);
        // Plain scalar/sequence between --- fences (like `---\nText\n---`) is a
        // Markdown horizontal rule block, not frontmatter; malformed YAML still
        // returns a split so mergeTemplateProps can report the error.
        if (doc.errors.length === 0 && !hasYamlMappingStructure(doc)) return null;
      }
      return { props, body, offset };
    }
    props.push(rawLine);
    if (nextNl < 0) break;
    pos = nextNl + 1;
  }
  return null;
}

function unquoteScalarToken(token: string): string {
  const t = token.trim();
  if (t.length >= 2 && t[0] === "\"" && t.endsWith("\"")) return decodeDoubleQuoted(t.slice(1, -1));
  if (t.length >= 2 && t[0] === "\x27" && t.endsWith("\x27")) return t.slice(1, -1).replace(/\x27\x27/g, "\x27");
  return t;
}

function stripInlineComment(raw: string): { code: string; comment: string } {
  let quote: "\"" | "\x27" | null = null;
  let bracket = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "\"") {
      if (ch === "\\") i++;
      else if (ch === "\"") quote = null;
    } else if (quote === "\x27") {
      if (ch === "\x27" && raw[i + 1] === "\x27") i++;
      else if (ch === "\x27") quote = null;
    } else if (ch === "\"" || ch === "\x27") {
      quote = ch;
    } else if (ch === "[" || ch === "{") {
      bracket++;
    } else if (ch === "]" || ch === "}") {
      if (bracket > 0) bracket--;
    } else if (ch === "#" && bracket === 0 && (i === 0 || /\s/.test(raw[i - 1]))) {
      return { code: raw.slice(0, i).trimEnd(), comment: raw.slice(i) };
    }
  }
  return { code: raw, comment: "" };
}

function splitCommaTokens(rawVal: string): string[] {
  const { code } = stripInlineComment(rawVal.trim());
  if (!code) return [];
  const tokens: string[] = [];
  let cur = "";
  let quote: "\"" | "\x27" | null = null;
  const pushCur = () => {
    const t = cur.trim();
    if (!t) return;
    tokens.push(unquoteScalarToken(t));
  };
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (quote === "\"") {
      cur += ch;
      if (ch === "\\" && i + 1 < code.length) cur += code[++i];
      else if (ch === "\"") quote = null;
    } else if (quote === "\x27") {
      cur += ch;
      if (ch === "\x27" && code[i + 1] === "\x27") cur += code[++i];
      else if (ch === "\x27") quote = null;
    } else if (ch === "\"" || ch === "\x27") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      pushCur();
      cur = "";
    } else {
      cur += ch;
    }
  }
  pushCur();
  return tokens;
}

function parseTopKeyRaw(line: string): { key: string; rawKey: string; rawVal: string } | null {
  const quoted = /^\s*((?:"(?:[^"\\]|\\.)*"|\x27(?:[^\x27]|\x27\x27)*\x27))\s*:(?:\s+(.*)|\s*)$/.exec(line);
  if (quoted) {
    return {
      key: unquoteScalarToken(quoted[1]),
      rawKey: quoted[1].trim(),
      rawVal: (quoted[2] ?? "").trimEnd(),
    };
  }
  const plain = /^([^:\s#][^:]*?):(?:\s+(.*)|\s*)$/.exec(line);
  if (!plain) return null;
  return {
    key: plain[1].trim(),
    rawKey: plain[1].trim(),
    rawVal: (plain[2] ?? "").trimEnd(),
  };
}

interface TplEntry {
  key: string;
  value: unknown;
  rawLines: string[];
  rawVal: string | null;
}

function serializeYamlEntry(key: string, value: unknown): string[] {
  const dumped = stringifyYaml({ [key]: value }, { lineWidth: 0 }).trimEnd();
  return dumped ? dumped.split("\n") : [];
}

function serializeFlowItem(v: string): string {
  if (needsQuote(v) || /[,[\]{}]/.test(v)) {
    return `"${v.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\n")}"`;
  }
  return v;
}

function extractTemplateEntries(propsClean: string[], doc: ReturnType<typeof parseDocument>): TplEntry[] {
  const js = (doc.toJS() ?? {}) as Record<string, unknown>;
  const keys = Object.keys(js);
  const rawJoined = propsClean.join("\n").trimStart();
  if (rawJoined.startsWith("{")) {
    return keys.map((key) => ({
      key,
      value: js[key],
      rawLines: serializeYamlEntry(key, js[key]),
      rawVal: null,
    }));
  }

  // Group raw lines by top-level YAML key so untouched new properties preserve formatting.
  const fm = parseFm(["---", ...propsClean, "---"].join("\n"));
  const spans = new Map<string, { rawLines: string[]; rawVal: string }>();
  if (fm) {
    for (const p of fm.props) {
      const head = parseTopKeyRaw(fm.body[p.start]);
      if (!head) continue;
      if (!spans.has(head.key)) {
        spans.set(head.key, {
          rawLines: fm.body.slice(p.start, p.end + 1),
          rawVal: head.rawVal,
        });
      }
    }
  }

  return keys.map((key) => {
    const span = spans.get(key);
    return {
      key,
      value: js[key],
      rawLines: span ? span.rawLines : serializeYamlEntry(key, js[key]),
      rawVal: span ? span.rawVal : null,
    };
  });
}

function isScalarPrimitive(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function templateListItems(entry: TplEntry): string[] | null {
  if (Array.isArray(entry.value)) {
    const items: string[] = [];
    for (const el of entry.value) {
      if (el === null || el === undefined) continue;
      if (!isScalarPrimitive(el)) return null;
      items.push(String(el));
    }
    return items;
  }
  if (!isScalarPrimitive(entry.value)) return null;
  if (
    typeof entry.value === "string" &&
    LIST_MERGE_KEYS.has(entry.key.toLowerCase()) &&
    entry.rawVal !== null
  ) {
    return splitCommaTokens(entry.rawVal);
  }
  return [String(entry.value)];
}

function parseFlowArrayLine(rawLine: string): {
  existing: string[];
  prefix: string;
  trailingComma: boolean;
  suffix: string;
} | null {
  const colon = rawLine.indexOf(":");
  if (colon < 0) return null;
  const openBracket = rawLine.indexOf("[", colon + 1);
  if (openBracket < 0) return null;
  const afterColon = rawLine.slice(colon + 1);
  const { code, comment } = stripInlineComment(afterColon);
  const trimmed = code.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;

  const doc = parseDocument(trimmed);
  if (doc.errors.length > 0) return null;
  const arr = doc.toJS();
  if (!Array.isArray(arr)) return null;
  const existing: string[] = [];
  for (const el of arr) {
    if (el === null || el === undefined) continue;
    if (!isScalarPrimitive(el)) return null;
    existing.push(String(el));
  }

  const closeAt = rawLine.lastIndexOf("]", comment ? rawLine.length - comment.length : rawLine.length);
  if (closeAt < openBracket) return null;
  const inner = rawLine.slice(openBracket + 1, closeAt);
  const trimmedInner = inner.trimEnd();
  return {
    existing,
    prefix: rawLine.slice(0, closeAt).replace(/\s+$/, ""),
    trailingComma: trimmedInner.endsWith(","),
    suffix: rawLine.slice(closeAt),
  };
}

function tryJsonFrontmatter(bodyLines: string[]): Record<string, unknown> | null {
  const raw = bodyLines.join("\n").trim();
  if (!raw.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* not valid JSON */
  }
  return null;
}

/**
 * Merge template YAML properties into `note`. Preserves existing note keys,
 * comments, and scalar values; appends new keys; unions list values; and
 * upgrades JSON frontmatter to YAML. Throws if `props` is invalid YAML.
 */
export function mergeTemplateProps(note: string, props: string[]): string {
  const propsClean = props.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const rawTpl = propsClean.join("\n");
  const tplDoc = parseDocument(rawTpl);
  if (tplDoc.errors.length > 0) {
    throw new Error(tplDoc.errors[0].message);
  }
  const tplJs = tplDoc.toJS();
  if (tplJs !== null && tplJs !== undefined && (typeof tplJs !== "object" || Array.isArray(tplJs))) {
    throw new Error("Template properties must be a YAML mapping");
  }

  const entries = extractTemplateEntries(propsClean, tplDoc);
  const nl = note.includes("\r\n") ? "\r\n" : "\n";

  const hasValidFm = splitTemplate(note) !== null;
  const fm = hasValidFm ? parseFm(note) : null;

  if (!fm) {
    if (entries.length === 0) return note;
    const block = entries.flatMap((e) => e.rawLines);
    const bom = note.startsWith("\uFEFF") ? "\uFEFF" : "";
    const rest = bom ? note.slice(1) : note;
    return bom + ["---", ...block, "---", ""].join(nl) + rest;
  }

  if (entries.length === 0) return note;

  // JSON frontmatter in note: merge and save as YAML (help: Properties.md).
  const jsonObj = tryJsonFrontmatter(fm.body);
  if (jsonObj) {
    const merged: Record<string, unknown> = { ...jsonObj };
    for (const entry of entries) {
      if (entry.value === null || entry.value === undefined) continue;
      if (!(entry.key in merged) || merged[entry.key] === null || merged[entry.key] === undefined) {
        merged[entry.key] = entry.value;
        continue;
      }
      const cur = merged[entry.key];
      const tplList = templateListItems(entry);
      const isList =
        Array.isArray(cur) || Array.isArray(entry.value) || LIST_MERGE_KEYS.has(entry.key.toLowerCase());
      if (isList && tplList !== null) {
        const curArr = Array.isArray(cur) ? cur : isScalarPrimitive(cur) ? [cur] : null;
        if (curArr && curArr.every((x) => x === null || x === undefined || isScalarPrimitive(x))) {
          const curItems = curArr.filter((x) => x !== null && x !== undefined).map(String);
          const seen = new Set(curItems);
          const added = tplList.filter((x) => !seen.has(x) && (seen.add(x), true));
          if (added.length > 0) merged[entry.key] = [...curItems, ...added];
        }
      }
    }
    const yamlBody = stringifyYaml(merged, { lineWidth: 0 }).trimEnd().split("\n");
    return [fm.open, ...yamlBody, fm.close, ...fm.trailing].join(fm.nl);
  }

  // Track decoded top-level keys across fm.props (including quoted keys).
  const keyCount = new Map<string, number>();
  const propByKey = new Map<string, { prop: FmProp; rawKey: string; rawVal: string }>();
  for (const p of fm.props) {
    const head = parseTopKeyRaw(fm.body[p.start]);
    const decoded = head ? head.key : p.key;
    keyCount.set(decoded, (keyCount.get(decoded) ?? 0) + 1);
    if (!propByKey.has(decoded)) {
      propByKey.set(decoded, { prop: p, rawKey: head ? head.rawKey : p.key, rawVal: head ? head.rawVal : "" });
    }
  }

  const replacements: { start: number; end: number; lines: string[] }[] = [];
  const appendedLines: string[] = [];

  for (const entry of entries) {
    const existing = propByKey.get(entry.key);
    if (!existing) {
      appendedLines.push(...entry.rawLines);
      continue;
    }

    if (entry.value === null || entry.value === undefined) continue;
    if ((keyCount.get(entry.key) ?? 0) > 1) continue; // duplicate key in note

    const { prop, rawKey, rawVal } = existing;

    if (prop.kind === "empty") {
      // Replace the key\x27s empty line, preserving the note\x27s key spelling.
      const tplFirst = parseTopKeyRaw(entry.rawLines[0]);
      if (tplFirst && entry.rawLines.length > 0) {
        const replacedFirst = tplFirst.rawVal ? `${rawKey}: ${tplFirst.rawVal}` : `${rawKey}:`;
        replacements.push({ start: prop.start, end: prop.end, lines: [replacedFirst, ...entry.rawLines.slice(1)] });
      }
      continue;
    }

    const wantsList =
      prop.kind === "inline" ||
      prop.kind === "list" ||
      Array.isArray(entry.value) ||
      LIST_MERGE_KEYS.has(entry.key.toLowerCase()) ||
      (prop.kind === "complex" && prop.start === prop.end && rawVal.trim().startsWith("["));

    if (!wantsList) continue; // scalar-vs-scalar conflict: keep note\x27s value

    const tplItems = templateListItems(entry);
    if (!tplItems) continue; // template list has complex/map elements

    if (prop.kind === "inline" || (prop.kind === "complex" && prop.start === prop.end && rawVal.trim().startsWith("["))) {
      if (prop.start !== prop.end) continue;
      const flow = parseFlowArrayLine(fm.body[prop.start]);
      if (!flow) continue;
      const seen = new Set(flow.existing);
      const toAdd = tplItems.filter((x) => !seen.has(x) && (seen.add(x), true));
      if (toAdd.length === 0) continue;
      const formatted = toAdd.map(serializeFlowItem).join(", ");
      const sep = flow.existing.length === 0 ? "" : flow.trailingComma ? " " : ", ";
      replacements.push({
        start: prop.start,
        end: prop.end,
        lines: [`${flow.prefix}${sep}${formatted}${flow.suffix}`],
      });
      continue;
    }

    if (prop.kind === "list") {
      const seen = new Set(prop.values);
      const toAdd = tplItems.filter((x) => !seen.has(x) && (seen.add(x), true));
      if (toAdd.length === 0) continue;
      const indentMatch = prop.end > prop.start ? /^(\s*)-\s+/.exec(fm.body[prop.end]) : null;
      const indent = indentMatch ? indentMatch[1] : "  ";
      replacements.push({
        start: prop.start,
        end: prop.end,
        lines: [...fm.body.slice(prop.start, prop.end + 1), ...toAdd.map((x) => `${indent}- ${serializeScalar(x)}`)],
      });
      continue;
    }

    if (prop.kind === "scalar") {
      let noteItems: string[];
      if (LIST_MERGE_KEYS.has(entry.key.toLowerCase()) && prop.start === prop.end) {
        noteItems = splitCommaTokens(rawVal);
      } else {
        noteItems = prop.values.length > 0 ? prop.values : [];
      }
      const seen = new Set(noteItems);
      const toAdd = tplItems.filter((x) => !seen.has(x) && (seen.add(x), true));
      if (toAdd.length === 0) continue;
      const combined = [...noteItems, ...toAdd];
      replacements.push({
        start: prop.start,
        end: prop.end,
        lines: [`${rawKey}:`, ...combined.map((x) => `  - ${serializeScalar(x)}`)],
      });
    }
  }

  if (replacements.length === 0 && appendedLines.length === 0) return note;

  const body = fm.body.slice();
  replacements.sort((a, b) => b.start - a.start);
  for (const r of replacements) {
    body.splice(r.start, r.end - r.start + 1, ...r.lines);
  }
  body.push(...appendedLines);
  return rebuild(fm, body);
}
