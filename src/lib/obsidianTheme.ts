// Bring an Obsidian community theme's PALETTE (not its DOM styling) into Linnet.
//
// Obsidian themes are CSS written against Obsidian's variable names + DOM. We
// can't apply their rules to Linnet's different DOM, but we can lift their
// COLOR PALETTE: inject the theme CSS into a hidden probe carrying Obsidian's
// theme-mode class, let the browser resolve every variable (handling var()
// indirection / hsl / calc for us), read the concrete values off the probe, and
// map Obsidian's standard variables onto Linnet's. The probe + injected style
// are added and removed synchronously (no repaint between), so the live UI never
// flickers and no theme rule lingers.

// Linnet var ← the first Obsidian var that resolves to a non-empty value.
// Accent is intentionally omitted — the user's explicit accentColor import wins.
const VAR_MAP: { linnet: string; from: string[] }[] = [
  { linnet: "--bg", from: ["--background-primary"] },
  { linnet: "--bg-editor", from: ["--background-primary"] },
  { linnet: "--bg-sidebar", from: ["--background-secondary"] },
  { linnet: "--bg-elev", from: ["--background-secondary-alt", "--background-primary-alt", "--background-secondary"] },
  { linnet: "--border", from: ["--background-modifier-border", "--divider-color"] },
  { linnet: "--text", from: ["--text-normal"] },
  { linnet: "--text-muted", from: ["--text-muted"] },
  { linnet: "--text-faint", from: ["--text-faint"] },
  { linnet: "--code", from: ["--code-normal", "--text-accent"] },
  { linnet: "--selection", from: ["--text-selection"] },
];

export type ThemePalette = Record<string, string>;

/** Resolve an Obsidian theme's palette (Linnet var → value) for one mode. */
export function resolveThemePalette(themeCss: string, mode: "dark" | "light"): ThemePalette {
  const style = document.createElement("style");
  style.textContent = themeCss;
  // Themes scope vars under `.theme-dark`, `body.theme-dark`, or `:root` — put
  // the mode class on <body> so all three match; a child probe inherits the
  // resulting vars. Done synchronously (no repaint), then fully reverted.
  const cls = `theme-${mode}`;
  const hadCls = document.body.classList.contains(cls);
  const probe = document.createElement("div");
  probe.style.display = "none";
  document.body.classList.add(cls);
  document.body.append(style, probe);
  try {
    const cs = getComputedStyle(probe);
    const out: ThemePalette = {};
    for (const { linnet, from } of VAR_MAP) {
      for (const v of from) {
        const val = cs.getPropertyValue(v).trim();
        if (val) {
          out[linnet] = val;
          break;
        }
      }
    }
    return out;
  } finally {
    probe.remove();
    style.remove();
    if (!hadCls) document.body.classList.remove(cls);
  }
}

/** Resolve both light + dark palettes from a theme's CSS. */
export function resolveThemePalettes(themeCss: string): { dark: ThemePalette; light: ThemePalette } {
  return { dark: resolveThemePalette(themeCss, "dark"), light: resolveThemePalette(themeCss, "light") };
}

/** Apply a palette's overrides to the document root (or clear all Linnet vars we
 * manage when `palette` is null). */
export function applyThemePalette(palette: ThemePalette | null): void {
  const root = document.documentElement;
  for (const { linnet } of VAR_MAP) {
    const v = palette?.[linnet];
    if (v) root.style.setProperty(linnet, v);
    else root.style.removeProperty(linnet);
  }
}
