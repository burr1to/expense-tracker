import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { checkRegistration, hashSecret, newSecret } from "../../../../lib/agent-oauth";
import { clientAddress } from "../../../../lib/client-address";
import { corsPreflight, withCors } from "../../../../lib/oauth-cors";
import { getPrisma } from "../../../../lib/prisma";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Registrations one address may make per hour, and all addresses together. The overall cap only
 * bounds table growth, so it sits far above what one address may do: filling it takes a hundred
 * distinct addresses, each held to its own limit.
 */
export const REGISTRATIONS_PER_ADDRESS_PER_HOUR = 10;
export const REGISTRATIONS_PER_HOUR = 1000;
/** A self-registered app that no one connected within this many days is removed. */
export const UNUSED_CLIENT_DAYS = 30;

const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };

function registrationError(error: string, description: string, status = 400) {
  return withCors(NextResponse.json({ error, error_description: description }, { status, headers: noStore }));
}


/**
 * RFC 7591 dynamic client registration, so MCP clients such as Claude, ChatGPT, Cursor or VS Code
 * can connect without anyone running the operator script. Registering grants nothing: every
 * connection still needs the user's approval on the consent screen, which shows that the app
 * named itself. Public clients (token_endpoint_auth_method "none") get no secret and rely on PKCE.
 */
export async function POST(request: Request) {
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) return registrationError("invalid_client_metadata", "Send the client metadata as application/json.");
  const checked = checkRegistration(await request.json().catch(() => null));
  if (!checked.ok) return registrationError(checked.error, checked.message);

  const db = getPrisma();
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const addressHash = hashSecret(`oauth-register:${clientAddress(request)}`);
  const [fromAddress, overall] = await Promise.all([
    db.oAuthClient.count({ where: { registration: "dynamic", registeredFromHash: addressHash, createdAt: { gte: hourAgo } } }),
    db.oAuthClient.count({ where: { registration: "dynamic", createdAt: { gte: hourAgo } } }),
  ]);
  if (fromAddress >= REGISTRATIONS_PER_ADDRESS_PER_HOUR || overall >= REGISTRATIONS_PER_HOUR) {
    const response = registrationError("temporarily_unavailable", "Too many registrations. Try again in an hour.", 429);
    response.headers.set("Retry-After", "3600");
    return response;
  }
  // Housekeeping: drop self-registered apps nobody ever connected.
  await db.oAuthClient.deleteMany({ where: { registration: "dynamic", createdAt: { lt: new Date(Date.now() - UNUSED_CLIENT_DAYS * 86_400_000) }, grants: { none: {} } } }).catch(() => undefined);

  const { name, redirectUris, authMethod, scopes } = checked.request;
  const clientId = `syr_client_${randomBytes(12).toString("base64url")}`;
  const clientSecret = authMethod === "none" ? null : newSecret("syr_cs");
  const client = await db.oAuthClient.create({
    data: { clientId, name, clientSecretHash: clientSecret ? hashSecret(clientSecret) : null, redirectUris, scopes, registration: "dynamic", registeredFromHash: addressHash },
    select: { createdAt: true },
  });
  return withCors(NextResponse.json({
    client_id: clientId,
    client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: authMethod,
    scope: scopes.join(" "),
  }, { status: 201, headers: noStore }));
}

export const OPTIONS = corsPreflight;
