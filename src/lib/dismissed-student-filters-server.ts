import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { studentIdentitySearchConditions } from "@/lib/student-search-server";
import { registrationCreatedAtWhere } from "@/lib/student-registration-filter";

export const DISMISSED_STUDENT_STATUS = "مفصول";

function cleanText(value: unknown): string {
  return String(value ?? "").trim();
}

/** A dismissal in the opportunity log: automatic, or a manual «فصل الطالب…». */
const DISMISSAL_LOG_WHERE: Prisma.OpportunityLogWhereInput = {
  OR: [
    { action: "فصل تلقائي" },
    { action: "خصم", reason: { startsWith: "فصل الطالب" } },
  ],
};

/** A dismissal recorded as an action note. */
const DISMISSAL_NOTE_WHERE: Prisma.StudentNoteWhereInput = {
  kind: "إجراء",
  OR: [
    { text: { startsWith: "فصل الطالب" } },
    { text: { startsWith: "تم فصل الطالب" } },
  ],
};

/** Students with a dismissal event, or with one on the given dates. */
export function dismissedHistoryWhere(
  date?: Prisma.DateTimeFilter | null,
): Prisma.StudentWhereInput {
  return {
    OR: [
      {
        opportunityLogs: {
          some: date ? { AND: [DISMISSAL_LOG_WHERE, { date }] } : DISMISSAL_LOG_WHERE,
        },
      },
      {
        studentNotes: {
          some: date ? { AND: [DISMISSAL_NOTE_WHERE, { date }] } : DISMISSAL_NOTE_WHERE,
        },
      },
    ],
  };
}

/** How soon after registering a dismissal counts as early (a missed grace period). */
export const EARLY_DISMISSAL_DAYS = 7;

/**
 * Students dismissed within EARLY_DISMISSAL_DAYS of their registration date.
 * Prisma cannot compare two columns, so the ids come from one query over the
 * same dismissal events as dismissedHistoryWhere.
 */
async function earlyDismissalStudentIds(): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT l."studentId" AS id
    FROM "OpportunityLog" l
    JOIN "Student" s ON s.id = l."studentId"
    WHERE (l.action = 'فصل تلقائي' OR (l.action = 'خصم' AND l.reason LIKE 'فصل الطالب%'))
      AND l.date <= s."createdAt" + make_interval(days => ${EARLY_DISMISSAL_DAYS})
    UNION
    SELECT n."studentId" AS id
    FROM "StudentNote" n
    JOIN "Student" s ON s.id = n."studentId"
    WHERE n.kind = 'إجراء'
      AND (n.text LIKE 'فصل الطالب%' OR n.text LIKE 'تم فصل الطالب%')
      AND n.date <= s."createdAt" + make_interval(days => ${EARLY_DISMISSAL_DAYS})
  `);
  return rows.map((row) => row.id);
}

function buildSearchWhere(rawQuery: string): Prisma.StudentWhereInput | null {
  const q = cleanText(rawQuery);
  if (!q) return null;
  // The shared student search (name, code, school, username, phones), plus
  // what only this page has: the dismissal reason and its note.
  return {
    OR: [
      ...(studentIdentitySearchConditions(q) || []),
      { dismissalReason: { contains: q, mode: "insensitive" } },
      { dismissalNotes: { contains: q, mode: "insensitive" } },
    ],
  };
}

export function composeDismissedStudentWhere(
  parts: Prisma.StudentWhereInput[],
): Prisma.StudentWhereInput {
  const filtered = parts.filter(Boolean);
  if (filtered.length === 0) return {};
  if (filtered.length === 1) return filtered[0];
  return { AND: filtered };
}

export function buildDismissedHistoryScopeWhere(
  rawScope: string | null | undefined,
): Prisma.StudentWhereInput {
  const scope = cleanText(rawScope);
  if (scope === "former") {
    return composeDismissedStudentWhere([
      { status: "نشط" },
      dismissedHistoryWhere(),
    ]);
  }
  if (scope === "all") {
    return {
      OR: [
        { status: DISMISSED_STUDENT_STATUS },
        composeDismissedStudentWhere([
          { status: "نشط" },
          dismissedHistoryWhere(),
        ]),
      ],
    };
  }
  return { status: DISMISSED_STUDENT_STATUS };
}

/**
 * Authoritative filter shared by dismissed-student lists and counters.
 * `historyScope=all` is used by إدارة المفصولين to include active students
 * who have a real dismissal event in their history. The historical marker is
 * informational only and never participates in academic calculations.
 */
export async function buildDismissedStudentWhere(
  searchParams: URLSearchParams,
): Promise<Prisma.StudentWhereInput> {
  const parts: Prisma.StudentWhereInput[] = [
    buildDismissedHistoryScopeWhere(searchParams.get("historyScope")),
  ];
  const searchWhere = buildSearchWhere(searchParams.get("q") || "");
  const courseId = cleanText(searchParams.get("courseId"));
  const notesFilter = cleanText(searchParams.get("notesFilter"));

  if (searchWhere) parts.push(searchWhere);
  if (courseId) parts.push({ courseId });

  if (notesFilter === "with-notes") {
    parts.push({ dismissalNotes: { not: "" } });
  } else if (notesFilter === "without-notes") {
    parts.push({ OR: [{ dismissalNotes: null }, { dismissalNotes: "" }] });
  }

  // «تاريخ الفصل»: a dismissal event on these Baghdad days.
  const dismissedOn = registrationCreatedAtWhere(
    searchParams.get("dismissedFrom"),
    searchParams.get("dismissedTo"),
  );
  if (dismissedOn) parts.push(dismissedHistoryWhere(dismissedOn));

  if (cleanText(searchParams.get("early")) === "1") {
    parts.push({ id: { in: await earlyDismissalStudentIds() } });
  }

  return composeDismissedStudentWhere(parts);
}
