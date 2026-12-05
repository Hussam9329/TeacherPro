import { historicalGradeExclusion } from "./grade-settlement";
import { examResultLedgerDates } from "./academic-event-order";
import { examChapterExclusion } from "./exam-chapter-scope";
import {
  isExamAvailableForEntry,
  isGradeEntered,
  isExamOnOrAfterStudentRegistration,
  splitSelection,
  studentMatchesExamMainSites,
} from "./exam-utils";
export { isExamInStudentGracePeriod } from "./grace-periods";
import { isExamInStudentGracePeriod } from "./grace-periods";
import { baghdadDateKey, baghdadTodayKey } from "./baghdad-time";
import {
  applyOpportunityPenalty,
  hasZeroBalanceViolationMarker,
  REACTIVATION_OPPORTUNITY_GRANT,
} from "./opportunity-balance";
import {
  BONUS_LIMIT_PER_CHAPTER,
  BONUS_OPPORTUNITY_ACTION,
  BONUS_PASSES_REQUIRED,
  BONUS_PROGRESS_WAITING,
  BONUS_START_DAY,
  isBonusOpportunityLog,
} from "./bonus-opportunity";
import type {
  AcademicBonusTraceEvent,
  AcademicBonusTraceKind,
  AcademicChapter,
  AcademicCourseChapter,
  AcademicExam,
  AcademicGrade,
  AcademicOpportunityCommandEffect,
  AcademicOpportunityLog,
  AcademicReactivationLink,
  AcademicRecalculationResult,
  AcademicStateInput,
  AcademicStudent,
  AcademicStudentLeave,
  AcademicStudentNote,
  StudentLeaveType,
} from "./academic-types";

const ACADEMIC_REACTIVATION_LINK_PREFIX = "[academic-reactivation-link:";
const ACADEMIC_REACTIVATION_LINK_SUFFIX = "]";

function todayISO(): string {
  return baghdadTodayKey();
}

function dayKey(value: string | Date | null | undefined): string {
  return baghdadDateKey(value);
}

export function isRuleManagedDismissal(
  student: Pick<AcademicStudent, "dismissalReason">,
): boolean {
  const reason = student.dismissalReason || "";
  return [
    "غياب امتحان",
    "غياب ضمن درجة الفصل",
    "أول حالة غش",
    "غش متكرر",
    "درجة فصل",
    "درجة صفر",
    "انتهاء الفرص",
    "غياب امتحان",
    "فصل امتحان",
  ].some((part) => reason.includes(part));
}

export function examPenaltyValue(exam: Pick<AcademicExam, "noDiscount" | "opportunitiesPenalty">): number {
  if (exam.noDiscount) return 0;
  const numeric = Number(exam.opportunitiesPenalty);
  // Old or partially migrated rows may contain 0/invalid values even though
  // current exam validation requires a positive integer. A discountable exam
  // must never turn into a silent zero-penalty exam because of that legacy
  // value; use the documented default of one opportunity.
  return Number.isFinite(numeric) && numeric > 0
    ? Math.max(1, Math.trunc(numeric))
    : 1;
}

export function isAutomaticOpportunityLog(log: AcademicOpportunityLog): boolean {
  return (
    log.action === "خصم تلقائي" ||
    log.action === "فصل تلقائي" ||
    String(log.reason || "").startsWith("تلقائي:")
  );
}

function automaticOpportunityLogId(
  studentId: string,
  examId: string,
  sourceId: string,
  action: string,
  reason: string,
): string {
  const slug = `${action}-${reason}`
    .replace(/[^A-Za-z0-9\u0600-\u06FF]+/g, "-")
    .slice(0, 32);
  return `auto_${studentId}_${examId}_${sourceId || "exam"}_${slug}`;
}

export function parseAcademicReactivationLink(
  reason: string | null | undefined,
): AcademicReactivationLink | null {
  const text = String(reason || "");
  const start = text.indexOf(ACADEMIC_REACTIVATION_LINK_PREFIX);
  if (start < 0) return null;
  const valueStart = start + ACADEMIC_REACTIVATION_LINK_PREFIX.length;
  const end = text.indexOf(ACADEMIC_REACTIVATION_LINK_SUFFIX, valueStart);
  if (end < 0) return null;
  const params = new URLSearchParams(text.slice(valueStart, end));
  return {
    sourceGradeId: params.get("sourceGradeId") || "",
    sourceExamId: params.get("sourceExamId") || "",
    sourceAutomaticLogId: params.get("sourceAutomaticLogId") || "",
    reactivationMode: params.get("reactivationMode") || "بسبب إجراء تلقائي",
  };
}

export function isLinkedAcademicReactivationLog(log: AcademicOpportunityLog): boolean {
  return Boolean(parseAcademicReactivationLink(log.reason));
}

export function isReactivationOpportunityLog(log: AcademicOpportunityLog): boolean {
  return (
    log.action === "إعادة تفعيل" ||
    String(log.reason || "").includes("تثبيت إعادة التفعيل")
  );
}

export function isReactivationBalanceOpportunityLog(log: AcademicOpportunityLog): boolean {
  const reason = String(log.reason || "");
  return (
    log.action === "رصيد بعد تعهد" ||
    log.action === "رصيد إعادة التفعيل" ||
    reason.includes("فرصتين بعد التعهد")
  );
}

export function isSystemAcademicReactivationLog(log: AcademicOpportunityLog): boolean {
  const reason = String(log.reason || "");
  return (
    (isReactivationOpportunityLog(log) || isReactivationBalanceOpportunityLog(log)) &&
    (reason.includes("تثبيت إعادة التفعيل") ||
      reason.includes("إرجاع الطالب بعد إعادة التفعيل") ||
      reason.includes("بعد تعهد") ||
      reason.includes("فرصتين"))
  );
}

function academicReactivationSourceKey(
  link: AcademicReactivationLink | null,
): string {
  if (!link) return "";
  if (link.sourceGradeId) return `grade:${link.sourceGradeId}`;
  if (link.sourceExamId) return `exam:${link.sourceExamId}`;
  if (link.sourceAutomaticLogId) return `log:${link.sourceAutomaticLogId}`;
  return "";
}

function gradeMatchesAcademicReactivationLink(
  grade: AcademicGrade,
  link: AcademicReactivationLink | null,
): boolean {
  if (!link) return false;
  if (link.sourceGradeId && grade.id === link.sourceGradeId) return true;
  if (link.sourceExamId && grade.examId === link.sourceExamId) return true;
  return false;
}

function automaticLogMatchesAcademicReactivationLink(
  log: AcademicOpportunityLog,
  link: AcademicReactivationLink | null,
  grades: AcademicGrade[],
): boolean {
  if (!link) return false;
  if (link.sourceAutomaticLogId && log.id === link.sourceAutomaticLogId)
    return true;
  if (link.sourceExamId && log.examId === link.sourceExamId) {
    if (!link.sourceGradeId) return true;
    return grades.some(
      (grade) =>
        grade.id === link.sourceGradeId &&
        grade.studentId === log.studentId &&
        grade.examId === log.examId,
    );
  }
  return false;
}

function normalizeLeaveType(value: unknown): StudentLeaveType {
  return value === "period" ? "period" : "exam";
}

export function normalizeStudentLeave(
  leaveInput: Partial<AcademicStudentLeave> | Record<string, unknown>,
): AcademicStudentLeave {
  const leave = leaveInput as Partial<AcademicStudentLeave> & Record<string, unknown>;
  const leaveType = normalizeLeaveType(leave.leaveType);
  const date = dayKey(leave.date) || todayISO();
  const dateFrom = dayKey(leave.dateFrom) || date;
  const dateTo = dayKey(leave.dateTo) || dateFrom;
  const relatedStudent =
    leave.student && typeof leave.student === "object"
      ? (leave.student as Partial<AcademicStudent>)
      : null;
  const relatedExam =
    leave.exam && typeof leave.exam === "object"
      ? (leave.exam as Partial<AcademicExam>)
      : null;
  return {
    id: String(leave.id || ""),
    studentId: String(leave.studentId || relatedStudent?.id || ""),
    examId: String(leave.examId || relatedExam?.id || ""),
    leaveType,
    reason: String(leave.reason || ""),
    studyType: String(leave.studyType || ""),
    date,
    dateFrom: dateFrom <= dateTo ? dateFrom : dateTo,
    dateTo: dateFrom <= dateTo ? dateTo : dateFrom,
    notes: String(leave.notes || ""),
    student: relatedStudent,
    exam: relatedExam,
  };
}

export function studentLeaveAppliesToExam(
  leave: AcademicStudentLeave,
  studentId: string,
  exam: AcademicExam | undefined,
): boolean {
  if (!exam || leave.studentId !== studentId) return false;
  const normalized = normalizeStudentLeave(leave);
  if (normalized.leaveType === "period") {
    const examDate = dayKey(exam.date);
    return Boolean(
      examDate &&
      examDate >= normalized.dateFrom &&
      examDate <= normalized.dateTo,
    );
  }
  return normalized.examId === exam.id;
}

export function isStudentExcusedForExam(
  state: Pick<AcademicStateInput, "studentLeaves" | "exams">,
  studentId: string,
  examId: string,
): boolean {
  const exam = state.exams.find((item) => item.id === examId);
  return state.studentLeaves.some((leave) =>
    studentLeaveAppliesToExam(leave, studentId, exam),
  );
}

export function affectedExamIdsForLeave(
  leave: AcademicStudentLeave,
  state: Pick<AcademicStateInput, "exams">,
): string[] {
  const normalized = normalizeStudentLeave(leave);
  if (normalized.leaveType === "exam")
    return normalized.examId ? [normalized.examId] : [];
  return state.exams
    .filter((exam) =>
      studentLeaveAppliesToExam(normalized, normalized.studentId, exam),
    )
    .map((exam) => exam.id);
}

export function gradeHasAcademicEffect(grade: AcademicGrade, exam: AcademicExam): boolean {
  if (grade.academicEffectExcluded) return false;
  if (!isExamAvailableForEntry(exam)) return false;
  if (!isGradeEntered(grade, exam)) return false;
  if (grade.status === "غش") return true;
  if (exam.noDiscount) return false;
  if (grade.status === "غائب") return true;
  if (grade.status !== "درجة" || grade.score === null) return false;
  const score = Number(grade.score);
  if (exam.type === "فاينل") {
    return (
      score === 0 ||
      (exam.dismissalGrade !== null && score <= exam.dismissalGrade)
    );
  }
  return score <= exam.discountMark;
}

export function gradeCausesDismissalGradeEffect(
  grade: AcademicGrade,
  exam: AcademicExam,
): boolean {
  if (!gradeHasAcademicEffect(grade, exam)) return false;
  if (grade.status === "غش") return true;
  if (grade.status === "غائب") return exam.type === "فاينل";
  if (grade.status !== "درجة" || grade.score === null) return false;
  const score = Number(grade.score);
  if (exam.type === "فاينل") {
    return (
      score === 0 ||
      (exam.dismissalGrade !== null && score <= exam.dismissalGrade)
    );
  }
  return false;
}

function latestStudentLogDate(
  logs: AcademicOpportunityLog[],
  predicate: (log: AcademicOpportunityLog) => boolean,
): string {
  const dates = logs
    .filter(predicate)
    .map((log) => dayKey(log.date))
    .filter(Boolean)
    .sort();
  return dates.length ? dates[dates.length - 1] : "";
}

function latestManualDismissalDateForStudent(
  state: Pick<AcademicStateInput, "opportunityLogs" | "studentNotes">,
  studentId: string,
): string {
  const logDates = state.opportunityLogs
    .filter(
      (log) =>
        log.studentId === studentId &&
        log.action === "خصم" &&
        String(log.reason || "").startsWith("فصل الطالب"),
    )
    .map((log) => dayKey(log.date))
    .filter(Boolean);
  const noteDates = (state.studentNotes || [])
    .filter(
      (note) =>
        note.studentId === studentId &&
        note.kind === "إجراء" &&
        String(note.text || "").startsWith("فصل الطالب"),
    )
    .map((note) => dayKey(note.date))
    .filter(Boolean);
  const dates = [...logDates, ...noteDates].sort();
  return dates.length ? dates[dates.length - 1] : "";
}

function findLatestAcademicReactivationSourceForStudent(
  state: Pick<
    AcademicStateInput,
    "grades" | "exams" | "opportunityLogs" | "studentLeaves"
  >,
  student: AcademicStudent,
  reactivationDate?: string,
): Partial<AcademicReactivationLink> | null {
  const examsById = new Map(state.exams.map((exam) => [exam.id, exam]));
  const cutoffDay = reactivationDate === undefined ? "" : dayKey(reactivationDate);
  if (reactivationDate !== undefined && !cutoffDay) return null;
  const isBeforeReactivation = (date: string) =>
    !cutoffDay || Boolean(dayKey(date) && dayKey(date) <= cutoffDay);
  const normalizedLeaves = (state.studentLeaves || []).map((leave) =>
    normalizeStudentLeave(leave),
  );

  const studentAutomaticLogs = state.opportunityLogs
    .filter(
      (log) => log.studentId === student.id && isAutomaticOpportunityLog(log) &&
        isBeforeReactivation(log.date) &&
        (!examsById.has(log.examId) || isBeforeReactivation(examsById.get(log.examId)!.date)),
    )
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

  const dismissalLog =
    studentAutomaticLogs.find((log) => log.action === "فصل تلقائي") ||
    studentAutomaticLogs[0];
  if (dismissalLog) {
    const sourceGrade = state.grades.find(
      (grade) =>
        grade.studentId === student.id && grade.examId === dismissalLog.examId,
    );
    return {
      sourceGradeId: sourceGrade?.id || "",
      sourceExamId: dismissalLog.examId || sourceGrade?.examId || "",
      sourceAutomaticLogId: dismissalLog.id,
      reactivationMode: "بسبب إجراء تلقائي",
    };
  }

  const fallbackGrade = state.grades
    .filter((grade) => grade.studentId === student.id)
    .sort((a, b) =>
      String(b.updatedAt || b.createdAt || "").localeCompare(
        String(a.updatedAt || a.createdAt || ""),
      ),
    )
    .find((grade) => {
      const exam = examsById.get(grade.examId);
      if (!exam) return false;
      if (!isBeforeReactivation(exam.date)) return false;
      if (!isExamAvailableForEntry(exam)) return false;
      if (!isGradeEntered(grade, exam)) return false;
      if (!isExamOnOrAfterStudentRegistration(student, exam)) return false;
      if (
        normalizedLeaves.some((leave) =>
          studentLeaveAppliesToExam(leave, student.id, exam),
        )
      )
        return false;
      if (isExamInStudentGracePeriod(student, exam)) return false;
      return gradeCausesDismissalGradeEffect(grade, exam);
    });

  if (!fallbackGrade) return null;
  return {
    sourceGradeId: fallbackGrade.id,
    sourceExamId: fallbackGrade.examId,
    sourceAutomaticLogId: "",
    reactivationMode: "بسبب إجراء تلقائي",
  };
}

function resolveAcademicReactivationLinkForLog(
  log: AcademicOpportunityLog,
  state: Pick<
    AcademicStateInput,
    "grades" | "exams" | "opportunityLogs" | "studentLeaves"
  >,
  student: AcademicStudent,
  respectLegacyReactivationDates = false,
): AcademicReactivationLink | null {
  const parsed = parseAcademicReactivationLink(log.reason);
  if (parsed) return parsed;
  if (log.ledgerVersion === 2) return null;
  if (!isSystemAcademicReactivationLog(log)) return null;
  const inferred = findLatestAcademicReactivationSourceForStudent(
    state,
    student,
    // Legacy reactivations lack an explicit source. A newer dismissal cannot
    // become the cause of an earlier reactivation and silently exempt itself.
    // Explicit links returned above keep their established identity.
    respectLegacyReactivationDates ? log.date : undefined,
  );
  if (!inferred) return null;
  return {
    sourceGradeId: inferred.sourceGradeId || "",
    sourceExamId: inferred.sourceExamId || "",
    sourceAutomaticLogId: inferred.sourceAutomaticLogId || "",
    reactivationMode: inferred.reactivationMode || "بسبب إجراء تلقائي",
  };
}

export function recalculateAcademicState(
  state: AcademicStateInput,
  targetStudentIds?: Set<string>,
  options: {
    respectLegacyReactivationDates?: boolean;
    onOpportunityCommand?: (effect: AcademicOpportunityCommandEffect) => void;
    /** Staff explanation of each «فرصة مكافأة» decision; read-only. */
    onBonusTrace?: (event: AcademicBonusTraceEvent) => void;
  } = {},
): AcademicRecalculationResult {
  const examsById = new Map(state.exams.map((exam) => [exam.id, exam]));
  const activeCourseChapterGroups = new Map<string, AcademicCourseChapter[]>();
  for (const link of state.courseChapters.filter(
    (item) => item.active && !item.archived,
  )) {
    const links = activeCourseChapterGroups.get(link.courseId) || [];
    links.push(link);
    activeCourseChapterGroups.set(link.courseId, links);
  }
  const activeCourseChapterByCourse = new Map(
    Array.from(activeCourseChapterGroups.entries())
      .filter(([, links]) => links.length === 1)
      .map(([courseId, links]) => [courseId, links[0]]),
  );
  const manualLogs = state.opportunityLogs.filter(
    (log) => !isAutomaticOpportunityLog(log),
  );
  const previousAutomaticLogs = state.opportunityLogs.filter(
    isAutomaticOpportunityLog,
  );
  const hasScopedRecalculation = Boolean(targetStudentIds?.size);
  const automaticLogs: AcademicOpportunityLog[] = [];
  const studentsWithoutActiveChapter = new Set<string>();
  const normalizedLeaves = (state.studentLeaves || []).map((leave) =>
    normalizeStudentLeave(leave),
  );
  const activeLinkedSourcesByStudent = new Map<
    string,
    AcademicReactivationLink[]
  >();
  const resolvedAcademicLinksByOpportunityLogId = new Map<
    string,
    AcademicReactivationLink
  >();

  const students = state.students.map((student) => {
    const isTargetStudent =
      !hasScopedRecalculation || targetStudentIds?.has(student.id);
    if (!isTargetStudent) return student;

    const activeCourseChapter = activeCourseChapterByCourse.get(
      student.courseId,
    );
    const activeChapter = activeCourseChapter
      ? state.chapters.find(
          (chapter) => chapter.id === activeCourseChapter.chapterId,
        )
      : null;
    // Closing a chapter archives and zeros its balance administratively.
    // Until a valid chapter is active again, there is no balance to replay
    // exams against. Keep both the student's state and all ledger evidence;
    // replaying at zero here could invent a dismissal and an unscoped log.
    if (!activeChapter) {
      studentsWithoutActiveChapter.add(student.id);
      // No chapter, no «فرصة مكافأة» to count toward. Clear stale progress
      // only; anything else stays exactly as stored.
      return student.bonusProgress || student.bonusWaitingExamName
        ? { ...student, bonusProgress: 0, bonusWaitingExamName: null }
        : student;
    }

    const manualDismissal =
      student.status === "مفصول" && !isRuleManagedDismissal(student);
    const manualDismissalDate = manualDismissal
      ? latestManualDismissalDateForStudent(state, student.id)
      : "";

    const allStudentManualLogs = manualLogs
      .filter((log) => log.studentId === student.id)
      .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")) ||
        String(a.id).localeCompare(String(b.id)));
    let historicalSettlementDate = latestStudentLogDate(
      allStudentManualLogs,
      (log) => String(log.reason || "").startsWith("تسوية تاريخية:"),
    );

    const undoneManualOpportunityLogIds = new Set(
      allStudentManualLogs
        .map((log) =>
          log.reversalOfLogId || String(log.reason || "").match(/\[undo-ref:([^\]]+)\]/)?.[1] || "",
        )
        .filter(Boolean),
    );

    const hasIndependentManualReactivation =
      student.status === "نشط" &&
      allStudentManualLogs.some((log) => {
        return (
          isReactivationOpportunityLog(log) &&
          !isLinkedAcademicReactivationLog(log) &&
          !isSystemAcademicReactivationLog(log)
        );
      });
    if (!hasScopedRecalculation && hasIndependentManualReactivation)
      return student;

    const studentGrades = state.grades
      .filter((grade) => grade.studentId === student.id)
      .filter((grade) => {
        // اعتبر بس درجات الامتحانات اللي تنتمي لدورة الطالب الحالية.
        // هذا يمنع درجات دورة قديمة من التأثير على فرص الطالب بعد نقله
        // لدورة جديدة (خصوصاً عند اختيار "اعتباره طالب جديد").
        const exam = examsById.get(grade.examId);
        if (!exam) return false;
        const examCourseIds = exam.courseIds || [];
        return (
          examCourseIds.includes(student.courseId) &&
          studentMatchesExamMainSites(
            student,
            splitSelection(String(exam.mainSite || "")),
          )
        );
      })
      .sort((a, b) => {
        const examA = examsById.get(a.examId);
        const examB = examsById.get(b.examId);
        const byExamDate = String(examA?.date || a.createdAt || "").localeCompare(
          String(examB?.date || b.createdAt || ""),
        );
        if (byExamDate !== 0) return byExamDate;
        const byExamId = String(examA?.id || a.examId).localeCompare(
          String(examB?.id || b.examId),
        );
        return byExamId !== 0 ? byExamId : String(a.id).localeCompare(String(b.id));
      });

    const resolvedAcademicLinksByLogId = new Map<
      string,
      AcademicReactivationLink
    >();
    // A structured settlement supersedes earlier inferred source exemptions.
    const structuredBoundary = allStudentManualLogs.filter(log => log.ledgerVersion === 2 && log.chapterId === activeChapter?.id &&
      (log.action === "إعادة تعيين" || isReactivationBalanceOpportunityLog(log))).at(-1);
    if (structuredBoundary && dayKey(structuredBoundary.date) >= historicalSettlementDate) historicalSettlementDate = "";
    const linkedSourceLinks = allStudentManualLogs
      .filter(log => !structuredBoundary || String(log.date) >= String(structuredBoundary.date))
      .map((log) => {
        // Exam-dismissal evidence review needs the actual dated source. Keep
        // this opt-in: changing ordinary replay's legacy interpretation would
        // retroactively alter historical balances unrelated to the exam edit.
        const link = resolveAcademicReactivationLinkForLog(
          log, state, student, options.respectLegacyReactivationDates,
        );
        if (link && academicReactivationSourceKey(link))
          resolvedAcademicLinksByLogId.set(log.id, link);
        return link;
      })
      .filter((link): link is AcademicReactivationLink =>
        Boolean(link && academicReactivationSourceKey(link)),
      );
    resolvedAcademicLinksByLogId.forEach((link, logId) =>
      resolvedAcademicLinksByOpportunityLogId.set(logId, link),
    );
    const activeLinkedSources = linkedSourceLinks.filter(
      (link, index, links) => {
        const key = academicReactivationSourceKey(link);
        if (
          links.findIndex(
            (item) => academicReactivationSourceKey(item) === key,
          ) !== index
        )
          return false;
        return studentGrades.some((grade) => {
          if (!gradeMatchesAcademicReactivationLink(grade, link)) return false;
          const exam = examsById.get(grade.examId);
          if (!exam) return false;
          if (!isExamOnOrAfterStudentRegistration(student, exam)) return false;
          if (
            normalizedLeaves.some((leave) =>
              studentLeaveAppliesToExam(leave, student.id, exam),
            )
          )
            return false;
          if (isExamInStudentGracePeriod(student, exam)) return false;
          return gradeHasAcademicEffect(grade, exam);
        });
      },
    );
    if (activeLinkedSources.length > 0)
      activeLinkedSourcesByStudent.set(student.id, activeLinkedSources);

    const studentManualLogs = allStudentManualLogs.filter((log) => {
      const link =
        parseAcademicReactivationLink(log.reason) ||
        resolvedAcademicLinksByLogId.get(log.id) ||
        null;
      if (!link) return log.ledgerVersion === 2 || !isSystemAcademicReactivationLog(log);
      const key = academicReactivationSourceKey(link);
      return Boolean(
        key &&
        activeLinkedSources.some(
          (activeLink) => academicReactivationSourceKey(activeLink) === key,
        ),
      );
    });

    let opportunities = Number(
      activeChapter?.opportunities ?? student.baseOpportunities ?? 0,
    );
    // «فرصة مكافأة»: the part of the shortfall an administrator removed by
    // hand (manual/bulk deduction, reset to a lower balance). Everything else
    // below the limit can be earned back with consecutive passes.
    const bonusCap = Math.max(0, Number(activeChapter?.opportunities ?? student.baseOpportunities ?? 0));
    let bonusHold = 0;
    const clampBonusHold = () => {
      bonusHold = Math.max(0, Math.min(bonusHold, bonusCap - opportunities));
    };
    const isSettlementReason = (reason: unknown) => String(reason || "").startsWith("تسوية");
    const isUndoOfDeduction = (reason: unknown) => String(reason || "").includes("تراجع موثق عن خصم");
    const isUndoOfAddition = (reason: unknown) => String(reason || "").includes("تراجع موثق عن إضافة");
    let dismissed = false;
    let dismissalReason = "";
    let dismissalPriority = -1;
    let cheatCount = 0;
    // This control balance exists only before a recorded replenishment.
    let beforeLateResults: { creditId: string; balance: number } | null = null;

    const reactivationStartDate = latestStudentLogDate(
      studentManualLogs,
      isReactivationBalanceOpportunityLog,
    );
    const reactivationStartTime = Math.max(-Infinity, ...studentManualLogs
      .filter(isReactivationBalanceOpportunityLog)
      .map((log) => Date.parse(String(log.date || "")))
      .filter(Number.isFinite));
    // A pledge covers every exam that had already opened when it was
    // recorded: one taken during an exam or after it, to the second. An exam
    // without a recorded opening time falls back to its calendar day.
    const examOpenedBeforeReactivation = (exam: AcademicExam, eventDay: string): boolean => {
      if (!reactivationStartDate) return false;
      const openTime = Date.parse(String(exam.telegramOpenAt || ""));
      if (Number.isFinite(openTime) && Number.isFinite(reactivationStartTime)) {
        return openTime <= reactivationStartTime;
      }
      return Boolean(eventDay) && eventDay < reactivationStartDate;
    };
    let manualZeroBalanceViolation: AcademicOpportunityLog | null = null;
    // Version 2 commands replay with exam chronology. Legacy records retain
    // their original interpretation until explicitly reconciled.
    const versionedLedgerLogs = studentManualLogs.filter(log =>
      log.ledgerVersion === 2 && log.chapterId === activeChapter?.id &&
      (!historicalSettlementDate || dayKey(log.date) >= historicalSettlementDate),
    );
    const currentCommands = versionedLedgerLogs.filter(log => ["إضافة", "خصم", "إعادة تعيين"].includes(log.action));
    const lastReset = currentCommands.filter(log => log.action === "إعادة تعيين").at(-1);
    const settledGradeIds = new Set<string>();
    const latestGrant = versionedLedgerLogs.filter(isReactivationBalanceOpportunityLog).at(-1);
    const settlement = lastReset && (!latestGrant || String(lastReset.date) >= String(latestGrant.date)) ? lastReset : latestGrant;
    if (settlement?.settledGradeIds) {
      try {
        const ids = JSON.parse(settlement.settledGradeIds);
        if (Array.isArray(ids)) ids.forEach(id => settledGradeIds.add(String(id)));
      } catch { throw new Error("Invalid opportunity settlement ledger"); }
    }
    for (const log of studentManualLogs) {
      if (log.ledgerVersion === 2 && !versionedLedgerLogs.includes(log)) continue;
      if (currentCommands.includes(log)) continue;
      if (latestGrant && String(log.date) < String(latestGrant.date)) continue;
      if (lastReset && String(log.date) <= String(lastReset.date)) continue;
      if (
        reactivationStartDate &&
        !isReactivationBalanceOpportunityLog(log) &&
        dayKey(log.date) < reactivationStartDate
      )
        continue;
      const amount = Math.abs(Number(log.amount || 0));
      if (!amount && log.action !== "إعادة تعيين" && !hasZeroBalanceViolationMarker(log.reason) && !isReactivationBalanceOpportunityLog(log)) continue;
      // A recorded manual recovery keeps its explicitly chosen balance.
      // Pledges and legacy markers without a structured balance remain at 2.
      if (isReactivationBalanceOpportunityLog(log)) {
        opportunities = REACTIVATION_OPPORTUNITY_GRANT;
        if (log.ledgerVersion === 2 && log.balanceAfter != null &&
          Number.isSafeInteger(log.balanceAfter) && log.balanceAfter >= 0) {
          opportunities = log.balanceAfter;
        }
        // A returned student may earn back up to the chapter limit.
        bonusHold = 0;
      }
      else if (log.action === "إضافة") {
        opportunities += amount;
        if (isUndoOfDeduction(log.reason)) bonusHold = Math.max(0, bonusHold - amount);
        clampBonusHold();
      }
      if (log.action === "خصم") {
        const effect = applyOpportunityPenalty(opportunities, amount);
        if (!isUndoOfAddition(log.reason)) bonusHold += effect.deducted;
        if (
          (effect.dismissalTrigger || hasZeroBalanceViolationMarker(log.reason)) &&
          !undoneManualOpportunityLogIds.has(log.id) &&
          !manualZeroBalanceViolation
        ) {
          manualZeroBalanceViolation = log;
        }
        opportunities = effect.after;
      }
      if (log.action === "إعادة تعيين") {
        // المبلغ المخزون في حركة «إعادة تعيين» هو الرصيد المستهدف نفسه:
        // تسويات انتقال الفصول والتصحيحات التاريخية قد تخزن رصيداً أقل من
        // سقف الفصل. احترام المبلغ يمنع إعادة الاحتساب من إلغاء هذا التصحيح
        // وإرجاع الرصيد إلى السقف. المبلغ مضمون > 0 هنا لأن حركات
        // المبلغ 0 تُتخطى قبل هذه النقطة، والسقف النهائي للمحرك يبقى
        // صمام الأمان ضد أي مبلغ شاذ.
        const beforeReset = opportunities;
        opportunities = amount;
        if (isSettlementReason(log.reason)) bonusHold = 0;
        else if (amount < beforeReset) bonusHold += beforeReset - amount;
        clampBonusHold();
      }
    }

    const addAutomaticLog = (
      exam: AcademicExam,
      sourceId: string,
      action: string,
      amount: number,
      reason: string,
    ) => {
      if (amount <= 0 && action === "خصم تلقائي") return;
      automaticLogs.push({
        id: automaticOpportunityLogId(
          student.id,
          exam.id,
          sourceId,
          action,
          reason,
        ),
        studentId: student.id,
        examId: exam.id,
        action,
        amount: Math.max(0, Math.trunc(amount)),
        reason: `تلقائي: ${reason}`,
        date: exam.date || todayISO(),
        chapterId: activeChapter?.id || activeCourseChapter?.chapterId || "",
        chapterNameSnapshot: activeChapter?.name || "",
      });
    };

    const consumeAllRemainingOpportunities = (
      exam: AcademicExam,
      sourceId: string,
      reason: string,
    ) => {
      const deducted = Math.max(0, Math.trunc(opportunities));
      if (deducted > 0) {
        addAutomaticLog(
          exam,
          sourceId || exam.id,
          "خصم تلقائي",
          deducted,
          `${reason} - خصم جميع الفرص بسبب الفصل`,
        );
      }
      opportunities = 0;
    };

    const setDismissal = (
      reason: string,
      priority: number,
      exam?: AcademicExam,
      sourceId?: string,
    ) => {
      beforeLateResults = null;
      if (priority >= dismissalPriority) {
        dismissed = true;
        dismissalReason = reason;
        dismissalPriority = priority;
      }
      if (exam) {
        traceBonus(exam, "dismissed", `انفصل الطالب: ${reason}`);
        consumeAllRemainingOpportunities(
          exam,
          sourceId || exam.id,
          reason,
        );
        addAutomaticLog(
          exam,
          sourceId || exam.id,
          "فصل تلقائي",
          0,
          reason,
        );
      }
    };

    if (manualZeroBalanceViolation) {
      setDismissal(
        `مخالفة بعد انتهاء الفرص - خصم يدوي: ${manualZeroBalanceViolation.reason || "بدون سبب مسجل"}`,
        60,
      );
    }

    const isProtectedLinkedSourceGrade = (grade: AcademicGrade): boolean => {
      return activeLinkedSources.some((link) =>
        gradeMatchesAcademicReactivationLink(grade, link),
      );
    };

    // Establish a reset's opening balance before evaluating unsettled grades.
    // A grade entered later for an old exam must not be silently overwritten
    // by a reset that never included that grade ID.
    if (settlement === lastReset && lastReset) {
      opportunities = Math.max(0, Math.min(Number(activeChapter?.opportunities ?? student.baseOpportunities ?? 0), Number(lastReset.balanceAfter ?? lastReset.amount)));
      // A chapter settlement opens a fresh balance; an administrator's reset
      // to a lower balance is a deliberate deduction that passes cannot undo.
      // Held: what the reset itself removed, on top of what the student
      // carried into it. Walking the chapter's manual commands up to it:
      // a deduction adds to the hold, its recorded undo and a return take it
      // back, and each reset first gives back what it raised the balance by.
      // A gap from a limit raised later, or one lost in exams, stays
      // recoverable.
      const resetHold = (log: AcademicOpportunityLog, carried: number): number => {
        if (isSettlementReason(log.reason)) return 0;
        const from = Number(log.balanceBefore);
        const to = Math.max(0, Math.min(bonusCap, Number(log.balanceAfter ?? log.amount ?? 0)));
        if (log.balanceBefore == null || !Number.isSafeInteger(from) || from < 0) return Math.max(0, bonusCap - to);
        const kept = Math.max(0, Math.min(carried, Math.max(0, bonusCap - from)) - Math.max(0, to - from));
        return Math.min(kept + Math.max(0, from - to), Math.max(0, bonusCap - to));
      };
      let carried = 0;
      for (const log of allStudentManualLogs) {
        if (log === lastReset) break;
        if (log.chapterId !== activeChapter?.id) continue;
        const amount = Math.abs(Number(log.appliedAmount ?? log.amount ?? 0));
        if (isReactivationBalanceOpportunityLog(log)) carried = 0;
        else if (log.action === "إعادة تعيين") carried = resetHold(log, carried);
        else if (log.action === "خصم" && !isUndoOfAddition(log.reason)) carried += amount;
        else if (log.action === "إضافة" && isUndoOfDeduction(log.reason)) carried = Math.max(0, carried - amount);
        // As in the replay (clampBonusHold): nothing held beyond the gap the
        // command left, so a credit that refilled the balance clears it.
        const recordedAfter = Number(log.balanceAfter);
        if (log.action !== "إعادة تعيين" && log.balanceAfter != null && Number.isSafeInteger(recordedAfter) && recordedAfter >= 0) {
          carried = Math.min(carried, Math.max(0, bonusCap - recordedAfter));
        }
      }
      bonusHold = resetHold(lastReset, carried);
      clampBonusHold();
    }
    // Balance without any bonus. A bonus that keeps the student above zero
    // where this balance would have dismissed is recorded below.
    let bonusShadow = opportunities;
    // Where (exam ID, or the manual-deduction marker) a bonus prevented a
    // dismissal that the balance without bonuses would have caused.
    const bonusSavedAt = new Set<string>();
    const pendingCommands = currentCommands.filter(log => log !== lastReset && (!lastReset || String(log.date) >= String(lastReset.date)) && (!latestGrant || String(log.date) >= String(latestGrant.date)));
    let commandIndex = 0;
    // Counterfactual balance before the first credit following a late old
    // result. It omits only those not-yet-entered results, so we can tell a
    // newly introduced historical zero-balance violation from a real one.
    // It never grants opportunities and expires at the first replenishment.
    const applyCommandsThrough = (through: string) => {
      while (commandIndex < pendingCommands.length && String(pendingCommands[commandIndex].date) <= through) {
        const log = pendingCommands[commandIndex++];
        const cap = Math.max(0, Number(activeChapter?.opportunities ?? student.baseOpportunities ?? 0));
        const amount = Math.abs(Number(log.appliedAmount ?? log.amount ?? 0));
        const balanceBefore = opportunities;
        if (log.action === "إعادة تعيين") {
          opportunities = Math.max(0, Math.min(cap, Number(log.balanceAfter ?? log.amount)));
          bonusShadow = opportunities;
          if (isSettlementReason(log.reason)) bonusHold = 0;
          else if (opportunities < balanceBefore) bonusHold += balanceBefore - opportunities;
          clampBonusHold();
        }
        else if (log.action === "إضافة") {
          opportunities = Math.min(cap, opportunities + amount);
          bonusShadow = Math.min(cap, bonusShadow + amount);
          if (amount > 0) beforeLateResults = null;
          if (isUndoOfDeduction(log.reason)) bonusHold = Math.max(0, bonusHold - (opportunities - balanceBefore));
          clampBonusHold();
        }
        else if (log.action === "خصم") {
          const effect = applyOpportunityPenalty(opportunities, amount);
          const shadowEffect = applyOpportunityPenalty(bonusShadow, amount);
          if (beforeLateResults) beforeLateResults.balance = applyOpportunityPenalty(beforeLateResults.balance, amount).after;
          opportunities = effect.after;
          bonusShadow = shadowEffect.after;
          if (!isUndoOfAddition(log.reason)) bonusHold += effect.deducted;
          const violation = hasZeroBalanceViolationMarker(log.reason) && !undoneManualOpportunityLogIds.has(log.id);
          if ((effect.dismissalTrigger || hasZeroBalanceViolationMarker(log.reason)) && !undoneManualOpportunityLogIds.has(log.id)) {
            setDismissal(`مخالفة بعد انتهاء الفرص - خصم يدوي: ${log.reason || "بدون سبب مسجل"}`, 60);
          } else if (shadowEffect.dismissalTrigger && !violation && !undoneManualOpportunityLogIds.has(log.id)) {
            bonusSavedAt.add("manual-deduction");
          }
        }
        options.onOpportunityCommand?.(Object.freeze({
          studentId: student.id,
          chapterId: activeChapter?.id || activeCourseChapter?.chapterId || "",
          logId: log.id,
          balanceBefore,
          balanceAfter: opportunities,
          amount: Math.abs(opportunities - balanceBefore),
          cap,
        }));
      }
    };

    const recordedCredits = pendingCommands.filter(log =>
      log.action === "إضافة" && Number(log.appliedAmount ?? log.amount) > 0 &&
      Number.isFinite(Date.parse(log.date)));
    const creditDates = recordedCredits.map(log => log.date);
    // A result that cannot deduct keeps its exam's place: a pass, a fail
    // above the discount mark, or one this replay gives no effect at all
    // (leave, «بدون خصم», settled, excluded…). So how late it was entered
    // never changes a «فرصة مكافأة». A result that can deduct follows the
    // credits it was entered after (examResultLedgerDates).
    const resultHasNoEffectHere = (grade: AcademicGrade, exam: AcademicExam): boolean => {
      if (examChapterExclusion(exam, student.courseId, activeChapter?.id)) return true;
      if (settledGradeIds.has(grade.id) || grade.status === "مجاز") return true;
      if (historicalGradeExclusion(grade, exam, historicalSettlementDate)) return true;
      const eventDay = dayKey(exam.date || grade.updatedAt || grade.createdAt || "");
      if (examOpenedBeforeReactivation(exam, eventDay)) return true;
      if (manualDismissal && manualDismissalDate && eventDay && eventDay < manualDismissalDate) return true;
      if (!isExamOnOrAfterStudentRegistration(student, exam)) return true;
      if (normalizedLeaves.some((leave) => studentLeaveAppliesToExam(leave, student.id, exam))) return true;
      if (isExamInStudentGracePeriod(student, exam)) return true;
      return isProtectedLinkedSourceGrade(grade);
    };
    const keepsPlace = studentGrades.map((grade) => {
      const exam = examsById.get(grade.examId);
      return !exam || !gradeHasAcademicEffect(grade, exam) || resultHasNoEffectHere(grade, exam);
    });
    const ledgerDates = examResultLedgerDates(studentGrades.map((grade, index) => {
      const exam = examsById.get(grade.examId);
      const examDate = String(exam?.date || grade.createdAt || "");
      return {
        examDate,
        enteredDate: String(grade.createdAt || ""),
        orderKey: `${examDate}|${exam?.id || grade.examId}`,
        cannotDeduct: keepsPlace[index],
      };
    }), creditDates);
    const gradesInLedgerOrder = studentGrades.map((grade, index) => ({
      grade,
      ledgerDate: ledgerDates[index],
      keepsPlace: keepsPlace[index],
    })).sort((a, b) => {
      const timeA = Date.parse(a.ledgerDate);
      const timeB = Date.parse(b.ledgerDate);
      return Number.isFinite(timeA) && Number.isFinite(timeB)
        ? timeA - timeB
        : a.ledgerDate.localeCompare(b.ledgerDate);
    });

    // «فرصة مكافأة» streak. Toward the chapter's limit of two count the
    // bonuses this replay earns, plus the stored ones whose grade the current
    // balance opening settled (a reset or a return). Those are exactly the
    // stored bonuses a recalculation keeps, so replaying the same record again
    // never frees or uses a place: a bonus whose grade was deleted or is
    // replayed again does not count twice.
    const settledExamIds = new Set(settledGradeIds.size
      ? state.grades
        .filter((grade) => grade.studentId === student.id && settledGradeIds.has(grade.id))
        .map((grade) => grade.examId)
      : []);
    const settlementTime = settlement ? Date.parse(String(settlement.date)) : NaN;
    let bonusCount = state.opportunityLogs.filter((log) =>
      log.studentId === student.id && isBonusOpportunityLog(log) &&
      log.chapterId === activeChapter?.id && settledExamIds.has(String(log.examId || "")) &&
      Date.parse(String(log.date)) <= settlementTime).length;
    let bonusStreak = 0;
    let bonusFirstPass: { exam: AcademicExam; score: number } | null = null;
    let bonusWaitingExam: AcademicExam | null = null;
    const examOrderKey = (exam: AcademicExam) => `${String(exam.date || "")}|${exam.id}`;
    // Passes count from the balance's opening. A historical settlement covers
    // its whole day; a return or a reset covers only the grades it settled,
    // so an exam later the same day counts, as a pass exactly as a loss.
    // The streak follows exam dates. A pass keeps its exam's place, so it is
    // replayed after a newer result of its day only when an earlier result of
    // that day followed a credit; that newer result's break then waits for it
    // (breakAfterVisit below), so it still counts in exam order. A pass at or
    // before the balance's opening never counts and never moves the streak
    // backwards.
    let bonusLastKey = [
      historicalSettlementDate ? `${historicalSettlementDate}\uffff` : "",
      reactivationStartDate,
      settlement ? dayKey(settlement.date) : "",
    ].reduce((latest, key) => (key > latest ? key : latest), "");
    const enteredExamIds = new Set(studentGrades
      .filter((grade) => {
        const exam = examsById.get(grade.examId);
        return Boolean(exam && isGradeEntered(grade, exam));
      })
      .map((grade) => grade.examId));
    const bonusMissingExams = state.exams
      .filter((exam) =>
        !enteredExamIds.has(exam.id) &&
        (exam.courseIds || []).includes(student.courseId) &&
        studentMatchesExamMainSites(student, splitSelection(String(exam.mainSite || ""))) &&
        !examChapterExclusion(exam, student.courseId, activeChapter?.id) &&
        !exam.noDiscount &&
        !examOpenedBeforeReactivation(exam, dayKey(exam.date)) &&
        dayKey(exam.date) >= BONUS_START_DAY &&
        isExamAvailableForEntry(exam) &&
        isExamOnOrAfterStudentRegistration(student, exam) &&
        !normalizedLeaves.some((leave) => studentLeaveAppliesToExam(leave, student.id, exam)) &&
        !isExamInStudentGracePeriod(student, exam))
      .sort((a, b) => examOrderKey(a).localeCompare(examOrderKey(b)));
    const bonusRecoverable = () => Math.max(0, bonusCap - opportunities - bonusHold);
    // Hoisted: setDismissal reports through it, only ever from the grade
    // loop below, after everything it reads is set.
    function traceBonus(exam: AcademicExam, kind: AcademicBonusTraceKind, detail: string) {
      if (!options.onBonusTrace) return;
      options.onBonusTrace(Object.freeze({
        studentId: student.id,
        examId: exam.id,
        examName: exam.name,
        examDate: String(exam.date || ""),
        kind,
        detail,
        balance: opportunities,
        cap: bonusCap,
        hold: bonusHold,
        bonusCount,
      }));
    }
    const traceNeutral = (exam: AcademicExam | undefined, detail: string) => {
      if (exam) traceBonus(exam, "neutral", detail);
    };
    const bonusFullDetail = () => bonusCount >= BONUS_LIMIT_PER_CHAPTER
      ? `أخذ الحد الأعلى (${BONUS_LIMIT_PER_CHAPTER}) من فرص المكافأة بهذا الفصل`
      : opportunities >= bonusCap
        ? `الفرص مكتملة (${opportunities} من ${bonusCap})، لا يوجد ما يُرجَع`
        : `النقص (${bonusCap - opportunities}) كله خصم أو إعادة تعيين يدوي من الإدارة (${bonusHold})، وهذا ما يرجع بالنجاح`;
    const resetBonusStreak = (exam: AcademicExam) => {
      bonusStreak = 0;
      bonusFirstPass = null;
      bonusWaitingExam = null;
      const key = examOrderKey(exam);
      if (key > bonusLastKey) bonusLastKey = key;
    };
    const countBonusPass = (exam: AcademicExam, grade: AcademicGrade, score: number) => {
      if (dismissed) return traceBonus(exam, "dismissed", "الطالب مفصول، فالنجاح ما ينحسب");
      if (dayKey(exam.date) < BONUS_START_DAY) {
        return traceBonus(exam, "before-start", `نجاح قبل بداية «فرصة المكافأة» (${BONUS_START_DAY})، ما ينحسب`);
      }
      if (examOrderKey(exam) <= bonusLastKey) {
        return traceBonus(exam, "before-opening", `نجاح قبل النقطة اللي بدأ منها العدّ (${bonusLastKey.slice(0, 10)})، ما ينحسب`);
      }
      // A full balance has nothing to earn back, and passes before a loss
      // never count toward it.
      if (bonusCount >= BONUS_LIMIT_PER_CHAPTER || bonusRecoverable() <= 0) {
        traceBonus(exam, bonusCount >= BONUS_LIMIT_PER_CHAPTER ? "limit" : "full", `نجاح ${score} ما ينحسب: ${bonusFullDetail()}`);
        resetBonusStreak(exam);
        return;
      }
      if (bonusStreak === 0) {
        bonusStreak = 1;
        bonusFirstPass = { exam, score };
        bonusLastKey = examOrderKey(exam);
        traceBonus(exam, "first", `نجاح ${score}: 1 من ${BONUS_PASSES_REQUIRED} نحو فرصة مكافأة`);
        return;
      }
      // The pair is the previous counted pass and this one. Only a missing
      // grade between the two can break them; one before the first cannot,
      // whatever it turns out to be. While a bonus waits for a missing
      // grade, a later pair with nothing missing between them earns it.
      const first = bonusFirstPass as { exam: AcademicExam; score: number } | null;
      const firstKey = first ? examOrderKey(first.exam) : bonusLastKey;
      const missing = bonusMissingExams.find((item) =>
        examOrderKey(item) > firstKey && examOrderKey(item) < examOrderKey(exam));
      if (missing) {
        bonusStreak = BONUS_PASSES_REQUIRED;
        if (!bonusWaitingExam) bonusWaitingExam = missing;
        bonusFirstPass = { exam, score };
        bonusLastKey = examOrderKey(exam);
        traceBonus(exam, "waiting", `نجاح ${score} بعد «${first?.exam.name || ""}»، بس بيناتهم امتحان «${missing.name}» (${dayKey(missing.date)}) ما مدخلة درجته؛ الفرصة تنتظر درجته`);
        return;
      }
      opportunities = Math.min(bonusCap, opportunities + 1);
      if (beforeLateResults) beforeLateResults.balance = Math.min(bonusCap, beforeLateResults.balance + 1);
      bonusCount += 1;
      addAutomaticLog(
        exam,
        grade.id,
        BONUS_OPPORTUNITY_ACTION,
        1,
        `${BONUS_OPPORTUNITY_ACTION}: نجاح متتالي في «${first?.exam.name || ""}» (${first?.score ?? ""}) و«${exam.name}» (${score})`,
      );
      traceBonus(exam, "earned", `نجاح ${score} بعد «${first?.exam.name || ""}» (${first?.score ?? ""}): رجعت فرصة مكافأة`);
      resetBonusStreak(exam);
    };
    const applyExamLoss = (
      exam: AcademicExam,
      penalty: number,
      effect: ReturnType<typeof applyOpportunityPenalty>,
      historicalZero: boolean,
      reason: string,
    ) => {
      const shadowEffect = applyOpportunityPenalty(bonusShadow, penalty);
      bonusShadow = shadowEffect.after;
      if (shadowEffect.dismissalTrigger && !historicalZero && !effect.dismissalTrigger) {
        bonusSavedAt.add(exam.id);
      }
      breakBonusStreak(exam, reason);
    };
    // A day's exams count toward the streak in exam order. A loss (a result
    // that can deduct) replayed before a pass of an earlier exam of its day
    // (that pass follows a credit an earlier result was entered after) breaks
    // the streak only once that pass has been counted; its balance effect
    // stays where it is.
    const breakAfterVisit = new Map<number, number>();
    const visitsByDay = new Map<string, number[]>();
    gradesInLedgerOrder.forEach(({ grade }, index) => {
      const exam = examsById.get(grade.examId);
      if (!exam) return;
      const day = dayKey(exam.date);
      visitsByDay.set(day, [...(visitsByDay.get(day) || []), index]);
    });
    for (const visits of visitsByDay.values()) {
      for (const index of visits) {
        const exam = examsById.get(gradesInLedgerOrder[index].grade.examId) as AcademicExam;
        const lastEarlierPass = visits.filter((other) => {
          const entry = gradesInLedgerOrder[other];
          const otherExam = examsById.get(entry.grade.examId) as AcademicExam;
          return other > index && entry.keepsPlace && entry.grade.status === "درجة" && entry.grade.score !== null &&
            Number(entry.grade.score) >= Number(otherExam.passMark) && examOrderKey(otherExam) < examOrderKey(exam);
        }).at(-1);
        if (lastEarlierPass !== undefined) breakAfterVisit.set(index, lastEarlierPass);
      }
    }
    const deferredBreaks: Array<{ after: number; exam: AcademicExam }> = [];
    let visitIndex = -1;
    function breakBonusStreak(exam: AcademicExam, reason: string) {
      if (options.onBonusTrace) {
        const lost = bonusWaitingExam
          ? `، وانلغت الفرصة اللي كانت تنتظر درجة «${(bonusWaitingExam as AcademicExam).name}»`
          : bonusStreak === 1 && bonusFirstPass
            ? `، وانمسح نجاح «${(bonusFirstPass as { exam: AcademicExam }).exam.name}»`
            : "";
        if (dayKey(exam.date) < BONUS_START_DAY) traceBonus(exam, "before-start", `${reason}، قبل بداية «فرصة المكافأة» (${BONUS_START_DAY})`);
        else traceBonus(exam, "break", `${reason}: العدّ يرجع من الصفر${lost}`);
      }
      const after = breakAfterVisit.get(visitIndex);
      if (after === undefined) resetBonusStreak(exam);
      else deferredBreaks.push({ after, exam });
    }
    const applyDeferredBreaks = (through: number) => {
      const due = deferredBreaks.filter((item) => item.after <= through)
        .sort((a, b) => examOrderKey(a.exam).localeCompare(examOrderKey(b.exam)));
      for (const item of due) {
        deferredBreaks.splice(deferredBreaks.indexOf(item), 1);
        resetBonusStreak(item.exam);
      }
    };

    for (const [index, { grade, ledgerDate }] of gradesInLedgerOrder.entries()) {
      applyDeferredBreaks(index - 1);
      visitIndex = index;
      const eventExam = examsById.get(grade.examId);
      // Retain historical grades above to resolve recorded pledge grants.
      // Their exam effects cannot cross the chapter boundary, even when an
      // old settlement note requests an academic effect.
      if (eventExam && examChapterExclusion(eventExam, student.courseId, activeChapter?.id)) {
        traceNeutral(eventExam, "امتحان من فصل ثاني، ما يدخل بحساب هذا الفصل");
        continue;
      }
      applyCommandsThrough(ledgerDate);
      if (settledGradeIds.has(grade.id)) {
        traceNeutral(eventExam, "نتيجة قبل بداية الرصيد الحالي (شملتها تسوية أو إعادة تعيين)، ما تحسب ولا تقطع");
        continue;
      }
      const exam = examsById.get(grade.examId);
      if (!exam) continue;
      if (grade.academicEffectExcluded) {
        traceNeutral(exam, "النتيجة مستثناة من الحساب، ما تحسب ولا تقطع");
        continue;
      }
      if (grade.status === "مجاز") {
        traceNeutral(exam, "مجاز، ما يحسب ولا يقطع");
        continue;
      }
      if (historicalGradeExclusion(grade, exam, historicalSettlementDate)) {
        traceNeutral(exam, "نتيجة قديمة قبل تسوية تاريخية، ما تحسب ولا تقطع");
        continue;
      }
      if (!isExamAvailableForEntry(exam)) {
        traceNeutral(exam, "الامتحان معطّل أو ما حان وقته، فدرجته ما تنحسب");
        continue;
      }
      if (!isGradeEntered(grade, exam)) {
        traceNeutral(exam, "ما مدخلة درجة لهذا الامتحان");
        continue;
      }
      // Eligibility still belongs to the exam day, including after an exam
      // date correction. The credit boundary above changes ledger ordering,
      // not registration, leave/grace or reactivation eligibility.
      const gradeEventDate = dayKey(
        exam.date || grade.updatedAt || grade.createdAt || "",
      );
      if (examOpenedBeforeReactivation(exam, gradeEventDate)) {
        traceNeutral(exam, `قبل إعادة التفعيل (${reactivationStartDate})، ما يحسب ولا يقطع`);
        continue;
      }
      if (
        manualDismissal &&
        manualDismissalDate &&
        gradeEventDate &&
        gradeEventDate < manualDismissalDate
      ) {
        traceNeutral(exam, `قبل الفصل اليدوي (${manualDismissalDate})، ما يحسب ولا يقطع`);
        continue;
      }
      if (!isExamOnOrAfterStudentRegistration(student, exam)) {
        traceNeutral(exam, "قبل تسجيل الطالب، ما يحسب ولا يقطع");
        continue;
      }
      if (
        normalizedLeaves.some((leave) =>
          studentLeaveAppliesToExam(leave, student.id, exam),
        )
      ) {
        traceNeutral(exam, "ضمن إجازة، ما يحسب ولا يقطع");
        continue;
      }
      if (isExamInStudentGracePeriod(student, exam)) {
        traceNeutral(exam, "ضمن فترة سماح، ما يحسب ولا يقطع");
        continue;
      }
      const gradeHasEffect = gradeHasAcademicEffect(grade, exam);
      if (isProtectedLinkedSourceGrade(grade) && gradeHasEffect) {
        traceNeutral(exam, "نتيجة رجع عليها الطالب بإعادة تفعيل، ما تحسب ولا تقطع");
        continue;
      }
      if (grade.status === "غش") {
        cheatCount += 1;
        if (cheatCount === 1) {
          const deducted = Math.max(0, opportunities);
          if (deducted > 0)
            addAutomaticLog(
              exam,
              grade.id,
              "خصم تلقائي",
              deducted,
              `غش أول في امتحان: ${exam.name} - خصم جميع الفرص`,
            );
          opportunities = 0;
          setDismissal(
            `غش في امتحان: ${exam.name}`,
            80,
            exam,
            grade.id,
          );
        } else {
          setDismissal(
            `غش متكرر في امتحان: ${exam.name}`,
            100,
            exam,
            grade.id,
          );
        }
        continue;
      }

      if (exam.noDiscount) {
        traceNeutral(exam, "امتحان «بدون خصم»، ما يحسب ولا يقطع");
        continue;
      }

      // An old result entered after a real credit spends only the old
      // balance. Do not invent a pre-credit dismissal that existed solely
      // because this previously unknown result moved earlier in the replay.
      // A shadow balance proves that distinction; known zero violations,
      // manual deductions, final/cheating rules and persisted dismissals
      // retain their normal behavior. Nothing is deferred past the credit.
      const ordinaryPenalty = exam.type !== "فاينل" && (grade.status === "غائب" ||
        (grade.status === "درجة" && grade.score !== null && Number(grade.score) <= exam.discountMark));
      let historicalZeroIntroduced = false;
      if (ordinaryPenalty && !dismissed) {
        const enteredTime = Date.parse(grade.createdAt);
        const firstCredit = recordedCredits.find(log =>
          dayKey(log.date) >= dayKey(exam.date) && Date.parse(log.date) <= enteredTime);
        // A result already funded by its own day's credit cannot also defer
        // responsibility to another replenishment on a later day.
        const firstLaterCredit = firstCredit && dayKey(firstCredit.date) > dayKey(exam.date)
          ? firstCredit : undefined;
        if (firstLaterCredit && !beforeLateResults) {
          beforeLateResults = { creditId: firstLaterCredit.id, balance: opportunities };
        }
        if (beforeLateResults) {
          const omittedLateResult = firstLaterCredit?.id === beforeLateResults.creditId;
          const knownEffect = applyOpportunityPenalty(beforeLateResults.balance, examPenaltyValue(exam));
          historicalZeroIntroduced = omittedLateResult || !knownEffect.dismissalTrigger;
          if (!omittedLateResult) beforeLateResults.balance = knownEffect.after;
        }
      }

      if (grade.status === "غائب") {
        if (exam.type === "فاينل") {
          setDismissal(
            `غياب ضمن درجة الفصل في امتحان ${exam.type}: ${exam.name}`,
            75,
            exam,
            grade.id,
          );
        } else {
          const penalty = examPenaltyValue(exam);
          const opportunityEffect = applyOpportunityPenalty(
            opportunities,
            penalty,
          );
          opportunities = opportunityEffect.after;
          applyExamLoss(exam, penalty, opportunityEffect, historicalZeroIntroduced, "غياب");
          if (opportunityEffect.deducted > 0) {
            addAutomaticLog(
              exam,
              grade.id,
              "خصم تلقائي",
              opportunityEffect.deducted,
              `غياب في امتحان ${exam.type}: ${exam.name}`,
            );
          }
          if (opportunityEffect.dismissalTrigger && !historicalZeroIntroduced) {
            setDismissal(
              `مخالفة بعد انتهاء الفرص - غياب في امتحان ${exam.type}: ${exam.name}`,
              60,
              exam,
              grade.id,
            );
          }
        }
        continue;
      }

      if (grade.status === "درجة" && grade.score !== null) {
        const score = Number(grade.score);
        if (exam.type === "فاينل") {
          if (score === 0) {
            setDismissal(
              `درجة صفر في امتحان ${exam.type}: ${exam.name}`,
              76,
              exam,
              grade.id,
            );
          } else if (
            exam.dismissalGrade !== null &&
            score <= exam.dismissalGrade
          ) {
            setDismissal(
              `درجة فصل (${score}): ${exam.name}`,
              75,
              exam,
              grade.id,
            );
          } else if (score >= Number(exam.passMark)) {
            countBonusPass(exam, grade, score);
          } else {
            breakBonusStreak(exam, `راسب بالفاينل (${score}، النجاح ${exam.passMark})`);
          }
          continue;
        }
        if (score >= Number(exam.passMark) && score > exam.discountMark) {
          countBonusPass(exam, grade, score);
        } else if (score > exam.discountMark) {
          // راسب غير مخصوم: no deduction, but the streak starts over.
          breakBonusStreak(exam, `راسب بدون خصم (${score}، النجاح ${exam.passMark})`);
        }
        if (score <= exam.discountMark) {
          const penalty = examPenaltyValue(exam);
          const opportunityEffect = applyOpportunityPenalty(
            opportunities,
            penalty,
          );
          opportunities = opportunityEffect.after;
          applyExamLoss(exam, penalty, opportunityEffect, historicalZeroIntroduced, `درجة ${score} ضمن الخصم (${exam.discountMark} أو أقل)`);
          if (opportunityEffect.deducted > 0) {
            addAutomaticLog(
              exam,
              grade.id,
              "خصم تلقائي",
              opportunityEffect.deducted,
              `درجة ${score} ضمن الخصم في امتحان: ${exam.name}`,
            );
          }
          if (opportunityEffect.dismissalTrigger && !historicalZeroIntroduced) {
            setDismissal(
              `مخالفة بعد انتهاء الفرص - درجة خصم (${score}) في امتحان: ${exam.name}`,
              60,
              exam,
              grade.id,
            );
          }
        }
      }
    }

    applyDeferredBreaks(Infinity);
    applyCommandsThrough("\uffff");

    const opportunityCap = Number(
      activeChapter?.opportunities ?? student.baseOpportunities ?? 0,
    );
    opportunities = Math.max(0, opportunities);
    if (opportunityCap > 0) {
      opportunities = Math.min(opportunities, opportunityCap);
    }

    // A dismissed student carries NO opportunities (المفصول لا يحمل فرصاً).
    // Recalculation must never reactivate them implicitly, and it must never
    // leave them with a positive balance either: the only authorized
    // dismissed→active transition updates Student.status first through
    // an explicit pledge or manual recovery, which grants the chosen balance
    // and writes the reactivation logs the engine replays
    // afterwards. Until that happens the persisted balance stays 0 so no
    // rule, settlement, or manual replay can reproduce the «مفصول عنده فرص»
    // inconsistency. All maintenance, chapter-settlement, grade, and
    // opportunity replays see the stored dismissed status and preserve it
    // here together with the zero balance.
    const canEarnBonus = !dismissed && bonusRecoverable() > 0 && bonusCount < BONUS_LIMIT_PER_CHAPTER;
    const bonusProgress = !canEarnBonus
      ? 0
      : bonusWaitingExam
        ? BONUS_PROGRESS_WAITING
        : bonusStreak === 1
          ? 1
          : 0;
    const bonusWaitingExamName = bonusProgress === BONUS_PROGRESS_WAITING
      ? (bonusWaitingExam as AcademicExam | null)?.name || null
      : null;
    if (options.onBonusTrace) {
      const waiting = bonusWaitingExam as AcademicExam | null;
      const firstPass = bonusFirstPass as { exam: AcademicExam; score: number } | null;
      options.onBonusTrace(Object.freeze({
        studentId: student.id,
        examId: "",
        examName: "",
        examDate: "",
        kind: "summary" as const,
        detail: dismissed
          ? "الطالب مفصول، والمفصول ما ياخذ فرصة مكافأة"
          : !canEarnBonus
            ? bonusFullDetail()
            : waiting
              ? `فرصة مكافأة مستحقة، تنتظر درجة «${waiting.name}»`
              : bonusStreak === 1 && firstPass
                ? `نجاح 1 من ${BONUS_PASSES_REQUIRED} («${firstPass.exam.name}»)؛ إذا نجح بالامتحان الجاي ترجع فرصة`
                : "لا يوجد نجاح محسوب حالياً؛ يحتاج نجاحين متتاليين بعد آخر غياب أو رسوب",
        balance: opportunities,
        cap: bonusCap,
        hold: bonusHold,
        bonusCount,
      }));
    }

    if (student.status === "مفصول" && !dismissed) {
      // The one implicit return: a «فرصة مكافأة» earned before the stored
      // automatic dismissal kept the student above zero, so that dismissal
      // never happens in this replay. Manual dismissals never return here.
      const storedReason = String(student.dismissalReason || "").trim();
      const storedDismissal = state.opportunityLogs
        .filter((log) => log.studentId === student.id && log.action === "فصل تلقائي" &&
          isAutomaticOpportunityLog(log) && (!log.chapterId || log.chapterId === activeChapter?.id) &&
          String(log.reason || "").replace(/^تلقائي:\s*/, "").trim() === storedReason)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)))
        .at(-1);
      const savedByBonus = storedDismissal
        ? bonusSavedAt.has(storedDismissal.examId)
        : storedReason.includes("خصم يدوي") && bonusSavedAt.has("manual-deduction");
      if (savedByBonus && isRuleManagedDismissal(student)) {
        return {
          ...student,
          opportunities,
          status: "نشط" as AcademicStudent["status"],
          dismissalReason: "",
          bonusProgress,
          bonusWaitingExamName,
          bonusAutoReturned: true,
        };
      }
      return {
        ...student,
        opportunities: 0,
        status: "مفصول" as AcademicStudent["status"],
        dismissalReason: student.dismissalReason,
        bonusProgress: 0,
        bonusWaitingExamName: null,
      };
    }

    return {
      ...student,
      opportunities: dismissed ? 0 : opportunities,
      status: (dismissed ? "مفصول" : "نشط") as AcademicStudent["status"],
      dismissalReason,
      bonusProgress,
      bonusWaitingExamName,
    };
  });

  const keptAutomaticLogs = previousAutomaticLogs.filter((log) => {
    if (studentsWithoutActiveChapter.has(log.studentId)) return true;
    if (hasScopedRecalculation && !targetStudentIds?.has(log.studentId))
      return true;
    const activeLinks = activeLinkedSourcesByStudent.get(log.studentId) || [];
    return activeLinks.some((link) =>
      automaticLogMatchesAcademicReactivationLink(log, link, state.grades),
    );
  });

  const keptManualLogs = manualLogs.filter((log) => {
    if (studentsWithoutActiveChapter.has(log.studentId)) return true;
    if (hasScopedRecalculation && !targetStudentIds?.has(log.studentId))
      return true;
    const link =
      parseAcademicReactivationLink(log.reason) ||
      resolvedAcademicLinksByOpportunityLogId.get(log.id) ||
      null;
    if (!link) return log.ledgerVersion === 2 || !isSystemAcademicReactivationLog(log);
    const key = academicReactivationSourceKey(link);
    const activeLinks = activeLinkedSourcesByStudent.get(log.studentId) || [];
    return Boolean(
      key &&
      activeLinks.some(
        (activeLink) => academicReactivationSourceKey(activeLink) === key,
      ),
    );
  });

  return {
    students,
    opportunityLogs: [
      ...automaticLogs,
      ...keptAutomaticLogs,
      ...keptManualLogs,
    ],
  };
}

export function getActiveChapterForStudent(
  student: Pick<AcademicStudent, "courseId">,
  courseChapters: AcademicCourseChapter[],
  chapters: AcademicChapter[],
): AcademicChapter | null {
  const activeLinks = courseChapters.filter(
    (link) => link.courseId === student.courseId && link.active && !link.archived,
  );
  if (activeLinks.length !== 1) return null;
  return (
    chapters.find((chapter) => chapter.id === activeLinks[0].chapterId) || null
  );
}

export type {
  AcademicBonusTraceEvent,
  AcademicBonusTraceKind,
  AcademicChapter,
  AcademicCourseChapter,
  AcademicExam,
  AcademicGrade,
  AcademicOpportunityCommandEffect,
  AcademicOpportunityLog,
  AcademicReactivationLink,
  AcademicRecalculationResult,
  AcademicStateInput,
  AcademicStudent,
  AcademicStudentLeave,
  AcademicStudentNote,
};
