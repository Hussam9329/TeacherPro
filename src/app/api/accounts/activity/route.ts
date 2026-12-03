export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireAnyPermission } from "@/lib/server-auth";
import { db } from "@/lib/db";
import { routeErrorResponse } from "@/lib/route-helpers";
import { LOGIN_SUCCESS_ACTION, type AccountActivity } from "@/lib/account-activity";

/**
 * Last login and last operation per account, from the audit log. Read-only:
 * two grouped queries (one row per user), not the log rows themselves.
 * Same permission as the user list it decorates.
 */
export async function GET(req: NextRequest) {
  const authError = await requireAnyPermission(req, ["accounts.view", "accounts.users.view"]);
  if (authError) return authError;

  try {
    const [lastActivity, lastLogin] = await Promise.all([
      db.auditLog.groupBy({
        by: ["userId"],
        where: { userId: { not: null } },
        _max: { time: true },
      }),
      db.auditLog.groupBy({
        by: ["userId"],
        where: { userId: { not: null }, action: LOGIN_SUCCESS_ACTION },
        _max: { time: true },
      }),
    ]);

    const byUserId: Record<string, AccountActivity> = {};
    const entry = (userId: string) =>
      (byUserId[userId] ||= { lastLoginAt: null, lastActivityAt: null });
    lastActivity.forEach((group) => {
      if (group.userId && group._max.time) entry(group.userId).lastActivityAt = group._max.time.toISOString();
    });
    lastLogin.forEach((group) => {
      if (group.userId && group._max.time) entry(group.userId).lastLoginAt = group._max.time.toISOString();
    });

    return NextResponse.json(
      { byUserId, generatedAt: new Date().toISOString() },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (error) {
    return routeErrorResponse(error, "تعذر تحميل آخر نشاط للحسابات حالياً.");
  }
}
