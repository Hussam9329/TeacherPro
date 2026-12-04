/**
 * «روابط الكروبات»: the shared list «استخراج من رسائل التليگرام» reads, and
 * the check every saved link goes through. Pure, so the route and its tests
 * share it.
 */

export const GROUP_LINKS_MANAGE_PERMISSION = "students.telegram-links.manage";
export const GROUP_LINKS_MAX = 100;

export const LINK_PROGRAMS = ["منهج كامل", "كورسات"] as const;
export const LINK_TERMS = ["الكورس الأول", "الكورس الثاني"] as const;
export const LINK_STUDY_TYPES = ["مدمج", "إلكتروني"] as const;

const LINK_ID = /^[A-Za-z0-9_-]{4,64}$/;

/** One row of «الروابط» as the settings window shows it. */
export type GroupLinkRow = {
  /** Invite code after «t.me/+»; "" = students who came without a group link. */
  link: string;
  courseId: string;
  /** null when the course was deleted: the link must be pointed at another one. */
  course: string | null;
  program: string;
  term: string;
  studyType: string;
  baghdadRegion: string;
  updatedByName: string;
  updatedAt: string | null;
};

export type GroupLinkInput = {
  id: string;
  courseId: string;
  program: string;
  term: string;
  studyType: string;
  baghdadRegion: string;
};

/** «https://t.me/+AbCd», «t.me/+AbCd» or «AbCd» -> «AbCd». */
export function cleanGroupLinkId(value: string): string {
  return value.trim().replace(/^https?:\/\//, "").replace(/^t\.me\/\+/, "").replace(/^[/ ]+|[/ ]+$/g, "");
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * Checks the whole list the window saves. Each link names its course by name
 * (as the window picks it); it must be a course that exists now.
 */
export function readGroupLinksInput(
  value: unknown,
  courses: ReadonlyArray<{ id: string; name: string }>,
): { links: GroupLinkInput[] } | { error: string } {
  if (!Array.isArray(value)) return { error: "قائمة الروابط غير صحيحة." };
  if (value.length > GROUP_LINKS_MAX) return { error: `الحد ${GROUP_LINKS_MAX} رابط.` };
  const byName = new Map(courses.map((course) => [course.name.trim(), course.id]));
  const seen = new Set<string>();
  const links: GroupLinkInput[] = [];
  for (const raw of value) {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const id = cleanGroupLinkId(text(item.link));
    const label = id ? `الرابط ${id}` : "«طلاب بدون رابط كروب»";
    if (id && !LINK_ID.test(id)) return { error: `${label}: الرمز لازم يكون حروف إنكليزية وأرقام فقط (4 إلى 64).` };
    if (seen.has(id)) return { error: `${label} مكرر.` };
    seen.add(id);
    const course = text(item.course);
    const courseId = byName.get(course);
    if (!courseId) return { error: course ? `${label}: الدورة «${course}» مو موجودة.` : `${label}: اختر الدورة.` };
    const program = text(item.program) || "منهج كامل";
    if (!(LINK_PROGRAMS as readonly string[]).includes(program)) return { error: `${label}: نظام الاشتراك غير صحيح.` };
    const term = program === "كورسات" ? text(item.term) : "";
    if (program === "كورسات" && !(LINK_TERMS as readonly string[]).includes(term)) {
      return { error: `${label}: اختر الكورس المطلوب.` };
    }
    const studyType = text(item.studyType) || "مدمج";
    if (!(LINK_STUDY_TYPES as readonly string[]).includes(studyType)) return { error: `${label}: نظام الدراسة غير صحيح.` };
    const baghdadRegion = text(item.baghdadRegion);
    if (baghdadRegion.length > 100) return { error: `${label}: الموقع الفرعي طويل.` };
    links.push({ id, courseId, program, term, studyType, baghdadRegion });
  }
  return { links };
}
