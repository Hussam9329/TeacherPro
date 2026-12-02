/**
 * The two numbers on an exam card besides the counts: the pass rate and the
 * average score. Shared by the stats route and the card so both read the
 * same definitions.
 */

/** A grade that counts in the average: a written score, not absent, cheating or leave. */
export function gradeCountsInAverage(grade: { status: string; score: number | null }): boolean {
  return grade.status === "درجة" && typeof grade.score === "number" && Number.isFinite(grade.score);
}

/** Mean of the counted scores, to one decimal, or null when none was written. */
export function averageScore(sum: number, count: number): number | null {
  if (!count) return null;
  return Math.round((sum / count) * 10) / 10;
}

/**
 * Passed out of those the exam counted for (ناجح + محاسب/غائب), as a whole
 * percent. Protected records (grace, leave, before registration) are left
 * out, as they are from the result. Null when nobody counted yet.
 */
export function examPassRate(stat: { passCount: number; notPassedCount: number }): number | null {
  const counted = stat.passCount + stat.notPassedCount;
  if (!counted) return null;
  return Math.round((stat.passCount / counted) * 100);
}

/** «34.5 من 50», or «—» when no score was written. */
export function formatExamAverage(average: number | null | undefined, fullMark: number): string {
  if (typeof average !== "number" || !Number.isFinite(average)) return "—";
  return `${average.toLocaleString("en-US", { maximumFractionDigits: 1 })} من ${fullMark}`;
}
