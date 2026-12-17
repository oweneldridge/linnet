// A distinct glyph per Obsidian callout type, shared by the editor (Live
// Preview) and the reading-mode renderer so they agree. Emoji (not SVG) so it
// themes with the font and needs no assets.
const ICONS: Record<string, string> = {
  note: "🗒️", info: "ℹ️", abstract: "📋", summary: "📋", tldr: "📋",
  tip: "💡", hint: "💡", important: "❗",
  success: "✅", check: "✅", done: "✅",
  question: "❓", help: "❓", faq: "❓",
  warning: "⚠️", caution: "⚠️", attention: "⚠️", todo: "🔲",
  failure: "❌", fail: "❌", missing: "❌", danger: "⚡", error: "⚡", bug: "🐛",
  example: "📑", quote: "💬", cite: "💬",
};

export function calloutIcon(type: string): string {
  return ICONS[type.toLowerCase()] ?? "🗒️";
}

// Built-in callout types and aliases from help:Editing and formatting/Callouts.md,
// mapped to Basalt's 7 colour groups (a Basalt choice until a computed-colour probe runs).
const CALLOUT_COLOR_GROUP: ReadonlyMap<string, string> = new Map([
  ["note", "blue"],
  ["info", "blue"],
  ["todo", "blue"],
  ["abstract", "cyan"],
  ["summary", "cyan"],
  ["tldr", "cyan"],
  ["tip", "cyan"],
  ["hint", "cyan"],
  ["important", "cyan"],
  ["success", "green"],
  ["check", "green"],
  ["done", "green"],
  ["question", "orange"],
  ["help", "orange"],
  ["faq", "orange"],
  ["warning", "orange"],
  ["caution", "orange"],
  ["attention", "orange"],
  ["failure", "red"],
  ["fail", "red"],
  ["missing", "red"],
  ["danger", "red"],
  ["error", "red"],
  ["bug", "red"],
  ["example", "purple"],
  ["quote", "gray"],
  ["cite", "gray"],
]);

/** Color group for a callout type (case-insensitive; unknown types fall back to note). */
export function calloutColor(type: string): string {
  return CALLOUT_COLOR_GROUP.get(type.toLowerCase()) ?? "blue";
}
