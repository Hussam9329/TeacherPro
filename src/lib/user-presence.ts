// Whether someone is using this page, for every background request: a hidden
// tab, or a screen nobody has touched for 15 minutes (nights, a PC left on),
// sends nothing, so Neon can scale the database to zero. The first input after
// the pause calls every `onUserReturn` handler at once, so nobody sees stale
// data.

const AWAY_AFTER_IDLE_MS = 15 * 60 * 1000;
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "focus"] as const;

let lastActivityAt = Date.now();
const returnHandlers = new Set<() => void>();

function onActivity() {
  if (document.hidden) return;
  const wasIdle = Date.now() - lastActivityAt > AWAY_AFTER_IDLE_MS;
  lastActivityAt = Date.now();
  if (wasIdle) returnHandlers.forEach((handler) => handler());
}

/** The tab is hidden, or nobody has used the page for 15 minutes. */
export function isUserAway(): boolean {
  return document.hidden || Date.now() - lastActivityAt > AWAY_AFTER_IDLE_MS;
}

/**
 * Calls `handler` on the first input after an idle stretch. Input is watched
 * while at least one handler is registered; the first one counts as activity,
 * as opening a screen does. Returns the unsubscribe function.
 */
export function onUserReturn(handler: () => void): () => void {
  if (returnHandlers.size === 0) {
    lastActivityAt = Date.now();
    ACTIVITY_EVENTS.forEach((name) => window.addEventListener(name, onActivity, { passive: true }));
    document.addEventListener("visibilitychange", onActivity);
  }
  returnHandlers.add(handler);
  return () => {
    if (!returnHandlers.delete(handler) || returnHandlers.size > 0) return;
    ACTIVITY_EVENTS.forEach((name) => window.removeEventListener(name, onActivity));
    document.removeEventListener("visibilitychange", onActivity);
  };
}
