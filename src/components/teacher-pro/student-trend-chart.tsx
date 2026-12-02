"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent } from "react";
import { CalendarDays } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useLatestRequest } from "@/hooks/use-latest-request";
import {
  STUDENT_TREND_RANGES,
  type StudentTrend,
  type StudentTrendDay,
  type StudentTrendRange,
} from "@/lib/student-trend";

const MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];

function dayLabel(date: string, withYear = false) {
  const [year, month, day] = date.split("-").map(Number);
  return `${day} ${MONTHS[month - 1]}${withYear ? ` ${year}` : ""}`;
}

/** Round an axis maximum up to 1, 2, 2.5 or 5 × 10ⁿ, with four steps of whole students. */
function niceAxis(max: number, steps = 4): number[] {
  const raw = Math.max(1, max / steps);
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((factor) => factor * power).find((value) => value >= raw) || raw;
  return Array.from({ length: steps + 1 }, (_, index) => Math.round(index * step * 100) / 100);
}

/**
 * What happened each day, as bars on one axis: the events are counted the
 * same way, so their heights compare. The running active count is not drawn
 * here (it sits thousands above the daily events and needed a second axis);
 * the dashboard shows its change on the active card.
 */
const SERIES = [
  { key: "registrations", label: "تسجيل جديد", color: "var(--chart-1)" },
  { key: "dismissals", label: "مفصولون", color: "var(--chart-4)" },
  { key: "archivals", label: "مؤرشفون", color: "var(--chart-archived)" },
] as const;

const HEIGHT = 280;
const PAD = { top: 16, right: 12, bottom: 34, left: 40 };

export function StudentTrendChart({
  syncKey,
  onDays,
}: {
  syncKey?: string | number;
  /** The loaded days, oldest first and ending today, for the numbers outside the chart. */
  onDays?: (days: StudentTrendDay[]) => void;
}) {
  const [range, setRange] = useState<StudentTrendRange>("30d");
  const [trend, setTrend] = useState<StudentTrend | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const beginRequest = useLatestRequest();
  const titleId = useId().replace(/:/g, "");

  // Loading shows only before the first chart; after that a new one replaces
  // it in place, and a failed refresh keeps the chart that is there.
  const loadedRef = useRef(false);
  const load = useCallback(async () => {
    const request = beginRequest();
    const quiet = loadedRef.current;
    if (!quiet) {
      setLoading(true);
      setError("");
    }
    try {
      const res = await fetch(`/api/stats/trend?range=${range}`, {
        credentials: "same-origin",
        cache: "no-store",
        signal: request.signal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || "تعذر تحميل إحصائيات الطلبة.");
      if (!request.isLatest()) return;
      setTrend(data as StudentTrend);
      loadedRef.current = true;
      setError("");
    } catch (cause) {
      if (!request.isLatest() || quiet) return;
      setError(cause instanceof Error ? cause.message : "تعذر تحميل إحصائيات الطلبة.");
    } finally {
      if (request.isLatest()) setLoading(false);
    }
  }, [beginRequest, range]);

  useEffect(() => {
    void load();
  }, [load, syncKey]);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  // Older responses had no archivals or reactivations: read them as none.
  const days = useMemo<StudentTrendDay[]>(
    () => (trend?.days || []).map((day) => ({ ...day, archivals: day.archivals ?? 0, reactivations: day.reactivations ?? 0 })),
    [trend],
  );

  useEffect(() => {
    if (days.length) onDays?.(days);
  }, [days, onDays]);

  const chart = useMemo(() => {
    if (!width || days.length === 0) return null;
    const innerWidth = Math.max(1, width - PAD.left - PAD.right);
    const innerHeight = HEIGHT - PAD.top - PAD.bottom;
    const baseline = PAD.top + innerHeight;
    const ticks = niceAxis(Math.max(...days.map((day) => Math.max(day.registrations, day.dismissals, day.archivals))));
    const top = ticks[ticks.length - 1];
    const y = (value: number) => baseline - (value / top) * innerHeight;
    // One slot per day; its bars side by side in the middle 70% of it.
    const slot = innerWidth / days.length;
    const bar = Math.max(1.5, Math.min(12, (slot * 0.7) / SERIES.length));
    const center = (index: number) => PAD.left + (index + 0.5) * slot;
    const bars = days.flatMap((day, index) =>
      SERIES.map((series, order) => ({
        key: `${day.date}-${series.key}`,
        series: series.key,
        color: series.color,
        x: center(index) - (bar * SERIES.length) / 2 + order * bar,
        y: y(day[series.key]),
        height: baseline - y(day[series.key]),
        value: day[series.key],
      })).filter((item) => item.value > 0),
    );
    // As many date labels as fit (about 70px each, at most six), always the
    // first and the last day.
    const fitting = Math.max(2, Math.min(6, Math.floor(innerWidth / 70)));
    const every = Math.max(1, Math.ceil(days.length / fitting));
    const labelIndexes = days.map((_, index) => index).filter((index) => index % every === 0 || index === days.length - 1);
    if (labelIndexes.length > 1 && labelIndexes[labelIndexes.length - 1] - labelIndexes[labelIndexes.length - 2] < every / 2) {
      labelIndexes.splice(labelIndexes.length - 2, 1);
    }
    return { innerWidth, innerHeight, ticks, y, slot, bar, center, bars, labelIndexes };
  }, [days, width]);

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    if (!chart || days.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const index = Math.floor((event.clientX - rect.left - PAD.left) / chart.slot);
    setHover(Math.min(days.length - 1, Math.max(0, index)));
  };

  const hovered = hover !== null && days[hover] ? days[hover] : null;
  const latest = days[days.length - 1];
  const totals = days.reduce(
    (sum, day) => ({
      registrations: sum.registrations + day.registrations,
      dismissals: sum.dismissals + day.dismissals,
      archivals: sum.archivals + day.archivals,
    }),
    { registrations: 0, dismissals: 0, archivals: 0 },
  );
  const rangeLabel = STUDENT_TREND_RANGES.find((item) => item.value === range)?.label || "";
  const summary = latest
    ? `${rangeLabel}: ${totals.registrations} تسجيل جديد، ${totals.dismissals} مفصول، ${totals.archivals} مؤرشف، و${latest.active} طالب نشط اليوم.`
    : "";

  return (
    <section className="tp-dashboard__panel tp-trend" aria-labelledby={`${titleId}-title`}>
      <header className="tp-dashboard__panel-head">
        <h3 id={`${titleId}-title`} className="tp-dashboard__panel-title">إحصائيات الطلبة</h3>
        <Select value={range} onValueChange={(value) => setRange(value as StudentTrendRange)}>
          <SelectTrigger className="tp-trend__range" aria-label="فترة الإحصائيات">
            <CalendarDays className="size-4 shrink-0 opacity-70" aria-hidden="true" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STUDENT_TREND_RANGES.map((item) => (
              <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </header>

      <div ref={boxRef} className="tp-trend__plot" dir="ltr" aria-busy={loading}>
        {error && !trend ? (
          <div className="tp-trend__message" dir="rtl" role="alert">
            <p>{error}</p>
            <button type="button" className="tp-trend__retry" onClick={() => void load()}>إعادة المحاولة</button>
          </div>
        ) : chart ? (
          <>
            <svg
              width={width}
              height={HEIGHT}
              viewBox={`0 0 ${width} ${HEIGHT}`}
              role="img"
              aria-label={`إحصائيات الطلبة، ${summary}`}
              onPointerMove={onPointerMove}
              onPointerLeave={() => setHover(null)}
              className="tp-trend__svg"
              data-loading={loading || undefined}
            >
              {chart.ticks.map((tick) => (
                <g key={`t-${tick}`}>
                  <line className="tp-trend__grid" x1={PAD.left} x2={PAD.left + chart.innerWidth} y1={chart.y(tick)} y2={chart.y(tick)} />
                  <text className="tp-trend__tick" x={PAD.left - 8} y={chart.y(tick)} textAnchor="end" dominantBaseline="middle">{tick}</text>
                </g>
              ))}
              {chart.labelIndexes.map((index) => (
                <text key={`x-${index}`} className="tp-trend__tick tp-trend__tick--x" x={chart.center(index)} y={HEIGHT - 10} textAnchor="middle" direction="rtl">
                  {dayLabel(days[index].date)}
                </text>
              ))}

              {hover !== null && hovered ? (
                <rect
                  className="tp-trend__hover"
                  x={chart.center(hover) - chart.slot / 2}
                  y={PAD.top}
                  width={chart.slot}
                  height={chart.innerHeight}
                  rx={Math.min(8, chart.slot / 4)}
                />
              ) : null}

              {chart.bars.map((item) => (
                <rect
                  key={item.key}
                  data-series={item.series}
                  x={item.x}
                  y={item.y}
                  width={chart.bar}
                  height={item.height}
                  rx={Math.min(3, chart.bar / 2)}
                  fill={item.color}
                />
              ))}
            </svg>

            {hover !== null && hovered ? (
              <div
                className="tp-trend__tooltip"
                dir="rtl"
                style={{
                  left: Math.min(Math.max(chart.center(hover), 90), width - 90),
                  top: 4,
                }}
                aria-hidden="true"
              >
                <p className="tp-trend__tooltip-date">{dayLabel(hovered.date, true)}</p>
                {SERIES.map((series) => (
                  <p key={series.key} className="tp-trend__tooltip-row">
                    <span className="tp-trend__dot" style={{ background: series.color }} />
                    <span className="tp-trend__tooltip-value">{hovered[series.key].toLocaleString("en-US")}</span>
                    <span>{series.label}</span>
                  </p>
                ))}
              </div>
            ) : null}
          </>
        ) : (
          <div className="tp-trend__message" dir="rtl">{loading ? "جاري تحميل الإحصائيات…" : "ماكو بيانات لهذه الفترة."}</div>
        )}
      </div>

      <ul className="tp-trend__legend">
        {SERIES.map((series) => (
          <li key={series.key}>
            <span className="tp-trend__dot" style={{ background: series.color }} aria-hidden="true" />
            {series.label}
          </li>
        ))}
      </ul>

      {/* The same numbers for screen readers, day by day. */}
      {days.length > 0 ? (
        <ul className="sr-only" aria-label={`إحصائيات الطلبة يوماً بيوم، ${rangeLabel}`}>
          {days.map((day) => (
            <li key={day.date}>
              {dayLabel(day.date, true)}: {day.registrations} تسجيل جديد، {day.dismissals} مفصول، {day.archivals} مؤرشف، {day.active} نشط
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
