import { createHash } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "../generated/prisma/client";
import { expiresAtFor } from "./agent-access";
import { mcpResource, type AuthorizeRequest } from "./agent-oauth";
import { approveAuthorization, authenticateAccessToken, authenticateClient, exchangeCode, listConnections, OAuthError, refreshTokens, revokeConnection } from "./agent-oauth-store";
import { createToken, findToken, rotateToken, TokenError, updateToken } from "./agent-token-store";

/**
 * Runs against a real, migrated Postgres when TEST_DATABASE_URL is set (CI has none, so it skips).
 * It creates its own users and clients and removes them afterwards.
 */
const url = process.env.TEST_DATABASE_URL;
const origin = "https://ledger.example";
const resource = mcpResource(origin);

describe.skipIf(!url)("agent access against the database", () => {
  const db = url ? new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }) : (null as unknown as PrismaClient);
  const run = `t${Date.now().toString(36)}`;
  const userId = `${run}-user`;
  const otherUserId = `${run}-other`;

  beforeAll(async () => {
    for (const id of [userId, otherUserId]) {
      await db.user.create({ data: { id, email: `${id}@example.test`, name: id, emailVerified: true } });
    }
  });
  afterAll(async () => {
    await db.oAuthClient.deleteMany({ where: { clientId: { startsWith: run } } });
    await db.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await db.$disconnect();
  });

  it("authenticates a personal token, with summaries folded into full reading", async () => {
    const { id, token } = await createToken(db, userId, { name: "Claude Code", scopes: ["ledger:read", "ledger:draft"], expiresAt: null });
    const principal = await authenticateAccessToken(db, token, resource);
    expect(principal).toEqual({ userId, grantId: id, clientName: "Claude Code", kind: "token", scopes: ["reports:read", "ledger:read", "ledger:draft"] });
    expect(await authenticateAccessToken(db, `${token}x`, resource)).toBeNull();
    const [listed] = (await listConnections(db, userId)).filter((item) => item.id === id);
    expect(listed).toMatchObject({ kind: "token", name: "Claude Code", tokenHint: token.slice(-4), verified: false, expiresAt: null });
    expect(listed.lastUsedAt).not.toBeNull();
  });

  it("stops a token at once when it is deleted, rotated or expires", async () => {
    const first = await createToken(db, userId, { name: "Rotating", scopes: ["reports:read"], expiresAt: expiresAtFor(7) });
    const rotated = await rotateToken(db, userId, first.id);
    expect(rotated).toMatch(/^syr_pat_/);
    expect(await authenticateAccessToken(db, first.token, resource)).toBeNull();
    expect(await authenticateAccessToken(db, rotated!, resource)).toMatchObject({ scopes: ["reports:read"] });

    await db.oAuthGrant.update({ where: { id: first.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await authenticateAccessToken(db, rotated!, resource)).toBeNull();
    expect(await rotateToken(db, userId, first.id)).toBeNull();

    const second = await createToken(db, userId, { name: "Deleted", scopes: ["ledger:read"], expiresAt: null });
    expect(await revokeConnection(db, userId, second.id)).toBe("Deleted");
    expect(await authenticateAccessToken(db, second.token, resource)).toBeNull();
    expect(await findToken(db, userId, second.id)).toBeNull();
  });

  it("keeps one user's tokens away from another", async () => {
    const { id } = await createToken(db, userId, { name: "Mine", scopes: ["ledger:read"], expiresAt: null });
    expect(await findToken(db, otherUserId, id)).toBeNull();
    expect(await updateToken(db, otherUserId, id, { name: "Stolen", scopes: ["ledger:read"], expiresAt: null })).toBe(false);
    expect(await rotateToken(db, otherUserId, id)).toBeNull();
    expect(await revokeConnection(db, otherUserId, id)).toBeNull();
    expect((await findToken(db, userId, id))?.name).toBe("Mine");
  });

  it("caps active tokens, and expired ones don't count", async () => {
    const active = await db.oAuthGrant.count({ where: { userId, kind: "token", revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } });
    for (let i = active; i < 10; i += 1) await createToken(db, userId, { name: `Token ${i}`, scopes: ["reports:read"], expiresAt: null });
    await expect(createToken(db, userId, { name: "Eleventh", scopes: ["reports:read"], expiresAt: null })).rejects.toBeInstanceOf(TokenError);
    const victim = (await listConnections(db, userId)).find((item) => item.kind === "token" && item.expiresAt === null)!;
    await db.oAuthGrant.update({ where: { id: victim.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(createToken(db, userId, { name: "Fits now", scopes: ["reports:read"], expiresAt: null })).resolves.toMatchObject({ token: expect.stringMatching(/^syr_pat_/) });
  });

  it("refuses an open-ended writing token in the database itself", async () => {
    await expect(db.oAuthGrant.create({ data: { userId: otherUserId, kind: "token", name: "Bad", scopes: ["ledger:read", "ledger:write"], tokenHash: `${run}-bad` } })).rejects.toThrow();
    await expect(db.oAuthGrant.create({ data: { userId: otherUserId, kind: "token", scopes: ["ledger:read"], tokenHash: `${run}-unnamed` } })).rejects.toThrow();
  });

  it("runs the full OAuth flow for a public client, with writing capped at 90 days", async () => {
    const client = await db.oAuthClient.create({
      data: { clientId: `${run}-public`, name: "Claude", clientSecretHash: null, registration: "dynamic", redirectUris: ["http://127.0.0.1/callback"], scopes: ["reports:read", "ledger:read", "ledger:draft", "ledger:write"] },
      select: { id: true, clientId: true, name: true, redirectUris: true, scopes: true, disabled: true, registration: true },
    });
    await expect(authenticateClient(db, { clientId: client.clientId, clientSecret: "guess" })).rejects.toBeInstanceOf(OAuthError);
    const authenticated = await authenticateClient(db, { clientId: client.clientId, clientSecret: null });
    expect(authenticated.id).toBe(client.id);

    const verifier = "v".repeat(50);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const request: AuthorizeRequest = { client, scopesRequested: true, redirectUri: "http://127.0.0.1:50123/callback", state: null, codeChallenge: challenge, scopes: ["ledger:read", "ledger:write"], resource };
    const code = await approveAuthorization(db, otherUserId, request);
    const grant = await db.oAuthGrant.findFirstOrThrow({ where: { userId: otherUserId, clientId: client.id } });
    const ninety = Date.now() + 90 * 86_400_000;
    expect(Math.abs(grant.expiresAt!.getTime() - ninety)).toBeLessThan(60_000);

    const tokens = await exchangeCode(db, client.id, { code, redirectUri: request.redirectUri, codeVerifier: verifier, resource });
    expect(await authenticateAccessToken(db, tokens.access_token, resource)).toMatchObject({ clientName: "Claude", kind: "oauth", scopes: ["reports:read", "ledger:read", "ledger:write"] });
    const stored = await db.oAuthToken.findFirstOrThrow({ where: { grantId: grant.id } });
    expect(stored.refreshExpiresAt.getTime()).toBeLessThanOrEqual(grant.expiresAt!.getTime());

    await expect(refreshTokens(db, client.id, { refreshToken: tokens.refresh_token, scope: "ledger:draft" })).rejects.toThrow(/cannot add/);
    const refreshed = await refreshTokens(db, client.id, { refreshToken: tokens.refresh_token, scope: "mcp reports:read" });
    expect(refreshed.scope).toBe("reports:read");
    expect(await authenticateAccessToken(db, refreshed.access_token, resource)).toMatchObject({ scopes: ["reports:read"] });

    // Past the 90 days, nothing works and the app must reconnect.
    await db.oAuthGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await authenticateAccessToken(db, refreshed.access_token, resource)).toBeNull();
    await expect(refreshTokens(db, client.id, { refreshToken: refreshed.refresh_token, scope: null })).rejects.toThrow(/expired/);

    // Approving again without writing clears the expiry.
    await approveAuthorization(db, otherUserId, { ...request, scopes: ["ledger:read"] });
    expect((await db.oAuthGrant.findUniqueOrThrow({ where: { id: grant.id } })).expiresAt).toBeNull();
    expect((await listConnections(db, otherUserId)).find((item) => item.id === grant.id)).toMatchObject({ kind: "oauth", name: "Claude", verified: false });
  });

  it("still requires the secret from a confidential client", async () => {
    const client = await db.oAuthClient.create({ data: { clientId: `${run}-secret`, name: "Muse", clientSecretHash: createHash("sha256").update("s3cret").digest("hex"), redirectUris: ["https://muse.example/cb"], scopes: ["ledger:read"] } });
    await expect(authenticateClient(db, { clientId: client.clientId, clientSecret: null })).rejects.toBeInstanceOf(OAuthError);
    await expect(authenticateClient(db, { clientId: client.clientId, clientSecret: "wrong" })).rejects.toBeInstanceOf(OAuthError);
    expect((await authenticateClient(db, { clientId: client.clientId, clientSecret: "s3cret" })).name).toBe("Muse");
    await expect(db.oAuthClient.create({ data: { clientId: `${run}-nosecret`, name: "x", clientSecretHash: null, registration: "operator", redirectUris: [], scopes: [] } })).rejects.toThrow();
  });
});
