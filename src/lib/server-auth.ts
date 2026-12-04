import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const AUTH_COOKIE_NAME = 'teacherpro_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

type DbUserWithRole = Awaited<ReturnType<typeof findUserById>>;

export interface AuthPrincipal {
  id: string;
  username: string;
  name: string;
  role: string;
  roleId: string | null;
  permissions: string[];
  active: boolean;
  isAdmin: boolean;
}

interface SignedSessionPayload {
  sub: string;
  version?: number;
  iat: number;
  exp: number;
}

function readEnv(name: string): string | undefined {
  return (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
}

function getAuthSecret(): string {
  const secret = readEnv('TEACHERPRO_AUTH_SECRET') || readEnv('AUTH_SECRET') || readEnv('NEXTAUTH_SECRET');
  if (secret?.trim()) return secret.trim();

  if (readEnv('NODE_ENV') === 'production') {
    throw new Error('TEACHERPRO_AUTH_SECRET مطلوب في بيئة الإنتاج لتوقيع جلسات الدخول.');
  }

  return 'teacherpro-local-dev-secret';
}

function base64UrlEncode(value: string | Uint8Array): string {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(value: string): string {
  const padded = value.padEnd(value.length + ((4 - (value.length % 4)) % 4), '=');
  const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function sign(value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(getAuthSecret()),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
  return base64UrlEncode(new Uint8Array(signature));
}

function safeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function parsePermissionList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return value.split(',').map((item) => item.trim()).filter(Boolean);
  }
}

function isAccountsPermission(permission: string): boolean {
  return permission.startsWith('accounts.') || permission === 'page.accounts.view';
}

function mergePermissions(...values: unknown[]): string[] {
  return Array.from(new Set(values.flatMap(parsePermissionList)));
}

function isAdminUser(user: { username?: string | null; roleId?: string | null; role?: string | null }): boolean {
  return String(user.username || '').trim().toLowerCase() === 'admin'
    || String(user.roleId || '') === 'role_admin';
}

async function findUserById(id: string) {
  return db.appUser.findUnique({
    where: { id },
    include: { roleRef: true },
  });
}

export async function findUserByUsername(username: string) {
  return db.appUser.findFirst({
    where: { username: { equals: username.trim(), mode: 'insensitive' } },
    include: { roleRef: true },
  });
}

export function toAuthPrincipal(user: NonNullable<DbUserWithRole>): AuthPrincipal {
  const isAdmin = isAdminUser(user);
  let permissions = mergePermissions(user.roleRef?.permissions, user.permissions);
  // The accounts and permissions pages are what sets مدير النظام apart from
  // the supervisors: whoever holds «إشراف كامل» never gets them, not even
  // from an old copy of the role kept on the account itself.
  if (!isAdmin && permissions.includes('system.oversight')) {
    permissions = permissions.filter((permission) => !isAccountsPermission(permission));
  }
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    roleId: user.roleId,
    permissions,
    active: user.active,
    isAdmin,
  };
}

async function signSessionToken(userId: string, sessionVersion: number, maxAgeSeconds: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: SignedSessionPayload = {
    sub: userId,
    version: sessionVersion,
    iat: now,
    exp: now + Math.max(1, Math.min(SESSION_MAX_AGE_SECONDS, Math.trunc(maxAgeSeconds))),
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  return `${encodedPayload}.${await sign(encodedPayload)}`;
}

/** `maxAgeSeconds`: a shorter life for a session used once by a server (Correction). */
export async function createSessionToken(userId: string, maxAgeSeconds = SESSION_MAX_AGE_SECONDS): Promise<string> {
  const user = await findUserById(userId);
  if (!user || !user.active) throw new Error("Account unavailable");
  return signSessionToken(userId, user.sessionVersion, maxAgeSeconds);
}

async function readSessionPayload(req: NextRequest): Promise<SignedSessionPayload | null> {
  const token = req.cookies.get(AUTH_COOKIE_NAME)?.value;
  if (!token) return null;
  const [encodedPayload, signature] = token.split('.');
  if (!encodedPayload || !signature || !safeEqual(await sign(encodedPayload), signature)) return null;

  try {
    const payload = JSON.parse(base64UrlDecode(encodedPayload)) as Partial<SignedSessionPayload>;
    if (!payload.sub || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload as SignedSessionPayload;
  } catch {
    return null;
  }
}

/** The account row behind the request's session cookie, or null when the session is not valid. */
async function findSessionUser(req: NextRequest) {
  const payload = await readSessionPayload(req);
  if (!payload) return null;
  const expectedOwner = req.headers.get('x-teacherpro-owner-id');
  if (expectedOwner && expectedOwner !== payload.sub) return null;
  const user = await findUserById(payload.sub);
  if (!user || !user.active || (payload.version ?? 0) !== user.sessionVersion) return null;
  return user;
}

export async function getAuthPrincipal(req: NextRequest): Promise<AuthPrincipal | null> {
  const user = await findSessionUser(req);
  return user ? toAuthPrincipal(user) : null;
}

function writeAuthCookie(res: NextResponse, token: string): void {
  res.cookies.set({
    name: AUTH_COOKIE_NAME,
    value: token,
    httpOnly: true,
    sameSite: 'lax',
    secure: readEnv('NODE_ENV') === 'production',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
}

export async function setAuthCookie(res: NextResponse, userId: string): Promise<void> {
  writeAuthCookie(res, await createSessionToken(userId));
}

/**
 * The session check: the signed-in account, and a way to renew its cookie
 * for a full period from the account row already read (no second lookup).
 */
export async function getAuthSession(
  req: NextRequest,
): Promise<{ principal: AuthPrincipal; renewCookie: (res: NextResponse) => Promise<void> } | null> {
  const user = await findSessionUser(req);
  if (!user) return null;
  return {
    principal: toAuthPrincipal(user),
    renewCookie: async (res) =>
      writeAuthCookie(res, await signSessionToken(user.id, user.sessionVersion, SESSION_MAX_AGE_SECONDS)),
  };
}

export function clearAuthCookie(res: NextResponse): void {
  res.cookies.set({
    name: AUTH_COOKIE_NAME,
    value: '',
    httpOnly: true,
    sameSite: 'lax',
    secure: readEnv('NODE_ENV') === 'production',
    path: '/',
    maxAge: 0,
  });
}

// ============================================================================
// Permission aliases — IMPORTANT: read the security note below before editing.
// ----------------------------------------------------------------------------
// Q89 SECURITY FIX: Previously, many `*.add`/`*.edit`/`*.delete` permissions
// were aliased to the same `page.*.view` token as their `*.view` counterpart.
// This meant any user granted "view" permission on a page implicitly received
// add/edit/delete permissions too — a privilege escalation vulnerability.
//
// Fix: aliases now follow a strict rule:
//   - `page.*.view` tokens only grant VIEW access (UI rendering, GET handlers)
//   - `*.add`/`*.edit`/`*.delete`/`*.manage` permissions must be granted
//     EXPLICITLY in the user's role. They have NO aliases to view tokens.
//   - The ONLY exception is when a "manage" permission genuinely implies
//     "view" (e.g. accounts.manage implies accounts.view) — but never the
//     reverse.
//
// Migration impact:
//   - The default admin role (role_admin) already grants all permissions
//     explicitly via admin-seed.ts, so admin access is unaffected.
//   - Custom roles that relied on the old alias behavior (granting only
//     `page.courses.view` and expecting edit access) will lose edit access.
//     Operators must update these roles in the accounts UI to grant
//     `courses.add`/`courses.edit`/`courses.delete` explicitly.
//   - This is intentional — the old behavior was a security hole.
// ============================================================================
const SERVER_PERMISSION_EQUIVALENTS: Record<string, string[]> = {
  "system.dashboard": ["page.dashboard.view"],

  // Courses: view-only alias; add/edit/delete must be granted explicitly
  "courses.view": ["page.courses.view"],
  "courses.add": [],
  "courses.edit": [],
  "courses.delete": [],

  // Chapters: view-only alias; add/edit/delete must be granted explicitly
  "chapters.view": ["page.chapters.view"],
  "chapters.add": [],
  "chapters.edit": [],
  "chapters.delete": [],

  // Students: view-only alias; add/edit/delete must be granted explicitly
  // إبقاء alias التبويب المحذوف مؤقتاً يمنع فقدان وصول حسابات قديمة،
  // ولا يمنح صلاحية تعديل أو استرجاع لأن تلك العمليات تتطلب students.edit.
  "students.view": ["page.student-registry.view", "page.dismissed-students.view", "students.registry.view"],
  "students.add": ["page.student-register.view", "page.student-bulk-import.view"],
  "students.edit": ["students.dismiss", "students.reactivate"],
  "students.delete": [],

  // Exams: view-only alias; add/edit/delete must be granted explicitly
  "exams.view": ["page.exam-records.view"],
  "exams.add": ["page.exam-new.view"],
  "exams.edit": [],
  "exams.delete": [],

  // Grades: view-only alias; add/edit/delete must be granted explicitly
  "grades.view": ["page.grade-records.view"],
  "grades.add": ["page.grade-entry.view"],
  "grades.edit": [],
  "grades.delete": [],

  // Opportunities: manage does NOT alias to view anymore (Q89 fix)
  "opportunities.view": ["page.opportunities.view"],
  "opportunities.manage": [],

  // Follow-up: view-only alias; manage must be granted explicitly
  "follow-up.view": ["page.follow-up-calls.view", "page.follow-up-leaves.view"],
  "follow-up.manage": [],
  "follow-up.calls.manage": ["follow-up.manage"],
  "follow-up.leaves.manage": ["follow-up.manage"],

  // Accounts: view-only alias; manage must be granted explicitly
  "accounts.view": ["page.accounts.view", "accounts.users.view", "accounts.roles.view", "accounts.security.view"],
  "accounts.manage": [],

  // Logs: view-only alias; clear/restore must be granted explicitly
  "logs.view": ["page.logs.view", "logs.export"],
  "logs.clear": ["page.admin-log-reset.manage"],
  "logs.restore": ["page.admin-log-reset.manage"],

  // Backup: view (export) and restore are separate permissions (Q91+Q92 fix)
  "backup.view": [],
  "backup.restore": [],

  // Q96 FIX: System maintenance is a separate high-privilege permission.
  // It must be granted explicitly — it does NOT alias to students.edit.
  "system.maintenance": [],
  "system.settings": [],
};

export function hasPermission(principal: AuthPrincipal, permission: string): boolean {
  if (principal.isAdmin || principal.permissions.includes(permission)) return true;
  return (SERVER_PERMISSION_EQUIVALENTS[permission] || []).some((alias) =>
    principal.permissions.includes(alias),
  );
}

/**
 * Whoever the system treats like مدير النظام outside accounts and
 * permissions: the admin, and «إشراف كامل» (the supervisors).
 */
export function oversees(principal: AuthPrincipal): boolean {
  return hasPermission(principal, "system.oversight");
}

/** «إلغاء ربط تليگرام»: the supervisors, or a role granted just this button. */
export function canUnlinkTelegram(principal: AuthPrincipal): boolean {
  return oversees(principal) || hasPermission(principal, "students.telegram.unlink");
}

export async function requireAnyPermissionPrincipal(
  req: NextRequest,
  permissions: string[],
): Promise<AuthPrincipal | NextResponse> {
  const principal = await getAuthPrincipal(req);
  if (!principal) return unauthorizedResponse();
  return permissions.some((permission) => hasPermission(principal, permission))
    ? principal
    : forbiddenResponse();
}

export function unauthorizedResponse() {
  return NextResponse.json({ error: 'يجب تسجيل الدخول أولاً.' }, { status: 401 });
}

export function forbiddenResponse() {
  return NextResponse.json({ error: 'ليست لديك صلاحية لتنفيذ هذه العملية.' }, { status: 403 });
}

export async function requireAuth(req: NextRequest): Promise<NextResponse | null> {
  const principal = await getAuthPrincipal(req);
  return principal ? null : unauthorizedResponse();
}

export async function requirePermission(req: NextRequest, permission: string): Promise<NextResponse | null> {
  const principal = await getAuthPrincipal(req);
  if (!principal) return unauthorizedResponse();
  return hasPermission(principal, permission) ? null : forbiddenResponse();
}

export async function requirePermissionPrincipal(req: NextRequest, permission: string): Promise<AuthPrincipal | NextResponse> {
  const principal = await getAuthPrincipal(req);
  if (!principal) return unauthorizedResponse();
  return hasPermission(principal, permission) ? principal : forbiddenResponse();
}

export async function requireAnyPermission(req: NextRequest, permissions: string[]): Promise<NextResponse | null> {
  const principal = await getAuthPrincipal(req);
  if (!principal) return unauthorizedResponse();
  return permissions.some((permission) => hasPermission(principal, permission)) ? null : forbiddenResponse();
}
