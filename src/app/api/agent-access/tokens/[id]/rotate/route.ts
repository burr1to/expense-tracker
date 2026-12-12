import { z } from "zod";
import { grantsWrite } from "../../../../../../lib/agent-access";
import { listConnections } from "../../../../../../lib/agent-oauth-store";
import { checkPassword, json, readJson, requireUser } from "../../../../../../lib/agent-access-route";
import { findToken, rotateToken } from "../../../../../../lib/agent-token-store";
import { recordActivitySafely } from "../../../../../../lib/activity-recorder";
import { getPrisma } from "../../../../../../lib/prisma";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const rotateSchema = z.object({ password: z.string().max(128).optional() }).strict();

/** Replaces a token's value with a new one, for a leaked or lost token. The old value stops working at once. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser(request, { mutating: true });
  if ("response" in user) return user.response;
  const parsed = rotateSchema.safeParse((await readJson(request)) ?? {});
  if (!parsed.success) return json({ error: "Invalid request." }, 400);
  const db = getPrisma();
  const id = (await params).id;
  const current = await findToken(db, user.userId, id);
  if (!current) return json({ error: "That token was deleted." }, 404);
  if (current.expiresAt && current.expiresAt <= new Date()) return json({ error: "This token has expired. Create a new one instead." }, 409);
  if (grantsWrite(current.scopes)) {
    const password = await checkPassword(user.userId, user.headers, parsed.data.password);
    if (!password.ok) return json(password.body, password.status);
  }
  const token = await rotateToken(db, user.userId, id);
  if (!token) return json({ error: "This token can’t be replaced. Create a new one instead." }, 409);
  await recordActivitySafely(user.userId, { action: "agent.token_rotated", area: "security", title: `Replaced the value of agent token “${current.name}”` });
  return json({ token, connection: (await listConnections(db, user.userId)).find((item) => item.id === id) });
}
