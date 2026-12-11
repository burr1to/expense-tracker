import { z } from "zod";
import { listConnections, revokeConnection } from "../../../lib/agent-oauth-store";
import { json, readJson, requireUser } from "../../../lib/agent-access-route";
import { recordActivitySafely } from "../../../lib/activity-recorder";
import { getPrisma } from "../../../lib/prisma";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Every app and personal token that can reach the user's ledger, for Settings → Agent access. */
export async function GET(request: Request) {
  const user = await requireUser(request, { mutating: false });
  if ("response" in user) return user.response;
  return json({ connections: await listConnections(getPrisma(), user.userId) });
}

const revokeSchema = z.object({ id: z.string().min(1).max(64) });

/** Disconnects an app or deletes a token: it stops working on its next request. */
export async function DELETE(request: Request) {
  const user = await requireUser(request, { mutating: true });
  if ("response" in user) return user.response;
  const parsed = revokeSchema.safeParse(await readJson(request));
  if (!parsed.success) return json({ error: "Invalid request." }, 400);
  const name = await revokeConnection(getPrisma(), user.userId, parsed.data.id);
  if (!name) return json({ error: "That access was already removed." }, 404);
  await recordActivitySafely(user.userId, { action: "agent.disconnected", area: "security", title: `Removed agent access for ${name}` });
  return json({ ok: true });
}
