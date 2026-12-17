// Browser localStorage migration helpers: prefer `linnet.*`/`linnet-*` keys,
// falling back once to legacy `basalt.*`/`basalt-*` keys so existing user
// settings, hotkeys, workspaces, and plugin approvals survive the rename.

export function getStored(key: string, legacyKey: string): string | null {
  try {
    const val = localStorage.getItem(key);
    if (val !== null) return val;
    const legacy = localStorage.getItem(legacyKey);
    if (legacy !== null) {
      try {
        localStorage.setItem(key, legacy);
      } catch {
        /* quota / private mode — still return legacy value */
      }
    }
    return legacy;
  } catch {
    return null;
  }
}

export function setStored(key: string, legacyKey: string, value: string): void {
  try {
    localStorage.setItem(key, value);
    localStorage.removeItem?.(legacyKey);
  } catch {
    /* quota / private mode — non-fatal */
  }
}

export function removeStored(key: string, legacyKey: string): void {
  try {
    localStorage.removeItem?.(key);
    localStorage.removeItem?.(legacyKey);
  } catch {
    /* private mode — non-fatal */
  }
}
