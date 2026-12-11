import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { accessSummary, AGENT_SCOPE_IDS, grantsWrite, WRITE_MAX_DAYS } from "../../../../lib/agent-access";
import { checkPassword } from "../../../../lib/agent-access-route";
import { AGENT_SCOPES, appOrigin, checkAuthorizeRequest, chosenScopes, errorRedirect, successRedirect } from "../../../../lib/agent-oauth";
import { approveAuthorization, findClient } from "../../../../lib/agent-oauth-store";
import { recordActivitySafely } from "../../../../lib/activity-recorder";
import { getAuthenticatedSession } from "../../../../lib/auth";
import { getPrisma } from "../../../../lib/prisma";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const noStore = { "Cache-Control": "private, no-store" };

async function check(request: Request, query: string) {
  const params = new URLSearchParams(query);
  const client = await findClient(getPrisma(), params.get("client_id") ?? "");
  return checkAuthorizeRequest(params, client, appOrigin(request));
}

function returnHost(redirectUri: string) {
  try {
    const url = new URL(redirectUri);
    return url.host || `${url.protocol}//`;
  } catch {
    return redirectUri;
  }
}

/**
 * What the consent page shows: which app is asking, whether the operator registered it or it named
 * itself, where the browser goes back to, and what it asked for. Nothing is granted here.
 */
export async function GET(request: Request) {
  const session = await getAuthenticatedSession(await headers());
  if (!session?.user.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: noStore });
  const result = await check(request, new URL(request.url).search);
  if (!result.ok) return NextResponse.json({ error: result.message, redirect: result.redirect }, { status: 400, headers: noStore });
  const { client, scopes, scopesRequested, redirectUri } = result.request;
  // Summaries are part of reading, so they are offered whenever reading is.
  const offered = AGENT_SCOPE_IDS.filter((scope) => scopes.includes(scope) || (scope === "reports:read" && scopes.includes("ledger:read")));
  return NextResponse.json({
    client: { name: client.name, verified: client.registration === "operator", returnsTo: returnHost(redirectUri) },
    scopes: offered.map((scope) => ({ id: scope, label: AGENT_SCOPES[scope] })),
    // Writing is never ticked for an app that didn't ask for it by name.
    selected: scopesRequested ? scopes : scopes.filter((scope) => scope !== "ledger:write"),
    writeDays: WRITE_MAX_DAYS,
    account: session.user.email,
  }, { headers: noStore });
}

const decisionSchema = z.object({
  query: z.string().max(4_000),
  decision: z.enum(["approve", "deny"]),
  scopes: z.array(z.string().max(32)).max(AGENT_SCOPE_IDS.length).optional(),
  password: z.string().max(128).optional(),
});

/**
 * The user's answer on the consent page. Approval grants what the user ticked (never more than the
 * app asked for) and issues a one-time code; either way the browser goes back to the app. Writing
 * access needs the account password and ends after 90 days.
 */
export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin || origin !== new URL(request.url).origin) return NextResponse.json({ error: "Invalid request origin." }, { status: 403, headers: noStore });
  const requestHeaders = await headers();
  const session = await getAuthenticatedSession(requestHeaders);
  if (!session?.user.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: noStore });
  const parsed = decisionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: noStore });
  const result = await check(request, parsed.data.query);
  if (!result.ok) return NextResponse.json({ error: result.message, redirect: result.redirect }, { status: 400, headers: noStore });
  const { client, redirectUri, state } = result.request;
  if (parsed.data.decision === "deny") {
    return NextResponse.json({ redirect: errorRedirect(redirectUri, "access_denied", "The user declined.", state) }, { headers: noStore });
  }
  const scopes = chosenScopes(result.request.scopes, parsed.data.scopes);
  if (!scopes) return NextResponse.json({ error: "Choose at least one thing this app may do. Changing entries also needs reading the whole ledger." }, { status: 400, headers: noStore });
  if (grantsWrite(scopes)) {
    const password = await checkPassword(session.user.id, requestHeaders, parsed.data.password);
    if (!password.ok) return NextResponse.json(password.body, { status: password.status, headers: noStore });
  }
  const code = await approveAuthorization(getPrisma(), session.user.id, { ...result.request, scopes });
  await recordActivitySafely(session.user.id, {
    action: "agent.connected", area: "security", title: `Connected ${client.name}`,
    subject: `${accessSummary(scopes)}${client.registration === "operator" ? "" : " · app registered itself"}${grantsWrite(scopes) ? ` · writing ends after ${WRITE_MAX_DAYS} days` : ""}`,
  });
  return NextResponse.json({ redirect: successRedirect(redirectUri, code, state, appOrigin(request)) }, { headers: noStore });
}
