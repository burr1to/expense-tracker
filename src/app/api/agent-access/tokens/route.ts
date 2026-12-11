import { z } from "zod";
import { accessSummary, AGENT_SCOPE_IDS, TOKEN_NAME_MAX } from "../../../../lib/agent-access";
import { listConnections } from "../../../../lib/agent-oauth-store";
import { checkPassword, json, readJson, requireUser } from "../../../../lib/agent-access-route";
import { createToken, planNewToken, TokenError } from "../../../../lib/agent-token-store";
import { recordActivitySafely } from "../../../../lib/activity-recorder";
import { getPrisma } from "../../../../lib/prisma";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const createSchema = z.object({
  name: z.string().max(TOKEN_NAME_MAX * 2),
  scopes: z.array(z.enum(AGENT_SCOPE_IDS as [string, ...string[]])).min(1).max(AGENT_SCOPE_IDS.length),
  expiresInDays: z.number().int().positive().nullable(),
  password: z.string().max(128).optional(),
}).strict();

/** Creates a personal access token. The value is in this response only; just its hash is kept. */
export async function POST(request: Request) {
  const user = await requireUser(request, { mutating: true });
  if ("response" in user) return user.response;
  const parsed = createSchema.safeParse(await readJson(request));
  if (!parsed.success) return json({ error: "Invalid request." }, 400);
  try {
    const plan = planNewToken(parsed.data);
    if (plan.needsPassword) {
      const password = await checkPassword(user.userId, user.headers, parsed.data.password);
      if (!password.ok) return json(password.body, password.status);
    }
    const db = getPrisma();
    const created = await createToken(db, user.userId, plan.data);
    await recordActivitySafely(user.userId, {
      action: "agent.token_created", area: "security", title: `Created agent token “${plan.data.name}”`,
      subject: `${accessSummary(plan.data.scopes)} · ${plan.data.expiresAt ? `expires ${plan.data.expiresAt.toISOString().slice(0, 10)}` : "never expires"}`,
    });
    const connection = (await listConnections(db, user.userId)).find((item) => item.id === created.id);
    return json({ token: created.token, connection }, 201);
  } catch (error) {
    if (error instanceof TokenError) return json({ error: error.message }, error.status);
    throw error;
  }
}
