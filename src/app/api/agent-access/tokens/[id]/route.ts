import { z } from "zod";
import { accessSummary, AGENT_SCOPE_IDS, TOKEN_NAME_MAX } from "../../../../../lib/agent-access";
import { listConnections } from "../../../../../lib/agent-oauth-store";
import { checkPassword, json, readJson, requireUser } from "../../../../../lib/agent-access-route";
import { findToken, planTokenUpdate, TokenError, updateToken } from "../../../../../lib/agent-token-store";
import { recordActivitySafely } from "../../../../../lib/activity-recorder";
import { getPrisma } from "../../../../../lib/prisma";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const updateSchema = z.object({
  name: z.string().max(TOKEN_NAME_MAX * 2).optional(),
  scopes: z.array(z.enum(AGENT_SCOPE_IDS as [string, ...string[]])).min(1).max(AGENT_SCOPE_IDS.length).optional(),
  expiresInDays: z.number().int().positive().nullable().optional(),
  password: z.string().max(128).optional(),
}).strict();

/** Renames a token or changes its access or expiry. The value itself stays the same. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser(request, { mutating: true });
  if ("response" in user) return user.response;
  const parsed = updateSchema.safeParse(await readJson(request));
  if (!parsed.success) return json({ error: "Invalid request." }, 400);
  const db = getPrisma();
  const id = (await params).id;
  const current = await findToken(db, user.userId, id);
  if (!current) return json({ error: "That token was deleted." }, 404);
  try {
    const plan = planTokenUpdate(current, parsed.data);
    if (plan.needsPassword) {
      const password = await checkPassword(user.userId, user.headers, parsed.data.password);
      if (!password.ok) return json(password.body, password.status);
    }
    if (plan.changed) {
      if (!await updateToken(db, user.userId, id, plan.data)) return json({ error: "That token was deleted." }, 404);
      await recordActivitySafely(user.userId, {
        action: "agent.token_updated", area: "security", title: `Changed agent token “${plan.data.name}”`,
        subject: `${accessSummary(plan.data.scopes)} · ${plan.data.expiresAt ? `expires ${plan.data.expiresAt.toISOString().slice(0, 10)}` : "never expires"}`,
      });
    }
    return json({ connection: (await listConnections(db, user.userId)).find((item) => item.id === id) });
  } catch (error) {
    if (error instanceof TokenError) return json({ error: error.message }, error.status);
    throw error;
  }
}
