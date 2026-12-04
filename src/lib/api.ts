import type { StoryAuditFacts } from "@/lib/student-story-audit";
import type { ExtractorLink } from "@/lib/telegram-extractor/config";
import type { GroupLinkRow } from "@/lib/telegram-extractor/group-links";
import type { AcademicBonusTrace, AcademicStaleRecord } from "@/lib/academic-types";
import type { TextShortcut, TextShortcutInput } from "@/lib/text-shortcuts";
import type { BulkDuplicateMatch } from "@/lib/bulk-duplicate-match";
import { withReadDeadline } from "./read-deadline";
import { getOutboxOwner, ownerHeaders, requestSessionCheck } from "./outbox-session";
import {
  beginTeacherProInteractionBlocker,
  inferTeacherProScopesFromEndpoint,
} from "./teacherpro-sync";
import { mutationCanBeReplayed } from "./mutation-replay-policy";
import { CALL_CLIENT_PROTOCOL } from "./call-batch";

/**
 * TeacherPro — API Service Layer
 * Handles all communication between the Zustand store and the backend API routes (Prisma/PostgreSQL).
 *
 * IMPORTANT: Mutations (POST/PUT/DELETE) return { ok: boolean, error?: string } so the
 * store can decide whether to update local state or show an error. This prevents the
 * "phantom delete" bug where the UI shows success but the database rejected the operation.
 */

// ─── Generic Helpers ──────────────────────────────────────────────────────────

function toUserFriendlyError(
  raw: unknown,
  fallback = "تعذر تنفيذ العملية حالياً. حاول مرة أخرى.",
): string {
  const message = typeof raw === "string" ? raw : fallback;
  const normalized = message.toLowerCase();

  if (!message.trim()) return fallback;
  if (
    normalized.includes("failed to fetch") ||
    normalized.includes("networkerror") ||
    normalized.includes("network error")
  ) {
    return "تعذر الاتصال بالنظام. تحقق من الإنترنت ثم حاول مرة أخرى.";
  }
  if (normalized.includes("unexpected token") || normalized.includes("json")) {
    return "استجابة النظام غير مفهومة. حاول تحديث الصفحة.";
  }
  if (normalized.includes("id is required")) {
    return "تعذر تحديد السجل المطلوب. حدّث الصفحة ثم حاول مرة أخرى.";
  }
  if (normalized.includes("foreign key") || normalized.includes("constraint")) {
    return "لا يمكن تنفيذ العملية لأن السجل مرتبط ببيانات أخرى.";
  }
  if (/^http\s?\d{3}$/i.test(message.trim())) {
    return "تعذر تنفيذ العملية على النظام. حاول مرة أخرى.";
  }

  return message;
}

async function readApiError(res: Response, fallback: string): Promise<string> {
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const err = (await res.json().catch(() => null)) as {
      error?: unknown;
      message?: unknown;
    } | null;
    return toUserFriendlyError(err?.error ?? err?.message, fallback);
  }
  const text = await res.text().catch(() => "");
  return toUserFriendlyError(text, fallback);
}

export interface ApiResult {
  ok: boolean;
  error?: string;
  status?: number;
  transient?: boolean;
  queued?: boolean;
  data?: unknown;
  syncScopes?: string[];
  outcomeUnknown?: boolean;
}

function isTransientHttpStatus(status: number): boolean {
  return (
    status === 0 ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

function isTransientHttpResponse(res: Response): boolean {
  const explicit = String(
    res.headers.get("x-teacherpro-retryable") || "",
  ).toLowerCase();
  if (explicit === "0" || explicit === "false" || explicit === "no") {
    return false;
  }
  if (explicit === "1" || explicit === "true" || explicit === "yes") {
    return true;
  }
  return isTransientHttpStatus(res.status);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryTransientMutation(
  run: () => Promise<ApiResult>,
  attempts = 3,
): Promise<ApiResult> {
  let lastResult: ApiResult = {
    ok: false,
    error: "تعذر تنفيذ العملية حالياً.",
    transient: true,
    status: 0,
  };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    lastResult = await run();
    if (lastResult.ok || !lastResult.transient || attempt === attempts)
      return lastResult;
    await delay(250 * attempt);
  }
  return lastResult;
}

async function apiPost(endpoint: string, data: unknown): Promise<ApiResult> {
  const requestOwner = (data && typeof data === "object" && "_outboxOwnerUserId" in data) ? String((data as Record<string, unknown>)._outboxOwnerUserId) : getOutboxOwner();
  const releaseBlocker = beginTeacherProInteractionBlocker("api-post");
  try {
    const runOnce = async (): Promise<ApiResult> => {
      try {
        const res = await fetch(`/api/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...ownerHeaders(requestOwner) },
          credentials: "same-origin",
          body: JSON.stringify(data),
        });
        if (!res.ok) {
          const errorData = await res.clone().json().catch(() => null);
          const error = await readApiError(
            res,
            `تعذر حفظ البيانات (رمز ${res.status})`,
          );
          console.warn(`[API] POST /api/${endpoint} failed:`, error);
          if (res.status === 401) requestSessionCheck();
          return {
            ok: false,
            error,
            status: res.status,
            transient: isTransientHttpResponse(res),
            data: errorData,
          };
        }
        const contentType = res.headers.get("content-type") || "";
        const responseData = contentType.includes("application/json")
          ? await res.json().catch(() => null)
          : null;
        return {
          ok: true,
          data: responseData,
          syncScopes: inferTeacherProScopesFromEndpoint(`/api/${endpoint}`),
        };
      } catch (e) {
        const msg = toUserFriendlyError(
          e instanceof Error ? e.message : "Network error",
        );
        console.warn(`[API] POST /api/${endpoint} network error:`, e);
        return { ok: false, error: msg, status: 0, transient: true };
      }
    };
    const replaySafe = mutationCanBeReplayed(`/api/${endpoint}`, "POST", data);
    const persistTransientFailure = !(
      data &&
      typeof data === "object" &&
      (data as Record<string, unknown>).previewOnly === true
    );
    const result = replaySafe
      ? await retryTransientMutation(runOnce)
      : await runOnce();

    // If all retries exhausted on a transient failure, queue to outbox
    // so the mutation survives page reloads and is retried when network returns.
    if (
      !result.ok &&
      result.transient &&
      replaySafe &&
      persistTransientFailure
    ) {
      try {
        const { queueOnly } = require("./mutation-outbox");
        const queued = queueOnly({ ownerUserId: requestOwner,
          endpoint: `/api/${endpoint}`,
          method: "POST",
          payload: data,
        });
        return {
          ...result,
          queued: Boolean(queued.outboxId),
          syncScopes: inferTeacherProScopesFromEndpoint(`/api/${endpoint}`),
        };
      } catch {
        // mutation-outbox not available (SSR); return as-is.
      }
    }
    if (!result.ok && result.transient && !replaySafe) {
      return {
        ...result,
        outcomeUnknown: true,
        error:
          "انقطع الاتصال أثناء عملية غير قابلة للتكرار بأمان. حدّث البيانات للتحقق هل نُفذت، ثم أعدها يدوياً فقط إذا لم تظهر.",
      };
    }
    return result;
  } finally {
    releaseBlocker();
  }
}

async function apiPut(
  endpoint: string,
  data: Record<string, unknown>,
): Promise<ApiResult> {
  const requestOwner = (data && typeof data === "object" && "_outboxOwnerUserId" in data) ? String((data as Record<string, unknown>)._outboxOwnerUserId) : getOutboxOwner();
  const releaseBlocker = beginTeacherProInteractionBlocker("api-put");
  try {
    const runOnce = async (): Promise<ApiResult> => {
      try {
        const res = await fetch(`/api/${endpoint}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", ...ownerHeaders(requestOwner) },
          credentials: "same-origin",
          body: JSON.stringify(data),
        });
        if (!res.ok) {
          const errorData = await res.clone().json().catch(() => null);
          const error = await readApiError(
            res,
            `تعذر تحديث البيانات (رمز ${res.status})`,
          );
          console.warn(`[API] PUT /api/${endpoint} failed:`, error);
          if (res.status === 401) requestSessionCheck();
          return {
            ok: false,
            error,
            status: res.status,
            transient: isTransientHttpResponse(res),
            data: errorData,
          };
        }
        const contentType = res.headers.get("content-type") || "";
        const responseData = contentType.includes("application/json")
          ? await res.json().catch(() => null)
          : null;
        return {
          ok: true,
          data: responseData,
          syncScopes: inferTeacherProScopesFromEndpoint(`/api/${endpoint}`),
        };
      } catch (e) {
        const msg = toUserFriendlyError(
          e instanceof Error ? e.message : "Network error",
        );
        console.warn(`[API] PUT /api/${endpoint} network error:`, e);
        return { ok: false, error: msg, status: 0, transient: true };
      }
    };
    const replaySafe = mutationCanBeReplayed(`/api/${endpoint}`, "PUT", data);
    const result = replaySafe
      ? await retryTransientMutation(runOnce)
      : await runOnce();

    if (!result.ok && result.transient && replaySafe) {
      try {
        const { queueOnly } = require("./mutation-outbox");
        const queued = queueOnly({ ownerUserId: requestOwner,
          endpoint: `/api/${endpoint}`,
          method: "PUT",
          payload: data,
        });
        return {
          ...result,
          queued: Boolean(queued.outboxId),
          syncScopes: inferTeacherProScopesFromEndpoint(`/api/${endpoint}`),
        };
      } catch {
        // SSR; return as-is.
      }
    }
    if (!result.ok && result.transient && !replaySafe) {
      return {
        ...result,
        outcomeUnknown: true,
        error:
          "انقطع الاتصال بعد إرسال تعديل محمي من التكرار. حدّث البيانات للتحقق من النتيجة؛ لا تعِد الحفظ قبل المراجعة.",
      };
    }
    return result;
  } finally {
    releaseBlocker();
  }
}

async function apiDelete(
  endpoint: string,
  id: string,
  extraParams: Record<string, string | undefined> = {},
): Promise<ApiResult> {
  const requestOwner = getOutboxOwner();
  const releaseBlocker = beginTeacherProInteractionBlocker("api-delete");
  try {
    const params = new URLSearchParams();
    params.set("id", id);
    Object.entries(extraParams).forEach(([key, value]) => {
      if (value) params.set(key, value);
    });
    const queryString = params.toString();
    const fullEndpoint = `/api/${endpoint}?${queryString}`;

    const runOnce = async (): Promise<ApiResult> => {
      try {
        const res = await fetch(fullEndpoint, {
          method: "DELETE",
          headers: ownerHeaders(requestOwner),
          credentials: "same-origin",
        });
        if (!res.ok) {
          const errorData = await res.clone().json().catch(() => null);
          const error = await readApiError(
            res,
            `تعذر حذف السجل (رمز ${res.status})`,
          );
          console.warn(`[API] DELETE /api/${endpoint} failed:`, error);
          if (res.status === 401) requestSessionCheck();
          return {
            ok: false,
            error,
            status: res.status,
            transient: isTransientHttpResponse(res),
            data: errorData,
          };
        }
        const contentType = res.headers.get("content-type") || "";
        const responseData = contentType.includes("application/json")
          ? await res.json().catch(() => null)
          : null;
        return {
          ok: true,
          data: responseData,
          syncScopes: inferTeacherProScopesFromEndpoint(fullEndpoint),
        };
      } catch (e) {
        const msg = toUserFriendlyError(
          e instanceof Error ? e.message : "Network error",
        );
        console.warn(`[API] DELETE /api/${endpoint} network error:`, e);
        return { ok: false, error: msg, status: 0, transient: true };
      }
    };
    const replaySafe = mutationCanBeReplayed(fullEndpoint, "DELETE");
    const result = replaySafe
      ? await retryTransientMutation(runOnce)
      : await runOnce();

    if (!result.ok && result.transient && replaySafe) {
      try {
        const { queueOnly } = require("./mutation-outbox");
        const queued = queueOnly({ ownerUserId: requestOwner,
          endpoint: fullEndpoint,
          method: "DELETE",
        });
        return {
          ...result,
          queued: Boolean(queued.outboxId),
          syncScopes: inferTeacherProScopesFromEndpoint(fullEndpoint),
        };
      } catch {
        // SSR; return as-is.
      }
    }
    if (!result.ok && result.transient && !replaySafe) {
      return {
        ...result,
        outcomeUnknown: true,
        error:
          "انقطع الاتصال أثناء الحذف، لذلك لا يمكن تأكيد النتيجة بأمان. حدّث البيانات للتحقق قبل تكرار الحذف.",
      };
    }
    return result;
  } finally {
    releaseBlocker();
  }
}

interface ApiGetResponse<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
  aborted?: boolean;
}

type ApiGetOptions = {
  signal?: AbortSignal;
  quietAbort?: boolean;
  params?: Record<string, string | number | undefined>;
};

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

async function apiGetResponse<T>(
  endpoint: string,
  quietStatuses: number[] = [],
  options: ApiGetOptions = {},
): Promise<ApiGetResponse<T>> {
  try {
    let url = `/api/${endpoint}`;
    if (options.params) {
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(options.params)) {
        if (value !== undefined && value !== null) search.set(key, String(value));
      }
      const qs = search.toString();
      if (qs) url += `?${qs}`;
    }
    return await withReadDeadline(async (signal) => {
      const res = await fetch(url, {
        credentials: "same-origin",
        signal,
      });
      if (!res.ok) {
        const error = await readApiError(res, "تعذر تحميل البيانات");
        if (!quietStatuses.includes(res.status)) {
          console.warn(`[API] GET /api/${endpoint} failed:`, error);
        }
        if (res.status === 401) requestSessionCheck();
        return { ok: false, status: res.status, data: null, error };
      }
      const json = await res.json();
      return { ok: true, status: res.status, data: json as T };
    }, options.signal);
  } catch (e) {
    if (isAbortError(e)) {
      if (!options.quietAbort) {
        console.debug(`[API] GET /api/${endpoint} aborted`);
      }
      return { ok: false, status: 0, data: null, aborted: true };
    }
    console.warn(`[API] GET /api/${endpoint} error:`, e);
    return {
      ok: false,
      status: 0,
      data: null,
      error: toUserFriendlyError(
        e instanceof Error ? e.message : "Network error",
      ),
    };
  }
}

async function apiGet<T>(
  endpoint: string,
  options: ApiGetOptions = {},
): Promise<T | null> {
  const result = await apiGetResponse<T>(endpoint, [], options);
  return result.ok ? result.data : null;
}

export interface AuthApiUser {
  id: string;
  username: string;
  name: string;
  role: string;
  roleId: string | null;
  permissions: string[];
  active: boolean;
  isAdmin?: boolean;
}

export interface AuthApiResult extends ApiResult {
  passwordWeak?: boolean;
  user?: AuthApiUser;
  status?: number;
}

export const authApi = {
  login: async (username: string, password: string): Promise<AuthApiResult> => {
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ username, password }),
      });
      if (!res.ok) {
        const error = await readApiError(res, "تعذر تسجيل الدخول");
        return { ok: false, error };
      }
      const json = (await res.json()) as { user?: AuthApiUser; passwordWeak?: boolean };
      return { ok: true, user: json.user, passwordWeak: json.passwordWeak };
    } catch (e) {
      return {
        ok: false,
        error: toUserFriendlyError(
          e instanceof Error ? e.message : "Network error",
        ),
      };
    }
  },
  logout: async (): Promise<ApiResult> => {
    try {
      const res = await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!res.ok)
        return {
          ok: false,
          error: await readApiError(res, "تعذر تسجيل الخروج"),
        };
      return { ok: true };
    } catch (e) {
      return {
        ok: false,
        error: toUserFriendlyError(
          e instanceof Error ? e.message : "Network error",
        ),
      };
    }
  },
  session: async (): Promise<AuthApiResult> => {
    const result = await apiGetResponse<{ user?: AuthApiUser; passwordWeak?: boolean }>(
      "auth/session", [401],
    );
    return result.ok
      ? { ok: true, user: result.data?.user, passwordWeak: result.data?.passwordWeak }
      : { ok: false, status: result.status, error: result.error };
  },
};

// ─── Data Loading from Server ─────────────────────────────────────────────────

export interface ServerData {
  courses?: Array<Record<string, unknown>>;
  chapters?: Array<Record<string, unknown>>;
  courseChapters?: Array<Record<string, unknown>>;
  students?: Array<Record<string, unknown>>;
  exams?: ExamApiRecord[];
  grades?: Array<Record<string, unknown>>;
  opportunityLogs?: Array<Record<string, unknown>>;
  studentLeaves?: Array<Record<string, unknown>>;
  studentCalls?: Array<Record<string, unknown>>;
  studentNotes?: Array<Record<string, unknown>>;
  users?: Array<Record<string, unknown>>;
  roles?: Array<Record<string, unknown>>;
  logs?: Array<Record<string, unknown>>;
}

export interface ExamApiRecord extends Record<string, unknown> {
  telegramOpenAt?: string | null;
  telegramCloseAt?: string | null;
}

export interface ExamMutationPayload extends Record<string, unknown> {
  telegramOpenAt?: string | null;
  telegramCloseAt?: string | null;
}

export interface StudentListQuery {
  q?: string;
  status?: string;
  gender?: string;
  courseProgram?: string;
  courseTerm?: string;
  studyType?: string;
  location?: string;
  courseId?: string;
  courseIds?: string;
  /** Used by OpportunitiesView for database-paginated opportunity filters. */
  opportunityStatus?: string;
  opportunityCount?: string;
  opportunityMode?: boolean;
  registryIssue?: string;
  /** Baghdad days «YYYY-MM-DD», both included, on the registration date. */
  registeredFrom?: string;
  registeredTo?: string;
  /** Registry-only opt-in: an empty status includes archived students too. */
  includeArchived?: boolean;
  page?: number;
  pageSize?: number;
}

export interface StudentListResponse {
  students: Array<Record<string, unknown>>;
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
}

export interface GradeListQuery {
  /** Read-only recorded opportunity effects for the returned grade page. */
  includeRecordedImpact?: boolean;
  examId?: string;
  studentId?: string;
  status?: string;
  statusFilter?: string;
  q?: string;
  courseId?: string;
  courseProgram?: string;
  courseTerm?: string;
  studyType?: string;
  nameLetter?: string;
  page?: number;
  pageSize?: number;
}

const DEFAULT_STUDENT_PAGE_SIZE = 50;
const DEFAULT_GRADE_PAGE_SIZE = 100;
const LIST_ALL_PAGE_SIZE = 500;

export interface StudentStatusCounts {
  total: number;
  active: number;
  dismissed: number;
  archived: number;
  other: number;
  noActiveChapter: number;
}

export interface StudentStatsResponse extends StudentStatusCounts {
  system: StudentStatusCounts;
  filtered: StudentStatusCounts;
  /** Every filter but the status: what each status button would show. */
  statusCounts?: StudentStatusCounts;
  systemTotal: number;
  source: "database";
}

export interface StudentStatsQuery {
  q?: string;
  status?: string;
  gender?: string;
  courseId?: string;
  courseProgram?: string;
  courseTerm?: string;
  studyType?: string;
  location?: string;
  registryIssue?: string;
  registeredFrom?: string;
  registeredTo?: string;
}

export interface StudentDeleteImpactResponse {
  student: { id: string; name: string; code: string; status: string };
  counts: {
    grades: number;
    leaves: number;
    calls: number;
    notes: number;
    opportunityLogs: number;
    gradeSmartNotes: number;
  };
  totalRelations: number;
  hasRelations: boolean;
  archiveRecommended: boolean;
  blockingReasons: string[];
  previewToken: string;
  source: "database";
}

export interface OpportunityCountSet {
  total: number;
  hasOpportunities: number;
  noOpportunities: number;
  dismissed: number;
  active: number;
  noActiveChapter: number;
  activeChapterConflicts: number;
  zeroOpportunityLimit: number;
  overLimit: number;
  fullOpportunities: number;
  belowFullOpportunities: number;
}

export interface OpportunityStatsResponse extends OpportunityCountSet {
  system: OpportunityCountSet;
  filtered: OpportunityCountSet;
  /** Every filter but the status: what each status button would show. */
  statusCounts?: { all: number; active: number; hasOpportunities: number; noOpportunities: number; dismissed: number; bonusOnTheWay?: number; bonusEarned?: number };
  source: "database";
}

export interface OpportunityStudentActionResponse {
  student?: Record<string, unknown> | null;
  opportunityLog?: Record<string, unknown> | null;
  source: "database";
  reactivated?: boolean;
}

export interface OpportunityBulkTargetsResponse {
  totalMatching: number;
  eligibleWithActiveChapter: number;
  noActiveChapter: number;
  activeChapterConflicts: number;
  zeroOpportunityLimit: number;
  invalidOpportunitySource: number;
  excludedDismissed: number;
  /** Dismissed students a bulk add returns to active (0 when they are excluded). */
  returningDismissed?: number;
  excludedFullOpportunities: number;
  skipped: number;
  targetCount: number;
  previewToken: string;
  source: "database";
}

export interface OpportunityBulkAdjustResponse {
  updatedStudents: number;
  /** Dismissed students the bulk add returned to active. */
  reactivatedStudents?: number;
  savedOpportunityLogs: number;
  savedStudentNotes: number;
  totalMatching: number;
  eligibleWithActiveChapter: number;
  noActiveChapter: number;
  activeChapterConflicts: number;
  zeroOpportunityLimit: number;
  invalidOpportunitySource: number;
  skipped: number;
  source: "database";
}

export interface GradeCoverageStatsResponse {
  withGrade: number;
  withoutGrade: number;
  total: number;
  source: "database";
}

export interface ExamRecordStat {
  total: number;
  passCount: number;
  notPassedCount: number;
  protectedCount: number;
  /** Mean of the written scores; missing from older responses. */
  averageScore?: number | null;
}

export interface ExamStatsResponse {
  statsByExamId: Record<string, ExamRecordStat>;
  source: "database";
  generatedAt?: string;
}

export interface StudentProfileStatsResponse {
  studentId: string;
  student?: Record<string, unknown>;
  grades: number;
  exams: number;
  absent: number;
  absences?: number;
  success: number;
  failed: number;
  graceGrades: number;
  noDiscountGrades: number;
  beforeRegistrationGrades?: number;
  excusedGrades?: number;
  cheatingGrades?: number;
  opportunities: number;
  baseOpportunities: number;
  opportunityLimit: number | null;
  opportunitySource: "student-record";
  opportunityLimitSource:
    "active-chapter" | "no-active-chapter" | "active-chapter-conflict";
  opportunityHealth:
    | "ready"
    | "zero-limit"
    | "missing-active-chapter"
    | "active-chapter-conflict";
  hasActiveChapter: boolean;
  activeChapterConflictCount: number;
  activeChapter: { id: string; name: string; opportunities: number } | null;
  isOpportunityFull: boolean;
  isOpportunityOverLimit: boolean;
  deductedMovements: number;
  deductions?: number;
  addedMovements: number;
  calls?: number;
  leaves?: number;
  notes?: number;
  dismissals?: number;
  reactivations?: number;
  timeline?: number;
  timelineTruncated?: boolean;
  actions: number;
  audit?: StudentProfileAuditMetadata;
  sections?: StudentProfileSectionAccess;
  snapshotVersion?: string;
  source: "database";
  generatedAt?: string;
}

export interface StudentProfileSectionAccess {
  students: boolean;
  grades: boolean;
  opportunities: boolean;
  followUp: boolean;
  logs: boolean;
  archives: boolean;
}

export interface StudentProfileAuditMetadata {
  limit: number;
  returned: number;
  truncated: boolean;
  matchSource:
    | "student-id-or-exact-code"
    | "redacted";
}

export interface StudentAcademicUpdateImpactResponse {
  studentId: string;
  studentName: string;
  requiresConfirmation: boolean;
  changes: { dateChanged: boolean };
  current: { createdAt: string };
  proposed: { createdAt: string };
  impact: {
    totalGrades: number;
    changedGrades: number;
    becameProtected: number;
    becameChargeable: number;
    movedBeforeRegistration: number;
    returnedAfterRegistration: number;
    sample: Array<{
      examId: string;
      examName: string;
      examDate: string;
      before: string;
      after: string;
    }>;
  };
  previewToken: string;
  projection: {
    current: {
      opportunities: number;
      status: string;
      dismissalReason: string;
      automaticOpportunityLogs: number;
    };
    projected: {
      opportunities: number;
      status: string;
      dismissalReason: string;
      automaticOpportunityLogs: number;
    };
  } | null;
  source: "database";
  generatedAt?: string;
}

export interface StudentEnrollmentArchiveRecord {
  id: string;
  studentId: string;
  fromCourseId: string;
  fromCourseName: string;
  toCourseId?: string | null;
  toCourseName: string;
  resetKind: string;
  reason: string;
  createdById?: string | null;
  createdByName?: string | null;
  createdAt: string;
  snapshot: Record<string, unknown>;
}

/**
 * سياق الفصل النشط الحالي كما يعيده /api/students/profile-log: يحدد امتحانات
 * الدورة التي انصنعت بعد بداية الفصل النشط (آخر انتقال للدورة) ليعرض تقرير
 * HTML ورسالة تليگرام درجات الفصل النشط وحدها.
 */
export interface StudentActiveChapterContext {
  id: string;
  name: string;
  since: string | null;
  examIds: string[];
}

export interface StudentProfileLogResponse {
  studentId: string;
  student?: Record<string, unknown>;
  currentChapter?: StudentActiveChapterContext | null;
  grades: Array<Record<string, unknown>>;
  exams?: Array<Record<string, unknown>>;
  opportunityLogs: Array<Record<string, unknown>>;
  studentLeaves: Array<Record<string, unknown>>;
  studentCalls: Array<Record<string, unknown>>;
  studentNotes: Array<Record<string, unknown>>;
  logs: Array<Record<string, unknown>>;
  enrollmentArchives?: StudentEnrollmentArchiveRecord[];
  audit?: StudentProfileAuditMetadata;
  /** What «ملف الطالب» needs beyond the rows above to tell the story. */
  story?: {
    audit: StoryAuditFacts;
    gracePeriods: Array<Record<string, unknown>>;
    pendingGrades: Array<Record<string, unknown>>;
  };
  allCourseExams?: Array<Record<string, unknown>>;
  sections?: StudentProfileSectionAccess;
  snapshotVersion?: string;
  source: "database";
  generatedAt?: string;
}

export interface SyncVersionResponse {
  ok: true;
  version: string;
  latestAt: string | null;
  counts: Record<string, number>;
  maxDates: Record<string, string>;
  source: "database";
  generatedAt: string;
}

export interface CallStatsQuery {
  courseId?: string;
  examId?: string;
  statusFilter?: string;
  contactStatusFilter?: string;
  notesFilter?: string;
  gradeFrom?: string;
  gradeTo?: string;
  q?: string;
  filterQ?: string;
}

export interface CallStatsResponse {
  total: number;
  contacted: number;
  unanswered: number;
  wrong: number;
  noAction: number;
  /** Per contact action, ignoring the contact filter itself (the filter buttons' counts). */
  contactCounts?: { all: number; noAction: number; contacted: number; unanswered: number; wrong: number };
  source: "database";
}

export interface CallCandidatesQuery extends CallStatsQuery {
  page?: number;
  pageSize?: number;
  /** «دفعتي»: this calls window, made by the browser. */
  window?: string;
  /** Take a new batch now (only when this window holds none). */
  claim?: boolean;
  /** Let go of this window's batch first (its filters changed). */
  release?: boolean;
  /** The export: every matching student, whoever holds them. */
  exportAll?: boolean;
}

/** «دفعتي»: this window's batch and what is left for everyone. */
export interface CallBatchInfo {
  size: number;
  mine: number;
  available: number;
  othersWorking: number;
}

export interface CallCandidatesResponse {
  rows?: Array<Record<string, unknown>>;
  students: Array<Record<string, unknown>>;
  grades: Array<Record<string, unknown>>;
  exams?: Array<Record<string, unknown>>;
  studentCalls: Array<Record<string, unknown>>;
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
  batch?: CallBatchInfo | null;
  source: "database";
}

export interface CallCourseExamsResponse {
  exams: Array<Record<string, unknown>>;
  source: "database";
}

export interface CourseOverviewRow {
  id: string;
  course: Record<string, unknown>;
  counts: {
    students: number;
    activeStudents: number;
    dismissedStudents: number;
    archivedStudents: number;
    exams: number;
    activeExams: number;
    inactiveExams: number;
    courseChapters: number;
    activeChapters: number;
    archivedCourseChapters: number;
  };
  usage: {
    programs: Record<string, number>;
    studyTypes: Record<string, number>;
    locations: Record<string, number>;
  };
  activeChapter: { id: string; name: string; opportunities: number } | null;
  deleteSafety: {
    canDelete: boolean;
    blockers: string[];
    recommendedAction: string;
  };
  configWarnings: string[];
  examSamples?: string[];
}

export interface CourseOverviewResponse {
  rows: CourseOverviewRow[];
  total: number;
  stats: {
    total: number;
    active: number;
    inactive: number;
    withStudents: number;
    deletable: number;
  };
  source: "database";
  generatedAt?: string;
}

export interface CourseStudentSyncPreview {
  configTouched: boolean;
  totalStudents: number;
  eligibleStudents: number;
  compatibleStudents: number;
  blockedStudents: number;
  skippedArchived: number;
  studentsToUpdate: number;
  unchangedStudents: number;
  fieldChanges: {
    courseTerm: number;
    baghdadMode: number;
    mainSite: number;
    subSite: number;
  };
  blockerSamples: string[];
  canSync: boolean;
  canSave: boolean;
  blockingMessage?: string | null;
  previewToken: string;
  source: "database";
}

export interface ChapterOpportunityPreview {
  chapterId: string;
  chapterName: string;
  previousOpportunities: number;
  nextOpportunities: number;
  changed: boolean;
  activeCourses: number;
  courseIds: string[];
  courseNames: string[];
  affectedStudents: number;
  activeStudents: number;
  dismissedStudents: number;
  skippedArchived: number;
  currentlyAboveNewCap: number;
  baselinesToChange: number;
  previewToken: string;
  source: "database";
}

export interface CourseChapterActionPreview {
  action: "activate" | "deactivate";
  courseChapterId: string;
  course: { id: string; name: string };
  chapter: { id: string; name: string; opportunities: number };
  currentActive: boolean;
  canExecute: boolean;
  blockingMessage?: string | null;
  impact: {
    activeStudents: number;
    dismissedStudents: number;
    archivedStudents: number;
    affectedStudents: number;
    balancesThatWillBeZeroed: number;
    archiveEntries: number;
    otherActiveLinksToDisable: number;
  };
  message: string;
  previewToken: string;
  source: "database";
}

export interface ExamCreateContextRow {
  id: string;
  course: Record<string, unknown>;
  activeChapterCount: number;
  activeChapter: { id: string; name: string; opportunities: number } | null;
  activeStudents: number;
  siteCounts: Record<string, number>;
  canSelectForExam: boolean;
  blockers: string[];
}

export interface ExamCreateContextResponse {
  source: "database";
  rows: ExamCreateContextRow[];
  stats: {
    totalCourses: number;
    selectableCourses: number;
    blockedCourses: number;
    activeStudents: number;
  };
}

export interface ChapterOverviewResponse {
  source: "database";
  generatedAt?: string;
  stats: {
    courses: number;
    chapters: number;
    links: number;
    coursesWithoutActiveChapter: number;
    coursesWithMultipleActiveChapters: number;
    studentsZeroZeroWithActive: number;
    studentsAboveChapterCap: number;
    deletableChapters: number;
  };
  courseRows: Array<{
    id: string;
    course: { id: string; name: string; active: boolean };
    counts: {
      students: number;
      activeStudents: number;
      dismissedStudents: number;
      archivedStudents: number;
      nonArchivedStudents: number;
      linkedChapters: number;
      activeLinks: number;
      zeroZeroWithActive: number;
      aboveCap: number;
      nonZeroWithoutActive: number;
    };
    activeLink: ChapterCourseLinkOverview | null;
    links: ChapterCourseLinkOverview[];
    warnings: string[];
    health: { needsRepair: boolean; canSafelyActivate: boolean };
  }>;
  chapterRows: Array<{
    id: string;
    chapter: { id: string; name: string; opportunities: number };
    counts: {
      linkedCourses: number;
      activeLinks: number;
      archivedLinks: number;
      archiveEntries: number;
      opportunityLogs: number;
    };
    deleteSafety: {
      canDelete: boolean;
      blockers: string[];
      recommendedAction: string;
    };
  }>;
}

export interface ChapterCourseLinkOverview {
  id: string;
  courseId: string;
  chapterId: string;
  active: boolean;
  archived: boolean;
  archiveCount: number;
  chapter: { id: string; name: string; opportunities: number };
  deleteSafety: { canDelete: boolean; blockers: string[] };
}

export interface GradeListResponse {
  grades: Array<Record<string, unknown>>;
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
}

/** One student in the grade records, with counts over their whole record. */
export interface GradeStudentSummary {
  student: Record<string, unknown>;
  totalExams: number;
  numericCount: number;
  absentCount: number;
  cheatingCount: number;
  lastActivityAt: string | null;
  latestGrade: {
    studentId: string;
    status: string;
    score: number | null;
    exam: { id: string; name: string; date: string; fullMark: number } | null;
  } | null;
}

export interface GradeStudentListResponse {
  students: GradeStudentSummary[];
  totals: {
    students: number;
    records: number;
    numeric: number;
    absent: number;
    cheating: number;
  };
  /** Students per quick status, whatever status is picked. */
  statusCounts?: { all: number; hasGrade: number; absent: number; cheating: number };
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
}

export interface GradeEntrySheetResponse {
  exam: Record<string, unknown>;
  students: Array<Record<string, unknown>>;
  grades: Array<Record<string, unknown>>;
  studentLeaves: Array<Record<string, unknown>>;
  opportunityLogs: Array<Record<string, unknown>>;
  courseChapters: Array<Record<string, unknown>>;
  source: "database";
}

export type GradeSmartNoteCategory =
  | "DISMISSED_PENDING"
  | "GRACE_SCORED"
  | "BEFORE_REGISTRATION_PENDING"
  | "LEAVE_PENDING"
  | "ARCHIVED_PENDING";

export type GradeSmartNoteStatus =
  | "PENDING"
  | "PROCESSED"
  | "CONFLICT"
  | "REJECTED";

export interface GradeSmartNoteRecord {
  id: string;
  category: GradeSmartNoteCategory;
  status: GradeSmartNoteStatus;
  examId: string;
  studentId: string;
  examNameSnapshot: string;
  examDateSnapshot: string;
  studentNameSnapshot: string;
  studentCodeSnapshot: string;
  score: number | null;
  reason: string;
  attemptedById?: string | null;
  attemptedByName?: string | null;
  attemptedAt: string;
  resolution?: string | null;
  resolutionById?: string | null;
  resolutionByName?: string | null;
  resolvedAt?: string | null;
  resolutionGradeId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GradeSmartNotesResponse {
  notes: GradeSmartNoteRecord[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  statusCounts: Partial<Record<GradeSmartNoteStatus, number>>;
  categoryCounts: Partial<Record<GradeSmartNoteCategory, number>>;
  /** With an exam filter: each typed score that was not rejected. */
  scoredStudents?: Array<{ studentId: string; category: GradeSmartNoteCategory }>;
}

interface PaginatedApiEnvelope extends Record<string, unknown> {
  total?: number;
  totalCount?: number;
  page?: number;
  pageSize?: number;
  limit?: number;
  totalPages?: number;
  hasMore?: boolean;
}

async function apiGetAllPages<T extends Record<string, unknown>>(
  endpoint: string,
  collectionKey: keyof T,
  requestedPageSize = 500,
): Promise<T | null> {
  const collected: unknown[] = [];
  let page = 1;
  let totalPages = 1;
  let lastResponse: (T & PaginatedApiEnvelope) | null = null;

  while (page <= totalPages) {
    const separator = endpoint.includes("?") ? "&" : "?";
    const response = await apiGet<T & PaginatedApiEnvelope>(
      `${endpoint}${separator}page=${page}&pageSize=${requestedPageSize}`,
    );
    if (!response) return null;

    lastResponse = response;
    const pageItems = response[collectionKey];
    if (Array.isArray(pageItems)) collected.push(...pageItems);

    const effectivePageSize = Number(
      response.pageSize || response.limit || requestedPageSize,
    );
    const total = Number(
      response.totalCount ?? response.total ?? collected.length,
    );
    totalPages = Math.max(
      1,
      Number(response.totalPages || 0) ||
        Math.ceil(total / Math.max(1, effectivePageSize)),
    );

    if (!response.hasMore || page >= totalPages) break;
    page += 1;

    // Defensive guard against malformed paginated responses. This is not a data cap;
    // normal APIs stop through hasMore/totalPages above.
    if (page > 10000) {
      console.warn(
        `[API] Aborted all-pages read for /api/${endpoint}: invalid pagination metadata.`,
      );
      break;
    }
  }

  return {
    ...(lastResponse || ({} as T)),
    [collectionKey]: collected,
    totalCount: Number(
      lastResponse?.totalCount ?? lastResponse?.total ?? collected.length,
    ),
    total: Number(
      lastResponse?.total ?? lastResponse?.totalCount ?? collected.length,
    ),
    page: 1,
    pageSize: collected.length,
    totalPages: 1,
    hasMore: false,
  } as T;
}

function buildQueryString(
  params: Record<string, string | number | undefined>,
): string {
  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === "") return;
    searchParams.set(key, String(value));
  });
  return searchParams.toString();
}

/** Load the small, permission-filtered startup payload in one authenticated read.
 * Students, grades and history stay paginated in their owning screens. */
export async function loadAllFromServer(): Promise<ServerData | null> {
  const result = await apiGetResponse<ServerData>("bootstrap", [401]);
  if (!result.ok || !result.data) return null;

  try {
    const { flushOutbox } = require("./mutation-outbox");
    void flushOutbox();
  } catch {
    // SSR; skip.
  }
  return result.data;
}

// ─── Course API ───────────────────────────────────────────────────────────────

export const courseApi = {
  list: () => apiGetAllPages<Pick<ServerData, "courses">>("courses", "courses"),
  overview: (options: ApiGetOptions = {}) =>
    apiGet<CourseOverviewResponse>("courses/overview", options),
  add: (course: Record<string, unknown>) => apiPost("courses", course),
  previewUpdate: (id: string, updates: Record<string, unknown>) =>
    apiPut("courses", { id, ...updates, previewOnly: true }),
  update: (id: string, updates: Record<string, unknown>) =>
    apiPut("courses", { id, ...updates }),
  remove: (id: string) => apiDelete("courses", id),
  /**
   * يرجع الفصل النشط الوحيد غير المؤرشف للدورة من قاعدة البيانات مباشرةً.
   * استخدمه في نافذة تعديل الطالب بدل الاعتماد على كاش Zustand المحلي.
   */
  activeChapterForCourse: (courseId: string, options: ApiGetOptions = {}) =>
    apiGet<{
      courseId: string;
      hasActiveChapter: boolean;
      conflict: boolean;
      activeChapter: {
        id: string;
        name: string;
        opportunities: number;
        chapterId: string;
      } | null;
      source: "database";
      generatedAt: string;
    }>("courses/active-chapter", { ...options, params: { courseId } }),
};

// ─── Chapter API ──────────────────────────────────────────────────────────────

export const chapterApi = {
  overview: (options: ApiGetOptions = {}) =>
    apiGet<ChapterOverviewResponse>("chapters/overview", options),
  add: (chapter: { name: string; opportunities: number }) =>
    apiPost("chapters", chapter),
  previewUpdate: (id: string, updates: Record<string, unknown>) =>
    apiPut("chapters", { id, ...updates, previewOnly: true }),
  update: (id: string, updates: Record<string, unknown>) =>
    apiPut("chapters", { id, ...updates }),
  remove: (id: string, options: { confirmImpact?: boolean } = {}) =>
    apiDelete("chapters", id, {
      confirmImpact: options.confirmImpact ? "1" : undefined,
    }),
};

// ─── CourseChapter API ────────────────────────────────────────────────────────

export const courseChapterApi = {
  list: () =>
    apiGetAllPages<Pick<ServerData, "courseChapters">>(
      "course-chapters",
      "courseChapters",
    ),
  add: (cc: {
    id?: string;
    courseId: string;
    chapterId: string;
    active?: boolean;
    archived?: boolean;
    archive?: string;
  }) => apiPost("course-chapters", cc),
  previewAction: (courseChapterId: string, action: "activate" | "deactivate") =>
    apiPost("course-chapters/activate", {
      courseChapterId,
      action,
      previewOnly: true,
    }),
  activate: (
    courseChapterId: string,
    action: "activate" | "deactivate",
    options: { confirmImpact: boolean; previewToken: string },
  ) =>
    apiPost("course-chapters/activate", {
      courseChapterId,
      action,
      confirmImpact: options.confirmImpact,
      previewToken: options.previewToken,
    }),
  remove: (id: string, options: { confirmImpact?: boolean } = {}) =>
    apiDelete("course-chapters", id, {
      confirmImpact: options.confirmImpact ? "1" : undefined,
    }),
};

// ─── Student API ──────────────────────────────────────────────────────────────

export const studentStatsApi = {
  get: (query: StudentStatsQuery = {}) => {
    const queryString = buildQueryString({
      q: query.q,
      status: query.status,
      gender: query.gender,
      courseId: query.courseId,
      courseProgram: query.courseProgram,
      courseTerm: query.courseTerm,
      studyType: query.studyType,
      location: query.location,
      registryIssue: query.registryIssue,
      registeredFrom: query.registeredFrom,
      registeredTo: query.registeredTo,
    });
    return apiGet<StudentStatsResponse>(
      `students/stats${queryString ? `?${queryString}` : ""}`,
    );
  },
};

export interface StudentRegisterContextRow {
  id: string;
  course: Record<string, unknown>;
  activeChapter: { opportunities: number; name: string } | null;
  activeChapterCount: number;
  studentCount: number;
  canRegister: boolean;
  warnings: string[];
  counts: { total: number; active: number; dismissed: number };
}

export interface StudentRegisterContextResponse {
  rows: StudentRegisterContextRow[];
  courses: StudentRegisterContextRow[];
  stats: {
    active: number;
    selectable: number;
    withoutActiveChapter: number;
    withChapterConflict: number;
  };
  source: "database";
}

export interface StudentBulkPreviewRow {
  rowNumber: number;
  duplicateMessage: string | null;
  warnings: string[];
  /** Existing students this row duplicates (preview, for those who may view students). */
  matches?: BulkDuplicateMatch[];
}

export interface StudentBulkPreviewResponse {
  rows: StudentBulkPreviewRow[];
  source: "database";
}

/** «روابط الكروبات» of «استخراج من رسائل التليگرام»: one list on the server for all staff. */
export type TelegramGroupLinksResponse = {
  links: Record<string, ExtractorLink>;
  rows: GroupLinkRow[];
  /** Sent back on save: a list changed since is never overwritten. */
  revision: string;
  canManage: boolean;
};
export const telegramExtractorApi = {
  links: () => apiGet<TelegramGroupLinksResponse>("telegram-extractor/links"),
  /** `data` is a TelegramGroupLinksResponse on success. */
  saveLinks: (links: Array<ExtractorLink & { link: string }>, expectedRevision: string) =>
    apiPut("telegram-extractor/links", { links, expectedRevision }),
};

export const studentRegisterApi = {
  context: () =>
    apiGet<StudentRegisterContextResponse>("students/register-context"),
};

export const studentApi = {
  /** Unlinks the student from the bot's Telegram account; the username stays. */
  unlinkTelegram: (studentId: string, expectedTelegram: string) =>
    apiPost("students/unlink-telegram", { studentId, expectedTelegram }),
  /** «ملاحظات الفصل» of a dismissed student (the general edit never writes them). */
  updateDismissalNotes: (id: string, dismissalNotes: string, expectedMutationToken = "") =>
    apiPut("students/dismissal-notes", { studentId: id, dismissalNotes, expectedMutationToken }),
  list: async (
    query: StudentListQuery = {},
    options: ApiGetOptions = {},
  ): Promise<StudentListResponse | null> => {
    const queryString = buildQueryString({
      q: query.q,
      status: query.status,
      gender: query.gender,
      courseProgram: query.courseProgram,
      courseTerm: query.courseTerm,
      studyType: query.studyType,
      location: query.location,
      courseId: query.courseId,
      courseIds: query.courseIds,
      opportunityStatus: query.opportunityStatus,
      opportunityCount: query.opportunityCount,
      opportunityMode: query.opportunityMode ? "1" : undefined,
      registryIssue: query.registryIssue,
      registeredFrom: query.registeredFrom,
      registeredTo: query.registeredTo,
      includeArchived: query.includeArchived ? "1" : undefined,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? DEFAULT_STUDENT_PAGE_SIZE,
    });
    return apiGet<StudentListResponse>(
      `students${queryString ? `?${queryString}` : ""}`,
      options,
    );
  },
  add: (student: Record<string, unknown>) => apiPost("students", student),
  statusAction: (payload: Record<string, unknown>) =>
    apiPost("students/status-action", payload),
  /** «انسحاب»: adds «انسحاب» to the name and archives the student. */
  withdraw: (studentId: string) =>
    apiPost("students/withdraw", { studentId }),
  /** «الغاء الانسحاب»: removes «انسحاب» from the name and restores the student's previous state. */
  unwithdraw: (studentId: string) =>
    apiPost("students/unwithdraw", { studentId }),
  editSnapshot: (id: string) =>
    apiGet<{ student: Record<string, unknown> }>(
      `students/edit-snapshot?id=${encodeURIComponent(id)}`,
    ),
  updateImpact: (payload: Record<string, unknown>) =>
    // This POST only reads the proposed academic impact. Retry transient reads
    // without queuing them or reporting an uncertain student write.
    apiPost("students/update-impact", { ...payload, previewOnly: true }) as Promise<
      ApiResult & { data?: StudentAcademicUpdateImpactResponse }
    >,
  listAll: async (
    query: StudentListQuery = {},
  ): Promise<StudentListResponse | null> => {
    const pageSize = Math.min(
      Math.max(Number(query.pageSize || LIST_ALL_PAGE_SIZE), 1),
      LIST_ALL_PAGE_SIZE,
    );
    const collected: Array<Record<string, unknown>> = [];
    let page = 1;
    let totalCount = 0;
    let totalPages = 1;

    while (page <= totalPages) {
      const result = await studentApi.list({ ...query, page, pageSize });
      if (!result) return null;
      totalCount = Number(result.totalCount || 0);
      totalPages = Math.max(1, Number(result.totalPages || 1));
      collected.push(...(result.students || []));
      if (!result.hasMore || page >= totalPages) break;
      page += 1;
    }

    return {
      students: collected,
      totalCount,
      page: 1,
      pageSize: collected.length,
      totalPages: 1,
      hasMore: false,
    };
  },
  bulkAdd: (students: Array<Record<string, unknown>>) =>
    apiPost("students/bulk", { students }),
  bulkPreview: (students: Array<Record<string, unknown>>) =>
    apiPost("students/bulk", { students, previewOnly: true }) as Promise<
      ApiResult & { data?: StudentBulkPreviewResponse }
    >,
  deleteImpact: (id: string) =>
    apiGet<StudentDeleteImpactResponse>(
      `students/delete-impact?id=${encodeURIComponent(id)}`,
    ),
  update: (id: string, updates: Record<string, unknown>) =>
    apiPut("students", { id, ...updates }),
  /** One contact (Telegram username, student's or parent's number), from a card. */
  updateContact: (id: string, field: "username" | "phone" | "parentPhone", value: string) =>
    apiPut("students/contact", { studentId: id, field, value }),
  remove: (id: string, options: { previewToken: string }) =>
    apiDelete("students", id, { previewToken: options.previewToken }),
};

// ─── Exam API ─────────────────────────────────────────────────────────────────

export const examCreateContextApi = {
  get: (options: ApiGetOptions = {}) =>
    apiGet<ExamCreateContextResponse>("exams/create-context", options),
};

export const examApi = {
  add: (exam: ExamMutationPayload) => apiPost("exams", exam),
  update: (id: string, updates: ExamMutationPayload) =>
    apiPut("exams", { id, ...updates }),
  remove: (id: string, options: { confirmImpact?: boolean } = {}) =>
    apiDelete("exams", id, {
      confirmImpact: options.confirmImpact ? "1" : undefined,
    }),
};

// ─── Grade API ────────────────────────────────────────────────────────────────

export const gradeEntrySheetApi = {
  get: (examId: string, options: ApiGetOptions = {}) =>
    apiGet<GradeEntrySheetResponse>(
      `grades/entry-sheet?examId=${encodeURIComponent(examId)}`,
      options,
    ),
};

export const gradeSmartNotesApi = {
  list: (
    query: {
      examId?: string;
      studentId?: string;
      category?: GradeSmartNoteCategory;
      status?: GradeSmartNoteStatus;
      page?: number;
      pageSize?: number;
    } = {},
    options: ApiGetOptions = {},
  ) => {
    const queryString = buildQueryString({
      examId: query.examId,
      studentId: query.studentId,
      category: query.category,
      status: query.status,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 100,
    });
    return apiGet<GradeSmartNotesResponse>(
      `grade-smart-notes${queryString ? `?${queryString}` : ""}`,
      options,
    );
  },
};

export const gradeApi = {
  list: async (
    query: GradeListQuery = {},
    options: ApiGetOptions = {},
  ): Promise<GradeListResponse | null> => {
    const queryString = buildQueryString({
      includeRecordedImpact: query.includeRecordedImpact ? 1 : undefined,
      examId: query.examId,
      studentId: query.studentId,
      status: query.status,
      statusFilter: query.statusFilter,
      q: query.q,
      courseId: query.courseId,
      courseProgram: query.courseProgram,
      courseTerm: query.courseTerm,
      studyType: query.studyType,
      nameLetter: query.nameLetter,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? DEFAULT_GRADE_PAGE_SIZE,
    });
    return apiGet<GradeListResponse>(
      `grades${queryString ? `?${queryString}` : ""}`,
      options,
    );
  },
  /** Grade records grouped by student (one card per student). */
  listByStudent: async (
    query: GradeListQuery = {},
    options: ApiGetOptions = {},
  ): Promise<GradeStudentListResponse | null> => {
    const queryString = buildQueryString({
      groupBy: "student",
      examId: query.examId,
      statusFilter: query.statusFilter,
      q: query.q,
      courseId: query.courseId,
      courseProgram: query.courseProgram,
      courseTerm: query.courseTerm,
      studyType: query.studyType,
      nameLetter: query.nameLetter,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 10,
    });
    return apiGet<GradeStudentListResponse>(`grades?${queryString}`, options);
  },
  add: (grade: Record<string, unknown>) => apiPost("grades", grade),
  markMissingAbsent: (examId: string, studentIds: string[]) =>
    apiPost("grades/mark-missing-absent", { examId, studentIds }),
  update: (id: string, updates: Record<string, unknown>) =>
    apiPut("grades", { id, ...updates }),
  remove: (
    id: string,
    studentId?: string,
    examId?: string,
    expectedUpdatedAt?: string,
  ) => apiDelete("grades", id, { studentId, examId, expectedUpdatedAt }),
  removeAbsentByExam: async (examId: string): Promise<ApiResult> => {
    try {
      const params = new URLSearchParams({ examId, status: "غائب" });
      const res = await fetch(`/api/grades?${params.toString()}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (!res.ok) {
        const error = await readApiError(
          res,
          `تعذر إلغاء حالات الغياب (رمز ${res.status})`,
        );
        console.warn("[API] DELETE /api/grades absent-by-exam failed:", error);
        return {
          ok: false,
          error,
          status: res.status,
          transient: isTransientHttpResponse(res),
        };
      }
      const contentType = res.headers.get("content-type") || "";
      const responseData = contentType.includes("application/json")
        ? await res.json().catch(() => null)
        : null;
      return {
        ok: true,
        data: responseData,
        syncScopes: inferTeacherProScopesFromEndpoint(
          `/api/grades?${params.toString()}`,
        ),
      };
    } catch (e) {
      const msg = toUserFriendlyError(
        e instanceof Error ? e.message : "Network error",
      );
      console.warn("[API] DELETE /api/grades absent-by-exam network error:", e);
      return { ok: false, error: msg, status: 0, transient: true };
    }
  },
};

// ─── Database Stats APIs ─────────────────────────────────────────────────────

export const gradeCoverageStatsApi = {
  get: (
    query: {
      examId?: string;
      courseId?: string;
      courseProgram?: string;
      courseTerm?: string;
      studyType?: string;
      nameLetter?: string;
      q?: string;
    } = {},
    options: ApiGetOptions = {},
  ) => {
    const queryString = buildQueryString({
      examId: query.examId,
      courseId: query.courseId,
      courseProgram: query.courseProgram,
      courseTerm: query.courseTerm,
      studyType: query.studyType,
      nameLetter: query.nameLetter,
      q: query.q,
    });
    return apiGet<GradeCoverageStatsResponse>(
      `grades/stats${queryString ? `?${queryString}` : ""}`,
      options,
    );
  },
};

export const examStatsApi = {
  get: (examIds: string[] = [], options: ApiGetOptions = {}) => {
    const queryString = buildQueryString({
      examIds: examIds.filter(Boolean).join(","),
    });
    return apiGet<ExamStatsResponse>(
      `exams/stats${queryString ? `?${queryString}` : ""}`,
      options,
    );
  },
};

export const studentProfileStatsApi = {
  get: (studentId: string) => {
    const queryString = buildQueryString({ studentId });
    return apiGet<StudentProfileStatsResponse>(
      `students/profile-stats${queryString ? `?${queryString}` : ""}`,
    );
  },
};

/** «فحص الحسابات»: students whose saved record differs from the calculation. */
export const staleRecordsApi = {
  scan: (cursor?: string) =>
    apiGet<{ stale: AcademicStaleRecord[]; scanned: number; nextCursor: string | null }>(
      `students/stale-records?${buildQueryString({ cursor: cursor || "", limit: 100 })}`,
    ),
  fix: (studentIds: string[]) => apiPost("students/stale-records", { studentIds }),
};

/** «ليش ما تكافأ؟»: every «فرصة مكافأة» decision of one student, read-only. */
export const studentBonusTraceApi = {
  get: (studentId: string) =>
    apiGet<AcademicBonusTrace>(`students/bonus-trace?${buildQueryString({ studentId })}`),
  /** Only when the saved record differs from the calculation. */
  recalculate: (studentId: string) => apiPost("students/bonus-trace", { studentId }),
};

/**
 * «اختصارات»: the ready texts of the admin and the supervisors. Edits carry
 * what the window loaded, so they are refused (never queued and replayed
 * later) when someone else changed the buttons in between.
 */
export const textShortcutsApi = {
  list: () => apiGetResponse<{ shortcuts: TextShortcut[] }>("text-shortcuts"),
  add: (id: string, input: TextShortcutInput) => apiPost("text-shortcuts", { id, ...input }),
  edit: (shortcut: TextShortcut, input: TextShortcutInput) =>
    apiPut("text-shortcuts", { id: shortcut.id, ...input, expectedUpdatedAt: shortcut.updatedAt }),
  reorder: (order: string[], expectedRevision: string) =>
    apiPut("text-shortcuts", { order, expectedRevision }),
  remove: (id: string) => apiDelete("text-shortcuts", id),
};

export const studentProfileLogApi = {
  get: (studentId: string) => {
    const queryString = buildQueryString({ studentId });
    return apiGet<StudentProfileLogResponse>(
      `students/profile-log${queryString ? `?${queryString}` : ""}`,
    );
  },
};

/**
 * The HTML report's details of many students in one read (up to 100 ids):
 * per student, the same report fields /api/students/profile-log returns.
 */
export const studentReportDetailsApi = {
  get: (studentIds: string[]) =>
    apiGet<{ students: Record<string, StudentProfileLogResponse>; missing: string[] }>(
      `students/report-details?${new URLSearchParams({ ids: studentIds.join(",") }).toString()}`,
    ),
};

export const syncVersionApi = {
  get: () => apiGet<SyncVersionResponse>("sync/version"),
};

export const opportunityStatsApi = {
  get: (
    query: {
      courseId?: string;
      status?: string;
      opportunityCount?: string;
      q?: string;
    } = {},
  ) => {
    const queryString = buildQueryString({
      courseId: query.courseId,
      status: query.status,
      opportunityCount: query.opportunityCount,
      q: query.q,
    });
    return apiGet<OpportunityStatsResponse>(
      `opportunities/stats${queryString ? `?${queryString}` : ""}`,
    );
  },
  bulkTargets: (
    query: {
      courseId?: string;
      status?: string;
      opportunityCount?: string;
      q?: string;
      actionType?: "add" | "deduct";
      excludeDismissed?: boolean;
      excludeFullOpportunities?: boolean;
    } = {},
  ) => {
    const queryString = buildQueryString({
      courseId: query.courseId,
      status: query.status,
      opportunityCount: query.opportunityCount,
      q: query.q,
      actionType: query.actionType,
      excludeDismissed:
        query.excludeDismissed === undefined
          ? undefined
          : String(query.excludeDismissed),
      excludeFullOpportunities:
        query.excludeFullOpportunities === undefined
          ? undefined
          : String(query.excludeFullOpportunities),
    });
    return apiGet<OpportunityBulkTargetsResponse>(
      `opportunities/bulk-targets${queryString ? `?${queryString}` : ""}`,
    );
  },
  bulkAdjustByFilters: (payload: {
    courseId?: string;
    status?: string;
    opportunityCount?: string;
    q?: string;
    actionType: "add" | "deduct";
    amount: number;
    reason: string;
    excludeDismissed?: boolean;
    excludeFullOpportunities?: boolean;
    confirmImpact?: boolean;
    previewToken?: string;
  }) =>
    apiPost("opportunities/bulk-adjust", {
      mode: "filter",
      ...payload,
    }) as Promise<ApiResult & { data?: OpportunityBulkAdjustResponse }>,
  studentAction: (payload: {
    studentId?: string;
    logId?: string;
    actionType: "add" | "deduct" | "reset" | "undo";
    amount?: number;
    reason?: string;
    expectedStatus?: string;
  }) =>
    apiPost("opportunities/student-action", payload) as Promise<
      ApiResult & { data?: OpportunityStudentActionResponse }
    >,
};

export const callCourseExamsApi = {
  get: (courseId?: string, options: ApiGetOptions = {}) => {
    const queryString = buildQueryString({ courseId });
    return apiGet<CallCourseExamsResponse>(
      `student-calls/course-exams${queryString ? `?${queryString}` : ""}`,
      options,
    );
  },
};

export const callStatsApi = {
  get: (query: CallStatsQuery = {}, options: ApiGetOptions = {}) => {
    const queryString = buildQueryString({
      courseId: query.courseId,
      examId: query.examId,
      statusFilter: query.statusFilter,
      contactStatusFilter: query.contactStatusFilter,
      notesFilter: query.notesFilter,
      gradeFrom: query.gradeFrom,
      gradeTo: query.gradeTo,
      q: query.q,
      filterQ: query.filterQ,
    });
    return apiGet<CallStatsResponse>(
      `student-calls/stats${queryString ? `?${queryString}` : ""}`,
      options,
    );
  },
};

/** «المتابعة» export: candidate pages requested at the same time. */
const CALL_EXPORT_PARALLEL_PAGES = 3;

export const callCandidatesApi = {
  get: (query: CallCandidatesQuery = {}, options: ApiGetOptions = {}) => {
    const queryString = buildQueryString({
      courseId: query.courseId,
      examId: query.examId,
      statusFilter: query.statusFilter,
      contactStatusFilter: query.contactStatusFilter,
      notesFilter: query.notesFilter,
      gradeFrom: query.gradeFrom,
      gradeTo: query.gradeTo,
      q: query.q,
      filterQ: query.filterQ,
      window: query.window,
      // Tells the server this page keeps callers apart (see CALL_CLIENT_PROTOCOL).
      client: String(CALL_CLIENT_PROTOCOL),
      claim: query.claim ? "1" : undefined,
      release: query.release ? "1" : undefined,
      exportAll: query.exportAll ? "1" : undefined,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 120,
    });
    return apiGet<CallCandidatesResponse>(
      `student-calls/candidates${queryString ? `?${queryString}` : ""}`,
      options,
    );
  },
  listAll: async (
    query: CallCandidatesQuery = {},
  ): Promise<CallCandidatesResponse | null> => {
    const pageSize = Math.min(Math.max(Number(query.pageSize || 200), 1), 200);
    const collectedStudents: Array<Record<string, unknown>> = [];
    const collectedGrades: Array<Record<string, unknown>> = [];
    const collectedCalls: Array<Record<string, unknown>> = [];
    const collectedRows: Array<Record<string, unknown>> = [];
    const collectedExams = new Map<string, Record<string, unknown>>();
    const first = await callCandidatesApi.get({ ...query, page: 1, pageSize });
    if (!first) return null;
    const totalPages = first.hasMore ? Math.max(1, Number(first.totalPages || 1)) : 1;
    const results: Array<CallCandidatesResponse | null> = [first];
    // The other pages are independent reads, so a few go at once. A request
    // that holds or lets go of a batch keeps them one after another.
    const parallel = query.window || query.claim || query.release ? 1 : CALL_EXPORT_PARALLEL_PAGES;
    let nextPage = 2;
    await Promise.all(Array.from({ length: Math.min(parallel, totalPages - 1) }, async () => {
      while (nextPage <= totalPages) {
        const page = nextPage++;
        results[page - 1] = await callCandidatesApi.get({ ...query, page, pageSize });
      }
    }));
    if (results.some((result) => !result)) return null;
    let totalCount = 0;

    for (const result of results as CallCandidatesResponse[]) {
      totalCount = Number(result.totalCount || 0);
      collectedStudents.push(...(result.students || []));
      collectedGrades.push(...(result.grades || []));
      collectedCalls.push(...(result.studentCalls || []));
      collectedRows.push(...(result.rows || []));
      (result.exams || []).forEach((exam) => {
        const id = String(exam.id || "");
        if (id && !collectedExams.has(id)) collectedExams.set(id, exam);
      });
    }

    return {
      rows: collectedRows,
      students: collectedStudents,
      grades: collectedGrades,
      exams: Array.from(collectedExams.values()),
      studentCalls: collectedCalls,
      totalCount,
      page: 1,
      pageSize: collectedStudents.length,
      totalPages: 1,
      hasMore: false,
      source: "database",
    };
  },
};

// ─── OpportunityLog API ───────────────────────────────────────────────────────

export const opportunityLogApi = {
  /** The latest movements only (newest first), for «سجل حركات الفرص». */
  recent: (limit = 20) =>
    apiGet<Pick<ServerData, "opportunityLogs">>("opportunity-logs", {
      params: { page: "1", pageSize: String(limit) },
    }),
  list: (query?: { studentId?: string; pageSize?: number }) => {
    if (query?.studentId) {
      const qs = new URLSearchParams();
      qs.set("studentId", query.studentId);
      qs.set("pageSize", String(query.pageSize || 100));
      return apiGetAllPages<Pick<ServerData, "opportunityLogs">>(
        `opportunity-logs?${qs.toString()}`,
        "opportunityLogs",
      );
    }
    return apiGetAllPages<Pick<ServerData, "opportunityLogs">>(
      "opportunity-logs",
      "opportunityLogs",
    );
  },
};

// ─── Follow-up API ───────────────────────────────────────────────────────────

export const studentLeaveApi = {
  list: () =>
    apiGetAllPages<Pick<ServerData, "studentLeaves">>(
      "student-leaves",
      "studentLeaves",
    ),
  add: (leave: Record<string, unknown>) => apiPost("student-leaves", leave),
  update: (id: string, updates: Record<string, unknown>) =>
    apiPut("student-leaves", { id, ...updates }),
  remove: (id: string) => apiDelete("student-leaves", id),
};

type CallWindowBeat = { windowId: string; courseId: string; examId: string; away?: boolean; hold?: string; seenStatus?: string; takeOver?: boolean };
export type CallWindowBeatResult = {
  /** The students this window holds on the exam now. */
  held: string[];
  /** Whether a «خذه للاتصال» hold went through (false when someone else holds them). */
  holdOk: boolean;
  /** The student's status changed since the page loaded (the hold was not made). */
  changed: boolean;
  /** The student's current status when a hold was asked for. */
  status: string;
  /** The build the server runs; a different one means the page is out of date. */
  build: string;
  /** «خذه من فلان»: the colleague the student was taken from. */
  takenFrom?: string;
};

export type LiveCallWindowRow = {
  key: string;
  userName: string;
  courseName: string;
  examName: string;
  held: number;
  actedToday: number;
  openedAt: string;
  lastSeenAt: string;
  /** The page is in the background (on a call, screen locked); its batch waits. */
  away: boolean;
  mine: boolean;
};

/**
 * «دفعات»: an open calls window beats so its batch stays its own, and says
 * when it closes so the batch goes back at once. Plain requests: a missed
 * beat must never be queued and replayed later.
 */
export const callWindowApi = {
  /**
   * A beat. `away`: the page is going to the background (keepalive, so it is
   * sent even as the page freezes). Answers with the students this window
   * still holds, or null when the beat failed.
   */
  beat: async (body: CallWindowBeat): Promise<CallWindowBeatResult | null> => {
    try {
      const res = await fetch("/api/student-calls/presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        keepalive: Boolean(body.away),
        body: JSON.stringify(body),
      });
      if (!res.ok) return null;
      const data = (await res.json().catch(() => null)) as
        | { held?: unknown; holdOk?: unknown; changed?: unknown; status?: unknown; build?: unknown }
        | null;
      if (!Array.isArray(data?.held)) return null;
      return {
        held: data.held.map(String),
        holdOk: data.holdOk === true,
        changed: data.changed === true,
        status: typeof data.status === "string" ? data.status : "",
        build: typeof data.build === "string" ? data.build : "",
      };
    } catch {
      return null;
    }
  },
  /** «خذه للاتصال»: holds one student for this window unless someone else does. */
  hold: (body: Omit<CallWindowBeat, "away" | "hold"> & { studentId: string; seenStatus: string }) => {
    const { studentId, ...beat } = body;
    return callWindowApi.beat({ ...beat, hold: studentId });
  },
  close: (windowId: string) => {
    try {
      void fetch("/api/student-calls/presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        body: JSON.stringify({ windowId, close: true }),
      }).catch(() => undefined);
    } catch {
      // The window is dropped anyway once it stops beating.
    }
  },
  live: (options: ApiGetOptions = {}) =>
    apiGet<{ windows: LiveCallWindowRow[] }>("student-calls/presence", options),
};

export const studentCallApi = {
  list: () =>
    apiGetAllPages<Pick<ServerData, "studentCalls">>(
      "student-calls",
      "studentCalls",
    ),
  upsert: (call: Record<string, unknown>) => apiPost("student-calls", call),
};

export const studentNoteApi = {
  list: () =>
    apiGetAllPages<Pick<ServerData, "studentNotes">>(
      "student-notes",
      "studentNotes",
    ),
};

// ─── Log API ──────────────────────────────────────────────────────────────────

export type LogListQuery = {
  q?: string;
  module?: string;
  user?: string;
  /** Baghdad days «YYYY-MM-DD», both included. */
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
};

export const logApi = {
  list: (query: LogListQuery = {}, options: ApiGetOptions = {}) => {
    const queryString = buildQueryString({
      q: query.q,
      module: query.module,
      user: query.user,
      from: query.from,
      to: query.to,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 50,
    });
    return apiGet<
      Pick<ServerData, "logs"> & {
        modules?: string[];
        moduleCounts?: Array<{ module: string; count: number }>;
        users?: string[];
        /** Logs per user under the other filters. */
        userCounts?: Array<{ userName: string; count: number }>;
        totalCount?: number;
        systemTotalCount?: number;
        page?: number;
        pageSize?: number;
        totalPages?: number;
        hasMore?: boolean;
        source?: string;
      }
    >(`logs${queryString ? `?${queryString}` : ""}`, options);
  },
  add: async (log: Record<string, unknown>): Promise<ApiResult> => {
    // Use direct fetch instead of apiPost so that 403 responses (server-only
    // audit entries) don't trigger console.warn noise. The UI creates local
    // log entries for immediate feedback, but the server correctly rejects
    // sensitive (module/action) pairs with 403. We treat 403 as a successful
    // local-only audit entry so it doesn't trigger sync-error notifications
    // or outbox retries. Real audit records for sensitive actions are
    // written by the corresponding server route after the DB mutation.
    try {
      const res = await fetch("/api/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(log),
      });
      if (res.ok) return { ok: true };
      if (res.status === 403) return { ok: true }; // server-only entry — expected
      // Other errors (4xx except 403, 5xx) are real failures.
      const error = await readApiError(
        res,
        `تعذر حفظ السجل (رمز ${res.status})`,
      );
      return {
        ok: false,
        error,
        status: res.status,
        transient: isTransientHttpResponse(res),
      };
    } catch (e) {
      const msg = toUserFriendlyError(
        e instanceof Error ? e.message : "Network error",
      );
      return { ok: false, error: msg, status: 0, transient: true };
    }
  },
};
