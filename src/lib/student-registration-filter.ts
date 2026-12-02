import { baghdadDateKey } from "@/lib/baghdad-time";

/**
 * «تاريخ التسجيل» in the students registry: a ready range or two dates,
 * counted in Baghdad days on the student's createdAt (the same date the
 * dashboard counts registrations by). The screen keeps the preset, so
 * «اليوم» stays today the next day; the server only sees the two dates.
 */
export type RegistrationPreset = "" | "today" | "yesterday" | "7d" | "30d" | "custom";

export interface RegistrationFilter {
  preset: RegistrationPreset;
  /** «YYYY-MM-DD», used with «custom» only. */
  from: string;
  to: string;
}

export const EMPTY_REGISTRATION_FILTER: RegistrationFilter = { preset: "", from: "", to: "" };

export const REGISTRATION_PRESET_LABELS: Record<Exclude<RegistrationPreset, "">, string> = {
  today: "اليوم",
  yesterday: "أمس",
  "7d": "آخر 7 أيام",
  "30d": "آخر 30 يوم",
  custom: "من تاريخ إلى تاريخ",
};

const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function dayStartUtc(key: string): number | null {
  const match = DAY_KEY.exec(key);
  if (!match) return null;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  // Reject dates such as 2026-02-31 that Date.UTC rolls over.
  return new Date(time).toISOString().slice(0, 10) === key ? time : null;
}

export function isDayKey(value: unknown): value is string {
  return typeof value === "string" && dayStartUtc(value) !== null;
}

function shiftDay(key: string, days: number): string {
  return new Date((dayStartUtc(key) as number) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The chosen days, both included, or null when nothing is chosen. */
export function registrationRange(
  filter: RegistrationFilter,
  todayKey: string,
): { from: string; to: string } | null {
  switch (filter.preset) {
    case "today":
      return { from: todayKey, to: todayKey };
    case "yesterday": {
      const yesterday = shiftDay(todayKey, -1);
      return { from: yesterday, to: yesterday };
    }
    case "7d":
      return { from: shiftDay(todayKey, -6), to: todayKey };
    case "30d":
      return { from: shiftDay(todayKey, -29), to: todayKey };
    case "custom": {
      const from = isDayKey(filter.from) ? filter.from : "";
      const to = isDayKey(filter.to) ? filter.to : "";
      if (!from && !to) return null;
      if (from && to && from > to) return { from: to, to: from };
      return { from, to };
    }
    default:
      return null;
  }
}

/** A saved value from browser storage, kept only when it is still valid. */
export function readRegistrationFilter(saved: unknown): RegistrationFilter {
  if (!saved || typeof saved !== "object") return EMPTY_REGISTRATION_FILTER;
  const value = saved as Record<string, unknown>;
  const preset = String(value.preset || "");
  if (!(preset in REGISTRATION_PRESET_LABELS)) return EMPTY_REGISTRATION_FILTER;
  return {
    preset: preset as RegistrationPreset,
    from: preset === "custom" && isDayKey(value.from) ? value.from : "",
    to: preset === "custom" && isDayKey(value.to) ? value.to : "",
  };
}

/** The text of the active-filter chip, e.g. «التسجيل: اليوم» or «الفصل: أمس». */
export function registrationFilterLabel(
  filter: RegistrationFilter,
  todayKey: string,
  prefix = "التسجيل",
): string {
  if (!filter.preset) return "";
  if (filter.preset !== "custom") return `${prefix}: ${REGISTRATION_PRESET_LABELS[filter.preset]}`;
  const range = registrationRange(filter, todayKey);
  if (!range) return "";
  if (range.from && range.to) {
    return range.from === range.to ? `${prefix}: ${range.from}` : `${prefix}: ${range.from} ← ${range.to}`;
  }
  return range.from ? `${prefix}: من ${range.from}` : `${prefix}: حتى ${range.to}`;
}

/** Query parameters for the list, its counts and the export. */
export function registrationQuery(
  range: { from: string; to: string } | null,
): { registeredFrom?: string; registeredTo?: string } {
  if (!range) return {};
  return {
    ...(range.from ? { registeredFrom: range.from } : {}),
    ...(range.to ? { registeredTo: range.to } : {}),
  };
}

/**
 * A date condition for Baghdad days «from» to «to», both included (Baghdad
 * is UTC+3 all year). Invalid dates are ignored, and null means no
 * condition. Used for the registration date and the dismissal date.
 */
export function registrationCreatedAtWhere(
  rawFrom: string | null | undefined,
  rawTo: string | null | undefined,
): { gte?: Date; lt?: Date } | null {
  let from = isDayKey(rawFrom) ? rawFrom : "";
  let to = isDayKey(rawTo) ? rawTo : "";
  if (from && to && from > to) [from, to] = [to, from];
  const condition: { gte?: Date; lt?: Date } = {};
  if (from) condition.gte = new Date((dayStartUtc(from) as number) - 3 * 60 * 60 * 1000);
  if (to) condition.lt = new Date((dayStartUtc(to) as number) + DAY_MS - 3 * 60 * 60 * 1000);
  return from || to ? condition : null;
}

/** The same check on a student already on the screen (the offline copy). */
export function studentRegisteredInRange(
  createdAt: string | Date | null | undefined,
  range: { from: string; to: string } | null,
): boolean {
  if (!range) return true;
  const day = baghdadDateKey(createdAt);
  if (!day) return false;
  if (range.from && day < range.from) return false;
  if (range.to && day > range.to) return false;
  return true;
}
