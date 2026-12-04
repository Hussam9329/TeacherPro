export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { hasPermission, requirePermissionPrincipal } from "@/lib/server-auth";
import { routeErrorResponse, validationError } from "@/lib/route-helpers";
import { withDatabaseSchema } from "@/lib/schema-readiness";
import { writeAuditLog } from "@/lib/audit-log-server";
import { readExtractorLinks, type ExtractorLink } from "@/lib/telegram-extractor/config";
import {
  GROUP_LINKS_MANAGE_PERMISSION,
  readGroupLinksInput,
  type GroupLinkRow,
} from "@/lib/telegram-extractor/group-links";

const NO_STORE = { "Cache-Control": "private, no-store, max-age=0" };
const LOG_MODULE = "الإضافة الجماعية";

/** The links first set in TELEGRAM_EXTRACTOR_LINKS: used only until the list is saved from the site once. */
function envLinks(): Record<string, ExtractorLink> {
  try {
    return readExtractorLinks(JSON.parse(process.env.TELEGRAM_EXTRACTOR_LINKS || "null"));
  } catch {
    return {};
  }
}

/**
 * Changes whenever the list is saved: the window sends the one it opened with,
 * so a stale window (or a save replayed after a lost connection) never
 * overwrites a newer list.
 */
async function currentRevision(client: Pick<typeof db, "telegramGroupLink"> = db): Promise<string> {
  const last = await client.telegramGroupLink.aggregate({ _max: { updatedAt: true }, _count: { _all: true } });
  return last._max.updatedAt ? `${last._max.updatedAt.toISOString()}#${last._count._all}` : "none";
}

async function readRows(): Promise<GroupLinkRow[]> {
  const [saved, courses] = await Promise.all([
    db.telegramGroupLink.findMany({ orderBy: { createdAt: "asc" } }),
    db.course.findMany({ select: { id: true, name: true } }),
  ]);
  const nameOf = new Map(courses.map((course) => [course.id, course.name]));
  if (saved.length) {
    return saved.map((row) => ({
      link: row.id,
      courseId: row.courseId,
      course: nameOf.get(row.courseId) ?? null,
      program: row.program,
      term: row.term,
      studyType: row.studyType,
      baghdadRegion: row.baghdadRegion,
      updatedByName: row.updatedByName,
      updatedAt: row.updatedAt.toISOString(),
    }));
  }
  const idOf = new Map(courses.map((course) => [course.name.trim(), course.id]));
  return Object.entries(envLinks()).map(([link, config]) => {
    const courseId = idOf.get(config.course.trim()) ?? "";
    return {
      link,
      courseId,
      course: courseId ? config.course.trim() : null,
      program: config.program,
      term: config.term,
      studyType: config.studyType,
      baghdadRegion: config.baghdadRegion,
      updatedByName: "",
      updatedAt: null,
    };
  });
}

/** What the extractor reads: only links whose course still exists (any other is asked for again). */
function extractorLinks(rows: GroupLinkRow[]): Record<string, ExtractorLink> {
  const links: Record<string, ExtractorLink> = {};
  for (const row of rows) {
    if (!row.course) continue;
    links[row.link] = {
      course: row.course,
      program: row.program,
      term: row.term,
      studyType: row.studyType,
      baghdadRegion: row.baghdadRegion,
    };
  }
  return links;
}

/**
 * «روابط الكروبات» of «استخراج من رسائل التليگرام», one list for all staff who
 * may add students. Invite links stay out of the code (the repository is public).
 */
export async function GET(req: NextRequest) {
  const principal = await requirePermissionPrincipal(req, "students.add");
  if (principal instanceof NextResponse) return principal;
  try {
    const [rows, revision] = await withDatabaseSchema(() => Promise.all([readRows(), currentRevision()]), "TelegramGroupLink");
    return NextResponse.json(
      { links: extractorLinks(rows), rows, revision, canManage: hasPermission(principal, GROUP_LINKS_MANAGE_PERMISSION) },
      { headers: NO_STORE },
    );
  } catch (error) {
    return routeErrorResponse(error, "تعذر تحميل روابط الكروبات.");
  }
}

/** Saves the whole list as the settings window shows it; every link must point at an existing course. */
export async function PUT(req: NextRequest) {
  const principal = await requirePermissionPrincipal(req, GROUP_LINKS_MANAGE_PERMISSION);
  if (principal instanceof NextResponse) return principal;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const expectedRevision = typeof body?.expectedRevision === "string" ? body.expectedRevision : "";
  if (!expectedRevision) return validationError("حدّث الصفحة ثم احفظ الروابط مرة ثانية.");
  try {
    type Outcome = { error: string; status?: number } | { rows: GroupLinkRow[]; revision: string };
    const result = await withDatabaseSchema(async (): Promise<Outcome> => {
      const courses = await db.course.findMany({ select: { id: true, name: true } });
      const input = readGroupLinksInput(body?.links, courses);
      if ("error" in input) return input;
      const actor = principal.name || principal.username || "مستخدم";
      const saved = await db.$transaction(async (tx) => {
        if ((await currentRevision(tx)) !== expectedRevision) return false;
        await tx.telegramGroupLink.deleteMany({});
        if (input.links.length) {
          await tx.telegramGroupLink.createMany({
            data: input.links.map((link) => ({ ...link, updatedById: principal.id, updatedByName: actor })),
          });
        }
        await writeAuditLog(
          principal,
          LOG_MODULE,
          "تعديل روابط الكروبات",
          { count: input.links.length, links: input.links.map((link) => `${link.id ? link.id.slice(0, 4) + "…" : "بدون رابط"} → ${courses.find((c) => c.id === link.courseId)?.name}`).join("، ") },
          { tx },
        );
        return true;
      }, { isolationLevel: "Serializable" });
      if (!saved) return { error: "واحد ثاني عدّل الروابط من فتحت النافذة. سكّرها وافتحها مرة ثانية.", status: 409 };
      return { rows: await readRows(), revision: await currentRevision() };
    }, "TelegramGroupLink");
    if ("error" in result) return validationError(result.error, result.status ?? 400);
    return NextResponse.json(
      { links: extractorLinks(result.rows), rows: result.rows, revision: result.revision, canManage: true },
      { headers: NO_STORE },
    );
  } catch (error) {
    return routeErrorResponse(error, "تعذر حفظ روابط الكروبات.");
  }
}
