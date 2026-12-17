import { useEffect, useId, useRef, useState } from "react";
import { pointerMoved } from "../lib/pointerMoved";
import { Modal } from "./Modal";

export interface RecentVaultItem {
  path: string;
  name: string;
  ts: number;
}

interface Props {
  recents: RecentVaultItem[];
  currentVault: string | null;
  /** Open a vault in THIS window. */
  onOpen: (path: string) => void;
  /** Open a vault (or the picker, when path is omitted) in a NEW window. */
  onOpenNewWindow: (path?: string) => void;
  /** Pick a folder and open it in this window. */
  onPickFolder: () => void;
  onClose: () => void;
}

function ago(ts: number, now: number): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

/** Recent-vaults switcher: open in place, open in a new window, or pick a
 * folder. Keyboard: ↑/↓ to move, Enter to open, ⌘/Ctrl-Enter for new window. */
export function VaultSwitcher({
  recents,
  currentVault,
  onOpen,
  onOpenNewWindow,
  onPickFolder,
  onClose,
}: Props) {
  const [sel, setSel] = useState(0);
  const now = useRef(Date.now()).current;
  const listRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const optId = (i: number) => `${listId}-opt-${i}`;
  const active = recents.length ? Math.min(Math.max(0, sel), recents.length - 1) : -1;

  useEffect(() => {
    listRef.current?.focus();
  }, []);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(".vault-item.sel")?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      onClose();
      return;
    }
    if (e.target !== listRef.current || recents.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((s) => Math.min(recents.length - 1, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => Math.max(0, s - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      setSel(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setSel(recents.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const r = recents[active];
      if (!r) return;
      if (e.metaKey || e.ctrlKey) onOpenNewWindow(r.path);
      else onOpen(r.path);
    }
  };

  return (
    <Modal className="palette-overlay" label="Switch vault" onClose={onClose}>
      <div
        className="vault-switcher"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKey}
      >
        <div className="vault-switcher-title">Switch vault</div>
        <div
          className="vault-list"
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Recent vaults"
          tabIndex={0}
          aria-activedescendant={active >= 0 ? optId(active) : undefined}
        >
          {recents.length === 0 && <div className="vault-empty">No recent vaults yet.</div>}
          {recents.map((r, i) => (
            <div
              key={r.path}
              id={optId(i)}
              role="option"
              aria-selected={i === active}
              className={`vault-item${i === active ? " sel" : ""}${r.path === currentVault ? " current" : ""}`}
              onMouseMove={(e) => {
                if (pointerMoved(e)) setSel(i);
              }}
              onClick={() => onOpen(r.path)}
            >
              <div className="vault-item-main">
                <span className="vault-item-name">{r.name}</span>
                <span className="vault-item-path" title={r.path}>
                  {r.path}
                </span>
              </div>
              <div className="vault-item-meta">
                {r.path === currentVault ? <span className="vault-badge">open here</span> : ago(r.ts, now)}
                <span
                  className="vault-newwin"
                  aria-hidden="true"
                  title="Open in a new window"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenNewWindow(r.path);
                  }}
                >
                  ⧉
                </span>
              </div>
            </div>
          ))}
        </div>
        <div className="vault-actions">
          <button className="link-btn" onClick={onPickFolder}>
            Open folder…
          </button>
          {active >= 0 && recents[active] && (
            <button className="link-btn" onClick={() => onOpenNewWindow(recents[active].path)}>
              Open in new window
            </button>
          )}
          <button className="link-btn" onClick={() => onOpenNewWindow()}>
            New window
          </button>
        </div>
      </div>
    </Modal>
  );
}
