// Apply the saved theme before first paint (no flash). Mirrors lib/theme.ts.
// A file rather than an inline script, so the CSP needs no exceptions.
try {
  var m = localStorage.getItem("linnet.theme");
  if (m === null) {
    m = localStorage.getItem("basalt.theme");
    if (m !== null) {
      try { localStorage.setItem("linnet.theme", m); } catch (e) {}
    }
  }
  m = m || "system";
  var dark = m === "dark" || (m !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
} catch (e) {}
