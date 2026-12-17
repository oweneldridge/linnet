// Recent-vaults list, persisted in localStorage and shared across windows.

import { getStored, setStored } from "./storage";

const RECENT_VAULTS_KEY = "linnet.recentVaults";
const LEGACY_RECENT_VAULTS_KEY = "basalt.recentVaults";
const RECENT_VAULTS_MAX = 12;

/** A recently-opened vault, most-recent first. */
export interface RecentVault {
  path: string;
  name: string;
  ts: number;
}

/** The display name of a vault path (its final folder). */
export function vaultName(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function loadRecentVaults(): RecentVault[] {
  try {
    const raw = getStored(RECENT_VAULTS_KEY, LEGACY_RECENT_VAULTS_KEY);
    const arr = raw ? (JSON.parse(raw) as RecentVault[]) : [];
    return Array.isArray(arr)
      ? arr.filter((r) => r && typeof r.path === "string" && typeof r.name === "string")
      : [];
  } catch {
    return [];
  }
}

/** Record `path` as most-recent (deduped), capped, timestamped with `now`. */
export function pushRecentVault(path: string, now: number): RecentVault[] {
  const list = loadRecentVaults().filter((r) => r.path !== path);
  list.unshift({ path, name: vaultName(path), ts: now });
  const capped = list.slice(0, RECENT_VAULTS_MAX);
  setStored(RECENT_VAULTS_KEY, LEGACY_RECENT_VAULTS_KEY, JSON.stringify(capped));
  return capped;
}

/** Per-window workspace-layout key. The main window keeps the unprefixed key;
 * other windows are session-scoped so two windows on one vault don't clobber each other. */
export function workspaceKey(vault: string, windowLabel: string): string {
  return windowLabel === "main" ? `linnet.workspace.${vault}` : `linnet.workspace.${vault}::${windowLabel}`;
}

/** Legacy workspace-layout key (pre-rename) for one-time migration on load. */
export function legacyWorkspaceKey(vault: string, windowLabel: string): string {
  return windowLabel === "main" ? `basalt.workspace.${vault}` : `basalt.workspace.${vault}::${windowLabel}`;
}
