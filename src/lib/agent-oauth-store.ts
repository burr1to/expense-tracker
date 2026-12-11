import type { PrismaClient } from "../generated/prisma/client";
import { effectiveScopes, expiresAtFor, grantsWrite, isPersonalToken, normalizeScopes, WRITE_MAX_DAYS } from "./agent-access";
import {
  ACCESS_TOKEN_TTL_SECONDS, CODE_TTL_SECONDS, REFRESH_TOKEN_TTL_SECONDS, hashSecret, IGNORED_SCOPES, isAgentScope, newSecret, pkceMatches, secretMatches,
  type AgentScope, type AuthorizeRequest, type ClientCredentials,
} from "./agent-oauth";

type Db = PrismaClient;

export class OAuthError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export async function findClient(db: Db, clientId: string) {
  return db.oAuthClient.findUnique({ where: { clientId }, select: { id: true, clientId: true, name: true, redirectUris: true, scopes: true, disabled: true, registration: true, clientSecretHash: true } });
}

/**
 * Confirms who is calling the token or revocation endpoint. A confidential client must present
 * its secret; a public client (registered with token_endpoint_auth_method "none") presents only
 * its id and is held to PKCE and refresh-token rotation instead. Unknown clients and wrong
 * secrets fail the same way.
 */
export async function authenticateClient(db: Db, credentials: ClientCredentials | null) {
  const client = credentials ? await findClient(db, credentials.clientId) : null;
  const authenticated = client && !client.disabled && credentials && (client.clientSecretHash === null
    ? credentials.clientSecret === null
    : credentials.clientSecret !== null && secretMatches(credentials.clientSecret, client.clientSecretHash));
  if (!authenticated) throw new OAuthError("invalid_client", "Client authentication failed.", 401);
  return client;
}

/** Granting writes ends after WRITE_MAX_DAYS; the user reconnects the app to keep going. */
export function grantExpiry(scopes: readonly string[], now = new Date()) {
  return grantsWrite(scopes) ? expiresAtFor(WRITE_MAX_DAYS, now) : null;
}

const isPast = (date: Date | null | undefined) => Boolean(date && date.getTime() <= Date.now());

/** Records the user's approval and returns a one-time code for the client. */
export async function approveAuthorization(db: Db, userId: string, request: AuthorizeRequest) {
  const code = newSecret("syr_code");
  const expiresAt = grantExpiry(request.scopes);
  await db.$transaction(async (tx) => {
    const grant = await tx.oAuthGrant.upsert({
      where: { userId_clientId: { userId, clientId: request.client.id } },
      create: { userId, kind: "oauth", clientId: request.client.id, scopes: request.scopes, expiresAt },
      update: { scopes: request.scopes, expiresAt, revokedAt: null },
      select: { id: true },
    });
    await tx.oAuthCode.create({
      data: {
        codeHash: hashSecret(code), grantId: grant.id, redirectUri: request.redirectUri, codeChallenge: request.codeChallenge,
        scopes: request.scopes, resource: request.resource, expiresAt: new Date(Date.now() + CODE_TTL_SECONDS * 1000),
      },
    });
  });
  return code;
}

/** Issues a token pair. Neither token outlives the grant, so a 90-day write grant really ends at 90 days. */
async function issueTokens(tx: Parameters<Parameters<Db["$transaction"]>[0]>[0], grant: { id: string; expiresAt: Date | null }, scopes: string[], resource: string): Promise<TokenResponse> {
  const accessToken = newSecret("syr_at");
  const refreshToken = newSecret("syr_rt");
  const now = Date.now();
  const cap = grant.expiresAt?.getTime() ?? Infinity;
  const accessExpiresAt = Math.min(now + ACCESS_TOKEN_TTL_SECONDS * 1000, cap);
  await tx.oAuthToken.create({
    data: {
      grantId: grant.id, scopes, resource, accessTokenHash: hashSecret(accessToken), refreshTokenHash: hashSecret(refreshToken),
      accessExpiresAt: new Date(accessExpiresAt), refreshExpiresAt: new Date(Math.min(now + REFRESH_TOKEN_TTL_SECONDS * 1000, cap)),
    },
  });
  return { access_token: accessToken, token_type: "Bearer", expires_in: Math.max(1, Math.floor((accessExpiresAt - now) / 1000)), refresh_token: refreshToken, scope: scopes.join(" ") };
}

export async function exchangeCode(db: Db, clientId: string, input: { code: string; redirectUri: string; codeVerifier: string; resource: string | null }) {
  const outcome = await db.$transaction(async (tx) => {
    const code = await tx.oAuthCode.findUnique({ where: { codeHash: hashSecret(input.code) }, include: { grant: { select: { id: true, clientId: true, revokedAt: true, expiresAt: true } } } });
    if (!code || code.grant.clientId !== clientId) return { error: new OAuthError("invalid_grant", "The authorization code is not valid.") };
    // A replayed code means it leaked: revoke the tokens it produced (RFC 6749 §4.1.2).
    if (code.usedAt) {
      await tx.oAuthToken.updateMany({ where: { grantId: code.grantId, createdAt: { gte: code.createdAt }, revokedAt: null }, data: { revokedAt: new Date() } });
      return { error: new OAuthError("invalid_grant", "The authorization code was already used.") };
    }
    const claimed = await tx.oAuthCode.updateMany({ where: { id: code.id, usedAt: null }, data: { usedAt: new Date() } });
    if (claimed.count !== 1) return { error: new OAuthError("invalid_grant", "The authorization code was already used.") };
    if (code.expiresAt < new Date() || code.grant.revokedAt || isPast(code.grant.expiresAt)) return { error: new OAuthError("invalid_grant", "The authorization code has expired.") };
    if (code.redirectUri !== input.redirectUri) return { error: new OAuthError("invalid_grant", "redirect_uri does not match the authorization request.") };
    if (!pkceMatches(input.codeVerifier, code.codeChallenge)) return { error: new OAuthError("invalid_grant", "PKCE verification failed.") };
    if (input.resource && input.resource !== code.resource) return { error: new OAuthError("invalid_target", "Unknown resource.") };
    return { tokens: await issueTokens(tx, code.grant, code.scopes, code.resource) };
  });
  // Failed checks still commit the code's use and any revocation, so errors leave the transaction as values.
  if ("error" in outcome && outcome.error) throw outcome.error;
  return outcome.tokens!;
}

/** Rotates a refresh token. Presenting one that was already rotated revokes the grant, since only a thief would still hold it. */
export async function refreshTokens(db: Db, clientId: string, input: { refreshToken: string; scope: string | null }) {
  const outcome = await db.$transaction(async (tx) => {
    const token = await tx.oAuthToken.findUnique({ where: { refreshTokenHash: hashSecret(input.refreshToken) }, include: { grant: { select: { id: true, clientId: true, revokedAt: true, scopes: true, expiresAt: true } } } });
    if (!token || token.grant.clientId !== clientId) return { error: new OAuthError("invalid_grant", "The refresh token is not valid.") };
    if (token.rotatedAt) {
      const now = new Date();
      await tx.oAuthGrant.update({ where: { id: token.grantId }, data: { revokedAt: now } });
      await tx.oAuthToken.updateMany({ where: { grantId: token.grantId, revokedAt: null }, data: { revokedAt: now } });
      return { error: new OAuthError("invalid_grant", "The refresh token was already used. Reconnect the app.") };
    }
    if (token.revokedAt || token.grant.revokedAt || token.refreshExpiresAt < new Date()) return { error: new OAuthError("invalid_grant", "The refresh token has expired or was revoked.") };
    if (isPast(token.grant.expiresAt)) return { error: new OAuthError("invalid_grant", "This connection has expired. Reconnect the app.") };
    // A refresh may narrow scope, never widen it, and never past what the user still allows.
    const current = token.scopes.filter((scope) => effectiveScopes(token.grant.scopes).includes(scope as AgentScope));
    // Words that aren't ledger scopes are ignored here as on the authorize step.
    const asked = (input.scope ?? "").split(/\s+/).filter((word) => word && !IGNORED_SCOPES.has(word) && isAgentScope(word));
    // Narrowing ledger:read to reports:read is still narrowing.
    const covered = effectiveScopes(current);
    if (asked.some((scope) => !covered.includes(scope as AgentScope))) return { error: new OAuthError("invalid_scope", "A refresh cannot add scopes.") };
    const wanted = asked.length ? normalizeScopes(asked) : current;
    const claimed = await tx.oAuthToken.updateMany({ where: { id: token.id, rotatedAt: null }, data: { rotatedAt: new Date(), revokedAt: new Date() } });
    if (claimed.count !== 1) return { error: new OAuthError("invalid_grant", "The refresh token was already used.") };
    return { tokens: await issueTokens(tx, token.grant, wanted, token.resource) };
  });
  // Reuse detection must commit its revocation, so errors are returned out of the transaction and thrown here.
  if ("error" in outcome && outcome.error) throw outcome.error;
  return outcome.tokens!;
}

/** RFC 7009: revokes the token's whole grant chain for refresh tokens, or just the access token. Unknown tokens succeed silently. */
export async function revokeToken(db: Db, clientId: string, value: string) {
  const hash = hashSecret(value);
  const token = await db.oAuthToken.findFirst({ where: { OR: [{ accessTokenHash: hash }, { refreshTokenHash: hash }] }, select: { id: true, grantId: true, refreshTokenHash: true, grant: { select: { clientId: true } } } });
  if (!token || token.grant.clientId !== clientId) return;
  const now = new Date();
  if (token.refreshTokenHash !== hash) {
    await db.oAuthToken.update({ where: { id: token.id }, data: { revokedAt: now } });
    return;
  }
  // An app disconnecting itself ends the whole grant, so Settings no longer lists it as connected.
  await db.oAuthGrant.updateMany({ where: { id: token.grantId, revokedAt: null }, data: { revokedAt: now } });
  await db.oAuthToken.updateMany({ where: { grantId: token.grantId, revokedAt: null }, data: { revokedAt: now } });
}

export interface AgentPrincipal {
  userId: string;
  grantId: string;
  /** The app's name, or the user's label for a personal token. Shown in Logs next to every change. */
  clientName: string;
  kind: "oauth" | "token";
  /** What the connection may call, with ledger:read expanded to include reports:read. */
  scopes: AgentScope[];
}

const LAST_USED_GRANULARITY_MS = 5 * 60 * 1000;

async function touchGrant(db: Db, grant: { id: string; lastUsedAt: Date | null }) {
  if (!grant.lastUsedAt || Date.now() - grant.lastUsedAt.getTime() > LAST_USED_GRANULARITY_MS) {
    await db.oAuthGrant.update({ where: { id: grant.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  }
}

/**
 * Resolves a bearer value for the MCP resource: a personal access token from Settings
 * (syr_pat_…) or an OAuth access token issued for this resource. Null when it is unknown,
 * expired, revoked or for another resource.
 */
export async function authenticateAccessToken(db: Db, bearer: string, resource: string): Promise<AgentPrincipal | null> {
  if (isPersonalToken(bearer)) {
    const grant = await db.oAuthGrant.findUnique({
      where: { tokenHash: hashSecret(bearer) },
      select: { id: true, kind: true, userId: true, name: true, scopes: true, expiresAt: true, revokedAt: true, lastUsedAt: true },
    });
    if (!grant || grant.kind !== "token" || grant.revokedAt || isPast(grant.expiresAt)) return null;
    await touchGrant(db, grant);
    return { userId: grant.userId, grantId: grant.id, clientName: grant.name ?? "Personal token", kind: "token", scopes: effectiveScopes(grant.scopes) };
  }
  const token = await db.oAuthToken.findUnique({
    where: { accessTokenHash: hashSecret(bearer) },
    select: { scopes: true, resource: true, accessExpiresAt: true, revokedAt: true, grant: { select: { id: true, userId: true, scopes: true, revokedAt: true, expiresAt: true, lastUsedAt: true, client: { select: { name: true, disabled: true } } } } },
  });
  if (!token || token.revokedAt || token.accessExpiresAt < new Date() || token.resource !== resource) return null;
  if (token.grant.revokedAt || isPast(token.grant.expiresAt) || !token.grant.client || token.grant.client.disabled) return null;
  await touchGrant(db, token.grant);
  return {
    userId: token.grant.userId,
    grantId: token.grant.id,
    clientName: token.grant.client.name,
    kind: "oauth",
    // Limited to what the user still allows; a grant for ledger:read also covers a token narrowed to reports:read.
    scopes: effectiveScopes(token.scopes.filter((scope): scope is AgentScope => isAgentScope(scope) && effectiveScopes(token.grant.scopes).includes(scope))),
  };
}

export interface Connection {
  id: string;
  kind: "oauth" | "token";
  name: string;
  scopes: string[];
  /** For apps: whether the operator registered it, rather than the app naming itself. */
  verified: boolean;
  tokenHint: string | null;
  connectedAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/** Every app and personal token that can reach the user's ledger, for Settings. Expired ones stay listed until removed. */
export async function listConnections(db: Db, userId: string): Promise<Connection[]> {
  const grants = await db.oAuthGrant.findMany({
    where: { userId, revokedAt: null },
    orderBy: { createdAt: "asc" },
    select: { id: true, kind: true, name: true, scopes: true, tokenHint: true, createdAt: true, lastUsedAt: true, expiresAt: true, client: { select: { name: true, registration: true } } },
  });
  return grants.map((grant) => ({
    id: grant.id,
    kind: grant.kind === "token" ? "token" : "oauth",
    name: grant.client?.name ?? grant.name ?? "Personal token",
    scopes: grant.scopes,
    verified: grant.kind === "oauth" && grant.client?.registration === "operator",
    tokenHint: grant.tokenHint,
    connectedAt: grant.createdAt.toISOString(),
    lastUsedAt: grant.lastUsedAt?.toISOString() ?? null,
    expiresAt: grant.expiresAt?.toISOString() ?? null,
  }));
}

export async function revokeConnection(db: Db, userId: string, grantId: string) {
  const now = new Date();
  return db.$transaction(async (tx) => {
    const updated = await tx.oAuthGrant.updateMany({ where: { id: grantId, userId, revokedAt: null }, data: { revokedAt: now } });
    if (updated.count === 0) return null;
    await tx.oAuthToken.updateMany({ where: { grantId, revokedAt: null }, data: { revokedAt: now } });
    const grant = await tx.oAuthGrant.findUniqueOrThrow({ where: { id: grantId }, select: { name: true, client: { select: { name: true } } } });
    return grant.client?.name ?? grant.name ?? "Personal token";
  });
}
