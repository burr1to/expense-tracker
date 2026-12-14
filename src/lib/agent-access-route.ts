import "server-only";

import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { getAuthenticatedSession } from "./auth";
import { confirmPassword, TOO_MANY_ATTEMPTS_MESSAGE } from "./password-check";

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

/**
 * Confirms the account password before granting writing access. Attempts are limited and logged
 * by confirmPassword, shared with every other place that asks for the password.
 */
export async function checkPassword(userId: string, requestHeaders: Headers, password: string | undefined) {
  if (!password) return { ok: false, status: 403, body: PASSWORD_REQUIRED } as const;
  const result = await confirmPassword(userId, requestHeaders, password, "Wrong password while giving an agent writing access");
  if (result.ok) return { ok: true } as const;
  return result.reason === "locked" ? { ok: false, status: 429, body: PASSWORD_LOCKED } as const : { ok: false, status: 403, body: PASSWORD_WRONG } as const;
}

export const PASSWORD_REQUIRED = { error: "Enter your password to give an agent writing access.", needsPassword: true } as const;
export const PASSWORD_WRONG = { error: "That password didn’t match.", needsPassword: true } as const;
export const PASSWORD_LOCKED = { error: TOO_MANY_ATTEMPTS_MESSAGE, needsPassword: true } as const;

export async function readJson(request: Request) {
  return request.json().catch(() => null);
}
