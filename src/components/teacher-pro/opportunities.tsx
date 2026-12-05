"use client";
import { telegramLink, whatsappLink } from "@/lib/contact-links";
import { useUrlNumberState, useUrlState } from "@/hooks/use-url-state";
import { useTeacherProBackgroundSyncDetector, useTeacherProSyncKey } from "@/hooks/use-teacherpro-sync";

import { Fragment, useEffect, useState, useMemo } from "react";
import { useTeacherStore, type Student } from "@/lib/teacher-store";
import { useShallow } from "zustand/react/shallow";
import {
  opportunityStatsApi,
  studentApi,
  studentProfileLogApi,
  studentReportDetailsApi,
  type OpportunityStatsResponse,
  type OpportunityBulkTargetsResponse,
} from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from "@/components/ui/dialog";
import { toast } from "@/lib/user-toast";
import { formatAppDate, formatAppNumber, toLatinDigits, arabicCount, studentCount } from "@/lib/format";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useActionLock } from "@/hooks/use-action-lock";
import { DEFAULT_MANUAL_RESTORATION_REASON, manualRestorationAmount } from "@/lib/manual-restoration";
import { emitTeacherProDataChanged } from "@/lib/teacherpro-sync";
import {
  ExportDialog,
  buildStaffOpportunityView,
  buildStudentDetailsFromProfileLog,
  formatReportTimelineDate,
  type ExportColumn,
  type StudentDetails,
  type StudentDetailsMap,
} from "./export-dialog";
import { StudentProfileDialog } from "./student-profile-dialog";
import { BonusTracePanel } from "./bonus-trace-panel";
import { StaleRecordsDialog, useCanCheckStaleRecords } from "./stale-records-dialog";
import { PledgeChip } from "./pledge-chip";
import { PledgeListDialog } from "./pledge-list-dialog";
import type { StudentPledgeSummary } from "@/lib/pledge-limit";
import { STAFF_ROW_ICONS, staffRowNote } from "./opportunity-row-icons";
import { BookOpen, Building2, CalendarDays, ChevronDown, ChevronRight, CircleMinus, CirclePlus, Clock, Download, FileText, Folder, GraduationCap, Handshake, MessageCircle, Phone, RotateCcw, Send, ShieldCheck, Target, User } from "lucide-react";

import { FormDialogHero } from "./form-dialog";
import { EmptyState, ErrorState, LoadingState, ListPagination } from "./ui-kit";
import { ListToolbar } from "./list-toolbar";
import { CourseCheckboxFilter, courseFilterLabel, courseFilterParam, courseFilterSummary } from "./course-checkbox-filter";
import { RowActionsMenu } from "./row-actions-menu";
import { StudentCodeButtons } from "./student-code-buttons";
import {
  formatOpportunityBalance,
  getOpportunityBalance,
  getOpportunityLimit,
} from "@/lib/opportunity-balance";
import {
  displayOpportunityAction,
  displayOpportunityReason,
} from "@/lib/retired-followup-compat";
import { displayReasonText } from "@/lib/reason-display";
import { bonusProgressLabel, isOpportunityCreditAction } from "@/lib/bonus-opportunity";

const opportunityExportColumns: ExportColumn<any>[] = [
  { key: "student", label: "الطالب", value: (s) => s.name || "", defaultSelected: true },
  { key: "code", label: "الكود", value: (s) => s.code || "", defaultSelected: false },
  { key: "course", label: "اسم الدورة", value: (s) => s.courseName || "", defaultSelected: true },
  { key: "status", label: "الحالة", value: (s) => s.status || "", defaultSelected: false },
  {
    key: "opportunities",
    label: "عدد الفرص",
    value: (s) => s.opportunities ?? "",
    defaultSelected: true,
  },
  {
    key: "opportunityLimit",
    label: "سقف الفصل النشط",
    value: (s) => getOpportunityLimit(s) ?? "",
    defaultSelected: false,
  },
  { key: "phone", label: "الهاتف", value: (s) => s.phone || "", defaultSelected: false },
  { key: "telegram", label: "التليگرام", value: (s) => s.telegram || "", defaultSelected: false },
  { key: "username", label: "يوزر تليگرام", value: (s) => s.username || "", defaultSelected: false },
];

type OpportunityStudent = Student & {
  bonusProgress?: number | null;
  bonusWaitingExamName?: string | null;
  hasActiveChapter?: boolean;
  activeChapterConflictCount?: number;
  activeChapter?: { id: string; name: string; opportunities: number } | null;
  isOpportunityFull?: boolean;
  isOpportunityOverLimit?: boolean;
  pledges?: StudentPledgeSummary | null;
};

export function OpportunitiesView() {
  const {
    students,
    courses,
    exams,
    grades,
    opportunityLogs,
    studentLeaves,
    studentCalls,
    studentNotes,
    logs,
    courseName,
    activeChapterForCourse,
    mergeStudentsCache,
  } = useTeacherStore(
    useShallow((state) => ({ students: state.students, courses: state.courses, exams: state.exams, grades: state.grades, opportunityLogs: state.opportunityLogs, studentLeaves: state.studentLeaves, studentCalls: state.studentCalls, studentNotes: state.studentNotes, logs: state.logs, courseName: state.courseName, activeChapterForCourse: state.activeChapterForCourse, mergeStudentsCache: state.mergeStudentsCache, /* re-render when these change: */ courseChapters: state.courseChapters, chapters: state.chapters })),
  );

  // The chosen courses; empty is every course.
  const [filterCourseIds, setFilterCourseIds] = useState<string[]>([]);
  const filterCourseParam = courseFilterParam(filterCourseIds);
  // Search, filters and page live in the link: a refresh or a copied link keeps them.
  const [filterStatus, setFilterStatus] = useUrlState("status");
  const [filterOpportunityCount, setFilterOpportunityCount] = useUrlState("opportunityCount");
  const [search, setSearch] = useUrlState("q");
  // Wait for a pause in typing so a name is one request, not one per letter.
  const debouncedSearch = useDebouncedValue(search, 350);
  const [page, setPage] = useUrlNumberState("page");
  const [pageSize] = useState(10);
  const [serverStudents, setServerStudents] = useState<OpportunityStudent[]>([]);
  const [serverTotalPages, setServerTotalPages] = useState(1);
  const [studentsLoading, setStudentsLoading] = useState(false);
  // A failed load is shown as such, not as «لا يوجد طلاب مطابقون».
  const [studentsError, setStudentsError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const [pledgeListOpen, setPledgeListOpen] = useState(false);
  const [staleRecordsOpen, setStaleRecordsOpen] = useState(false);
  const canCheckStaleRecords = useCanCheckStaleRecords();
  const syncKey = useTeacherProSyncKey([
    "opportunities",
    "opportunity-logs",
    "students",
    "grades",
    "dashboard",
  ]);
  const isBackgroundSync = useTeacherProBackgroundSyncDetector(syncKey);
  const [detailsStudentId, setDetailsStudentId] = useState("");
  // «التفاصيل»: the same data and timeline as the HTML report of this page.
  const [detailsData, setDetailsData] = useState<StudentDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsRefreshKey, setDetailsRefreshKey] = useState(0);
  const [databaseStats, setDatabaseStats] =
    useState<OpportunityStatsResponse | null>(null);
  const [databaseStatsLoading, setDatabaseStatsLoading] = useState(false);
  const [bulkTargetStats, setBulkTargetStats] =
    useState<OpportunityBulkTargetsResponse | null>(null);
  const [bulkTargetLoading, setBulkTargetLoading] = useState(false);

  // ?status= and ?opportunityCount= (e.g. from a dashboard shortcut) are read by useUrlState above.

  // Action dialog
  const [actionDialog, setActionDialog] = useState<{
    studentId: string;
    expectedStatus?: string;
    type: "add" | "deduct" | "reset";
    open: boolean;
  }>({ studentId: "", type: "add", open: false });
  const [amount, setAmount] = useState(1);
  const [reason, setReason] = useState("");
  const [bulkActionDialog, setBulkActionDialog] = useState<{
    type: "add" | "deduct";
    open: boolean;
  }>({ type: "add", open: false });
  const [bulkAmount, setBulkAmount] = useState(1);
  const [bulkConfirmText, setBulkConfirmText] = useState("");
  const [bulkReason, setBulkReason] = useState("");
  const [bulkExcludeDismissed, setBulkExcludeDismissed] = useState(true);
  const [bulkExcludeFullOpportunities, setBulkExcludeFullOpportunities] =
    useState(true);
  const { locked: isApplyingAction, runLocked: runActionLocked } =
    useActionLock();

  useEffect(() => {
    let cancelled = false;
    const silent = isBackgroundSync();
    if (!silent) {
      setStudentsLoading(true);
      setStudentsError("");
    }
    studentApi
      .list({
        page,
        pageSize,
        courseIds: filterCourseParam,
        opportunityStatus: filterStatus,
        opportunityCount: filterOpportunityCount,
        q: debouncedSearch,
        opportunityMode: true,
      })
      .then((studentResult) => {
        if (cancelled || !studentResult) return;
        const nextStudents = (studentResult.students ||
          []) as unknown as OpportunityStudent[];
        setServerStudents(nextStudents);
        setServerTotalPages(Math.max(1, Number(studentResult.totalPages || 1)));
        mergeStudentsCache(nextStudents);
      })
      .catch(() => {
        if (!cancelled && !silent) {
          setServerStudents([]);
          setServerTotalPages(1);
          setStudentsError("تعذر تحميل طلاب الفرص.");
        }
      })
      .finally(() => {
        if (!cancelled) setStudentsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    page,
    pageSize,
    filterCourseParam,
    filterStatus,
    filterOpportunityCount,
    debouncedSearch,
    refreshKey,
    syncKey,
    mergeStudentsCache,
    isBackgroundSync,
  ]);

  useEffect(() => {
    let cancelled = false;
    const silent = isBackgroundSync();
    const timer = window.setTimeout(() => {
      if (!silent) setDatabaseStatsLoading(true);
      opportunityStatsApi
        .get({
          courseId: filterCourseParam,
          status: filterStatus,
          opportunityCount: filterOpportunityCount,
          q: debouncedSearch,
        })
        .then((result) => {
          if (!cancelled) setDatabaseStats(result);
        })
        .catch(() => {
          if (!cancelled) setDatabaseStats(null);
        })
        .finally(() => {
          if (!cancelled) setDatabaseStatsLoading(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    filterCourseParam,
    filterStatus,
    filterOpportunityCount,
    debouncedSearch,
    refreshKey,
    syncKey,
    isBackgroundSync,
  ]);

  useEffect(() => {
    let cancelled = false;
    const silent = isBackgroundSync();
    const timer = window.setTimeout(() => {
      if (!silent) setBulkTargetLoading(true);
      opportunityStatsApi
        .bulkTargets({
          courseId: filterCourseParam,
          status: filterStatus,
          opportunityCount: filterOpportunityCount,
          q: debouncedSearch,
          actionType: bulkActionDialog.type,
          excludeDismissed: bulkExcludeDismissed,
          excludeFullOpportunities: bulkExcludeFullOpportunities,
        })
        .then((result) => {
          if (!cancelled) setBulkTargetStats(result);
        })
        .catch(() => {
          if (!cancelled) setBulkTargetStats(null);
        })
        .finally(() => {
          if (!cancelled) setBulkTargetLoading(false);
        });
    }, 120);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    filterCourseParam,
    filterStatus,
    filterOpportunityCount,
    debouncedSearch,
    refreshKey,
    bulkActionDialog.type,
    bulkExcludeDismissed,
    bulkExcludeFullOpportunities,
    syncKey,
    isBackgroundSync,
  ]);

  useEffect(() => {
    if (!detailsStudentId) {
      setDetailsData(null);
      setDetailsLoading(false);
      return;
    }
    let cancelled = false;
    setDetailsLoading(true);
    studentProfileLogApi
      .get(detailsStudentId)
      .then((profile) => {
        if (cancelled) return;
        setDetailsData(profile ? buildStudentDetailsFromProfileLog(profile, { staff: true }) : null);
        if (!profile) toast.error("تعذر تحميل تفاصيل فرص الطالب.");
      })
      .catch(() => {
        if (!cancelled) {
          setDetailsData(null);
          toast.error("تعذر تحميل تفاصيل فرص الطالب.");
        }
      })
      .finally(() => {
        if (!cancelled) setDetailsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [detailsStudentId, detailsRefreshKey, refreshKey, syncKey]);

  const filtered = serverStudents;
  const totalPages = serverTotalPages;
  const paged = serverStudents;

  const bulkTargetCount = bulkTargetStats?.targetCount ?? 0;
  const bulkSkippedNoActiveChapterCount = bulkTargetStats?.noActiveChapter ?? 0;
  const bulkActiveChapterConflictCount =
    bulkTargetStats?.activeChapterConflicts ?? 0;
  const bulkZeroOpportunityLimitCount =
    bulkTargetStats?.zeroOpportunityLimit ?? 0;
  const bulkInvalidOpportunitySourceCount =
    bulkTargetStats?.invalidOpportunitySource ??
    bulkSkippedNoActiveChapterCount +
      bulkActiveChapterConflictCount +
      bulkZeroOpportunityLimitCount;
  const bulkExcludedDismissedCount = bulkTargetStats?.excludedDismissed ?? 0;
  const bulkReturningDismissedCount = bulkTargetStats?.returningDismissed ?? 0;
  const bulkExcludedFullOpportunitiesCount =
    bulkTargetStats?.excludedFullOpportunities ?? 0;
  const bulkSkippedCount = bulkTargetStats?.skipped ?? 0;
  const bulkEligibleWithActiveChapterCount =
    bulkTargetStats?.eligibleWithActiveChapter ?? 0;
  const bulkTotalMatchingCount = bulkTargetStats?.totalMatching ?? 0;

  const activeCourseFilterName = courseFilterLabel(filterCourseIds, courseName);
  const activeStatusFilterName = filterStatus
    ? (
        {
          active: "طلاب نشطون",
          dismissed: "طلاب مفصولون",
          "has-opportunities": "نشط ولديه فرص",
          "no-opportunities": "نشط بدون فرص",
          "bonus-on-the-way": "بالطريق لفرصة مكافأة",
          "bonus-earned": "حصلوا على فرصة مكافأة",
        } as Record<string, string>
      )[filterStatus] || "حالة مخصصة"
    : "كل الحالات";
  const activeOpportunityFilterName = filterOpportunityCount
    ? `${filterOpportunityCount} فرصة`
    : "كل أعداد الفرص";
  const databaseStatValue = (value: number | undefined) => {
    if (databaseStatsLoading && !databaseStats) return "…";
    return value == null ? "—" : formatAppNumber(value);
  };
  const filteredStats = databaseStats?.filtered;
  const statusCounts = databaseStats?.statusCounts;
  // Data that needs fixing, said once under the toolbar (only when present).
  const healthNotes = [
    Number(filteredStats?.noActiveChapter || 0) > 0 ? `${filteredStats?.noActiveChapter} بلا فصل نشط` : "",
    Number(filteredStats?.activeChapterConflicts || 0) > 0 ? `${filteredStats?.activeChapterConflicts} تعارض فصول` : "",
    Number(filteredStats?.overLimit || 0) > 0 ? `${filteredStats?.overLimit} فوق السقف` : "",
  ].filter(Boolean);

  const selectedDetailsStudent = useMemo(
    () =>
      students.find((student) => student.id === detailsStudentId) ||
      serverStudents.find((student) => student.id === detailsStudentId) ||
      null,
    [students, serverStudents, detailsStudentId],
  );

  const detailsView = useMemo(
    () => (detailsData ? buildStaffOpportunityView(detailsData) : null),
    [detailsData],
  );

  const [profileStudentId, setProfileStudentId] = useState("");

  const selectedProfileStudent = useMemo(
    () =>
      students.find((student) => student.id === profileStudentId) ||
      serverStudents.find((student) => student.id === profileStudentId) ||
      null,
    [students, serverStudents, profileStudentId],
  );


  const selectedActionStudent = useMemo(
    () =>
      serverStudents.find((student) => student.id === actionDialog.studentId) ||
      students.find((student) => student.id === actionDialog.studentId) ||
      null,
    [actionDialog.studentId, serverStudents, students],
  );

  const getStudentActiveChapter = (student: OpportunityStudent | Student | null) => {
    if (!student) return null;
    const opportunityStudent = student as OpportunityStudent;
    const snapshot = opportunityStudent.activeChapter;
    if (snapshot) return snapshot;
    if (Object.prototype.hasOwnProperty.call(opportunityStudent, "opportunityLimit")) {
      return null;
    }
    const fallback = activeChapterForCourse(student.courseId);
    return fallback
      ? { id: fallback.id, name: fallback.name, opportunities: fallback.opportunities }
      : null;
  };

  const hasSingleServerActiveChapter = (student: OpportunityStudent | Student | null) => {
    if (!student) return false;
    const opportunityStudent = student as OpportunityStudent;
    if (opportunityStudent.hasActiveChapter !== undefined) {
      return Boolean(opportunityStudent.hasActiveChapter);
    }
    return Boolean(getStudentActiveChapter(student));
  };

  const handleAction = runActionLocked(async () => {
    const selectedStudent = selectedActionStudent as OpportunityStudent | null;
    if (!selectedStudent) {
      toast.error("تعذر تحديد الطالب المطلوب. حدّث الصفحة ثم حاول مرة أخرى.");
      return;
    }
    if (!hasSingleServerActiveChapter(selectedStudent)) {
      toast.error("لا يمكن تعديل فرص طالب قبل اختيار فصل نشط واحد وصالح لدورته");
      return;
    }
    const restoresDismissed = actionDialog.type === "add" && selectedStudent.status === "مفصول";
    if (actionDialog.type !== "reset" && !restoresDismissed && !reason.trim()) {
      toast.error("يرجى إدخال السبب");
      return;
    }
    if (restoresDismissed && (manualRestorationAmount(amount) === null || amount > (getOpportunityLimit(selectedStudent) ?? 0))) {
      toast.error("أدخل عدد فرص صحيحاً ضمن سقف الفصل، فرصة واحدة على الأقل.");
      return;
    }

    const normalizedAmount = Math.max(1, Math.trunc(Number(amount) || 1));
    const result = await opportunityStatsApi.studentAction({
      studentId: selectedStudent.id,
      actionType: actionDialog.type,
      amount: normalizedAmount,
      reason: reason.trim(),
      expectedStatus: actionDialog.expectedStatus ?? selectedStudent.status,
    });

    if (!result.ok || result.queued) {
      toast.error(result.error || "تعذر تنفيذ إجراء الفرص");
      return;
    }

    const updatedStudent = result.data?.student as OpportunityStudent | undefined;
    if (updatedStudent?.id) {
      mergeStudentsCache([updatedStudent]);
      setServerStudents((current) =>
        current.map((student) =>
          student.id === updatedStudent.id
            ? { ...student, ...updatedStudent }
            : student,
        ),
      );
    }

    toast.success(
      result.data?.reactivated ? `رجع الطالب نشط وعنده ${updatedStudent?.opportunities} فرص، وانسجل السبب` : actionDialog.type === "deduct"
        ? "تم خصم الفرص وإعادة الاحتساب"
        : actionDialog.type === "add"
          ? "تمت إضافة الفرص وإعادة الاحتساب"
          : "تمت إعادة تعيين الفرص وإعادة الاحتساب",
    );
    if (result.data?.reactivated) {
      emitTeacherProDataChanged({ source: "local-mutation", reason: "manual-student-restoration", scopes: ["students", "grades", "opportunities", "dismissed", "dashboard", "follow-up"], dispatchLocal: true });
    }
    setActionDialog({ studentId: "", type: "add", open: false });
    setReason("");
    setAmount(1);
    setDetailsRefreshKey((key) => key + 1);
    setRefreshKey((key) => key + 1);
  });

  const handleUndoLog = runActionLocked(async (logId: string) => {
    const result = await opportunityStatsApi.studentAction({
      actionType: "undo",
      logId,
      reason: "تراجع من صفحة إدارة الفرص",
    });
    if (!result.ok) {
      toast.error(result.error || "تعذر التراجع عن حركة الفرص");
      return;
    }
    const updatedStudent = result.data?.student as OpportunityStudent | undefined;
    if (updatedStudent?.id) {
      mergeStudentsCache([updatedStudent]);
      setServerStudents((current) =>
        current.map((student) =>
          student.id === updatedStudent.id
            ? { ...student, ...updatedStudent }
            : student,
        ),
      );
    }
    toast.success("تم تسجيل حركة تراجع موثقة وإعادة احتساب الطالب");
    setDetailsRefreshKey((key) => key + 1);
    setRefreshKey((key) => key + 1);
  });

  const handleBulkAction = runActionLocked(async () => {
    if (!bulkTargetCount) {
      toast.error("لا يوجد طلاب مؤهلون بعد تطبيق الفلاتر والاستثناءات الحالية");
      return;
    }
    if (!bulkReason.trim()) {
      toast.error("يرجى إدخال سبب العملية الجماعية");
      return;
    }
    const normalizedAmount = Math.max(1, Math.trunc(Number(bulkAmount) || 1));
    const scopeReason = [
      `النطاق: ${activeCourseFilterName}`,
      `الحالة: ${activeStatusFilterName}`,
      `عدد الفرص: ${activeOpportunityFilterName}`,
      search.trim() ? `البحث: ${search.trim()}` : "",
      `عدا المفصولين: ${bulkExcludeDismissed ? "نعم" : "لا"}`,
      bulkActionDialog.type === "deduct"
        ? `عدا أصحاب الفرص الكاملة: ${bulkExcludeFullOpportunities ? "نعم" : "لا"}`
        : "",
      `السبب: ${bulkReason.trim()}`,
    ]
      .filter(Boolean)
      .join(" - ");

    const result = await opportunityStatsApi.bulkAdjustByFilters({
      courseId: filterCourseParam,
      status: filterStatus,
      opportunityCount: filterOpportunityCount,
      q: debouncedSearch,
      actionType: bulkActionDialog.type,
      amount: normalizedAmount,
      reason: scopeReason,
      excludeDismissed: bulkExcludeDismissed,
      excludeFullOpportunities: bulkExcludeFullOpportunities,
      previewToken: bulkTargetStats?.previewToken || "",
      // الواجهة تعرض معاينة العدد والاستثناءات قبل تنفيذ العملية؛
      // نرسل التأكيد للخادم حتى لا تفشل العمليات الكبيرة بعد موافقة المستخدم.
      confirmImpact: true,
    });

    if (!result.ok) {
      if (result.status === 409) setRefreshKey((key) => key + 1);
      toast.error(result.error || "تعذر تنفيذ عملية الفرص الجماعية");
      return;
    }

    const affected = Number(
      (result.data as { updatedStudents?: number } | undefined)
        ?.updatedStudents || 0,
    );
    const returned = Number(
      (result.data as { reactivatedStudents?: number } | undefined)
        ?.reactivatedStudents || 0,
    );
    if (affected === 0) {
      toast.error("لم يتم تطبيق العملية على أي طالب");
        setRefreshKey((key) => key + 1);
      return;
    }

    toast.success(
      `${bulkActionDialog.type === "deduct" ? "تم خصم" : "تمت إضافة"} ${arabicCount(normalizedAmount, "فرصة وحدة", "فرصتين", "فرص", "فرصة")} لـ ${studentCount(affected)} من جميع المطابقين للفلاتر${returned ? `، منهم ${returned} مفصول رجع نشطاً` : ""}${bulkSkippedCount ? `، وتم استثناء ${bulkSkippedCount}` : ""}`,
    );
    setBulkActionDialog({ type: "add", open: false });
    setBulkReason("");
    setBulkAmount(1);
    setBulkExcludeDismissed(true);
    setBulkExcludeFullOpportunities(true);
    setRefreshKey((key) => key + 1);
  });

  const mapOpportunityExportRow = (student: Student) => ({
    ...student,
    courseName: courseName(student.courseId),
  });

  const opportunityExportRows = filtered.map(mapOpportunityExportRow);

  const fetchOpportunityExportRows = async () => {
    const result = await studentApi.listAll({
      courseIds: filterCourseParam,
      opportunityStatus: filterStatus,
      opportunityCount: filterOpportunityCount,
      q: debouncedSearch,
      opportunityMode: true,
    });
    return ((result?.students || []) as unknown as Student[]).map(
      mapOpportunityExportRow,
    );
  };

  /**
   * يجلب تفاصيل كل طالب (درجاته في كل الامتحانات + سجل فرصه مع الأسباب)
   * عبر report-details: دفعات من 100 طالب بالطلب، عدة دفعات بنفس الوقت،
   * فيبقى التقرير سريعاً مهما كبر العدد. نفس حقول التقرير من profile-log
   * لكل طالب — بدون ملاحظات أو مكالمات أو سجل تدقيق.
   *
   * التحويل نفسه (buildStudentDetailsFromProfileLog) يُستخدم أيضاً من زر
   * تليگرام في إدارة المفصولين حتى يبقى مصدر الرسالة ومصدر ملف HTML
   * واحداً حرفياً؛ أي تعديل مستقبلي على التحويل يطبّق على المسارين معاً.
   *
   * يُستدعى فقط عند تصدير HTML لربط زر "عرض التفاصيل" في كل صف.
   */
  const fetchOpportunityStudentDetails = async (
    studentIds: string[],
    { signal, onProgress }: { signal: AbortSignal; onProgress: (loaded: number, total: number) => void },
  ): Promise<StudentDetailsMap> => {
    const total = studentIds.length;
    onProgress(0, total);
    const result: StudentDetailsMap = {};
    let loaded = 0;

    const BATCH = 100;
    // A batch of students in one read; returns the ids that did not load.
    const loadBatch = async (ids: string[]): Promise<string[]> => {
      try {
        const response = await studentReportDetailsApi.get(ids);
        if (!response) return ids;
        const failed: string[] = [];
        for (const studentId of ids) {
          const profile = response.students?.[studentId];
          if (!profile) {
            failed.push(studentId);
            continue;
          }
          result[studentId] = buildStudentDetailsFromProfileLog(profile);
          const snapshot = result[studentId].studentSnapshot;
          if (snapshot && profile.student?.courseId) snapshot.courseName = courseName(String(profile.student.courseId));
          loaded += 1;
        }
        onProgress(loaded, total);
        return failed;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        console.error("[opportunities] report-details failed:", error);
        return ids;
      }
    };

    // One pass over the students still missing, in batches; returns those that failed.
    const runPass = async (ids: string[], concurrency: number): Promise<string[]> => {
      const queue: string[][] = [];
      for (let index = 0; index < ids.length; index += BATCH) queue.push(ids.slice(index, index + BATCH));
      const failed: string[] = [];
      const worker = async () => {
        while (queue.length > 0) {
          const batch = queue.shift();
          if (!batch) break;
          if (signal.aborted) throw new DOMException("Aborted", "AbortError");
          failed.push(...(await loadBatch(batch)));
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));
      return failed;
    };

    const wait = (ms: number) => new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, ms);
      signal.addEventListener("abort", () => {
        window.clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });

    // A student whose details did not load (a slow or busy server) is asked
    // again on its own, more gently each round, so the report completes
    // without anyone pressing «إعادة المحاولة».
    const rounds = [
      { delay: 0, concurrency: 4 },
      { delay: 1500, concurrency: 2 },
      { delay: 4000, concurrency: 2 },
      { delay: 8000, concurrency: 1 },
      { delay: 15000, concurrency: 1 },
      { delay: 30000, concurrency: 1 },
    ];
    let pending = [...studentIds];
    for (const round of rounds) {
      if (pending.length === 0) break;
      if (round.delay) await wait(round.delay);
      pending = await runPass(pending, round.concurrency);
    }

    if (pending.length > 0) {
      throw new Error(
        `تعذر إكمال تقرير HTML: النظام ما رجّع تفاصيل ${pending.length} من أصل ${total} طالب حتى بعد ${rounds.length} محاولات. تأكد من الاتصال وحاول بعد شوية.`,
      );
    }

    return result;
  };

  return (
    // On a phone the status chips stay one row that scrolls sideways.
    <div className="tp-opportunities-page tp-list max-sm:[&_.tp-list-chips]:flex-nowrap max-sm:[&_.tp-list-chips]:overflow-x-auto max-sm:[&_.tp-list-chips]:overscroll-x-contain max-sm:[&_.tp-list-chips]:[scrollbar-width:none] max-sm:[&_.tp-list-chip]:shrink-0">
      <ListToolbar
        label="البحث والتصفية في إدارة الفرص"
        search={
          <Input
            id="opp-search"
            name="search"
            data-teacherpro-search="true"
            autoComplete="off"
            aria-label="بحث عن طالب"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="ابحث بالاسم أو الكود أو الهاتف أو يوزر التليگرام أو المدرسة"
          />
        }
        actions={
          <>
            <RowActionsMenu
              label="عمليات جماعية حسب الفلترة الحالية"
              triggerText="عمليات جماعية"
              actions={[
                {
                  key: "bulk-add",
                  label: "إضافة لكل المطابقين",
                  disabled: bulkTargetLoading || bulkEligibleWithActiveChapterCount === 0,
                  onSelect: () => {
                    // Filtered on «مفصول»: the add is for them, so they are included.
                    setBulkExcludeDismissed(filterStatus !== "dismissed");
                    setBulkConfirmText("");
                    setBulkActionDialog({ type: "add", open: true });
                  },
                },
                {
                  key: "bulk-deduct",
                  label: "خصم من كل المطابقين",
                  danger: true,
                  disabled: bulkTargetLoading || bulkEligibleWithActiveChapterCount === 0,
                  onSelect: () => {
                    setBulkExcludeFullOpportunities(true);
                    setBulkConfirmText("");
                    setBulkActionDialog({ type: "deduct", open: true });
                  },
                },
              ]}
            />
            {/* The less used actions, so the search line stays one row. */}
            <RowActionsMenu
              label="المزيد من إجراءات إدارة الفرص"
              triggerText="المزيد"
              actions={[
                ...(canCheckStaleRecords
                  ? [{ key: "stale", label: "فحص فرص الطلاب", icon: <ShieldCheck aria-hidden="true" />, onSelect: () => setStaleRecordsOpen(true) }]
                  : []),
                { key: "pledges", label: "قائمة التعهدات", icon: <Handshake aria-hidden="true" />, onSelect: () => setPledgeListOpen(true) },
                { key: "export", label: "تصدير", icon: <Download aria-hidden="true" />, onSelect: () => setExportOpen(true) },
              ]}
            />
            <ExportDialog
              open={exportOpen}
              onOpenChange={setExportOpen}
              title="تصدير إدارة الفرص"
              fileName="opportunities"
              rows={opportunityExportRows}
              fetchRows={fetchOpportunityExportRows}
              columns={opportunityExportColumns}
              fetchStudentDetails={fetchOpportunityStudentDetails}
              selectHtmlExams
              getRowId={(s) => String((s as Record<string, unknown>)?.id ?? "")}
              totalRowCount={
                typeof databaseStats?.filtered?.total === "number"
                  ? databaseStats.filtered.total
                  : null
              }
            />
            <PledgeListDialog courseName={courseName} open={pledgeListOpen} onOpenChange={setPledgeListOpen} />
            <StaleRecordsDialog courseName={courseName} onFixed={() => setRefreshKey((key) => key + 1)} open={staleRecordsOpen} onOpenChange={setStaleRecordsOpen} />
          </>
        }
        chips={[
          { key: "", label: "الكل", count: statusCounts?.all ?? null },
          { key: "has-opportunities", label: "نشط ولديه فرص", tone: "success", count: statusCounts?.hasOpportunities ?? null },
          { key: "no-opportunities", label: "نشط بدون فرص", tone: "warning", count: statusCounts?.noOpportunities ?? null },
          { key: "dismissed", label: "مفصولون", tone: "danger", count: statusCounts?.dismissed ?? null },
          { key: "bonus-on-the-way", label: "بالطريق لفرصة مكافأة", tone: "info", count: statusCounts?.bonusOnTheWay ?? null },
          { key: "bonus-earned", label: "حصلوا على فرصة مكافأة", tone: "success", count: statusCounts?.bonusEarned ?? null },
        ]}
        chipsLabel="حالة الطالب"
        activeChip={filterStatus === "active" ? "" : filterStatus}
        onChipChange={(value) => {
          setFilterStatus(value);
          setPage(1);
        }}
        activeFilterCount={Number(filterCourseIds.length > 0) + Number(Boolean(filterOpportunityCount))}
        activeFilters={[
          ...(filterCourseIds.length
            ? [{ key: "course", label: `${filterCourseIds.length > 1 ? "الدورات" : "الدورة"}: ${courseFilterSummary(filterCourseIds, courses)}`, onClear: () => { setFilterCourseIds([]); setPage(1); } }]
            : []),
          ...(filterOpportunityCount
            ? [{ key: "count", label: `عدد الفرص: ${filterOpportunityCount}`, onClear: () => { setFilterOpportunityCount(""); setPage(1); } }]
            : []),
        ]}
        onClearFilters={() => {
          setFilterCourseIds([]);
          setFilterOpportunityCount("");
          setPage(1);
        }}
        filters={
          <>
            <div className="min-w-0">
              <CourseCheckboxFilter
                courses={courses}
                value={filterCourseIds}
                onChange={(courseIds) => {
                  setFilterCourseIds(courseIds);
                  setPage(1);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="opp-count" className="text-xs font-bold">
                عدد الفرص
              </Label>
              <Input
                id="opp-count"
                name="opportunityCount"
                inputMode="numeric"
                value={filterOpportunityCount}
                onChange={(event) => {
                  const value = toLatinDigits(event.target.value).replace(
                    /[^0-9]/g,
                    "",
                  );
                  setFilterOpportunityCount(value);
                  setPage(1);
                }}
                placeholder="كل الأعداد أو اكتب رقماً"
              />
            </div>
          </>
        }
        summary={
          <>
            المعروض <b>{paged.length}</b> من <b>{databaseStatValue(filteredStats?.total)}</b>
            {healthNotes.length ? <> · {healthNotes.join(" · ")}</> : null}
          </>
        }
      />

      {studentsLoading ? (
        <LoadingState title="جاري تحميل الطلاب..." />
      ) : studentsError ? (
        <ErrorState message={studentsError} onRetry={() => setRefreshKey((key) => key + 1)} />
      ) : paged.length === 0 ? (
        <EmptyState title="لا يوجد طلاب مطابقون للفلاتر الحالية" />
      ) : (
        <ul className="tp-scards" aria-label="فرص الطلاب">
          {paged.map((student) => {
            const activeChapter = getStudentActiveChapter(student);
            const hasChapter = hasSingleServerActiveChapter(student);
            const hasChapterConflict =
              Number((student as OpportunityStudent).activeChapterConflictCount || 0) > 1;
            const dismissed = student.status === "مفصول";
            const balance = getOpportunityBalance(student);
            const limit = getOpportunityLimit(student);
            const tone = dismissed ? "danger" : balance <= 0 ? "warning" : limit !== null && balance < limit ? "warning" : "success";
            // The same card as «سجل الطلاب»: avatar, study line, a panel with the balance ring.
            const statusTone = student.status === "نشط" ? "success" : dismissed ? "danger" : "muted";
            const ringPct = limit !== null && limit > 0 ? Math.min(100, Math.round((balance / limit) * 100)) : balance > 0 ? 100 : 0;
            const [chapterTitle = "", ...topicParts] = (activeChapter?.name || "").split(/\s+-\s+/);
            const chapterTopic = topicParts.join(" - ");
            const bonusLabel = !dismissed ? bonusProgressLabel(student.bonusProgress, student.bonusWaitingExamName) : "";
            const telegramHandle = student.username || (student.telegram && !/^\d+$/.test(student.telegram) ? student.telegram : "");
            const headingId = `opportunity-student-${student.id}`;
            return (
              <li key={student.id} className="tp-scard" aria-labelledby={headingId} data-status={dismissed ? "dismissed" : student.status === "نشط" ? "active" : "archived"}>
                <header className="tp-scard__head">
                  <span className="tp-scard__avatar" data-tone={statusTone} aria-hidden="true">
                    <User />
                  </span>
                  <div className="tp-scard__who">
                    <h3 id={headingId} className="tp-scard__name" title={student.name} style={{ "--name-len": student.name.trim().length } as React.CSSProperties}>{student.name}</h3>
                    <p className="tp-scard__meta">
                      <span className="tp-scard__status" data-tone={statusTone}>{student.status}</span>
                      <bdi className="tp-scard__code">{student.code}</bdi>
                    </p>
                  </div>
                  <RowActionsMenu
                    label={`تعديل فرص ${student.name}`}
                    actions={[
                      {
                        key: "add",
                        label: "إضافة فرص",
                        disabled: !hasChapter,
                        onSelect: () => {
                          setReason(dismissed ? DEFAULT_MANUAL_RESTORATION_REASON : "");
                          setAmount(1);
                          setActionDialog({
                            studentId: student.id,
                            expectedStatus: student.status,
                            type: "add",
                            open: true,
                          });
                        },
                      },
                      {
                        key: "deduct",
                        label: "خصم فرص",
                        danger: true,
                        disabled: !hasChapter || dismissed,
                        onSelect: () =>
                          setActionDialog({
                            studentId: student.id,
                            type: "deduct",
                            open: true,
                          }),
                      },
                      {
                        key: "reset",
                        label: "إعادة تعيين",
                        danger: true,
                        disabled: !hasChapter || dismissed,
                        onSelect: () =>
                          setActionDialog({
                            studentId: student.id,
                            type: "reset",
                            open: true,
                          }),
                      },
                    ]}
                  />
                </header>

                <ul className="tp-scard__study">
                  <li title={courseName(student.courseId) || "بدون دورة"}>
                    <GraduationCap aria-hidden="true" />
                    <span>{courseName(student.courseId) || "بدون دورة"}</span>
                  </li>
                  {chapterTitle ? (
                    <li title={chapterTitle}>
                      <BookOpen aria-hidden="true" />
                      <span>{chapterTitle}</span>
                    </li>
                  ) : null}
                  {chapterTopic ? (
                    <li title={chapterTopic}>
                      <Building2 aria-hidden="true" />
                      <span>{chapterTopic}</span>
                    </li>
                  ) : null}
                </ul>

                <section className="tp-scard__panel" data-tone={tone} aria-label="الفرص والحالة">
                  <div className="tp-scard__state">
                    {bonusLabel ? (
                      <span className="tp-scard__chip" data-tone="info" data-bonus-progress={student.bonusProgress}>
                        <Clock aria-hidden="true" />
                        {bonusLabel}
                      </span>
                    ) : null}
                    <div className="tp-scard__when">
                      <span className="tp-scard__when-icon" aria-hidden="true">
                        <CalendarDays />
                      </span>
                      <span className="tp-scard__when-text">
                        {dismissed ? (
                          <>
                            <small>سبب الفصل</small>
                            <b>{displayReasonText(student.dismissalReason) || "سبب الفصل غير مدخل"}</b>
                          </>
                        ) : !hasChapter ? (
                          <>
                            <small>الفصل</small>
                            <b>لم يتم اختيار الفصل لهم بعد؛ كل الإجراءات مقفلة.</b>
                          </>
                        ) : (
                          <>
                            <small>تاريخ التسجيل</small>
                            <b>{student.createdAt ? formatAppDate(student.createdAt, "") : "غير مسجل"}</b>
                          </>
                        )}
                      </span>
                    </div>
                    <PledgeChip pledges={student.pledges} showEmpty={dismissed} />
                  </div>
                  <div
                    className="tp-scard__ring"
                    data-tone={tone}
                    style={{ "--ring-pct": `${ringPct}%` } as React.CSSProperties}
                  >
                    <span className="tp-scard__ring-inner">
                      <b>{formatOpportunityBalance(student, { separator: " من " })}</b>
                      <small>الفرص</small>
                    </span>
                  </div>
                </section>

                {student.isOpportunityOverLimit || hasChapterConflict ? (
                  <ul className="tp-scard__notes">
                    {student.isOpportunityOverLimit ? <li data-tone="danger">فوق السقف</li> : null}
                    {hasChapterConflict ? <li data-tone="danger">تعارض فصول نشطة</li> : null}
                  </ul>
                ) : null}

                <footer className="tp-scard__foot">
                  <div className="tp-scard__reach">
                    {student.phone ? (
                      <a className="tp-scard__round" href={whatsappLink(student.phone)} target="_blank" rel="noopener noreferrer" aria-label={`رقم الطالب ${student.phone}`} title={student.phone}>
                        <Phone aria-hidden="true" />
                      </a>
                    ) : null}
                    {student.parentPhone ? (
                      <a className="tp-scard__round" href={whatsappLink(student.parentPhone)} target="_blank" rel="noopener noreferrer" aria-label={`ولي الأمر ${student.parentPhone}`} title={`ولي الأمر ${student.parentPhone}`}>
                        <MessageCircle aria-hidden="true" />
                      </a>
                    ) : null}
                    {telegramHandle ? (
                      <a className="tp-scard__round" href={telegramLink(telegramHandle)} target="_blank" rel="noopener noreferrer" aria-label={`تليگرام ${telegramHandle}`} title={telegramHandle.startsWith("@") ? telegramHandle : `@${telegramHandle}`}>
                        <Send aria-hidden="true" />
                      </a>
                    ) : null}
                    <StudentCodeButtons student={student} />
                  </div>
                  <span className="tp-scard__divider" aria-hidden="true" />
                  <button type="button" className="tp-scard__action" onClick={() => setDetailsStudentId(student.id)}>
                    <ChevronDown className="tp-scard__chev" aria-hidden="true" />
                    <span>التفاصيل</span>
                    <FileText aria-hidden="true" />
                  </button>
                  <span className="tp-scard__divider" aria-hidden="true" />
                  <button type="button" className="tp-scard__action" onClick={() => setProfileStudentId(student.id)} title="الدرجات والحركات">
                    <ChevronRight aria-hidden="true" />
                    <span>ملف الطالب</span>
                    <Folder aria-hidden="true" />
                  </button>
                </footer>
              </li>
            );
          })}
        </ul>
      )}

      <ListPagination
        page={page}
        totalPages={totalPages}
        onPageChange={setPage}
        disabled={studentsLoading}
        label="صفحات فرص الطلاب"
        shown={paged.length}
      />

      {/* Recent Opportunity Logs */}
      <Card>
        <CardHeader>
          <CardTitle>سجل حركات الفرص</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-2 max-h-80 overflow-y-auto">
            {opportunityLogs.length === 0 ? (
              <EmptyState compact icon={Target} title="لا توجد حركات" />
            ) : (
              opportunityLogs.slice(0, 20).map((log) => {
                const student = students.find((s) => s.id === log.studentId);
                const exam = exams.find((item) => item.id === log.examId);
                const canUndo = log.action === "إضافة" || log.action === "خصم";
                return (
                  <div
                    key={log.id}
                    className="flex items-center justify-between text-sm p-2 rounded-xl bg-muted/60"
                  >
                    <div>
                      <span className="font-medium">
                        {student?.name || "غير محدد"}
                      </span>
                      <span className="text-muted-foreground mx-2">•</span>
                      <span className="text-muted-foreground">
                        {formatAppDate(log.date)}
                      </span>
                      {exam ? (
                        <span className="mx-2 text-xs font-bold text-primary">
                          {exam.name}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={
                          log.action === "خصم"
                            ? "destructive"
                            : isOpportunityCreditAction(log.action)
                              ? "default"
                              : "secondary"
                        }
                      >
                        {displayOpportunityAction(log.action)} {log.amount}
                      </Badge>
                      <span className="text-muted-foreground text-xs">
                        {displayOpportunityReason(log.reason)}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={!canUndo}
                        onClick={() => handleUndoLog(log.id)}
                      >
                        تراجع
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </CardContent>
      </Card>

      <Dialog
        open={Boolean(detailsStudentId)}
        onOpenChange={(open) => !open && setDetailsStudentId("")}
      >
        <DialogContent dir="rtl" className="tp-form-dialog max-w-3xl">
          <FormDialogHero
            icon={Target}
            title={`تفاصيل فرص الطالب${selectedDetailsStudent ? " - " + selectedDetailsStudent.name : ""}`}
          />
          {selectedDetailsStudent ? (
            <div className="tp-form-dialog__body">
              <p className="tp-opp-details__summary">
                <b>{selectedDetailsStudent.code}</b> · {courseName(selectedDetailsStudent.courseId)} · {selectedDetailsStudent.status}
              </p>
              {(() => {
                const summary = detailsView?.summary;
                const current = Number(selectedDetailsStudent.opportunities ?? 0);
                // An inferred opening (no chapter start recorded) is shown only when it adds up.
                const showSum = Boolean(summary && summary.opening !== null && (!summary.inferred || summary.computed === current));
                const terms = summary && showSum ? [
                  { sign: "−", value: summary.examDeducted, label: "خصم الامتحانات", cat: "exam-deduct" },
                  { sign: "−", value: summary.adminDeducted, label: "خصم وتراجع الإدارة", cat: "admin-deduct" },
                  { sign: "+", value: summary.adminAdded, label: "إضافات الإدارة", cat: "admin-add" },
                  { sign: "+", value: summary.bonus, label: "فرص مكافأة", cat: "bonus" },
                ].filter((term) => term.value > 0) : [];
                return (
                  <div className="tp-oppv__sum" aria-label="من وين جات الفرص المتبقية">
                    {summary && showSum && (
                      <>
                        <span className="tp-oppv__term" data-cat="chapter-start">
                          <b>{summary.opening}</b><small>{summary.openingLabel}</small>
                        </span>
                        {terms.map((term) => (
                          <span key={term.cat} className="tp-oppv__term" data-cat={term.cat}>
                            <b><bdi dir="ltr">{term.sign}{term.value}</bdi></b><small>{term.label}</small>
                          </span>
                        ))}
                        <span className="tp-oppv__eq" aria-hidden="true">=</span>
                      </>
                    )}
                    <span className="tp-oppv__term" data-cat="result">
                      <b>{formatOpportunityBalance(selectedDetailsStudent)}</b><small>الفرص المتبقية</small>
                    </span>
                    {summary && showSum && !summary.inferred && summary.computed !== null && summary.computed !== current && (
                      <p className="tp-oppv__mismatch">مجموع السجل يطلع {summary.computed}، والفرص المتبقية {current}. راجع سجل الطالب.</p>
                    )}
                  </div>
                );
              })()}
              <BonusTracePanel
                studentId={selectedDetailsStudent.id}
                refreshKey={`${detailsRefreshKey}:${refreshKey}:${syncKey}`}
                onRecalculated={() => {
                  setRefreshKey((key) => key + 1);
                  setDetailsRefreshKey((key) => key + 1);
                }}
              />
              {detailsLoading && !detailsData ? (
                <LoadingState title="جاري تحميل سجل الطالب..." />
              ) : !detailsView || detailsView.rows.length === 0 ? (
                <EmptyState compact icon={Target} title="لا توجد امتحانات أو حركات لعرضها" />
              ) : (
                <>
                  <h3 className="tp-opp-report__title">
                    {detailsData?.activeChapterName ? `${detailsData.activeChapterName}: الامتحانات والحركات بالترتيب` : "الامتحانات والحركات بالترتيب"}
                  </h3>
                  {/* Same rows and order as the HTML report, from the same record. */}
                  <ol className="tp-oppv">
                    {detailsView.rows.map((row) => {
                      const Icon = STAFF_ROW_ICONS[row.category];
                      const note = staffRowNote(row.note);
                      return (
                        <Fragment key={row.key}>
                        {row.opening && detailsView.rows[0] !== row && (
                          <li className="tp-oppv__divider">من هنا يبدأ حساب الفرص المتبقية</li>
                        )}
                        <li className="tp-oppv__row" data-cat={row.category} data-result={row.exam?.result} data-before={row.beforeOpening || undefined}>
                          <span className="tp-oppv__icon" aria-hidden="true"><Icon /></span>
                          <div className="tp-oppv__main">
                            <div className="tp-oppv__title">
                              <strong>{row.title}</strong>
                              {row.exam?.type && <span>{row.exam.type}</span>}
                            </div>
                            <div className="tp-oppv__meta">
                              <time dateTime={row.date}>{formatReportTimelineDate(row.date, row.withTime) || "تاريخ غير مسجّل"}</time>
                              {row.exam && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <bdi className="tp-oppv__score">{row.exam.score}</bdi>
                                  {row.exam.pill && <span className="tp-oppv__pill" data-tone={row.exam.pill.tone}>{row.exam.pill.text}</span>}
                                  {row.exam.duringDismissal && <span className="tp-oppv__pill">سُجّلت أثناء الفصل</span>}
                                </>
                              )}
                            </div>
                            {note && note !== "—" && row.delta === null && <div className="tp-oppv__note">{note}</div>}
                            {row.category === "bonus" && <div className="tp-oppv__note">{note}</div>}
                            {row.reason && <div className="tp-oppv__reason">السبب: {row.reason}</div>}
                          </div>
                          {(row.delta !== null || row.balanceAfter !== null) && (
                            <div className="tp-oppv__side">
                              {row.delta !== null && (
                                <span className="tp-oppv__delta">
                                  {row.category === "bonus" ? "⭐ " : ""}<bdi dir="ltr">{row.delta > 0 ? "+" : "−"}{Math.abs(row.delta)}</bdi>
                                </span>
                              )}
                              {row.balanceAfter !== null && <span className="tp-oppv__after">الفرص {row.balanceAfter}</span>}
                            </div>
                          )}
                        </li>
                        </Fragment>
                      );
                    })}
                  </ol>
                </>
              )}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <StudentProfileDialog
        student={selectedProfileStudent}
        open={Boolean(profileStudentId && selectedProfileStudent)}
        onOpenChange={(open) => {
          if (!open) setProfileStudentId("");
        }}
        exams={exams}
        grades={grades}
        opportunityLogs={opportunityLogs}
        studentLeaves={studentLeaves}
        studentCalls={studentCalls}
        studentNotes={studentNotes}
        logs={logs}
        courseName={courseName}
        activeChapterForCourse={activeChapterForCourse}
        whatsappLink={whatsappLink}
        telegramLink={telegramLink}
      />

      <Dialog
        open={bulkActionDialog.open}
        onOpenChange={(open) =>
          setBulkActionDialog((current) => ({ ...current, open }))
        }
      >
        <DialogContent dir="rtl" className="tp-form-dialog">
          <FormDialogHero
            icon={bulkActionDialog.type === "add" ? CirclePlus : CircleMinus}
            title={bulkActionDialog.type === "add"
              ? "إضافة فرص لكل الطلاب المطابقين"
              : "خصم فرص من كل الطلاب المطابقين"}
          />
          <div className="tp-form-dialog__body">
            <div className="rounded-2xl border bg-muted/50 p-3 text-sm leading-6">
              <p className="font-bold">
                ستشمل العملية {bulkTargetCount} طالباً مطابقاً للفلاتر والاستثناءات في جميع الصفحات.
              </p>
              <p className="text-xs text-muted-foreground">
                الفلاتر: {activeCourseFilterName} • {activeStatusFilterName} •{" "}
                {activeOpportunityFilterName}
                {search.trim() ? ` • بحث: ${search.trim()}` : ""}
              </p>
              <p className="mt-1 text-xs font-semibold text-primary">
                المطابقون قبل الاستثناءات: {bulkTotalMatchingCount} • مؤهلون لتعديل الفرص: {bulkEligibleWithActiveChapterCount}
              </p>
              {bulkActionDialog.type === "add" ? (
                <div className="mt-3 rounded-xl border bg-background/70 p-3">
                  <p className="mb-2 text-xs font-black text-foreground">
                    العدا / Except
                  </p>
                  <label
                    htmlFor="bulk-exclude-dismissed"
                    className="flex cursor-pointer items-start gap-2 text-xs leading-5 text-muted-foreground"
                  >
                    <Checkbox
                      id="bulk-exclude-dismissed"
                      checked={bulkExcludeDismissed}
                      onCheckedChange={(checked) =>
                        setBulkExcludeDismissed(checked === true)
                      }
                      className="mt-0.5"
                    />
                    <span>
                      عدا المفصولين: إذا بقيت محددة ما يتغير شي للمفصولين. إذا
                      ألغيتها يرجعون نشطين بعدد الفرص المحدد، مثل إضافة فرصة
                      لطالب مفصول وحده، وينحفظ السبب بسجل كل طالب.
                    </span>
                  </label>
                </div>
              ) : (
                <div className="mt-3 space-y-3 rounded-xl border bg-background/70 p-3">
                  <p className="text-xs font-black text-foreground">
                    العدا / Except
                  </p>
                  <label
                    htmlFor="bulk-exclude-dismissed-deduct"
                    className="flex cursor-pointer items-start gap-2 text-xs leading-5 text-muted-foreground"
                  >
                    <Checkbox
                      id="bulk-exclude-dismissed-deduct"
                      checked={bulkExcludeDismissed}
                      onCheckedChange={(checked) =>
                        setBulkExcludeDismissed(checked === true)
                      }
                      className="mt-0.5"
                    />
                    <span>
                      عدا المفصولين: إذا بقيت محددة لا يتم خصم فرص من طالب مفصول
                      مسبقاً حتى لا تتداخل حالة الفصل القديمة مع الإجراء
                      الجماعي.
                    </span>
                  </label>
                  <label
                    htmlFor="bulk-exclude-full-opportunities"
                    className="flex cursor-pointer items-start gap-2 text-xs leading-5 text-muted-foreground"
                  >
                    <Checkbox
                      id="bulk-exclude-full-opportunities"
                      checked={bulkExcludeFullOpportunities}
                      onCheckedChange={(checked) =>
                        setBulkExcludeFullOpportunities(checked === true)
                      }
                      className="mt-0.5"
                    />
                    <span>
                      عدا أصحاب الفرص الكاملة مثل 3/3: إذا بقيت محددة لا يتم
                      الخصم منهم. إذا ألغيتها يدخلون ضمن الخصم الجماعي.
                    </span>
                  </label>
                </div>
              )}
              {bulkInvalidOpportunitySourceCount > 0 ? (
                <p className="mt-2 text-xs font-semibold text-warning">
                  سيتم تجاوز {bulkInvalidOpportunitySourceCount} طالب بسبب إعدادات الفصل أو الفرص
                  {bulkSkippedNoActiveChapterCount > 0
                    ? ` • بلا فصل نشط: ${bulkSkippedNoActiveChapterCount}`
                    : ""}
                  {bulkActiveChapterConflictCount > 0
                    ? ` • تعارض فصول: ${bulkActiveChapterConflictCount}`
                    : ""}
                  {bulkZeroOpportunityLimitCount > 0
                    ? ` • سقف الفصل صفر: ${bulkZeroOpportunityLimitCount}`
                    : ""}
                  .
                </p>
              ) : null}
              {bulkExcludedDismissedCount > 0 ? (
                <p className="text-xs font-semibold text-warning">
                  سيتم استثناء {bulkExcludedDismissedCount} طالب مفصول حسب خيار
                  العدا.
                </p>
              ) : null}
              {bulkActionDialog.type === "add" && bulkReturningDismissedCount > 0 ? (
                <p className="text-xs font-semibold text-success">
                  سيرجع {bulkReturningDismissedCount} طالب مفصول نشط بـ{bulkAmount} فرص (أو سقف فصله إذا أقل).
                </p>
              ) : null}
              {bulkExcludedFullOpportunitiesCount > 0 ? (
                <p className="text-xs font-semibold text-warning">
                  سيتم استثناء {bulkExcludedFullOpportunitiesCount} طالب لديهم
                  فرص كاملة.
                </p>
              ) : null}
            </div>
            <div className="space-y-2">
              <Label htmlFor="bulk-opp-amount">عدد الفرص</Label>
              <Input
                id="bulk-opp-amount"
                name="bulkAmount"
                type="number"
                min={1}
                autoComplete="off"
                value={bulkAmount}
                onChange={(e) =>
                  setBulkAmount(
                    Math.max(1, Number(toLatinDigits(e.target.value)) || 1),
                  )
                }
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="bulk-opp-reason">سبب الإضافة / الخصم</Label>
              <Input
                id="bulk-opp-reason"
                name="bulkReason"
                autoComplete="off"
                value={bulkReason}
                onChange={(e) => setBulkReason(e.target.value)}
                placeholder="مثلاً: سلوك ممتاز، إعفاء، مخالفة واجب، شك..."
              />
            </div>
            {bulkActionDialog.type === "deduct" ? (
              <div className="space-y-2 rounded-xl border border-danger-line bg-danger-soft p-3">
                <Label htmlFor="bulk-opp-confirm" className="text-danger">
                  للتأكيد، اكتب عدد الطلاب الذين سيُخصم منهم: {bulkTargetLoading ? "…" : bulkTargetCount}
                </Label>
                <Input
                  id="bulk-opp-confirm"
                  name="bulkConfirm"
                  inputMode="numeric"
                  autoComplete="off"
                  value={bulkConfirmText}
                  onChange={(e) => setBulkConfirmText(e.target.value)}
                />
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() =>
                setBulkActionDialog((current) => ({ ...current, open: false }))
              }
            >
              إلغاء
            </Button>
            <Button
              onClick={handleBulkAction}
              disabled={
                isApplyingAction || bulkTargetLoading || bulkTargetCount === 0 ||
                (bulkActionDialog.type === "deduct" && toLatinDigits(bulkConfirmText.trim()) !== String(bulkTargetCount))
              }
              variant={
                bulkActionDialog.type === "deduct" ? "destructive" : "default"
              }
            >
              {bulkActionDialog.type === "add"
                ? "إضافة لكل المطابقين"
                : "خصم من كل المطابقين"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Action Dialog */}
      <Dialog
        open={actionDialog.open}
        onOpenChange={(o) => setActionDialog({ ...actionDialog, open: o })}
      >
        <DialogContent dir="rtl" className="tp-form-dialog">
          <FormDialogHero
            icon={actionDialog.type === "add" ? CirclePlus : actionDialog.type === "deduct" ? CircleMinus : RotateCcw}
            title={`${actionDialog.type === "add"
              ? "إضافة فرص"
              : actionDialog.type === "deduct"
                ? "خصم فرص"
                : "إعادة تعيين الفرص"} - ${selectedActionStudent?.name ?? ""}`}
          />
          <div className="tp-form-dialog__body">
          {actionDialog.type === "add" && selectedActionStudent?.status === "مفصول" && (
            <p className="text-sm text-muted-foreground">
              ستعيد هذه الإضافة الطالب إلى الحالة النشطة بالعدد المحدد، ويُحفظ سبب الاستعادة في سجله.
            </p>
          )}
          {actionDialog.type !== "reset" ? (
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="opp-amount">العدد</Label>
                <Input
                  id="opp-amount"
                  name="amount"
                  type="number"
                  min={1}
                  autoComplete="off"
                  value={amount}
                  onChange={(e) =>
                    setAmount(Number(toLatinDigits(e.target.value)) || 1)
                  }
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="opp-reason">السبب</Label>
                <Input
                  id="opp-reason"
                  name="reason"
                  autoComplete="off"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="سبب الحركة"
                />
              </div>
            </div>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">
                سيتم إعادة تعيين فرص الطالب إلى العدد الأساسي (
                {getOpportunityLimit(selectedActionStudent) ?? "غير متاح"}
                )
              </p>
            </>
          )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setActionDialog({ ...actionDialog, open: false })}
            >
              إلغاء
            </Button>
            <Button onClick={handleAction} disabled={isApplyingAction}>
              {actionDialog.type === "add"
                ? "إضافة"
                : actionDialog.type === "deduct"
                  ? "خصم"
                  : "إعادة تعيين"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
