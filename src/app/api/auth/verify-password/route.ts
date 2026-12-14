import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedSession } from "../../../../lib/auth";
import { confirmPassword, TOO_MANY_ATTEMPTS_MESSAGE } from "../../../../lib/password-check";

export async function POST(request: Request) {
  const parsed = z.object({ password: z.string().min(1).max(128) }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Password did not match." }, { status: 400 });
  const requestHeaders = await headers();
  const session = await getAuthenticatedSession(requestHeaders);
  if (!session?.user.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const result = await confirmPassword(session.user.id, requestHeaders, parsed.data.password, "Wrong password while unlocking the app");
  if (result.ok) return NextResponse.json({ ok: true });
  if (result.reason === "locked") return NextResponse.json({ error: TOO_MANY_ATTEMPTS_MESSAGE }, { status: 429 });
  return NextResponse.json({ error: "Password did not match." }, { status: 401 });
}
