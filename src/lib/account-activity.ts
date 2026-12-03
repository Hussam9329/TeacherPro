/**
 * «آخر دخول · آخر عملية» on the account cards, read from the audit log
 * (every login and operation is written there with its user id). Shared by
 * the activity route and the accounts page.
 */

export const LOGIN_SUCCESS_ACTION = "نجاح تسجيل دخول";

/** An active account with no trace for this many days counts as unused. */
export const STALE_ACCOUNT_DAYS = 30;

export interface AccountActivity {
  /** ISO time of the last successful login, or null. */
  lastLoginAt: string | null;
  /** ISO time of the last logged operation of any kind, or null. */
  lastActivityAt: string | null;
}

/** The latest trace the account left: a login or any other operation. */
export function lastAccountTrace(activity: AccountActivity | null | undefined): number | null {
  const times = [activity?.lastLoginAt, activity?.lastActivityAt]
    .map((value) => (value ? Date.parse(value) : NaN))
    .filter((value) => Number.isFinite(value));
  return times.length ? Math.max(...times) : null;
}

/**
 * An active account that left no trace in the last STALE_ACCOUNT_DAYS days
 * (or never). Disabled accounts are already closed, so they never count.
 */
export function isStaleAccount(
  active: boolean,
  activity: AccountActivity | null | undefined,
  now = Date.now(),
): boolean {
  if (!active) return false;
  const last = lastAccountTrace(activity);
  return last === null || now - last > STALE_ACCOUNT_DAYS * 24 * 60 * 60 * 1000;
}
