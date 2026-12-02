"use client";

import { telegramUsername, whatsappLink } from "@/lib/contact-links";
import { useUrlNumberState, useUrlState } from "@/hooks/use-url-state";
import { displayReasonText } from "@/lib/reason-display";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTeacherStore, type Student } from "@/lib/teacher-store";
import { useShallow } from "zustand/react/shallow";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useActionLock } from "@/hooks/use-action-lock";
import { useTeacherProBackgroundSyncDetector, useTeacherProSyncKey } from "@/hooks/use-teacherpro-sync";
import { baghdadTodayKey, formatBaghdadDateTime } from "@/lib/baghdad-time";
import {
  REGISTRATION_PRESET_LABELS,
  readRegistrationFilter,
  registrationFilterLabel,
  registrationRange,
} from "@/lib/student-registration-filter";
import { studentApi, studentProfileLogApi } from "@/lib/api";
import { toast } from "@/lib/user-toast";
import { emitTeacherProDataChanged } from "@/lib/teacherpro-sync";
import {
  buildOpportunityTelegramAttachment,
  buildOpportunityTelegramHtml,
  buildOpportunityTelegramReport,
  canUseDirectDismissedTelegramDraft,
  canUseSingleDismissedTelegramMessage,
  escapeDismissedHistoryHtml,
  safeDismissedHistoryFileName,
  type OpportunityTelegramDetails,
  type OpportunityTelegramStudent,
} from "@/lib/dismissed-history";
import {
  buildStudentDetailsFromProfileLog,
  sanitizeStudentDetailsForHtml,
} from "./export-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
} from "@/components/ui/alert-dialog";
import { Label } from "@/components/ui/label";
import {
  peekDismissedStudentFocus,
  subscribeDismissedStudentFocus,
} from "@/lib/dismissed-focus";
import { ListToolbar } from "./list-toolbar";
import { RowActionsMenu } from "./row-actions-menu";
import { StudentCodeButtons } from "./student-code-buttons";
import { PledgeChip } from "./pledge-chip";
import { PledgeListDialog } from "./pledge-list-dialog";
import { PLEDGE_LIMIT_REACHED_REASON, type StudentPledgeSummary } from "@/lib/pledge-limit";
import { FormDialogHero } from "./form-dialog";
import { EmptyState, ErrorState, LoadingState, ListPagination } from "./ui-kit";
import { toLatinDigits } from "@/lib/format";
import {
  getOpportunityBalance,
  getOpportunityLimit,
  REACTIVATION_OPPORTUNITY_GRANT,
} from "@/lib/opportunity-balance";
import { manualRestorationAmount } from "@/lib/manual-restoration";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Ban,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Download,
  FileText,
  GraduationCap,
  Handshake,
  Pencil,
  MessageCircle,
  Phone,
  RotateCcw,
  Search,
  Send,
  User,
} from "lucide-react";

const PAGE_SIZE = 24;
/** How long the Telegram notice shows before the chat opens. */
const TELEGRAM_NOTICE_PAUSE_MS = 1200;

type TimelineEvent = {
  id: string;
  date: string;
  kind: string;
  title: string;
  details: string[];
  tone: "neutral" | "info" | "warning" | "danger" | "success";
};

type StudentHistory = {
  source: "database";
  student: {
    id: string;
    name: string;
    code: string;
    school: string;
    gender: string;
    phone: string;
    parentPhone: string;
    telegram: string;
    username?: string;
    courseId: string;
    courseName: string;
    courseProgram: string;
    courseTerm: string;
    studyType: string;
    locationScope: string;
    mainSite: string;
    subSite: string;
    status: string;
    dismissalReason: string;
    dismissalNotes: string;
    opportunities: number;
    baseOpportunities: number;
    createdAt: string;
    dismissalAt: string;
  };
  summary: {
    opportunityEvents: number;
    gradeEvents: number;
    pendingAfterDismissal: number;
    notes: number;
    calls: number;
    leaves: number;
  };
  events: TimelineEvent[];
  sections: {
    opportunities: boolean;
    grades: boolean;
    followUp: boolean;
    calls: boolean;
    leaves: boolean;
    notes: boolean;
    correction: boolean;
    archives: boolean;
  };
  generatedAt: string;
};

type ManagedDismissalStudent = Student & {
  wasDismissed?: boolean;
  lastDismissalReason?: string;
  lastDismissalAt?: string;
  pledges?: StudentPledgeSummary | null;
};

type ListResponse = {
  students: ManagedDismissalStudent[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
};

type NotesFilter = "all" | "with-notes" | "without-notes";

type DismissedStats = {
  total: number;
  current: number;
  former: number;
  withNotes: number;
};

const EMPTY_DISMISSED_STATS: DismissedStats = {
  total: 0,
  current: 0,
  former: 0,
  withNotes: 0,
};




/**
 * يوزر التليگرام الصالح للمراسلة: يفضّل اليوزر المستعاد (username)
 * ويرفض المعرف الرقمي لأنه لا يفتح محادثة تليگرام.
 */
function studentTelegramHandle(student: {
  telegram?: string | null;
  username?: string | null;
}): string {
  const preferred = telegramUsername(student.username || "");
  if (preferred && !/^\d+$/.test(preferred)) return preferred;
  const fallback = telegramUsername(student.telegram || "");
  return fallback && !/^\d+$/.test(fallback) ? fallback : "";
}

function toneClasses(tone: TimelineEvent["tone"]) {
  if (tone === "danger") return "border-danger-line bg-danger-soft";
  if (tone === "warning") return "border-warning-line bg-warning-soft";
  if (tone === "success") return "border-success-line bg-success-soft";
  if (tone === "info") return "border-info-line bg-info-soft";
  return "border-border bg-muted/20";
}

function historyMetrics(history: StudentHistory) {
  return [
    history.sections.opportunities
      ? {
          key: "opportunities",
          value: history.summary.opportunityEvents,
          label: "حركات الفرص",
          danger: false,
        }
      : null,
    history.sections.grades
      ? {
          key: "grades",
          value: history.summary.gradeEvents,
          label: "الدرجات",
          danger: false,
        }
      : null,
    history.sections.grades
      ? {
          key: "pending-grades",
          value: history.summary.pendingAfterDismissal,
          label: "معلّقة بعد الفصل",
          danger: true,
        }
      : null,
    history.sections.notes
      ? {
          key: "notes",
          value: history.summary.notes,
          label: "ملاحظات",
          danger: false,
        }
      : null,
    history.sections.calls
      ? {
          key: "calls",
          value: history.summary.calls,
          label: "اتصالات",
          danger: false,
        }
      : null,
    history.sections.leaves
      ? {
          key: "leaves",
          value: history.summary.leaves,
          label: "إجازات",
          danger: false,
        }
      : null,
  ].filter((metric): metric is NonNullable<typeof metric> => Boolean(metric));
}

function buildHtmlReport(history: StudentHistory) {
  const s = history.student;
  const metrics = historyMetrics(history);
  const statusLabel = s.status === "مفصول" ? "مفصول" : "مفصول سابقاً";
  const eventRows = history.events
    .map(
      (event, index) => `
      <section class="event ${escapeDismissedHistoryHtml(event.tone)}">
        <div class="event-index">${index + 1}</div>
        <div class="event-body">
          <div class="event-head"><strong>${escapeDismissedHistoryHtml(event.title)}</strong><span>${escapeDismissedHistoryHtml(formatBaghdadDateTime(event.date))}</span></div>
          ${event.details.map((detail) => `<div class="detail">${escapeDismissedHistoryHtml(detail)}</div>`).join("")}
        </div>
      </section>`,
    )
    .join("");

  const info = [
    ["الاسم الرباعي", s.name],
    ["الكود", s.code],
    ["اسم الدورة", s.courseName],
    ["المدرسة", s.school || "—"],
    ["رقم الطالب", s.phone || "—"],
    ["رقم ولي الأمر", s.parentPhone || "—"],
    ["يوزر تليگرام", s.username || "—"],
    ["معرف تليگرام", s.telegram || "—"],
    ["نظام الاشتراك", s.courseProgram || "—"],
    ["الكورس المطلوب", s.courseTerm || "—"],
    ["نظام الدراسة", s.studyType || "—"],
    ["الموقع", [s.locationScope, s.mainSite, s.subSite].filter(Boolean).join(" / ") || "—"],
    ["سبب الفصل", displayReasonText(s.dismissalReason) || "غير مسجل"],
    ["ملاحظات الفصل", s.dismissalNotes || "—"],
    ["تاريخ التسجيل", formatBaghdadDateTime(s.createdAt)],
    ["تاريخ الفصل", formatBaghdadDateTime(s.dismissalAt)],
  ];

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>سجل الطالب - ${escapeDismissedHistoryHtml(s.name)}</title>
<style>
:root{font-family:Arial,Tahoma,sans-serif;color:#142B25;background:#F3F0E4}
*{box-sizing:border-box}
html,body{max-width:100%;overflow-x:hidden}
body{margin:0;padding:24px}
.page{max-width:1000px;margin:auto;background:#FBF9EB;border:1px solid #E6E3D9;border-radius:18px;padding:28px;overflow-wrap:anywhere;word-break:break-word}
.header{display:flex;justify-content:space-between;gap:18px;align-items:flex-start;border-bottom:3px solid #142B25;padding-bottom:18px;margin-bottom:20px}
.brand h1{font-size:24px;margin:0 0 6px}.brand p{margin:0;color:#586A64}
.status{padding:8px 12px;border-radius:999px;background:#F6E6DF;color:#A1543A;font-weight:700}
.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:18px 0}
.info-box{border:1px solid #E6E3D9;border-radius:12px;padding:10px;break-inside:avoid}
.info-box b{display:block;font-size:11px;color:#586A64;margin-bottom:4px}
.summary{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px;margin:18px 0}
.metric{border:1px solid #E6E3D9;border-radius:12px;padding:10px;text-align:center}
.metric strong{display:block;font-size:20px}.metric span{font-size:11px;color:#586A64}
.section-title{font-size:18px;margin:26px 0 12px}
.event{display:flex;gap:12px;border:1px solid #E6E3D9;border-radius:12px;padding:12px;margin:0 0 10px;break-inside:avoid}
.event-index{width:28px;height:28px;border-radius:50%;background:#142B25;color:#FBF9EB;display:grid;place-items:center;flex:0 0 28px;font-weight:700}
.event-body{min-width:0;flex:1;overflow-wrap:anywhere;word-break:break-word}
.event-head{display:flex;justify-content:space-between;gap:12px;margin-bottom:6px}
.event-head span{font-size:12px;color:#586A64;white-space:nowrap}
.detail{font-size:13px;line-height:1.7}
.danger{border-color:#E0B1A0;background:#F9F1E3}.warning{border-color:#DFBCAF;background:#F7F1E4}
.success{border-color:#A8ABA9;background:#F0EFE2}.info{border-color:#B5B7B6;background:#F3F2E5}
@media(max-width:760px){body{padding:8px}.page{padding:14px;border-radius:10px}.header{display:block}.status{display:inline-block;margin-top:10px}.grid{grid-template-columns:1fr 1fr}.summary{grid-template-columns:repeat(2,1fr)}.event-head{display:block}.event-head span{display:block;margin-top:4px}.event{padding:10px}}
@media(max-width:430px){.grid{grid-template-columns:1fr}.summary{grid-template-columns:1fr 1fr}}
@page{size:A4;margin:12mm}
@media print{html,body{overflow:visible}body{padding:0;background:#FBF9EB;-webkit-print-color-adjust:exact;print-color-adjust:exact}.page{max-width:none;border:0;border-radius:0;padding:0}.no-print{display:none!important}.event,.info-box,.metric{page-break-inside:avoid;break-inside:avoid}.header{page-break-after:avoid}.summary{grid-template-columns:repeat(3,minmax(0,1fr))}}
</style>
</head>
<body>
<main class="page">
<div class="no-print" style="display:flex;justify-content:flex-start;margin-bottom:12px"><button onclick="window.print()" style="border:1px solid #D1D0CA;background:#FBF9EB;border-radius:10px;padding:8px 14px;cursor:pointer;font-weight:700">طباعة التقرير</button></div>
<header class="header"><div class="brand"><h1>سجل الفصل للطالب</h1><p>إدارة حسن فلاح مدرس مادة الاحياء</p></div><div class="status">${escapeDismissedHistoryHtml(statusLabel)}</div></header>
<div class="grid">${info.map(([k, v]) => `<div class="info-box"><b>${escapeDismissedHistoryHtml(k)}</b><span>${escapeDismissedHistoryHtml(v)}</span></div>`).join("")}</div>
<div class="summary">${metrics.map((metric) => `<div class="metric"><strong>${metric.value}</strong><span>${escapeDismissedHistoryHtml(metric.label)}</span></div>`).join("")}</div>
<h2 class="section-title">السجل الزمني الكامل</h2>
${eventRows}
</main>
</body>
</html>`;
}

function downloadHistoryHtml(history: StudentHistory) {
  const blob = new Blob([buildHtmlReport(history)], {
    type: "text/html;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${safeDismissedHistoryFileName(`سجل-${history.student.name}-${history.student.code}`)}.html`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadOpportunityHtml(
  student: OpportunityTelegramStudent,
  details: OpportunityTelegramDetails,
) {
  const blob = new Blob([buildOpportunityTelegramHtml(student, details)], {
    type: "text/html;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${safeDismissedHistoryFileName(`سجل-${student.name}-${student.code}`)}.html`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function DismissedManagementView() {
  const { courses, courseName, mergeStudentsCache, currentUser } = useTeacherStore(
    useShallow((state) => ({ courses: state.courses, courseName: state.courseName, mergeStudentsCache: state.mergeStudentsCache, currentUser: state.currentUser, /* re-render when these change: */ users: state.users, currentUserId: state.currentUserId, isAuthenticated: state.isAuthenticated })),
  );
  const syncKey = useTeacherProSyncKey(["students", "grades", "opportunities", "dismissed", "follow-up"]);
  // A refresh caused by a change elsewhere swaps the data in quietly: no
  // loading line, and a failed one keeps what is already on screen.
  const isBackgroundSync = useTeacherProBackgroundSyncDetector(syncKey);
  const [search, setSearch] = useState(() => peekDismissedStudentFocus() ?? "");
  // Wait for a pause in typing so a name is one request, not one per letter.
  const debouncedSearch = useDebouncedValue(search, 350);
  // Filters and page live in the link: a refresh or a copied link keeps them.
  const [courseId, setCourseId] = useUrlState("course");
  const [historyScope, setHistoryScope] = useUrlState("scope", "current") as unknown as ["all" | "current" | "former", React.Dispatch<React.SetStateAction<"all" | "current" | "former">>];
  const [notesFilter, setNotesFilter] = useUrlState("notes", "all") as unknown as [NotesFilter, React.Dispatch<React.SetStateAction<NotesFilter>>];
  // «تاريخ الفصل»: a ready range or two dates, kept in the link like the rest.
  const [dismissedOn, setDismissedOn] = useUrlState("dismissedOn");
  const [dismissedFromInput, setDismissedFromInput] = useUrlState("dismissedFrom");
  const [dismissedToInput, setDismissedToInput] = useUrlState("dismissedTo");
  const dismissalFilter = readRegistrationFilter({
    preset: dismissedOn,
    from: dismissedFromInput,
    to: dismissedToInput,
  });
  const dismissalTodayKey = baghdadTodayKey();
  const dismissalDays = registrationRange(dismissalFilter, dismissalTodayKey);
  const dismissedFrom = dismissalDays?.from || "";
  const dismissedTo = dismissalDays?.to || "";
  const clearDismissalDate = () => {
    setDismissedOn("");
    setDismissedFromInput("");
    setDismissedToInput("");
  };
  // «انفصل بأول 7 أيام من تسجيله»: a new student who likely missed a grace period.
  const [earlyFilter, setEarlyFilter] = useUrlState("early");
  const earlyOnly = earlyFilter === "1";
  const [page, setPage] = useUrlNumberState("page");
  // «إرجاع الطالب» from a profile opened while this page is already showing.
  useEffect(
    () =>
      subscribeDismissedStudentFocus((query) => {
        setSearch(query);
        setHistoryScope("current");
        setPage(1);
      }),
    [],
  );
  const [students, setStudents] = useState<ManagedDismissalStudent[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // «إعادة المحاولة» after a failed load.
  const [reloadKey, setReloadKey] = useState(0);
  const [stats, setStats] = useState<DismissedStats>(EMPTY_DISMISSED_STATS);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState("");
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [editingNoteIds, setEditingNoteIds] = useState<Record<string, boolean>>({});
  const [savingNoteIds, setSavingNoteIds] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [histories, setHistories] = useState<Record<string, StudentHistory>>({});
  const [historyLoading, setHistoryLoading] = useState<Record<string, boolean>>({});
  const [telegramLoading, setTelegramLoading] = useState<Record<string, boolean>>({});
  const [historyErrors, setHistoryErrors] = useState<Record<string, string>>({});
  const [reactivateDialog, setReactivateDialog] = useState<{
    student: ManagedDismissalStudent | null;
    open: boolean;
  }>({ student: null, open: false });
  const [restorationMode, setRestorationMode] = useState<"pledge" | "manual">("pledge");
  const [restorationAmount, setRestorationAmount] = useState("1");
  const [restorationReason, setRestorationReason] = useState("");
  const restorationLimit = getOpportunityLimit(reactivateDialog.student);
  const finalRestorationAmount = restorationMode === "manual"
    ? manualRestorationAmount(restorationAmount)
    : REACTIVATION_OPPORTUNITY_GRANT;
  const restorationValidation = restorationLimit === null || restorationLimit < 1
    ? "يتطلب الإرجاع فصلاً نشطاً واحداً بسقف فرص صالح. حدّث الصفحة بعد مراجعة إعدادات الفصل."
    : finalRestorationAmount === null
      ? "اكتب عدد فرص صحيح: فرصة وحدة على الأقل."
      : finalRestorationAmount > restorationLimit
        ? restorationMode === "pledge"
          ? "الإرجاع بعد تعهّد يتطلب سقف فصل لا يقل عن فرصتين."
          : `عدد الفرص ما يتجاوز سقف الفصل (${restorationLimit}).`
        : "";
  const finalBalanceDescription = finalRestorationAmount === 2
    ? "يرجع بفرصتين"
    : finalRestorationAmount === 1
      ? "يرجع بفرصة وحدة"
      : `يرجع بـ${finalRestorationAmount} فرص`;
  const { locked: isReactivating, runLocked: runReactivateLocked } = useActionLock();
  const actor = currentUser();
  const canReactivate = Boolean(
    actor &&
      (actor.username?.trim().toLowerCase() === "admin" ||
        actor.roleId === "role_admin" ||
        actor.permissions?.includes("students.edit")),
  );
  const canEditDismissalNotes = canReactivate;
  const historyControllersRef = useRef<Map<string, AbortController>>(
    new Map(),
  );

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(PAGE_SIZE),
    });
    if (courseId) params.set("courseId", courseId);
    params.set("historyScope", historyScope);
    if (notesFilter !== "all") params.set("notesFilter", notesFilter);
    if (dismissedFrom) params.set("dismissedFrom", dismissedFrom);
    if (dismissedTo) params.set("dismissedTo", dismissedTo);
    if (earlyOnly) params.set("early", "1");
    if (debouncedSearch.trim()) params.set("q", debouncedSearch.trim());

    const silent = isBackgroundSync();
    if (!silent) {
      setLoading(true);
      setError("");
    }
    fetch(`/api/dismissed-management/list?${params.toString()}`, {
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (res) => {
        const payload = (await res.json().catch(() => null)) as
          | ListResponse
          | { error?: string }
          | null;
        if (!res.ok) {
          throw new Error(
            (payload as { error?: string } | null)?.error ||
              "تعذر تحميل المفصولين.",
          );
        }
        return payload as ListResponse;
      })
      .then((payload) => {
        if (controller.signal.aborted) return;
        const nextTotalPages = Math.max(
          1,
          Number(payload.totalPages || 1),
        );
        if (page > nextTotalPages) {
          setPage(nextTotalPages);
          return;
        }
        const rows = payload.students || [];
        setStudents(rows);
        setTotalCount(Number(payload.totalCount || 0));
        setTotalPages(nextTotalPages);
        mergeStudentsCache(rows);
      })
      .catch((err) => {
        if (!controller.signal.aborted && !silent) {
          setStudents([]);
          setTotalCount(0);
          setTotalPages(1);
          setError(
            err instanceof Error ? err.message : "تعذر تحميل المفصولين.",
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [courseId, debouncedSearch, historyScope, notesFilter, dismissedFrom, dismissedTo, earlyOnly, page, mergeStudentsCache, syncKey, isBackgroundSync, reloadKey]);

  useEffect(() => {
    const controller = new AbortController();
    // Every filter but the scope: the scope buttons count inside this set.
    const params = new URLSearchParams({ historyScope: "all" });
    if (courseId) params.set("courseId", courseId);
    if (notesFilter !== "all") params.set("notesFilter", notesFilter);
    if (dismissedFrom) params.set("dismissedFrom", dismissedFrom);
    if (dismissedTo) params.set("dismissedTo", dismissedTo);
    if (earlyOnly) params.set("early", "1");
    if (debouncedSearch.trim()) params.set("q", debouncedSearch.trim());

    const silent = isBackgroundSync();
    if (!silent) {
      setStatsLoading(true);
      setStatsError("");
    }
    fetch(`/api/dismissed-management/stats?${params.toString()}`, {
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (res) => {
        const payload = (await res.json().catch(() => null)) as
          | { filtered?: DismissedStats; stats?: DismissedStats; error?: string }
          | null;
        if (!res.ok) {
          throw new Error(payload?.error || "تعذر تحميل إحصائيات المفصولين.");
        }
        return payload;
      })
      .then((payload) => {
        if (controller.signal.aborted) return;
        setStats(payload?.filtered || payload?.stats || EMPTY_DISMISSED_STATS);
      })
      .catch((err) => {
        if (controller.signal.aborted || silent) return;
        setStats(EMPTY_DISMISSED_STATS);
        setStatsError(
          err instanceof Error ? err.message : "تعذر تحميل إحصائيات المفصولين.",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setStatsLoading(false);
      });

    return () => controller.abort();
  }, [courseId, debouncedSearch, notesFilter, dismissedFrom, dismissedTo, earlyOnly, syncKey, isBackgroundSync]);

  useEffect(() => {
    const controllers = historyControllersRef.current;
    setHistories({});
    setExpanded({});
    setHistoryErrors({});
    return () => {
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
    };
  }, [courseId, debouncedSearch, historyScope, dismissedFrom, dismissedTo, earlyOnly, page]);

  // A change elsewhere leaves an open record open; the closed ones reload
  // fresh the next time they open.
  const expandedRef = useRef(expanded);
  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);
  useEffect(() => {
    setHistories((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => expandedRef.current[id])),
    );
  }, [syncKey]);

  const loadHistory = useCallback(
    async (studentId: string) => {
      if (histories[studentId]) return histories[studentId];

      historyControllersRef.current.get(studentId)?.abort();
      const controller = new AbortController();
      historyControllersRef.current.set(studentId, controller);
      setHistoryLoading((current) => ({ ...current, [studentId]: true }));
      setHistoryErrors((current) => ({ ...current, [studentId]: "" }));
      try {
        const res = await fetch(
          `/api/dismissed-management/history?studentId=${encodeURIComponent(studentId)}`,
          { credentials: "same-origin", signal: controller.signal },
        );
        const payload = (await res.json().catch(() => null)) as
          | StudentHistory
          | { error?: string }
          | null;
        if (!res.ok) {
          throw new Error(
            (payload as { error?: string } | null)?.error ||
              "تعذر تحميل السجل الكامل.",
          );
        }
        const history = payload as StudentHistory;
        if (historyControllersRef.current.get(studentId) !== controller) {
          return null;
        }
        setHistories((current) => ({ ...current, [studentId]: history }));
        return history;
      } catch (err) {
        if (controller.signal.aborted) return null;
        const message =
          err instanceof Error ? err.message : "تعذر تحميل السجل الكامل.";
        setHistoryErrors((current) => ({
          ...current,
          [studentId]: message,
        }));
        return null;
      } finally {
        if (historyControllersRef.current.get(studentId) === controller) {
          historyControllersRef.current.delete(studentId);
          setHistoryLoading((current) => ({
            ...current,
            [studentId]: false,
          }));
        }
      }
    },
    [histories],
  );

  const toggleHistory = async (studentId: string) => {
    const next = !expanded[studentId];
    setExpanded(next ? { [studentId]: true } : {});
    if (next && !histories[studentId]) await loadHistory(studentId);
  };

  const openTelegram = async (student: Student) => {
    const username = studentTelegramHandle(student);
    if (!username) return;

    setTelegramLoading((current) => ({ ...current, [student.id]: true }));
    try {
      // نفس مصدر تصدير HTML: لوغ ملف الطالب (profile-log) من قاعدة
      // البيانات داخل transaction واحد، وليس أي مصدر واجهة آخر.
      const profile = await studentProfileLogApi.get(student.id);
      if (!profile) {
        toast.error(
          "تعذر تجهيز تقرير الطالب؛ لم تُرسل أي رسالة.",
        );
        return;
      }
      const sections = profile.sections;
      if (sections && !sections.grades && !sections.opportunities) {
        toast.error(
          "حسابك لا يملك صلاحية عرض درجات أو فرص هذا الطالب؛ لم تُرسل أي رسالة.",
        );
        return;
      }

      const rawDetails = buildStudentDetailsFromProfileLog(profile);
      // نفس تنظيف تقرير HTML: إخفاء سجلات التسوية التاريخية وصياغة
      // الأسباب نفسها حتى تتطابق الرسالة مع الملف المنشور حرفياً.
      const details = sanitizeStudentDetailsForHtml({
        [student.id]: rawDetails,
      })[student.id];
      if (!details) return;

      const managed = student as ManagedDismissalStudent;
      const profileStudent = (profile.student || {}) as Record<string, unknown>;
      const dismissalDateTime = managed.lastDismissalAt
        ? formatBaghdadDateTime(managed.lastDismissalAt)
        : "—";
      const opportunitiesRaw =
        profileStudent.opportunities ?? student.opportunities ?? null;
      const telegramStudent: OpportunityTelegramStudent = {
        name: String(profileStudent.name ?? student.name ?? ""),
        code: String(profileStudent.code ?? student.code ?? ""),
        courseName: courseName(student.courseId),
        opportunities:
          opportunitiesRaw === null ? null : Number(opportunitiesRaw),
        status: String(profileStudent.status ?? student.status ?? ""),
        dismissalDate:
          dismissalDateTime === "—" ? "" : dismissalDateTime.split(" ")[0],
        // The Telegram message speaks standard Arabic: keep the stored wording.
        dismissalReason: displayReasonText(
          profileStudent.dismissalReason ??
            managed.lastDismissalReason ??
            student.dismissalReason ??
            "",
          { sentence: false },
        ),
        dismissalNotes: String(profileStudent.dismissalNotes ?? ""),
      };

      const completeMessage = buildOpportunityTelegramReport(
        telegramStudent,
        details,
      );
      if (canUseDirectDismissedTelegramDraft(completeMessage)) {
        window.location.assign(
          `tg://resolve?domain=${encodeURIComponent(username)}&text=${encodeURIComponent(completeMessage)}`,
        );
        return;
      }

      // The system's own message (not the browser's alert box), shown a moment
      // before the chat opens so it is read first.
      const announceThenWait = (notify: () => void) => {
        notify();
        return new Promise((resolve) => window.setTimeout(resolve, TELEGRAM_NOTICE_PAUSE_MS));
      };

      if (canUseSingleDismissedTelegramMessage(completeMessage)) {
        let copied = false;
        try {
          await navigator.clipboard.writeText(completeMessage);
          copied = true;
        } catch {
          copied = false;
        }
        if (copied) {
          await announceThenWait(() =>
            toast.success("تم نسخ التقرير. ستفتح محادثة الطالب الآن؛ الصق الرسالة ثم أرسلها.", {
              duration: 9000,
            }),
          );
          window.location.assign(
            `tg://resolve?domain=${encodeURIComponent(username)}`,
          );
          return;
        }
        downloadOpportunityHtml(telegramStudent, details);
        await announceThenWait(() =>
          toast.warning("تعذر نسخ التقرير، فتم تنزيله كملف HTML. ستفتح المحادثة الآن لإرفاقه.", {
            duration: 9000,
          }),
        );
      } else {
        downloadOpportunityHtml(telegramStudent, details);
        await announceThenWait(() =>
          toast.warning("التقرير أطول من حد رسالة تليگرام، فتم تنزيله كملف HTML. ستفتح المحادثة الآن لإرفاقه.", {
            duration: 9000,
          }),
        );
      }

      const attachmentMessage = buildOpportunityTelegramAttachment(
        telegramStudent,
        details,
      );
      window.location.assign(
        `tg://resolve?domain=${encodeURIComponent(username)}&text=${encodeURIComponent(attachmentMessage)}`,
      );
    } finally {
      setTelegramLoading((current) => ({ ...current, [student.id]: false }));
    }
  };

  const exportHtml = async (student: Student) => {
    const history = await loadHistory(student.id);
    if (!history) return;
    downloadHistoryHtml(history);
  };

  const handleSaveDismissalNote = async (student: ManagedDismissalStudent): Promise<boolean> => {
    if (!canEditDismissalNotes) {
      toast.error("لا تملك صلاحية تعديل ملاحظات الفصل.");
      return false;
    }
    if (student.status !== "مفصول") {
      toast.warning("ملاحظات الفصل الحالية تُعدّل للطالب المفصول حالياً فقط.");
      return false;
    }

    const nextNote = String(
      noteDrafts[student.id] ?? student.dismissalNotes ?? "",
    ).trim();
    setSavingNoteIds((current) => ({ ...current, [student.id]: true }));
    try {
      const result = await studentApi.updateDismissalNotes(
        student.id,
        nextNote,
        student.mutationToken || "",
      );
      if (!result.ok || result.queued) {
        toast.error(result.error || "تعذر حفظ ملاحظات الفصل.");
        return false;
      }

      const updatedStudent = (result.data as { student?: ManagedDismissalStudent } | null)
        ?.student;
      if (!updatedStudent) {
        toast.error("تم تنفيذ الطلب لكن تعذر قراءة سجل الطالب المحدث. حدّث الصفحة.");
        return false;
      }

      setStudents((current) =>
        current.map((item) =>
          item.id === updatedStudent.id
            ? { ...item, ...updatedStudent }
            : item,
        ),
      );
      mergeStudentsCache([updatedStudent]);
      setNoteDrafts((current) => {
        const next = { ...current };
        delete next[student.id];
        return next;
      });
      setHistories((current) => {
        const next = { ...current };
        delete next[student.id];
        return next;
      });
      setExpanded((current) => ({ ...current, [student.id]: false }));
      emitTeacherProDataChanged({
        source: "local-mutation",
        reason: "dismissed-management-note",
        scopes: ["students", "dismissed", "dashboard", "follow-up"],
        dispatchLocal: true,
      });
      toast.success("تم حفظ ملاحظات الفصل.");
      return true;
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "تعذر حفظ ملاحظات الفصل.",
      );
      return false;
    } finally {
      setSavingNoteIds((current) => ({ ...current, [student.id]: false }));
    }
  };

  const handleReactivate = runReactivateLocked(async (student: ManagedDismissalStudent) => {
    const isManual = restorationMode === "manual";
    if (!canReactivate) {
      toast.error("لا تملك صلاحية استعادة الطلاب المفصولين.");
      return;
    }
    if (student.status !== "مفصول") {
      setReactivateDialog({ student: null, open: false });
      toast.warning("الطالب ليس مفصولاً حالياً؛ لم يتم تنفيذ أي تغيير.");
      return;
    }
    const requestedAmount = manualRestorationAmount(restorationAmount);
    if (isManual && (requestedAmount === null || !restorationReason.trim())) {
      toast.error("اكتب عدد فرص صحيح (فرصة وحدة على الأقل) وسبب الإرجاع.");
      return;
    }
    const limit = getOpportunityLimit(student);
    if (isManual && limit !== null && requestedAmount! > limit) {
      toast.error(`عدد الفرص يجب ألا يتجاوز سقف الفصل (${limit}).`);
      return;
    }

    const result = await studentApi.statusAction({
      action: "reactivate",
      reactivationMode: restorationMode,
      ...(isManual ? { amount: requestedAmount, reason: restorationReason.trim() } : {}),
      studentId: student.id,
      expectedStatus: student.status,
      expectedMutationToken: student.mutationToken || "",
    });
    if (!result.ok || result.queued) {
      toast.error(result.error || "تعذر استعادة الطالب.");
      return;
    }

    const updatedStudent = (result.data as { student?: Student } | null)?.student;
    if (!updatedStudent) {
      toast.error("تم تنفيذ العملية لكن تعذر قراءة حالة الطالب المحدثة. حدّث الصفحة.");
      return;
    }

    mergeStudentsCache([updatedStudent]);
    setStudents((current) => {
      if (historyScope === "current") {
        return current.filter((item) => item.id !== student.id);
      }
      return current.map((item) =>
        item.id === student.id
          ? {
              ...item,
              ...updatedStudent,
              wasDismissed: true,
              lastDismissalReason:
                item.lastDismissalReason || student.dismissalReason || "",
              lastDismissalAt: item.lastDismissalAt || student.lastDismissalAt || "",
            }
          : item,
      );
    });
    if (historyScope === "current") {
      setTotalCount((count) => Math.max(0, count - 1));
    }
    setReactivateDialog({ student: null, open: false });
    emitTeacherProDataChanged({
      source: "local-mutation",
      reason: "dismissed-management-reactivate",
      scopes: ["students", "grades", "opportunities", "dismissed", "dashboard", "follow-up"],
      dispatchLocal: true,
    });
    toast.success(isManual ? "رجع الطالب بالفرص اللي حددتها" : "تم إرجاع الطالب بعد تعهّد", {
      description: `صار نشط وعنده ${updatedStudent.opportunities} فرص. سجل الفصل السابق باقي محفوظ.`,
    });
  });

  const courseOptions = useMemo(
    () => [...courses].sort((a, b) => a.name.localeCompare(b.name, "ar")),
    [courses],
  );

  return (
    <div className="tp-list">
      <ListToolbar
        label="البحث والتصفية في المفصولين"
        search={
          <div className="relative">
            <Search className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              id="dismissed-management-search"
              data-teacherpro-search="true"
              aria-label="بحث في المفصولين"
              className="pr-9"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="ابحث بالاسم أو الكود أو التليگرام أو الهاتف أو سبب الفصل"
            />
          </div>
        }
        chips={[
          { key: "current", label: "مفصول حالياً", tone: "danger", count: statsLoading ? null : stats.current },
          { key: "former", label: "مفصول سابقاً", tone: "warning", count: statsLoading ? null : stats.former },
          { key: "all", label: "الحاليون والسابقون", count: statsLoading ? null : stats.current + stats.former },
        ]}
        actions={<PledgeListDialog courseName={courseName} />}
        chipsLabel="حالة الفصل"
        activeChip={historyScope}
        onChipChange={(value) => {
          setHistoryScope(value as "all" | "current" | "former");
          setPage(1);
        }}
        activeFilterCount={
          Number(Boolean(courseId)) + Number(notesFilter !== "all") +
          Number(Boolean(dismissalDays)) + Number(earlyOnly)
        }
        activeFilters={[
          ...(courseId
            ? [{ key: "course", label: `الدورة: ${courses.find((course) => course.id === courseId)?.name || "—"}`, onClear: () => { setCourseId(""); setPage(1); } }]
            : []),
          ...(notesFilter !== "all"
            ? [{ key: "notes", label: notesFilter === "with-notes" ? "عندهم ملاحظات" : "بدون ملاحظات", onClear: () => { setNotesFilter("all"); setPage(1); } }]
            : []),
          ...(dismissalDays
            ? [{ key: "dismissed-on", label: registrationFilterLabel(dismissalFilter, dismissalTodayKey, "الفصل"), onClear: () => { clearDismissalDate(); setPage(1); } }]
            : []),
          ...(earlyOnly
            ? [{ key: "early", label: "انفصل بأول 7 أيام من تسجيله", onClear: () => { setEarlyFilter(""); setPage(1); } }]
            : []),
        ]}
        onClearFilters={() => {
          setCourseId("");
          setNotesFilter("all");
          clearDismissalDate();
          setEarlyFilter("");
          setPage(1);
        }}
        filters={
          <>
            <div className="space-y-1.5">
              <Label>اسم الدورة</Label>
              <Select
                value={courseId || "all"}
                onValueChange={(value) => {
                  setCourseId(value === "all" ? "" : value);
                  setPage(1);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">كل الدورات</SelectItem>
                  {courseOptions.map((course) => (
                    <SelectItem key={course.id} value={course.id}>
                      {course.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>ملاحظات الفصل</Label>
              <Select
                value={notesFilter}
                onValueChange={(value) => {
                  setNotesFilter(value as NotesFilter);
                  setPage(1);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">الكل</SelectItem>
                  <SelectItem value="with-notes">عندهم ملاحظات ({statsLoading ? "…" : stats.withNotes})</SelectItem>
                  <SelectItem value="without-notes">بدون ملاحظات</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="dismissed-on">تاريخ الفصل</Label>
              <Select
                value={dismissalFilter.preset || "all"}
                onValueChange={(value) => {
                  setDismissedOn(value === "all" ? "" : value);
                  setDismissedFromInput("");
                  setDismissedToInput("");
                  setPage(1);
                }}
              >
                <SelectTrigger id="dismissed-on">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">كل التواريخ</SelectItem>
                  {Object.entries(REGISTRATION_PRESET_LABELS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {dismissalFilter.preset === "custom" && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="dismissed-from">من تاريخ</Label>
                  <Input
                    id="dismissed-from"
                    type="date"
                    dir="ltr"
                    max={dismissalTodayKey}
                    value={dismissalFilter.from}
                    onChange={(e) => {
                      setDismissedFromInput(e.target.value);
                      setPage(1);
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="dismissed-to">إلى تاريخ</Label>
                  <Input
                    id="dismissed-to"
                    type="date"
                    dir="ltr"
                    max={dismissalTodayKey}
                    value={dismissalFilter.to}
                    onChange={(e) => {
                      setDismissedToInput(e.target.value);
                      setPage(1);
                    }}
                  />
                </div>
              </>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="dismissed-early">وقت الفصل من التسجيل</Label>
              <Select
                value={earlyOnly ? "1" : "all"}
                onValueChange={(value) => {
                  setEarlyFilter(value === "1" ? "1" : "");
                  setPage(1);
                }}
              >
                <SelectTrigger id="dismissed-early">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">الكل</SelectItem>
                  <SelectItem value="1">بأول 7 أيام</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </>
        }
        summary={loading ? "جاري التحميل…" : <>المعروض <b>{students.length}</b> من <b>{totalCount}</b></>}
      />

      {statsError ? (
        <div className="rounded-2xl border border-warning-line border-s-4 border-s-warning-vivid bg-warning-soft p-3 text-sm text-warning">
          {statsError}
        </div>
      ) : null}

      {error ? <ErrorState message={error} onRetry={() => setReloadKey((key) => key + 1)} /> : null}

      {loading ? <LoadingState title="جاري تحميل الطلاب المفصولين..." /> : null}

      <ul className="tp-scards" aria-label="الطلاب المفصولون">
        {students.map((student) => {
          const history = histories[student.id];
          const isOpen = Boolean(expanded[student.id]);
          const current = student.status === "مفصول";
          const tone = current ? "danger" : "warning";
          const reason =
            displayReasonText(student.dismissalReason || student.lastDismissalReason) || "ماكو سبب مسجل";
          const balance = Math.max(0, Number(student.opportunities ?? 0));
          const base = Math.max(0, Number(student.baseOpportunities ?? 0));
          const missingContacts = [
            !student.phone ? "رقم الطالب" : "",
            !student.parentPhone ? "رقم ولي الأمر" : "",
          ].filter(Boolean);
          const canEditNote = current && canEditDismissalNotes;
          const editingNote = canEditNote && Boolean(editingNoteIds[student.id]);
          const pledgeLimitReached = current && Boolean(student.pledges?.limitReached);

          return (
            // The same card as «سجل الطلاب»: avatar, study line, a panel with the reason and the balance ring.
            <li key={student.id} className="tp-scard" aria-labelledby={`dismissed-student-${student.id}`} data-status="dismissed">
              <header className="tp-scard__head">
                <span className="tp-scard__avatar" data-tone={tone} aria-hidden="true">
                  <User />
                </span>
                <div className="tp-scard__who">
                  <h3 id={`dismissed-student-${student.id}`} className="tp-scard__name" title={student.name} style={{ "--name-len": student.name.trim().length } as React.CSSProperties}>{student.name}</h3>
                  <p className="tp-scard__meta">
                    <span className="tp-scard__status" data-tone={tone}>{current ? "مفصول" : "مفصول سابقاً"}</span>
                    <bdi className="tp-scard__code">{student.code}</bdi>
                  </p>
                </div>
                {/* The history and its HTML export are needed now and then, so they wait in «⋯». */}
                <RowActionsMenu
                  label={`إجراءات ${student.name}`}
                  actions={[
                    {
                      key: "history",
                      label: isOpen ? "إخفاء السجل الكامل" : "السجل الكامل",
                      icon: isOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />,
                      disabled: historyLoading[student.id],
                      onSelect: () => void toggleHistory(student.id),
                    },
                    {
                      key: "export",
                      label: "تصدير HTML",
                      icon: <Download aria-hidden="true" />,
                      disabled: historyLoading[student.id],
                      onSelect: () => void exportHtml(student),
                    },
                  ]}
                />
              </header>

              <ul className="tp-scard__study">
                <li title={courseName(student.courseId) || "بدون دورة"}>
                  <GraduationCap aria-hidden="true" />
                  <span>{courseName(student.courseId) || "بدون دورة"}</span>
                </li>
              </ul>

              <section className="tp-scard__panel" data-tone={tone} aria-label="سبب الفصل والفرص">
                <div className="tp-scard__state">
                  <div className="tp-scard__when">
                    <span className="tp-scard__when-icon" aria-hidden="true">
                      <CalendarDays />
                    </span>
                    <span className="tp-scard__when-text">
                      <small>{current ? "سبب الفصل" : "سبب آخر فصل"}</small>
                      <b>{reason}</b>
                      {student.lastDismissalAt ? (
                        <small>
                          {current ? "فُصل" : "آخر فصل"} {formatBaghdadDateTime(student.lastDismissalAt)}
                        </small>
                      ) : null}
                    </span>
                  </div>
                  <PledgeChip pledges={student.pledges} showEmpty={current} />
                  {pledgeLimitReached ? (
                    <small id={`pledge-limit-${student.id}`} className="tp-pledge-limit-note">
                      إرجاع الطالب مقفل: {PLEDGE_LIMIT_REACHED_REASON}
                    </small>
                  ) : null}
                </div>
                <div
                  className="tp-scard__ring"
                  data-tone={tone}
                  style={{ "--ring-pct": `${base > 0 ? Math.min(100, Math.round((balance / base) * 100)) : balance > 0 ? 100 : 0}%` } as React.CSSProperties}
                >
                  <span className="tp-scard__ring-inner">
                    <b>{balance} من {base}</b>
                    <small>الفرص</small>
                  </span>
                </div>
              </section>

              {missingContacts.length || historyLoading[student.id] ? (
                <ul className="tp-scard__notes">
                  {missingContacts.length ? <li data-tone="warning">ناقص {missingContacts.join(" و")}</li> : null}
                  {historyLoading[student.id] ? <li role="status">جاري تحميل السجل...</li> : null}
                </ul>
              ) : null}

                {editingNote ? (
                  <div className="grid gap-2">
                    <Label htmlFor={`dismissal-note-${student.id}`}>ملاحظات الفصل</Label>
                    <textarea
                      id={`dismissal-note-${student.id}`}
                      value={noteDrafts[student.id] ?? student.dismissalNotes ?? ""}
                      onChange={(event) =>
                        setNoteDrafts((draft) => ({
                          ...draft,
                          [student.id]: event.target.value,
                        }))
                      }
                      className="min-h-20 w-full resize-y rounded-2xl border bg-background px-3 py-2 text-sm outline-none transition-colors focus:border-primary"
                      placeholder="اكتب ملاحظات الفصل الخاصة بهذا الطالب..."
                      disabled={Boolean(savingNoteIds[student.id])}
                    />
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={Boolean(savingNoteIds[student.id])}
                        onClick={() => {
                          setEditingNoteIds((open) => ({ ...open, [student.id]: false }));
                          setNoteDrafts((draft) => {
                            const next = { ...draft };
                            delete next[student.id];
                            return next;
                          });
                        }}
                      >
                        إلغاء
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={Boolean(savingNoteIds[student.id])}
                        onClick={async () => {
                          const saved = await handleSaveDismissalNote(student);
                          if (saved) setEditingNoteIds((open) => ({ ...open, [student.id]: false }));
                        }}
                      >
                        {savingNoteIds[student.id] ? "جاري حفظ الملاحظات..." : "حفظ الملاحظات"}
                      </Button>
                    </div>
                  </div>
                ) : student.dismissalNotes || canEditNote ? (
                  <div className="tp-scard__memo">
                    {student.dismissalNotes ? (
                      <>
                        <span className="tp-scard__memo-label">ملاحظة الفصل:</span>
                        <span className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">{student.dismissalNotes}</span>
                      </>
                    ) : null}
                    {canEditNote ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setEditingNoteIds((open) => ({ ...open, [student.id]: true }))}
                      >
                        {student.dismissalNotes ? (
                          <>
                            <Pencil className="size-4" aria-hidden="true" />
                            تعديل
                          </>
                        ) : (
                          "+ إضافة ملاحظة"
                        )}
                      </Button>
                    ) : null}
                  </div>
                ) : null}

              <footer className="tp-scard__foot">
                <div className="tp-scard__reach">
                  {student.phone ? (
                    <a className="tp-scard__round" href={whatsappLink(student.phone)} target="_blank" rel="noreferrer" aria-label={`رقم الطالب ${student.phone}`} title={student.phone}>
                      <Phone aria-hidden="true" />
                    </a>
                  ) : null}
                  {student.parentPhone ? (
                    <a className="tp-scard__round" href={whatsappLink(student.parentPhone)} target="_blank" rel="noreferrer" aria-label={`ولي الأمر ${student.parentPhone}`} title={`ولي الأمر ${student.parentPhone}`}>
                      <MessageCircle aria-hidden="true" />
                    </a>
                  ) : null}
                  {studentTelegramHandle(student) ? (
                    <button
                      type="button"
                      className="tp-scard__round"
                      disabled={historyLoading[student.id] || telegramLoading[student.id]}
                      onClick={() => void openTelegram(student)}
                      aria-label={telegramLoading[student.id] ? "جاري تجهيز التقرير..." : `تليگرام ${student.username || student.telegram}`}
                      title={telegramLoading[student.id] ? "جاري تجهيز التقرير..." : student.username || student.telegram}
                    >
                      <Send aria-hidden="true" />
                    </button>
                  ) : null}
                  <StudentCodeButtons student={student} />
                </div>
                {current && canReactivate ? (
                  <>
                    <span className="tp-scard__divider" aria-hidden="true" />
                    <button
                      type="button"
                      className="tp-scard__action"
                      disabled={isReactivating || pledgeLimitReached}
                      title={pledgeLimitReached ? PLEDGE_LIMIT_REACHED_REASON : "بتعهّد أو بفرص تختارها"}
                      aria-describedby={pledgeLimitReached ? `pledge-limit-${student.id}` : undefined}
                      onClick={() => {
                        setRestorationMode("pledge");
                        setRestorationAmount("1");
                        setRestorationReason("");
                        setReactivateDialog({ student, open: true });
                      }}
                    >
                      <ChevronRight aria-hidden="true" />
                      <span>إرجاع الطالب</span>
                      <RotateCcw aria-hidden="true" />
                    </button>
                  </>
                ) : null}
                <span className="tp-scard__divider" aria-hidden="true" />
                <button
                  type="button"
                  className="tp-scard__action"
                  aria-expanded={isOpen}
                  disabled={historyLoading[student.id]}
                  onClick={() => void toggleHistory(student.id)}
                >
                  <ChevronDown className="tp-scard__chev" aria-hidden="true" />
                  <span>السجل الكامل</span>
                  <FileText aria-hidden="true" />
                </button>
              </footer>

                {historyErrors[student.id] ? (
                  <div className="rounded-xl border border-danger-line border-s-4 border-s-danger-vivid bg-danger-soft p-3 text-sm text-danger">
                    {historyErrors[student.id]}
                  </div>
                ) : null}

                {isOpen && history ? (
                  <div className="space-y-3 rounded-2xl border bg-muted/10 p-3 sm:p-4">
                    <div className="grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-2">
                      {historyMetrics(history).map((metric) => (
                        <div
                          key={metric.key}
                          className={`rounded-xl border p-2 text-center ${
                            metric.danger
                              ? "border-danger-line bg-danger-soft"
                              : "bg-card"
                          }`}
                        >
                          <b
                            className={`block text-lg ${
                              metric.danger ? "text-danger" : ""
                            }`}
                          >
                            {metric.value}
                          </b>
                          <span className="text-[11px] text-muted-foreground">
                            {metric.label}
                          </span>
                        </div>
                      ))}
                    </div>

                    <div className="space-y-2">
                      {history.events.map((event, index) => (
                        <div
                          key={event.id}
                          className={`flex gap-3 rounded-xl border p-3 ${toneClasses(event.tone)}`}
                        >
                          <div className="grid size-7 shrink-0 place-items-center rounded-full bg-foreground text-xs font-bold text-background">
                            {index + 1}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                              <b className="text-sm">{event.title}</b>
                              <span className="text-[11px] text-muted-foreground">
                                {formatBaghdadDateTime(event.date)}
                              </span>
                            </div>
                            <div className="mt-1 space-y-0.5">
                              {event.details.map((detail, detailIndex) => (
                                <p
                                  key={`${event.id}:${detailIndex}`}
                                  className="break-words text-xs leading-5 text-muted-foreground"
                                >
                                  {detail}
                                </p>
                              ))}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
            </li>
          );
        })}
      </ul>

      {!loading && students.length === 0 && !error ? (
        <EmptyState icon={Ban} title="ماكو طلاب ضمن سجل الفصل حسب البحث والفلترة الحالية." />
      ) : null}

      <ListPagination
        page={page}
        totalPages={totalPages}
        onPageChange={(next) => setPage(Math.min(totalPages, Math.max(1, next)))}
        disabled={loading}
        label="صفحات الطلاب المفصولين"
        summary={<>صفحة <b>{page}</b> من <b>{totalPages}</b> · {students.length} من {totalCount}</>}
      />

      <AlertDialog
        open={reactivateDialog.open}
        onOpenChange={(open) => {
          if (!open && !isReactivating) {
            setReactivateDialog({ student: null, open: false });
          }
        }}
      >
        <AlertDialogContent className="tp-form-dialog sm:max-w-xl">
          <FormDialogHero
            alert
            icon={restorationMode === "manual" ? RotateCcw : Handshake}
            title={restorationMode === "manual" ? "إرجاع بفرص تختارها" : "إرجاع بعد تعهّد"}
            description={restorationMode === "manual"
              ? `حدّد عدد الفرص وسبب إرجاع «${reactivateDialog.student?.name || "الطالب المحدد"}». يبقى سجل الفصل السابق محفوظاً.`
              : `تأكيد تعهّد «${reactivateDialog.student?.name || "الطالب المحدد"}» وإرجاعه نشط بفرصتين. سجل الفصل السابق يبقى محفوظ.`}
          />
          <div className="tp-form-dialog__body">
            <div role="group" aria-label="طريقة الإرجاع" className="grid gap-2 sm:grid-cols-2">
              <button
                type="button"
                aria-pressed={restorationMode === "pledge"}
                disabled={isReactivating}
                className="grid gap-0.5 rounded-xl border p-3 text-right transition-colors aria-pressed:border-primary aria-pressed:bg-primary/10"
                onClick={() => setRestorationMode("pledge")}
              >
                <span className="flex items-center gap-2 text-sm font-bold"><Handshake className="size-4" aria-hidden="true" />إرجاع بعد تعهّد</span>
                <span className="text-xs text-muted-foreground">يرجع نشط وعنده فرصتين.</span>
              </button>
              <button
                type="button"
                aria-pressed={restorationMode === "manual"}
                disabled={isReactivating}
                className="grid gap-0.5 rounded-xl border p-3 text-right transition-colors aria-pressed:border-primary aria-pressed:bg-primary/10"
                onClick={() => {
                  if (restorationMode === "manual") return;
                  setRestorationMode("manual");
                  setRestorationAmount("1");
                  setRestorationReason("");
                }}
              >
                <span className="flex items-center gap-2 text-sm font-bold"><RotateCcw className="size-4" aria-hidden="true" />إرجاع بفرص تختارها</span>
                <span className="text-xs text-muted-foreground">تحدد عدد الفرص وسبب الإرجاع.</span>
              </button>
            </div>
          {restorationMode === "manual" && (
            <div className="min-w-0 space-y-4">
              <div className="space-y-2">
                <Label htmlFor="restore-opportunity-count">عدد الفرص بعد الإرجاع</Label>
                <Input
                  id="restore-opportunity-count" type="text" inputMode="numeric" autoComplete="off"
                  value={restorationAmount} disabled={isReactivating}
                  onChange={event => setRestorationAmount(toLatinDigits(event.target.value))}
                  aria-describedby="restore-opportunity-limit"
                />
                <p id="restore-opportunity-limit" className="text-xs text-muted-foreground">
                  سقف فرص الفصل الحالي: {restorationLimit ?? "غير متاح"}
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="restore-student-reason">سبب الإرجاع</Label>
                <textarea
                  id="restore-student-reason" value={restorationReason} rows={3} maxLength={2000}
                  placeholder="اكتب سبب إرجاع الطالب"
                  className="w-full min-w-0 resize-y rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={isReactivating} onChange={event => setRestorationReason(event.target.value)}
                />
              </div>
            </div>
          )}
          <div className="min-w-0 space-y-3 rounded-xl border bg-muted/30 p-4 text-sm" aria-live="polite">
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-center">
              <div className="min-w-0 space-y-1">
                <p className="text-xs text-muted-foreground">الحالة الحالية</p>
                <p className="font-semibold">{reactivateDialog.student?.status || "—"}</p>
                <p className="text-xs text-muted-foreground">الفرص: {getOpportunityBalance(reactivateDialog.student)}</p>
              </div>
              <span aria-hidden="true">←</span>
              <div className="min-w-0 space-y-1">
                <p className="text-xs text-muted-foreground">الحالة بعد الإرجاع</p>
                <p className="font-semibold">نشط</p>
                <p className="text-xs text-muted-foreground">
                  الفرص: {restorationValidation ? "—" : finalRestorationAmount}
                </p>
              </div>
            </div>
            {restorationValidation ? (
              <p className="text-warning" role="alert">{restorationValidation}</p>
            ) : (
              <p className="border-t pt-3 font-medium">{finalBalanceDescription} عند الإرجاع.</p>
            )}
          </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isReactivating}>إلغاء</AlertDialogCancel>
            <AlertDialogAction
              disabled={!reactivateDialog.student || isReactivating || Boolean(restorationValidation) || (restorationMode === "manual" && !restorationReason.trim())}
              onClick={(event) => {
                event.preventDefault();
                if (reactivateDialog.student) {
                  void handleReactivate(reactivateDialog.student);
                }
              }}
            >
              {isReactivating ? "جاري الإرجاع..." : "تأكيد الإرجاع"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
