"use client";

import { useEffect, useRef, useState } from "react";
import { useTeacherProSyncKey } from "@/hooks/use-teacherpro-sync";
import { isUserAway, onUserReturn } from "@/lib/user-presence";

/** Mirrors GET /api/stats/alerts. null = this account cannot open that window. */
export type ShortcutAlerts = {
  callNotesPending: number | null;
  gradeReviewsPending: number | null;
  dismissedStudents: number | null;
  codeClosuresPending: number | null;
  currentLeaves: number | null;
  currentGracePeriods: number | null;
  /** Older servers do not send it. */
  mirmazHoldsPending?: number | null;
  /** «رجعوا وكودهم مغلق»; older servers do not send it. */
  codeReopens?: Array<{ id: string; name: string; code: string; phone: string | null; courseName: string; dismissedCheckEpoch: number }> | null;
  /** Grace periods ending today or tomorrow; older servers do not send it. */
  graceEndingSoon?: number | null;
  /** Grace periods starting today; older servers do not send it. */
  graceStartingToday?: number | null;
  generatedAt: string;
};

const REFRESH_EVERY_MS = 120_000;
const FOCUS_STALE_MS = 30_000;

// One copy for the whole page: the sidebar and the dashboard show the same numbers.
let current: ShortcutAlerts | null = null;
let inflight: Promise<void> | null = null;
let loadedAt = 0;
const listeners = new Set<(alerts: ShortcutAlerts) => void>();

/** Reload the numbers now, e.g. after a window that changes them closes. */
export function refreshShortcutAlerts(): Promise<void> {
  if (inflight) return inflight;
  inflight = fetch("/api/stats/alerts", { credentials: "same-origin", cache: "no-store" })
    .then((res) => (res.ok ? (res.json() as Promise<ShortcutAlerts>) : null))
    .then((alerts) => {
      if (!alerts) return;
      current = alerts;
      listeners.forEach((listener) => listener(alerts));
    })
    .catch(() => undefined)
    .finally(() => {
      loadedAt = Date.now();
      inflight = null;
    });
  return inflight;
}

/**
 * The numbers as the page already has them, with no loading of its own: for
 * the many cards on a screen, while the sidebar keeps the copy fresh.
 */
export function useShortcutAlertsSnapshot(): ShortcutAlerts | null {
  const [alerts, setAlerts] = useState<ShortcutAlerts | null>(current);
  useEffect(() => {
    listeners.add(setAlerts);
    if (current) setAlerts(current);
    return () => {
      listeners.delete(setAlerts);
    };
  }, []);
  return alerts;
}

export function useShortcutAlerts(enabled = true): ShortcutAlerts | null {
  const [alerts, setAlerts] = useState<ShortcutAlerts | null>(current);
  const syncKey = useTeacherProSyncKey(["students", "dismissed", "grades", "follow-up", "exams", "dashboard"]);

  useEffect(() => {
    listeners.add(setAlerts);
    if (current) setAlerts(current);
    return () => {
      listeners.delete(setAlerts);
    };
  }, []);

  // Signing in and every data change reload the numbers. A screen that opens
  // beside one already showing them (the dashboard, after the sidebar) reuses
  // the copy unless it is stale.
  const firstRun = useRef(true);
  useEffect(() => {
    const opening = firstRun.current;
    firstRun.current = false;
    if (!enabled) return;
    if (opening && current && Date.now() - loadedAt <= FOCUS_STALE_MS) return;
    void refreshShortcutAlerts();
  }, [enabled, syncKey]);

  // The timer waits while nobody is using the page (hidden, or idle); coming
  // back reloads the numbers once if they are stale.
  useEffect(() => {
    if (!enabled) return;
    const refreshIfStale = () => {
      if (document.visibilityState === "visible" && Date.now() - loadedAt > FOCUS_STALE_MS) {
        void refreshShortcutAlerts();
      }
    };
    const timer = window.setInterval(() => {
      if (!isUserAway()) void refreshShortcutAlerts();
    }, REFRESH_EVERY_MS);
    const stopOnReturn = onUserReturn(refreshIfStale);
    window.addEventListener("focus", refreshIfStale);
    document.addEventListener("visibilitychange", refreshIfStale);
    return () => {
      stopOnReturn();
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshIfStale);
      document.removeEventListener("visibilitychange", refreshIfStale);
    };
  }, [enabled]);

  return enabled ? alerts : null;
}
