import "server-only";

import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { recordActivitySafely } from "./activity-recorder";
import { auth, getAuthenticatedSession } from "./auth";
import { getPrisma } from "./prisma";

/** Shared plumbing for the Settings → Agent access routes, which only a signed-in browser may call. */

export const noStore = { "Cache-Control": "private, no-store" };

export function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

/** The signed-in user for a same-site request, or the response to send instead. */
export async function requireUser(request: Request, { mutating }: { mutating: boolean }) {
  if (mutating) {
    // Cookies ride along on cross-site requests; refuse them so another site can't mint tokens.
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return { response: json({ error: "Invalid request origin." }, 403) } as const;
  }
  const requestHeaders = await headers();
  const session = await getAuthenticatedSession(requestHeaders);
  if (!session?.user.id) return { response: json({ error: "Unauthorized" }, 401) } as const;
  return { userId: session.user.id, headers: requestHeaders } as const;
}

/** Wrong passwords allowed per user in the window before writing access is refused for a while. */
export const PASSWORD_ATTEMPTS = 5;
export const PASSWORD_WINDOW_MINUTES = 15;
const PASSWORD_FAILED = "agent.password_failed";

async function passwordMatches(requestHeaders: Headers, password: string) {
  try {
    await auth.api.verifyPassword({ body: { password }, headers: requestHeaders });
    return true;
  } catch {
    return false;
  }
}

/**
 * Confirms the account password before granting writing access. Server-side calls skip
 * better-auth's own rate limit, so failures are counted here, per user, and each one is written
 * to Logs where the owner can see it: a stolen session can't be used to guess the password.
 */
export async function checkPassword(userId: string, requestHeaders: Headers, password: string | undefined) {
  if (!password) return { ok: false, status: 403, body: PASSWORD_REQUIRED } as const;
  const since = new Date(Date.now() - PASSWORD_WINDOW_MINUTES * 60_000);
  const failures = await getPrisma().activityLog.count({ where: { userId, action: PASSWORD_FAILED, createdAt: { gte: since } } });
  if (failures >= PASSWORD_ATTEMPTS) return { ok: false, status: 429, body: PASSWORD_LOCKED } as const;
  if (await passwordMatches(requestHeaders, password)) return { ok: true } as const;
  await recordActivitySafely(userId, { action: PASSWORD_FAILED, area: "security", title: "Wrong password while giving an agent writing access" });
  return { ok: false, status: 403, body: PASSWORD_WRONG } as const;
}

export const PASSWORD_REQUIRED = { error: "Enter your password to give an agent writing access.", needsPassword: true } as const;
export const PASSWORD_WRONG = { error: "That password didn’t match.", needsPassword: true } as const;
export const PASSWORD_LOCKED = { error: `Too many wrong passwords. Try again in ${PASSWORD_WINDOW_MINUTES} minutes.`, needsPassword: true } as const;

export async function readJson(request: Request) {
  return request.json().catch(() => null);
}
