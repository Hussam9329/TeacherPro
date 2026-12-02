export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { NextRequest, NextResponse } from "next/server";
import { requirePermission } from "@/lib/server-auth";
import { db } from "@/lib/db";
import { loadActiveGracePeriodsByStudent } from "@/lib/grace-periods-server";
import type { GracePeriodRange } from "@/lib/grace-periods";
import { routeErrorResponse } from "@/lib/route-helpers";
import {
  classifyGradeAcademicImpact,
  isProtectedGradeKind,
  studentLeaveAppliesToExam,
} from "@/lib/grade-classification";
import { STUDENT_STATUS_ARCHIVED } from "@/lib/student-scope";
import { assertDatabaseSchemaReady } from "@/lib/schema-readiness";
import { parseCourseIds } from "@/lib/exam-course-links";
import { averageScore, gradeCountsInAverage } from "@/lib/exam-result-summary";
import {
  splitSelection,
  studentMatchesExamMainSites,
} from "@/lib/exam-utils";

type ExamRow = {
  id: string;
  courseIds: string;
  mainSite: string | null;
  type: string;
  date: Date;
  fullMark: number;
  passMark: number;
  discountMark: number;
  dismissalGrade: number | null;
  noDiscount: boolean;
};

type StudentRow = {
  id: string;
  courseId: string;
  mainSite: string | null;
  subSite: string | null;
  locationScope: string | null;
  status: string;
  createdAt: Date;
  /** Active grace periods, attached after loading. */
  gracePeriods?: GracePeriodRange[];
};

type GradeRow = {
  id: string;
  examId: string;
  studentId: string;
  status: string;
  score: number | null;
  academicEffectExcluded: boolean;
  student: StudentRow;
};

type LeaveRow = {
  studentId: string;
  examId: string | null;
  leaveType: string;
  date: Date;
  dateFrom: Date | null;
  dateTo: Date | null;
};

type ExamStat = {
  total: number;
  passCount: number;
  notPassedCount: number;
  protectedCount: number;
  /** Mean of the written scores among these records, or null. */
  averageScore: number | null;
};

function dayAfter(value: Date): Date {
  const next = new Date(value);
  next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

function classifyForExamStats(
  grade: GradeRow,
  exam: ExamRow,
  leaves: LeaveRow[],
): "pass" | "notPassed" | "protected" {
  const kind = classifyGradeAcademicImpact(grade, exam, {
    student: grade.student,
    leaves,
  });
  if (kind === "passed" || kind === "full-mark") return "pass";
  if (isProtectedGradeKind(kind)) return "protected";
  return "notPassed";
}

/**
 * إحصائيات بطاقات سجل الامتحانات من بيانات النظام مباشرة.
 * تستخدم نفس تصنيف الدرجات المركزي حتى لا تختلف الأرقام عن التصدير والمكالمات.
 */
export async function GET(req: NextRequest) {
  const authError = await requirePermission(req, "exams.view");
  if (authError) return authError;

  try {
    await assertDatabaseSchemaReady();
    const { searchParams } = new URL(req.url);
    const requestedIds = String(searchParams.get("examIds") || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);

    const examWhere = requestedIds.length ? { id: { in: requestedIds } } : {};
    const exams = (await db.exam.findMany({
      where: examWhere,
      select: {
        id: true,
        courseIds: true,
        mainSite: true,
        type: true,
        date: true,
        fullMark: true,
        passMark: true,
        discountMark: true,
        dismissalGrade: true,
        noDiscount: true,
      },
    })) as ExamRow[];

    const examIds = exams.map((exam) => exam.id);
    const emptyStats = Object.fromEntries(
      examIds.map((id) => [
        id,
        { total: 0, passCount: 0, notPassedCount: 0, protectedCount: 0, averageScore: null } satisfies ExamStat,
      ]),
    );
    if (examIds.length === 0) {
      return NextResponse.json({
        statsByExamId: {},
        source: "database" as const,
        generatedAt: new Date().toISOString(),
      });
    }

    const examDates = exams.map((exam) => exam.date).filter((date): date is Date => date instanceof Date);
    const minExamDate = examDates.length ? new Date(Math.min(...examDates.map((date) => date.getTime()))) : null;
    const maxExamDate = examDates.length ? new Date(Math.max(...examDates.map((date) => date.getTime()))) : null;

    const leaveWhere = {
      OR: [
        { examId: { in: examIds } },
        ...(minExamDate && maxExamDate
          ? [
              {
                leaveType: "period",
                dateFrom: { lte: dayAfter(maxExamDate) },
                dateTo: { gte: minExamDate },
              },
            ]
          : []),
      ],
    };

    const [grades, leaves] = await Promise.all([
      db.grade.findMany({
        where: {
          examId: { in: examIds },
          student: { is: { status: { not: STUDENT_STATUS_ARCHIVED } } },
        },
        select: {
          id: true,
          examId: true,
          studentId: true,
          status: true,
          score: true,
          academicEffectExcluded: true,
          student: {
            select: {
              id: true,
              courseId: true,
              mainSite: true,
              subSite: true,
              locationScope: true,
              status: true,
              createdAt: true,
            },
          },
        },
      }) as Promise<GradeRow[]>,
      db.studentLeave.findMany({
        where: {
          ...leaveWhere,
          student: { is: { status: { not: STUDENT_STATUS_ARCHIVED } } },
        },
        select: {
          studentId: true,
          examId: true,
          leaveType: true,
          date: true,
          dateFrom: true,
          dateTo: true,
        },
      }) as Promise<LeaveRow[]>,
    ]);

    const gracePeriodsByStudent = await loadActiveGracePeriodsByStudent(
      db,
      grades.map((grade) => grade.studentId),
    );
    for (const grade of grades) {
      grade.student.gracePeriods = gracePeriodsByStudent.get(grade.studentId) || [];
    }
    const examById = new Map(exams.map((exam) => [exam.id, exam]));
    const leavesByStudent = new Map<string, LeaveRow[]>();
    leaves.forEach((leave) => {
      const current = leavesByStudent.get(leave.studentId) || [];
      current.push(leave);
      leavesByStudent.set(leave.studentId, current);
    });

    const statsByExamId: Record<string, ExamStat> = { ...emptyStats };
    const scoreTotals = new Map<string, { sum: number; count: number }>();
    grades.forEach((grade) => {
      const exam = examById.get(grade.examId);
      if (!exam) return;
      if (!parseCourseIds(exam.courseIds).includes(grade.student.courseId)) return;
      if (
        !studentMatchesExamMainSites(
          grade.student,
          splitSelection(String(exam.mainSite || "")),
        )
      ) return;
      const stat = statsByExamId[grade.examId] || { total: 0, passCount: 0, notPassedCount: 0, protectedCount: 0, averageScore: null };
      stat.total += 1;
      // الفلترة الصحيحة: إجازة تخص هذا الامتحان بالتحديد (إجازة امتحان بنفس
      // المعرف أو إجازة فترة تغطي تاريخ الامتحان). الشرط القديم
      // `leaveType === "period" && dayKey(exam.date)` كان يمرر أي إجازة فترة
      // للطالب مهما كان تاريخها، واعتمد النظام بقاء التصحيح على إعادة التحقق
      // داخل classifyGradeAcademicImpact. هنا نرشّح من المصدر حتى يبقى المسار
      // صحيحاً بذاته ولا يعتمد على سلوك المصنف الداخلي.
      const relevantLeaves = (leavesByStudent.get(grade.studentId) || []).filter(
        (leave) => studentLeaveAppliesToExam(leave, exam),
      );
      const kind = classifyForExamStats(grade, exam, relevantLeaves);
      if (kind === "pass") stat.passCount += 1;
      else if (kind === "protected") stat.protectedCount += 1;
      else stat.notPassedCount += 1;
      if (gradeCountsInAverage(grade)) {
        const totals = scoreTotals.get(grade.examId) || { sum: 0, count: 0 };
        totals.sum += grade.score as number;
        totals.count += 1;
        scoreTotals.set(grade.examId, totals);
      }
      statsByExamId[grade.examId] = stat;
    });
    scoreTotals.forEach(({ sum, count }, examId) => {
      if (statsByExamId[examId]) statsByExamId[examId].averageScore = averageScore(sum, count);
    });

    return NextResponse.json({
      statsByExamId,
      source: "database" as const,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    return routeErrorResponse(error, "تعذر تحميل إحصائيات الامتحانات من بيانات النظام.");
  }
}
