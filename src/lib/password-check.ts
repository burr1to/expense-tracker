import "server-only";

import { auth } from "./auth";
import { getPrisma } from "./prisma";

/**
 * Every place that asks for the account password again (agent writing access, backup restore,
 * unlocking the app) goes through here. Server-side `auth.api.verifyPassword` calls skip
 * better-auth's own rate limit, so attempts are counted per user, across all of these, and each
 * wrong password is written to Logs where the owner can see it.
 *
 * An attempt is written down *before* the password is checked, then counted. Parallel guesses
 * therefore each see every attempt reserved ahead of them, and at most PASSWORD_ATTEMPTS of them
 * are ever checked in one window. A right password removes its own reservation.
 */
export const PASSWORD_ATTEMPTS = 5;
export const PASSWORD_WINDOW_MINUTES = 15;
export const PASSWORD_FAILED = "password.failed";
/** The name earlier versions logged failures under; still counted so an upgrade can't reset a lock. */
const LEGACY_PASSWORD_FAILED = "agent.password_failed";

export type PasswordCheck = { ok: true } | { ok: false; reason: "wrong" | "locked" };

async function passwordMatches(requestHeaders: Headers, password: string) {
  try {
    await auth.api.verifyPassword({ body: { password }, headers: requestHeaders });
    return true;
  } catch {
    return false;
  }
}

export async function confirmPassword(userId: string, requestHeaders: Headers, password: string, title: string): Promise<PasswordCheck> {
  const db = getPrisma();
  // Written directly, not through recordActivity: if the attempt can't be recorded it isn't checked.
  const reservation = await db.activityLog.create({ data: { userId, action: PASSWORD_FAILED, area: "security", title }, select: { id: true } });
  const since = new Date(Date.now() - PASSWORD_WINDOW_MINUTES * 60_000);
  const attempts = await db.activityLog.count({ where: { userId, action: { in: [PASSWORD_FAILED, LEGACY_PASSWORD_FAILED] }, createdAt: { gte: since } } });
  if (attempts > PASSWORD_ATTEMPTS) {
    // Refused without checking: this was not a wrong password, so it leaves no failure behind.
    await db.activityLog.deleteMany({ where: { id: reservation.id, userId } });
    return { ok: false, reason: "locked" };
  }
  if (await passwordMatches(requestHeaders, password)) {
    await db.activityLog.deleteMany({ where: { id: reservation.id, userId } });
    return { ok: true };
  }
  return { ok: false, reason: "wrong" };
}

export const TOO_MANY_ATTEMPTS_MESSAGE = `Too many wrong passwords. Try again in ${PASSWORD_WINDOW_MINUTES} minutes.`;
