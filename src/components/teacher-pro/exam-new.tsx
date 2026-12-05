"use client";

import React, {
  useEffect,
  useMemo,
  useState,
  useCallback,
  startTransition,
} from "react";
import type { Exam } from "@/lib/teacher-store";
import {
  examApi,
  examCreateContextApi,
  type ExamCreateContextRow,
} from "@/lib/api";
import { emitTeacherProDataChanged } from "@/lib/teacherpro-sync";
import {
  useTeacherProBackgroundSyncDetector,
  useTeacherProSyncKey,
} from "@/hooks/use-teacherpro-sync";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateInput, DateTimeInput } from "@/components/ui/date-input";
import {
  BookOpen,
  CalendarClock,
  ChevronDown,
  ClipboardCheck,
  FilePlus2,
  Plus,
  SlidersHorizontal,
} from "lucide-react";
import { EmptyState, LoadingState } from "./ui-kit";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from "@/lib/user-toast";
import { toLatinDigits, formatAppDate } from "@/lib/format";
import { MAIN_SITE_OPTIONS } from "@/lib/iraq";
import { useActionLock } from "@/hooks/use-action-lock";
import { normalizeExamSiteValue } from "@/lib/exam-utils";
import { baghdadTodayKey } from "@/lib/baghdad-time";
import {
  validateExamForm,
  validateExamGradePolicy,
  type ExamValidationResult,
  type ExamValidationField,
  type ExamValidationFieldErrors,
} from "@/lib/exam-form-validation";

type ExamStatusMode = "نشط" | "تفعيل مجدول" | "معطل";
const EXAM_MAIN_SITE_OPTIONS: string[] = [...MAIN_SITE_OPTIONS];

type ExamFormState = {
  name: string;
  type: "يومي" | "تراكمي" | "فاينل";
  courseIds: string[];
  mainSites: string[];
  date: string;
  fullMark: string;
  passMark: string;
  discountMark: string;
  opportunitiesPenaltyNum: string;
  dismissalGrade: string;
  noDiscount: boolean;
  statusMode: ExamStatusMode;
  scheduledActivateAt: string;
  telegramOpenAt: string;
  telegramCloseAt: string;
};

function todayISO() {
  return baghdadTodayKey();
}

function defaultDateTimeForDate(date: string) {
  return `${date || todayISO()}T08:00`;
}

function formatRangeNumber(value: number) {
  if (!Number.isFinite(value)) return "—";
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/\.?0+$/, "");
}

type JudgmentPreviewItem = {
  title: string;
  description: string;
  tone: "ok" | "warn" | "danger" | "info";
};

function buildJudgmentPreview(state: ExamFormState): JudgmentPreviewItem[] {
  const gradeValidation = validateExamGradePolicy({
    type: state.type,
    noDiscount: state.noDiscount,
    fullMark: state.fullMark,
    passMark: state.passMark,
    discountMark: state.discountMark,
    opportunitiesPenalty: state.opportunitiesPenaltyNum,
    dismissalGrade: state.dismissalGrade,
  });
  const { values } = gradeValidation;
  if (
    !gradeValidation.isValid ||
    values.fullMark === null ||
    values.passMark === null ||
    values.discountMark === null ||
    values.opportunitiesPenalty === null
  ) {
    return [
      {
        title: "أكمل قيم الدرجات",
        description:
          gradeValidation.firstError ||
          "أدخل قيماً صحيحة حتى تظهر معاينة الحكم الأكاديمي.",
        tone: "warn",
      },
    ];
  }

  const fullMark = values.fullMark;
  const passMark = values.passMark;
  const discountMark = values.discountMark;
  const penalty = values.opportunitiesPenalty;
  const dismissalGrade = values.dismissalGrade;
  const isFinalExam = state.type === "فاينل";
  const noDiscount = Boolean(state.noDiscount);
  const items: JudgmentPreviewItem[] = [];

  if (noDiscount) {
    items.push({
      title: `الدرجات من 0 إلى ${formatRangeNumber(fullMark)}`,
      description: `لا تخصم فرص. من ${formatRangeNumber(passMark)} فما فوق تظهر ناجح، وأقل من ذلك تظهر بدون خصم.`,
      tone: "info",
    });
    items.push({
      title: "الغياب",
      description: "لا يخصم فرص لأن الامتحان بدون خصم.",
      tone: "info",
    });
    items.push({
      title: "الغش",
      description:
        "يبقى إجراءً خطيراً: الغش يفصل الطالب وتروح كل فرصه.",
      tone: "danger",
    });
    return items;
  }

  if (isFinalExam) {
    if (dismissalGrade !== null) {
      items.push({
        title: `من 0 إلى ${formatRangeNumber(dismissalGrade)}`,
        description: "فصل الطالب حسب درجة الفصل في الفاينل.",
        tone: "danger",
      });
      if (dismissalGrade >= passMark) {
        items.push({
          title: "تنبيه تداخل",
          description:
            "درجة الفصل تساوي أو تتجاوز درجة النجاح، وهذا يجعل حكم الفصل يتداخل مع النجاح. راجع القيم قبل الحفظ.",
          tone: "danger",
        });
      }
      items.push({
        title: `أكبر من ${formatRangeNumber(dismissalGrade)} وأقل من ${formatRangeNumber(passMark)}`,
        description: "راسب في الفاينل بدون خصم فرص مباشر.",
        tone: "warn",
      });
    } else {
      items.push({
        title: "درجة 0",
        description: "فصل الطالب في الفاينل.",
        tone: "danger",
      });
      items.push({
        title: `أكبر من 0 وأقل من ${formatRangeNumber(passMark)}`,
        description: "راسب.",
        tone: "warn",
      });
    }
    items.push({
      title: `من ${formatRangeNumber(passMark)} فما فوق`,
      description: "ناجح.",
      tone: "ok",
    });
    items.push({
      title: "الغياب",
      description: "فصل الطالب لأنه غياب ضمن فاينل.",
      tone: "danger",
    });
    items.push({
      title: "الغش",
      description: "الغش يفصل الطالب وتروح كل فرصه.",
      tone: "danger",
    });
    return items;
  }

  items.push({
    title: `من 0 إلى ${formatRangeNumber(discountMark)}`,
    description: `مخصوم: يخصم ${formatRangeNumber(penalty)} فرصة من الطالب.`,
    tone: "danger",
  });
  items.push({
    title: `أكبر من ${formatRangeNumber(discountMark)} وأقل من ${formatRangeNumber(passMark)}`,
    description: "راسب بدون خصم فرص مباشر.",
    tone: "warn",
  });
  items.push({
    title: `من ${formatRangeNumber(passMark)} فما فوق`,
    description: "ناجح.",
    tone: "ok",
  });
  items.push({
    title: "الغياب",
    description: `مخصوم: يخصم ${formatRangeNumber(penalty)} فرصة.`,
    tone: "danger",
  });
  items.push({
    title: "الغش",
    description: "الغش يفصل الطالب وتروح كل فرصه.",
    tone: "danger",
  });
  return items;
}

function judgmentToneClass(tone: JudgmentPreviewItem["tone"]) {
  if (tone === "ok")
    return "border-success-line bg-success-soft text-success";
  if (tone === "danger")
    return "border-danger-line bg-danger-soft text-danger";
  if (tone === "warn")
    return "border-warning-line bg-warning-soft text-warning";
  return "border-info-line bg-info-soft text-info";
}

function ExamFieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p
      id={id}
      role="alert"
      className="tp-field-feedback text-xs font-medium text-danger"
    >
      {message}
    </p>
  );
}

function emptyForm(): ExamFormState {
  return {
    name: "",
    type: "يومي",
    courseIds: [],
    mainSites: [],
    date: todayISO(),
    fullMark: "100",
    passMark: "60",
    discountMark: "45",
    opportunitiesPenaltyNum: "1",
    dismissalGrade: "",
    noDiscount: false,
    statusMode: "نشط",
    scheduledActivateAt: "",
    telegramOpenAt: "",
    telegramCloseAt: "",
  };
}

function toggleSelection(values: string[], value: string): string[] {
  return values.includes(value)
    ? values.filter((item) => item !== value)
    : [...values, value];
}

function applyStatus(form: ExamFormState) {
  if (form.statusMode === "نشط") {
    return { active: true, scheduledActivateAt: "" };
  }
  if (form.statusMode === "معطل") {
    return { active: false, scheduledActivateAt: "" };
  }
  return { active: false, scheduledActivateAt: form.scheduledActivateAt };
}

function buildExamPayload(form: ExamFormState): Omit<Exam, "id"> {
  const isFinalExam = form.type === "فاينل";
  const noDiscount = Boolean(form.noDiscount);
  return {
    name: form.name.trim(),
    type: form.type,
    courseIds: form.courseIds,
    mainSite: form.mainSites.join(","),
    date: form.date,
    fullMark: Number(toLatinDigits(form.fullMark)),
    passMark: Number(toLatinDigits(form.passMark)),
    discountMark:
      isFinalExam || noDiscount ? 0 : Number(toLatinDigits(form.discountMark)),
    opportunitiesPenalty: noDiscount
      ? 0
      : isFinalExam
        ? 0
        : Number(toLatinDigits(form.opportunitiesPenaltyNum)),
    dismissalGrade:
      !noDiscount && isFinalExam && form.dismissalGrade.trim()
        ? Number(toLatinDigits(form.dismissalGrade))
        : null,
    noDiscount,
    telegramOpenAt: form.telegramOpenAt,
    telegramCloseAt: form.telegramCloseAt,
    ...applyStatus(form),
  };
}

function selectedCourseBlockers(
  rows: ExamCreateContextRow[],
  selectedIds: string[],
): string[] {
  return selectedIds.flatMap((id) => {
    const row = rows.find((item) => item.id === id);
    if (!row) return [`الدورة ${id} غير موجودة`];
    return row.canSelectForExam
      ? []
      : row.blockers.map(
          (blocker) => `${String(row.course?.name || row.id)}: ${blocker}`,
        );
  });
}

/** Short, calm wording for the server's course blockers (full text stays in validation). */
function shortCourseBlocker(blocker: string): string {
  if (blocker.includes("موقوفة")) return "موقوفة";
  if (blocker.includes("لا يوجد فصل نشط")) return "بلا فصل نشط";
  if (blocker.includes("فصول نشطة")) return "أكثر من فصل نشط";
  return blocker;
}

function courseUnavailableReasons(row: ExamCreateContextRow): string[] {
  const reasons = Array.from(new Set(row.blockers.map(shortCourseBlocker)));
  return reasons.length > 0 ? reasons : ["غير متاحة للامتحان"];
}

function unavailableCoursesCountLabel(count: number): string {
  if (count === 1) return "دورة واحدة غير متاحة";
  if (count === 2) return "دورتان غير متاحتين";
  if (count <= 10) return `${count} دورات غير متاحة`;
  return `${count} دورة غير متاحة`;
}

function summarizeUnavailableCourses(rows: ExamCreateContextRow[]) {
  const rowReasons = rows.map((row) =>
    courseUnavailableReasons(row).join("، "),
  );
  const sharedReason =
    rowReasons.length > 0 && rowReasons.every((r) => r === rowReasons[0])
      ? rowReasons[0]
      : null;
  const allReasons = Array.from(
    new Set(rows.flatMap((row) => courseUnavailableReasons(row))),
  );
  const countLabel = unavailableCoursesCountLabel(rows.length);
  return {
    title: sharedReason ? `${countLabel}: ${sharedReason}` : countLabel,
    noneAvailable: `لا توجد دورة متاحة للامتحان حالياً؛ ${
      allReasons.length === 1 ? "السبب" : "الأسباب"
    }: ${allReasons.join("، ")}.`,
  };
}

function selectedSiteActiveStudentCount(
  rows: ExamCreateContextRow[],
  selectedCourseIds: string[],
  selectedSites: string[],
): number | null {
  if (selectedCourseIds.length === 0 || selectedSites.length === 0) return null;
  const selectedRows = rows.filter((row) => selectedCourseIds.includes(row.id));
  const normalizedSites = selectedSites
    .map(normalizeExamSiteValue)
    .filter(Boolean);
  const allSelected = EXAM_MAIN_SITE_OPTIONS.every((site) =>
    normalizedSites.includes(normalizeExamSiteValue(site)),
  );
  if (allSelected) {
    return selectedRows.reduce(
      (sum, row) => sum + Number(row.activeStudents || 0),
      0,
    );
  }
  return selectedRows.reduce((sum, row) => {
    return (
      sum +
      normalizedSites.reduce(
        (siteSum, site) => siteSum + Number(row.siteCounts?.[site] || 0),
        0,
      )
    );
  }, 0);
}

export function ExamNewView() {
  const syncKey = useTeacherProSyncKey([
    "courses",
    "chapters",
    "students",
    "exams",
  ]);
  const isBackgroundSync = useTeacherProBackgroundSyncDetector(syncKey);
  const [form, setForm] = useState<ExamFormState>(() => emptyForm());
  const [touchedFields, setTouchedFields] = useState<
    Partial<Record<ExamValidationField, true>>
  >({});
  const [contextRows, setContextRows] = useState<ExamCreateContextRow[]>([]);
  const [contextLoading, setContextLoading] = useState(true);
  const [contextError, setContextError] = useState("");
  const { locked: isAddingExam, runLocked: runAddExamLocked } = useActionLock();

  useEffect(() => {
    const controller = new AbortController();
    const silent = isBackgroundSync();
    if (!silent) setContextLoading(true);
    if (!silent) setContextError("");
    examCreateContextApi
      .get({ signal: controller.signal, quietAbort: true })
      .then((payload) => {
        if (controller.signal.aborted) return;
        if (!payload?.rows) {
          if (!silent) {
            setContextRows([]);
            setContextError("تعذر تحميل إعدادات إضافة الامتحان.");
          }
          return;
        }
        // استخدام startTransition لتحديث البيانات بدون حظر الواجهة
        startTransition(() => {
          setContextRows(payload.rows);
        });
      })
      .catch(() => {
        if (!controller.signal.aborted && !silent) {
          setContextRows([]);
          setContextError("تعذر تحميل إعدادات إضافة الامتحان.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setContextLoading(false);
      });
    return () => controller.abort();
  }, [syncKey, isBackgroundSync]);

  const selectableCourses = useMemo(
    () => contextRows.filter((row) => row.canSelectForExam),
    [contextRows],
  );
  const unavailableCourses = useMemo(
    () => contextRows.filter((row) => !row.canSelectForExam),
    [contextRows],
  );
  const unavailableSummary = useMemo(
    () => summarizeUnavailableCourses(unavailableCourses),
    [unavailableCourses],
  );

  const availableMainSitesFor = (_state: ExamFormState): string[] =>
    EXAM_MAIN_SITE_OPTIONS;

  const validateForm = useCallback(
    (state: ExamFormState): ExamValidationResult => {
      const blockers = selectedCourseBlockers(contextRows, state.courseIds);
      return validateExamForm({
        name: state.name,
        type: state.type,
        courseIds: state.courseIds,
        mainSites: state.mainSites,
        date: state.date,
        fullMark: state.fullMark,
        passMark: state.passMark,
        discountMark: state.discountMark,
        opportunitiesPenalty: state.opportunitiesPenaltyNum,
        dismissalGrade: state.dismissalGrade,
        noDiscount: state.noDiscount,
        statusMode: state.statusMode,
        scheduledActivateAt: state.scheduledActivateAt,
        telegramOpenAt: state.telegramOpenAt,
        telegramCloseAt: state.telegramCloseAt,
        requireTelegramWindow: true,
        preflightError: contextLoading
          ? "انتظر تحميل إعدادات إضافة الامتحان"
          : contextError || null,
        courseSelectionError:
          blockers.length > 0
            ? `لا يمكن حفظ الامتحان بسبب مشاكل الدورات: ${blockers.join("، ")}`
            : null,
      });
    },
    [contextError, contextLoading, contextRows],
  );

  const formValidation = useMemo(
    () => validateForm(form),
    [form, validateForm],
  );
  const isFormValid = formValidation.isValid;
  const visibleFieldErrors = Object.fromEntries(
    Object.entries(formValidation.fieldErrors).filter(
      ([field]) =>
        field === "form" || touchedFields[field as ExamValidationField],
    ),
  ) as ExamValidationFieldErrors;
  const showValidationSummary =
    !isFormValid &&
    Boolean(formValidation.firstError) &&
    (Object.keys(touchedFields).length > 0 || Boolean(contextError));

  const handleSubmit = runAddExamLocked(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const validation = validateForm(form);
      if (!validation.isValid) {
        toast.error(validation.firstError || "راجع بيانات الامتحان قبل الحفظ");
        return;
      }
      const result = await examApi.add(buildExamPayload(form));
      if (!result.ok || result.queued) {
        toast.error(result.error || "تعذر إضافة الامتحان.");
        return;
      }
      setForm(emptyForm());
      setTouchedFields({});
      // إصلاح: استخدام dispatchLocal لضمان تحديث الواجهة فوراً بعد الإضافة
      emitTeacherProDataChanged({
        source: "local-mutation",
        reason: "exam-created",
        scopes: ["exams", "grades", "opportunities", "follow-up", "dashboard"],
        dispatchLocal: true, // ← إضافة هذا السطر لإصلاح المشكلة
      });
      toast.success("تمت إضافة الامتحان");
    },
  );

  const toggleCourseSelection = (
    state: ExamFormState,
    courseId: string,
  ): ExamFormState => ({
    ...state,
    courseIds: toggleSelection(state.courseIds, courseId),
  });

  const renderCourseSelectAll = (
    state: ExamFormState,
    setState: (updater: (prev: ExamFormState) => ExamFormState) => void,
    allId: string,
  ) => {
    if (contextLoading || contextError || selectableCourses.length === 0)
      return null;
    const allSelected = selectableCourses.every((row) =>
      state.courseIds.includes(row.id),
    );
    return (
      <Label htmlFor={allId} className="tp-exam-new__select-all">
        <Checkbox
          id={allId}
          checked={allSelected}
          onCheckedChange={() =>
            setState((prev) => ({
              ...prev,
              courseIds: allSelected
                ? []
                : selectableCourses.map((row) => row.id),
            }))
          }
        />
        تحديد الكل
      </Label>
    );
  };

  const renderCourseSelector = (
    state: ExamFormState,
    setState: (updater: (prev: ExamFormState) => ExamFormState) => void,
    allId: string,
  ) => {
    // A selected course that became unavailable (e.g. after a sync) must stay visible.
    const hasSelectedUnavailable = unavailableCourses.some((row) =>
      state.courseIds.includes(row.id),
    );
    return (
      <div className="tp-exam-new__course-picker">
        {contextLoading ? (
          <LoadingState title="جاري تحميل الدورات…" />
        ) : contextError ? (
          <div role="alert" className="tp-exam-new__validation">
            {contextError}
          </div>
        ) : contextRows.length === 0 ? (
          <EmptyState compact icon={BookOpen} title="لا توجد دورات متاحة." />
        ) : (
          <>
            {selectableCourses.length > 0 ? (
              <div className="tp-exam-new__courses">
                {selectableCourses.map((row) => (
                  <Label
                    key={row.id}
                    htmlFor={`${allId}-${row.id}`}
                    className="tp-exam-new__course"
                    data-selected={state.courseIds.includes(row.id)}
                  >
                    <Checkbox
                      id={`${allId}-${row.id}`}
                      checked={state.courseIds.includes(row.id)}
                      onCheckedChange={() =>
                        setState((prev) => toggleCourseSelection(prev, row.id))
                      }
                    />
                    <span className="tp-exam-new__course-copy">
                      <strong>{String(row.course?.name || row.id)}</strong>
                      <span className="tp-exam-new__course-meta">
                        {row.activeChapter?.name || "بلا فصل نشط"} ·{" "}
                        {row.activeStudents} طالب نشط
                      </span>
                    </span>
                  </Label>
                ))}
              </div>
            ) : (
              <p className="tp-exam-new__course-note">
                {unavailableSummary.noneAvailable}
              </p>
            )}
            {unavailableCourses.length > 0 && (
              <details
                className="tp-exam-new__unavailable"
                open={hasSelectedUnavailable || undefined}
              >
                <summary>
                  <span>{unavailableSummary.title}</span>
                  <ChevronDown aria-hidden="true" />
                </summary>
                <ul className="tp-exam-new__unavailable-list">
                  {unavailableCourses.map((row) => (
                    <li key={row.id}>
                      <Label
                        htmlFor={`${allId}-${row.id}`}
                        className="tp-exam-new__unavailable-course"
                      >
                        <Checkbox
                          id={`${allId}-${row.id}`}
                          checked={state.courseIds.includes(row.id)}
                          disabled
                        />
                        <span className="tp-exam-new__unavailable-copy">
                          <strong>{String(row.course?.name || row.id)}</strong>
                          <span>
                            {courseUnavailableReasons(row).join("، ")}
                          </span>
                        </span>
                      </Label>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    );
  };

  const renderStatusControls = (
    state: ExamFormState,
    setState: (updater: (prev: ExamFormState) => ExamFormState) => void,
    prefix: string,
  ) => (
    <>
      <div className="tp-exam-new__field">
        <Label htmlFor={`${prefix}-status`}>حالة الامتحان</Label>
        <Select
          value={state.statusMode}
          onValueChange={(value) =>
            setState((p) => ({
              ...p,
              statusMode: value as ExamStatusMode,
              scheduledActivateAt:
                value === "تفعيل مجدول" && !p.scheduledActivateAt
                  ? defaultDateTimeForDate(p.date)
                  : p.scheduledActivateAt,
            }))
          }
        >
          <SelectTrigger id={`${prefix}-status`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="نشط">نشط</SelectItem>
            <SelectItem value="تفعيل مجدول">تفعيل مجدول</SelectItem>
            <SelectItem value="معطل">معطل</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {state.statusMode === "تفعيل مجدول" && (
        <div
          data-exam-field="scheduledActivateAt"
          className="tp-exam-new__field"
        >
          <Label htmlFor={`${prefix}-activate`}>تاريخ ووقت التفعيل</Label>
          <DateTimeInput
            id={`${prefix}-activate`}
            value={state.scheduledActivateAt}
            aria-invalid={Boolean(visibleFieldErrors.scheduledActivateAt)}
            aria-describedby={
              visibleFieldErrors.scheduledActivateAt
                ? `${prefix}-activate-error`
                : undefined
            }
            onChange={(value) =>
              setState((p) => ({ ...p, scheduledActivateAt: value }))
            }
          />
          <ExamFieldError
            id={`${prefix}-activate-error`}
            message={visibleFieldErrors.scheduledActivateAt}
          />
        </div>
      )}
    </>
  );

  const renderFormFields = (
    state: ExamFormState,
    setState: (updater: (prev: ExamFormState) => ExamFormState) => void,
    prefix: string,
  ) => {
    const isFinalExam = state.type === "فاينل";
    const noDiscount = Boolean(state.noDiscount);
    const mainSitesForState = availableMainSitesFor(state);
    const allMainSitesSelected =
      mainSitesForState.length > 0 &&
      state.mainSites.length === mainSitesForState.length;
    const matchedStudentsCount = selectedSiteActiveStudentCount(
      contextRows,
      state.courseIds,
      state.mainSites,
    );
    const judgmentPreview = buildJudgmentPreview(state);
    const numericFullMark = Number(toLatinDigits(state.fullMark));
    const fullMarkMax =
      Number.isInteger(numericFullMark) && numericFullMark > 0
        ? numericFullMark
        : undefined;
    const fieldErrors = visibleFieldErrors;

    return (
      <div className="tp-exam-new__layout">
        <div className="tp-exam-new__main">
          <Card className="tp-exam-new__section">
            <CardHeader className="tp-exam-new__section-heading">
              <span className="tp-exam-new__section-icon">
                <FilePlus2 aria-hidden="true" />
              </span>
              <CardTitle>بيانات الامتحان</CardTitle>
            </CardHeader>
            <CardContent className="tp-exam-new__section-body">
              <div className="tp-exam-new__fields">
                <div
                  data-exam-field="name"
                  className="tp-exam-new__field tp-exam-new__field--wide"
                >
                  <Label htmlFor={`${prefix}-name`}>اسم الامتحان</Label>
                  <Input
                    id={`${prefix}-name`}
                    value={state.name}
                    aria-invalid={Boolean(fieldErrors.name)}
                    aria-describedby={
                      fieldErrors.name ? `${prefix}-name-error` : undefined
                    }
                    onChange={(e) =>
                      setState((p) => ({ ...p, name: e.target.value }))
                    }
                    required
                    placeholder="مثال: الامتحان الأول - الفصل الأول"
                  />
                  <ExamFieldError
                    id={`${prefix}-name-error`}
                    message={fieldErrors.name}
                  />
                </div>
                <div data-exam-field="type" className="tp-exam-new__field">
                  <Label htmlFor={`${prefix}-type`}>نوع الامتحان</Label>
                  <Select
                    value={state.type}
                    onValueChange={(v) =>
                      setState((p) => {
                        const nextType = v as ExamFormState["type"];
                        const nextIsFinalExam = nextType === "فاينل";
                        return {
                          ...p,
                          type: nextType,
                          discountMark:
                            nextIsFinalExam || p.noDiscount
                              ? "0"
                              : p.discountMark && p.discountMark !== "0"
                                ? p.discountMark
                                : "45",
                          opportunitiesPenaltyNum:
                            nextIsFinalExam || p.noDiscount
                              ? "0"
                              : p.opportunitiesPenaltyNum &&
                                  p.opportunitiesPenaltyNum !== "0"
                                ? p.opportunitiesPenaltyNum
                                : "1",
                          dismissalGrade:
                            nextIsFinalExam && !p.noDiscount
                              ? p.dismissalGrade
                              : "",
                        };
                      })
                    }
                  >
                    <SelectTrigger id={`${prefix}-type`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="يومي">يومي</SelectItem>
                      <SelectItem value="تراكمي">تراكمي</SelectItem>
                      <SelectItem value="فاينل">فاينل</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div data-exam-field="date" className="tp-exam-new__field">
                  <Label htmlFor={`${prefix}-date`}>تاريخ الامتحان</Label>
                  <DateInput
                    id={`${prefix}-date`}
                    aria-label="تاريخ الامتحان"
                    value={state.date}
                    aria-invalid={Boolean(fieldErrors.date)}
                    aria-describedby={
                      fieldErrors.date ? `${prefix}-date-error` : undefined
                    }
                    onChange={(value) =>
                      setState((p) => ({
                        ...p,
                        date: value,
                        scheduledActivateAt:
                          p.statusMode === "تفعيل مجدول" &&
                          (!p.scheduledActivateAt ||
                            p.scheduledActivateAt.startsWith(p.date))
                            ? defaultDateTimeForDate(value)
                            : p.scheduledActivateAt,
                      }))
                    }
                  />
                  <ExamFieldError
                    id={`${prefix}-date-error`}
                    message={fieldErrors.date}
                  />
                </div>
              </div>
            </CardContent>
          </Card>
          <Card className="tp-exam-new__section">
            <CardHeader className="tp-exam-new__section-heading">
              <span className="tp-exam-new__section-icon">
                <BookOpen aria-hidden="true" />
              </span>
              <CardTitle>الدورات والمواقع</CardTitle>
            </CardHeader>
            <CardContent className="tp-exam-new__section-body">
              <div className="tp-exam-new__scope">
                <div
                  data-exam-field="courseIds"
                  className="tp-exam-new__field"
                  role="group"
                  aria-labelledby={`${prefix}-courses-label`}
                  aria-describedby={
                    fieldErrors.courseIds
                      ? `${prefix}-courses-error`
                      : undefined
                  }
                >
                  <div className="tp-exam-new__group-title">
                    <h3 id={`${prefix}-courses-label`}>الدورات</h3>
                    {renderCourseSelectAll(
                      state,
                      setState,
                      `${prefix}-all-courses`,
                    )}
                  </div>
                  {renderCourseSelector(
                    state,
                    setState,
                    `${prefix}-all-courses`,
                  )}
                  <ExamFieldError
                    id={`${prefix}-courses-error`}
                    message={fieldErrors.courseIds}
                  />
                </div>
                <div
                  data-exam-field="mainSites"
                  className="tp-exam-new__field"
                  role="group"
                  aria-labelledby={`${prefix}-sites-label`}
                  aria-describedby={
                    fieldErrors.mainSites ? `${prefix}-sites-error` : undefined
                  }
                >
                  <div className="tp-exam-new__group-title">
                    <h3 id={`${prefix}-sites-label`}>المواقع</h3>
                    <Label
                      htmlFor={`${prefix}-all-sites`}
                      className="tp-exam-new__select-all"
                    >
                      <Checkbox
                        id={`${prefix}-all-sites`}
                        checked={allMainSitesSelected}
                        onCheckedChange={() =>
                          setState((p) => ({
                            ...p,
                            mainSites: allMainSitesSelected
                              ? []
                              : [...mainSitesForState],
                          }))
                        }
                      />
                      تحديد الكل
                    </Label>
                  </div>
                  <div className="tp-exam-new__sites">
                    {mainSitesForState.map((site, index) => (
                      <Label
                        key={site}
                        htmlFor={`${prefix}-site-${index}`}
                        className="tp-exam-new__site"
                        data-selected={state.mainSites.includes(site)}
                      >
                        <Checkbox
                          id={`${prefix}-site-${index}`}
                          checked={state.mainSites.includes(site)}
                          onCheckedChange={() =>
                            setState((p) => ({
                              ...p,
                              mainSites: toggleSelection(p.mainSites, site),
                            }))
                          }
                        />
                        <span>{site}</span>
                      </Label>
                    ))}
                  </div>
                  {matchedStudentsCount === 0 && (
                    <p role="status" className="tp-exam-new__validation">
                      لا يوجد طلاب نشطون في الدورات والمواقع المختارة؛ سيُنشأ
                      الامتحان دون طلاب مطابقين.
                    </p>
                  )}
                  <ExamFieldError
                    id={`${prefix}-sites-error`}
                    message={fieldErrors.mainSites}
                  />
                </div>
              </div>
            </CardContent>
          </Card>
          <Card className="tp-exam-new__section">
            <CardHeader className="tp-exam-new__section-heading">
              <span className="tp-exam-new__section-icon">
                <SlidersHorizontal aria-hidden="true" />
              </span>
              <CardTitle>الدرجات والفرص</CardTitle>
            </CardHeader>
            <CardContent className="tp-exam-new__section-body">
              <Label
                htmlFor={`${prefix}-no-discount`}
                className="tp-exam-new__policy"
              >
                <Checkbox
                  id={`${prefix}-no-discount`}
                  checked={state.noDiscount}
                  onCheckedChange={(checked) =>
                    setState((p) => {
                      const enabled = Boolean(checked);
                      return {
                        ...p,
                        noDiscount: enabled,
                        discountMark:
                          enabled || p.type === "فاينل"
                            ? "0"
                            : p.discountMark && p.discountMark !== "0"
                              ? p.discountMark
                              : "45",
                        opportunitiesPenaltyNum:
                          enabled || p.type === "فاينل"
                            ? "0"
                            : p.opportunitiesPenaltyNum &&
                                p.opportunitiesPenaltyNum !== "0"
                              ? p.opportunitiesPenaltyNum
                              : "1",
                        dismissalGrade: enabled ? "" : p.dismissalGrade,
                      };
                    })
                  }
                />
                <span>امتحان بدون خصم</span>
              </Label>
              <div className="tp-exam-new__fields">
                <div data-exam-field="fullMark" className="tp-exam-new__field">
                  <Label htmlFor={`${prefix}-full-mark`}>الدرجة الكاملة</Label>
                  <Input
                    id={`${prefix}-full-mark`}
                    type="number"
                    min={1}
                    step={1}
                    value={state.fullMark}
                    aria-invalid={Boolean(fieldErrors.fullMark)}
                    aria-describedby={
                      fieldErrors.fullMark
                        ? `${prefix}-full-mark-error`
                        : undefined
                    }
                    onChange={(e) =>
                      setState((p) => ({
                        ...p,
                        fullMark: toLatinDigits(e.target.value),
                      }))
                    }
                  />
                  <ExamFieldError
                    id={`${prefix}-full-mark-error`}
                    message={fieldErrors.fullMark}
                  />
                </div>
                <div data-exam-field="passMark" className="tp-exam-new__field">
                  <Label htmlFor={`${prefix}-pass-mark`}>درجة النجاح</Label>
                  <Input
                    id={`${prefix}-pass-mark`}
                    type="number"
                    min={0}
                    max={fullMarkMax}
                    step={1}
                    value={state.passMark}
                    aria-invalid={Boolean(fieldErrors.passMark)}
                    aria-describedby={
                      fieldErrors.passMark
                        ? `${prefix}-pass-mark-error`
                        : undefined
                    }
                    onChange={(e) =>
                      setState((p) => ({
                        ...p,
                        passMark: toLatinDigits(e.target.value),
                      }))
                    }
                  />
                  <ExamFieldError
                    id={`${prefix}-pass-mark-error`}
                    message={fieldErrors.passMark}
                  />
                </div>
                <div
                  data-exam-field="discountMark"
                  className="tp-exam-new__field"
                >
                  <Label htmlFor={`${prefix}-discount-mark`}>درجة الخصم</Label>
                  <Input
                    id={`${prefix}-discount-mark`}
                    type="number"
                    min={0}
                    max={fullMarkMax}
                    step={1}
                    value={isFinalExam || noDiscount ? "0" : state.discountMark}
                    disabled={isFinalExam || noDiscount}
                    aria-invalid={Boolean(fieldErrors.discountMark)}
                    aria-describedby={
                      fieldErrors.discountMark
                        ? `${prefix}-discount-mark-error`
                        : undefined
                    }
                    onChange={(e) =>
                      setState((p) => ({
                        ...p,
                        discountMark: toLatinDigits(e.target.value),
                      }))
                    }
                  />

                  <ExamFieldError
                    id={`${prefix}-discount-mark-error`}
                    message={fieldErrors.discountMark}
                  />
                </div>
                <div
                  data-exam-field="opportunitiesPenalty"
                  className="tp-exam-new__field"
                >
                  <Label htmlFor={`${prefix}-opportunities-penalty`}>
                    خصم الفرص
                  </Label>
                  <Input
                    id={`${prefix}-opportunities-penalty`}
                    type="number"
                    min={1}
                    step={1}
                    value={
                      isFinalExam || noDiscount
                        ? "0"
                        : state.opportunitiesPenaltyNum
                    }
                    disabled={isFinalExam || noDiscount}
                    aria-invalid={Boolean(fieldErrors.opportunitiesPenalty)}
                    aria-describedby={
                      fieldErrors.opportunitiesPenalty
                        ? `${prefix}-opportunities-penalty-error`
                        : undefined
                    }
                    onChange={(e) =>
                      setState((p) => ({
                        ...p,
                        opportunitiesPenaltyNum: toLatinDigits(e.target.value),
                      }))
                    }
                  />

                  <ExamFieldError
                    id={`${prefix}-opportunities-penalty-error`}
                    message={fieldErrors.opportunitiesPenalty}
                  />
                </div>
                {isFinalExam && (
                  <div
                    data-exam-field="dismissalGrade"
                    className="tp-exam-new__field"
                  >
                    <Label htmlFor={`${prefix}-dismissal-grade`}>
                      درجة الفصل
                    </Label>
                    <Input
                      id={`${prefix}-dismissal-grade`}
                      type="number"
                      min={0}
                      max={fullMarkMax}
                      step={1}
                      disabled={noDiscount}
                      value={noDiscount ? "" : state.dismissalGrade}
                      aria-invalid={Boolean(fieldErrors.dismissalGrade)}
                      aria-describedby={
                        fieldErrors.dismissalGrade
                          ? `${prefix}-dismissal-grade-error`
                          : undefined
                      }
                      onChange={(e) =>
                        setState((p) => ({
                          ...p,
                          dismissalGrade: toLatinDigits(e.target.value),
                        }))
                      }
                    />

                    <ExamFieldError
                      id={`${prefix}-dismissal-grade-error`}
                      message={fieldErrors.dismissalGrade}
                    />
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
          <Card className="tp-exam-new__section">
            <CardHeader className="tp-exam-new__section-heading">
              <span className="tp-exam-new__section-icon">
                <CalendarClock aria-hidden="true" />
              </span>
              <CardTitle>التفعيل والتسليم</CardTitle>
            </CardHeader>
            <CardContent className="tp-exam-new__section-body">
              <div className="tp-exam-new__fields">
                {renderStatusControls(state, setState, prefix)}
              </div>
              <div className="tp-exam-new__telegram">
                <h3 className="tp-exam-new__group-title">
                  نافذة تسليم الإجابات عبر تليگرام
                </h3>
                <div className="tp-exam-new__fields">
                  <div
                    data-exam-field="telegramOpenAt"
                    className="tp-exam-new__field"
                  >
                    <Label htmlFor={`${prefix}-telegram-open-at`}>
                      فتح التسليم عبر تليگرام
                    </Label>
                    <DateTimeInput
                      id={`${prefix}-telegram-open-at`}
                      value={state.telegramOpenAt}
                      required
                      aria-invalid={Boolean(fieldErrors.telegramOpenAt)}
                      aria-describedby={
                        fieldErrors.telegramOpenAt
                          ? `${prefix}-telegram-open-at-error`
                          : undefined
                      }
                      onChange={(value) =>
                        setState((prev) => ({
                          ...prev,
                          telegramOpenAt: value,
                        }))
                      }
                    />
                    <ExamFieldError
                      id={`${prefix}-telegram-open-at-error`}
                      message={fieldErrors.telegramOpenAt}
                    />
                  </div>
                  <div
                    data-exam-field="telegramCloseAt"
                    className="tp-exam-new__field"
                  >
                    <Label htmlFor={`${prefix}-telegram-close-at`}>
                      إغلاق التسليم عبر تليگرام
                    </Label>
                    <DateTimeInput
                      id={`${prefix}-telegram-close-at`}
                      min={state.telegramOpenAt || undefined}
                      value={state.telegramCloseAt}
                      required
                      aria-invalid={Boolean(fieldErrors.telegramCloseAt)}
                      aria-describedby={
                        fieldErrors.telegramCloseAt
                          ? `${prefix}-telegram-close-at-error`
                          : undefined
                      }
                      onChange={(value) =>
                        setState((prev) => ({
                          ...prev,
                          telegramCloseAt: value,
                        }))
                      }
                    />
                    <ExamFieldError
                      id={`${prefix}-telegram-close-at-error`}
                      message={fieldErrors.telegramCloseAt}
                    />
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>

        <aside aria-label="مراجعة الامتحان" className="tp-exam-new__aside">
          <Card className="tp-exam-new__review">
            <CardHeader className="tp-exam-new__review-heading">
              <ClipboardCheck aria-hidden="true" />
              <CardTitle>مراجعة الامتحان</CardTitle>
            </CardHeader>
            <CardContent className="tp-exam-new__review-body">
              <p className="tp-exam-new__review-name">
                {state.name.trim() || "امتحان جديد"}
              </p>
              <dl className="tp-exam-new__summary">
                <div>
                  <dt>النوع</dt>
                  <dd>{state.type}</dd>
                </div>
                <div>
                  <dt>التاريخ</dt>
                  <dd>{state.date ? formatAppDate(state.date) : "—"}</dd>
                </div>
                <div>
                  <dt>حالة الامتحان</dt>
                  <dd>{state.statusMode}</dd>
                </div>
                <div>
                  <dt>الدورات المحددة</dt>
                  <dd>{state.courseIds.length}</dd>
                </div>
                <div>
                  <dt>المواقع المحددة</dt>
                  <dd>{state.mainSites.length}</dd>
                </div>
                <div>
                  <dt>الطلاب المشمولون</dt>
                  <dd>
                    {contextLoading || contextError
                      ? "—"
                      : (matchedStudentsCount ?? "—")}
                  </dd>
                </div>
                <div>
                  <dt>الدرجة الكاملة</dt>
                  <dd>{state.fullMark || "—"}</dd>
                </div>
                <div>
                  <dt>الخصم</dt>
                  <dd>
                    {state.noDiscount
                      ? "بدون خصم"
                      : isFinalExam
                        ? "حسب حكم الفاينل"
                        : `${state.opportunitiesPenaltyNum || "—"} فرصة`}
                  </dd>
                </div>
              </dl>
              <details className="tp-exam-new__impact">
                <summary>
                  معاينة الحكم قبل الحفظ
                  <ChevronDown aria-hidden="true" />
                </summary>
                <div className="tp-exam-new__impact-list">
                  {judgmentPreview.map((item) => (
                    <div
                      key={`${item.title}-${item.description}`}
                      className={`tp-exam-new__impact-row ${judgmentToneClass(item.tone)}`}
                    >
                      <p className="font-bold">{item.title}</p>
                      <p>{item.description}</p>
                    </div>
                  ))}
                </div>
              </details>
            </CardContent>
          </Card>
          <div className="tp-exam-new__actions">
            {showValidationSummary && (
              <p
                id="exam-new-validation-summary"
                role={contextLoading ? "status" : "alert"}
                aria-live="polite"
                className="tp-exam-new__validation"
              >
                {formValidation.firstError}
              </p>
            )}
            {!showValidationSummary &&
              !isFormValid &&
              formValidation.firstError && (
                <p id="exam-new-disabled-reason" className="tp-exam-new__hint">
                  {formValidation.firstError}
                </p>
              )}
            <Button
              type="submit"
              disabled={isAddingExam || !isFormValid}
              aria-describedby={
                showValidationSummary
                  ? "exam-new-validation-summary"
                  : !isFormValid && formValidation.firstError
                    ? "exam-new-disabled-reason"
                    : undefined
              }
              className="tp-exam-new__submit"
            >
              <Plus aria-hidden="true" />
              {isAddingExam ? "جاري الإضافة..." : "إضافة الامتحان"}
            </Button>
          </div>
        </aside>
      </div>
    );
  };

  return (
    <div className="tp-exam-new tp-management-page">
      <form
        onSubmit={handleSubmit}
        className="tp-validation-form tp-exam-new__form"
        onBlurCapture={(event) => {
          const field = event.target.closest<HTMLElement>("[data-exam-field]");
          if (
            !field ||
            (event.relatedTarget instanceof Node &&
              field.contains(event.relatedTarget))
          )
            return;
          const key = field.dataset.examField as
            ExamValidationField | undefined;
          if (key)
            setTouchedFields((current) =>
              current[key] ? current : { ...current, [key]: true },
            );
        }}
      >
        {renderFormFields(form, setForm, "exam")}
      </form>
    </div>
  );
}
