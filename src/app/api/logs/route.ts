export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { getAuthPrincipal, oversees, requirePermission } from '@/lib/server-auth';
import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { routeErrorResponse } from '@/lib/route-helpers';
import { extractAuditEntityIds, formatAuditLogDisplay } from '@/lib/audit-log-display';
import { registrationCreatedAtWhere } from '@/lib/student-registration-filter';
import { SECOND_CHAPTER_TRANSITION_MARKER_ID } from '@/lib/second-chapter-transition';

/**
 * Whitelist of (module, action) pairs the CLIENT is allowed to write.
 *
 * Only NON-SENSITIVE user actions are here — adding/editing records,
 * viewing exports, etc. Sensitive actions (delete, dismiss, reactivate,
 * bulk operations, backup import/export) are SERVER-ONLY: the client
 * logs them locally for immediate feedback, but the server-side handler
 * writes the authoritative audit entry after the DB mutation succeeds.
 *
 * Security-sensitive modules (أمان الحسابات, النظام, تصفير الlog, etc.)
 * are NEVER in this list.
 *
 * Rationale: even with a whitelist, allowing the client to write
 * 'حذف طالب' or 'فصل الطالب' entries means a compromised session could
 * plant fake audit entries that look like legitimate admin actions.
 * Server-only logging for sensitive actions ensures the audit trail
 * reflects what actually happened in the DB, not what the client
 * claims happened.
 */
const ALLOWED_CLIENT_LOG_ENTRIES: Record<string, Set<string>> = {
  'تسجيل الدخول': new Set([
    'دخول للنظام',
    'تسجيل خروج',
  ]),
  'الدورات': new Set([
    'إضافة دورة',
    'تعديل دورة',
    'تفعيل دورة',
    'تعطيل دورة',
    // 'حذف دورة' → server-only (delete is sensitive)
    // 'رفض حذف دورة' → server-only
  ]),
  'الفصول والفرص': new Set([
    'إضافة فصل',
    'تعديل فصل',
    'ربط فصل بدورة',
    // 'حذف فصل' → server-only
    // 'رفض حذف فصل' → server-only
    // 'حذف ربط فصل بدورة' → server-only
    // 'تفعيل فصل ومنح فرص جديدة' → server-only (affects opportunities)
    // 'تفعيل فصل واسترجاع أرشيف الفرص' → server-only
    // 'إلغاء تفعيل فصل' → server-only (affects opportunities)
  ]),
  'تسجيل الطلاب': new Set([
    'تسجيل طالب',
    // 'تراجع تسجيل طالب' → server-only (triggered by sync failure)
    // 'رفض تسجيل طالب مكرر' → server-only (validation result)
  ]),
  'سجل الطلاب': new Set([
    'تعديل بيانات طالب',
    // 'رفض تعديل طالب مكرر' → server-only
    // 'حذف طالب مع سجلاته التابعة' → server-only (delete is sensitive)
  ]),
  // 'الطلاب' module (فصل/إعادة تفعيل) → ENTIRELY server-only
  // These are dismissal/reactivation events that affect academic status.
  'الامتحانات': new Set([
    'إضافة امتحان',
    'تعديل امتحان',
    'تفعيل امتحان',
    'تعطيل امتحان',
    // 'حذف امتحان...' → server-only (delete is sensitive)
  ]),
  'الدرجات': new Set([
    'إدخال درجة',
    'تعديل درجة',
    // 'حذف درجة' → server-only
    // 'رفض إدخال درجة لطالب مجاز' → server-only
  ]),
  'إدارة الفرص': new Set([
    // All opportunity operations affect academic status → server-only
    // 'إضافة فرص جماعية' → server-only
    // 'خصم فرص جماعي' → server-only
    // 'تعديل فرص طالب' → server-only
    // 'إعادة تعيين فرص طالب' → server-only
  ]),
  'المتابعة': new Set([
    'تسجيل مكالمة',
    'تحديث حالة مكالمة',
    'تسجيل إجازة',
    // 'حذف إجازة' → server-only (delete is sensitive)
  ]),
  // 'النسخ الاحتياطي' → ENTIRELY server-only (export may contain PII,
  //   import overwrites data — both are sensitive)
  'تصدير': new Set([
    'تصدير CSV',
    'تصدير Excel',
    'تصدير PDF',
    'تصدير HTML',
  ]),
};

// Remove empty sets (modules where all actions are server-only) so
// isAllowedClientLogEntry correctly rejects them.
for (const key of Object.keys(ALLOWED_CLIENT_LOG_ENTRIES)) {
  if (ALLOWED_CLIENT_LOG_ENTRIES[key].size === 0) {
    delete ALLOWED_CLIENT_LOG_ENTRIES[key];
  }
}

function isAllowedClientLogEntry(module: string, action: string): boolean {
  const actions = ALLOWED_CLIENT_LOG_ENTRIES[module.trim()];
  if (!actions) return false;
  return actions.has(action.trim());
}

const LOGS_OVERVIEW_TTL_MS = 30_000;
let logsOverviewCache: {
  at: number;
  systemTotal: number;
  modules: Array<{ module: string }>;
  users: Array<{ userName: string | null }>;
} | null = null;

export async function GET(req: NextRequest) {
  const authError = await requirePermission(req, 'logs.view');
  if (authError) return authError;

  try {
    const { parsePagination } = await import('@/lib/pagination');
    const { page, limit, skip } = parsePagination(req);
    const searchParams = new URL(req.url).searchParams;
    const q = String(searchParams.get('q') || '').trim();
    const moduleName = String(searchParams.get('module') || '').trim();
    const userName = String(searchParams.get('user') || searchParams.get('userName') || '').trim();

    const where: Prisma.AuditLogWhereInput = {};
    if (moduleName) where.module = moduleName;
    if (userName) where.userName = userName;
    // «التاريخ»: Baghdad days, both ends included.
    const time = registrationCreatedAtWhere(searchParams.get('from'), searchParams.get('to'));
    if (time) where.time = time;
    if (q) {
      where.OR = [
        { module: { contains: q, mode: 'insensitive' } },
        { action: { contains: q, mode: 'insensitive' } },
        { details: { contains: q, mode: 'insensitive' } },
        { userName: { contains: q, mode: 'insensitive' } },
      ];
    }

    // Counts per section for the filter buttons: the same search and user,
    // whatever section is picked, so each button says what it would show.
    const moduleFreeWhere: Prisma.AuditLogWhereInput = { ...where };
    delete moduleFreeWhere.module;
    // The same for the user list: how many each user did under the other filters.
    const userFreeWhere: Prisma.AuditLogWhereInput = { ...where };
    delete userFreeWhere.userName;

    // While someone types a search, the section and user lists and the system
    // total do not depend on it: reuse them for a short while instead of
    // re-reading the whole log on every keystroke. A plain load refreshes them.
    const reuseOverview =
      Boolean(q) && logsOverviewCache && Date.now() - logsOverviewCache.at < LOGS_OVERVIEW_TTL_MS;
    const overviewPromise = reuseOverview && logsOverviewCache
      ? Promise.resolve(logsOverviewCache)
      : Promise.all([
          // Grouped by the database: one row per section and per user comes
          // back, not every log row. The sections' counts add up to the total.
          db.auditLog.groupBy({ by: ['module'], _count: { _all: true }, orderBy: { module: 'asc' } }),
          db.auditLog.groupBy({ by: ['userName'], orderBy: { userName: 'asc' } }),
        ]).then(([modules, users]) => {
          const systemTotal = modules.reduce((sum, group) => sum + group._count._all, 0);
          logsOverviewCache = { at: Date.now(), systemTotal, modules, users };
          return logsOverviewCache;
        });
    const [logs, overview, moduleGroups, userGroups] = await Promise.all([
      db.auditLog.findMany({ where, orderBy: { time: 'desc' }, skip, take: limit }),
      overviewPromise,
      db.auditLog.groupBy({ by: ['module'], where: moduleFreeWhere, _count: { _all: true } }),
      db.auditLog.groupBy({ by: ['userName'], where: userFreeWhere, _count: { _all: true } }),
    ]);
    const systemTotalCount = overview.systemTotal;
    const modulesRaw = overview.modules;
    const usersRaw = overview.users;
    // The per-section counts already cover this search and user; the total is
    // their sum, or the picked section's count. No second count over the log.
    const totalCount = moduleName
      ? moduleGroups.find((group) => group.module === moduleName)?._count._all ?? 0
      : moduleGroups.reduce((sum, group) => sum + group._count._all, 0);

    // Humanize the CURRENT page only. This keeps the route fast even with tens of
    // thousands of audit rows, while making old JSON logs readable immediately.
    const studentIds = new Set<string>();
    const examIds = new Set<string>();
    logs.forEach((log) => {
      const ids = extractAuditEntityIds(log.details);
      ids.studentIds.forEach((id) => studentIds.add(id));
      ids.examIds.forEach((id) => examIds.add(id));
    });

    const [students, exams] = await Promise.all([
      studentIds.size
        ? db.student.findMany({
            where: { id: { in: Array.from(studentIds) } },
            select: { id: true, name: true, code: true },
          })
        : Promise.resolve([]),
      examIds.size
        ? db.exam.findMany({
            where: { id: { in: Array.from(examIds) } },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
    ]);

    const entityLabels = {
      students: Object.fromEntries(
        students.map((student) => [
          student.id,
          student.code ? `${student.name} (${student.code})` : student.name,
        ]),
      ),
      exams: Object.fromEntries(exams.map((exam) => [exam.id, exam.name])),
    };

    const displayLogs = logs.map((log) => ({
      ...log,
      display: formatAuditLogDisplay(log, entityLabels),
    }));

    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    return NextResponse.json({
      logs: displayLogs,
      modules: modulesRaw.map((item) => item.module).filter(Boolean),
      moduleCounts: moduleGroups
        .filter((group) => group.module)
        .map((group) => ({ module: group.module, count: group._count._all }))
        .sort((a, b) => b.count - a.count),
      users: usersRaw.map((item) => item.userName || '').filter(Boolean),
      userCounts: userGroups
        .filter((group) => group.userName)
        .map((group) => ({ userName: group.userName as string, count: group._count._all })),
      total: totalCount,
      totalCount,
      systemTotalCount,
      page,
      limit,
      pageSize: limit,
      totalPages,
      hasMore: page < totalPages,
      source: 'database',
    });
  } catch (error) {
    return routeErrorResponse(error, 'تعذر تحميل السجلات حالياً.');
  }
}

/**
 * Audit logs are SERVER-ONLY in principle. The client may write logs for
 * a restricted set of (module, action) pairs so the activity feed
 * reflects user actions. Security-sensitive modules (أمان الحسابات,
 * النظام, etc.) are written exclusively by server-side code.
 *
 * userId/userName are always taken from the authenticated principal.
 * The id field is ignored — the server generates it.
 * The details field is capped at 500 chars (down from 2000) since it
 * only carries short contextual hints (names, codes, counts).
 */
export async function POST(req: NextRequest) {
  const principal = await getAuthPrincipal(req);
  if (!principal) {
    return NextResponse.json({ error: 'يجب تسجيل الدخول أولاً.' }, { status: 401 });
  }

  const body = await req.json().catch(() => ({}));
  const logModule = String(body?.module ?? '').trim().slice(0, 60);
  const action = String(body?.action ?? '').trim().slice(0, 120);
  const details = body?.details === undefined || body?.details === null
    ? null
    : String(body.details).slice(0, 500);

  if (!logModule || !action) {
    return NextResponse.json({ error: 'الوحدة والإجراء مطلوبان.' }, { status: 400 });
  }

  if (!isAllowedClientLogEntry(logModule, action)) {
    return NextResponse.json(
      { error: 'لا يمكن كتابة سجل بهذا المركب (module/action) من العميل.' },
      { status: 403 },
    );
  }

  const log = await db.auditLog.create({
    data: {
      module: logModule,
      action,
      details,
      userId: principal.id,
      userName: principal.name || principal.username,
    },
  });
  return NextResponse.json({ log }, { status: 201 });
}

/**
 * DELETE /api/logs?id=...
 *
 * Deleting audit log entries is admin-only. The previous check
 * (logs.view) let any user with read access also delete entries, which
 * means a non-admin account manager could erase the audit trail of
 * their own suspicious actions.
 *
 * Now: requires an authenticated admin principal (username='admin' OR
 * roleId='role_admin'). Non-admins get 403.
 *
 * There is no bulk wipe of the audit log; the old clear/restore tool is gone.
 */
export async function DELETE(req: NextRequest) {
  const principal = await getAuthPrincipal(req);
  if (!principal) {
    return NextResponse.json({ error: 'يجب تسجيل الدخول أولاً.' }, { status: 401 });
  }
  if (!oversees(principal) || !principal.permissions.includes('logs.delete')) {
    return NextResponse.json(
      { error: 'حذف السجلات متاح لمدير النظام والمشرفين أصحاب صلاحية حذف السجلات فقط.' },
      { status: 403 },
    );
  }

  const { searchParams } = new URL(req.url);
  const id = searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 });
  if (id === SECOND_CHAPTER_TRANSITION_MARKER_ID) {
    return NextResponse.json(
      {
        error:
          'هذا السجل يحمي انتقال الدورتين إلى الفصل الثاني من التكرار، لذلك لا يمكن حذفه.',
      },
      { status: 409 },
    );
  }

  // Record who deleted what before we wipe it, so the audit trail
  // records the deletion itself.
  await db.auditLog.create({
    data: {
      module: 'أمان الحسابات',
      action: 'حذف سجل تدقيق',
      details: `معرف السجل: ${id}`,
      userId: principal.id,
      userName: principal.name || principal.username,
    },
  }).catch((error) => console.warn('[logs] failed to record deletion audit:', error));

  try {
    await db.auditLog.delete({ where: { id } });
  } catch {
    // P2025: record not found. Return ok so the client UI is idempotent
    // (a missing record is already 'deleted' from the user's POV).
    return NextResponse.json({ ok: true, notFound: true });
  }
  return NextResponse.json({ ok: true });
}
