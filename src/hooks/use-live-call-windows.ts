"use client";

import { useEffect, useState } from "react";
import { callWindowApi, type LiveCallWindowRow } from "@/lib/api";
import { isUserAway, onUserReturn } from "@/lib/user-presence";

const REFRESH_EVERY_MS = 10_000;

/**
 * The admin's «منو شغال هسه»: the open call windows, reloaded every 10 seconds
 * while the panel is open and someone is using the page. Coming back (the tab
 * shown again, or input after an idle stretch) reloads once if a reload is due.
 * null while loading and after the panel closes.
 */
export function useLiveCallWindows(open: boolean): LiveCallWindowRow[] | null {
  const [windows, setWindows] = useState<LiveCallWindowRow[] | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let loadedAt = 0;
    const load = () => {
      loadedAt = Date.now();
      void callWindowApi.live({ quietAbort: true }).then((result) => {
        if (!cancelled) setWindows(result?.windows || []);
      }).catch(() => { if (!cancelled) setWindows([]); });
    };
    const loadIfDue = () => {
      if (!isUserAway() && Date.now() - loadedAt >= REFRESH_EVERY_MS) load();
    };
    load();
    const timer = window.setInterval(() => { if (!isUserAway()) load(); }, REFRESH_EVERY_MS);
    const stopOnReturn = onUserReturn(loadIfDue);
    document.addEventListener("visibilitychange", loadIfDue);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      stopOnReturn();
      document.removeEventListener("visibilitychange", loadIfDue);
      setWindows(null);
    };
  }, [open]);

  return windows;
}
