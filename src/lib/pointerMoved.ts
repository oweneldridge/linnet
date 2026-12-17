// Tracks the last seen pointer coordinates so synthetic `mousemove` events
// synthesized when a scrolled list shifts under a stationary cursor (WebKit)
// don't overwrite keyboard arrow selection.

let ptrX = NaN;
let ptrY = NaN;
let watching = false;

export function installPointerWatch(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.addEventListener(
    "mousemove",
    (e) => {
      ptrX = e.clientX;
      ptrY = e.clientY;
    },
    { passive: true },
  );
}

installPointerWatch();

/** True iff the pointer actually moved to different viewport coordinates since
 * the last observed move (ignoring synthetic scroll-under-cursor events). */
export function pointerMoved(e: { clientX: number; clientY: number }): boolean {
  const moved = e.clientX !== ptrX || e.clientY !== ptrY;
  ptrX = e.clientX;
  ptrY = e.clientY;
  return moved;
}

export function resetPointerWatchForTest(): void {
  ptrX = NaN;
  ptrY = NaN;
}
