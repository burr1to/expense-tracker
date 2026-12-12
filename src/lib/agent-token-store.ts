import { randomBytes } from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client";
import {
  checkTokenAccess, expiresAtFor, grantsWrite, MAX_ACTIVE_TOKENS, TOKEN_EXPIRY_CHOICES, TOKEN_NAME_MAX, TOKEN_PREFIX, type AgentScope,
} from "./agent-access";
import { hashSecret } from "./agent-oauth";

/**
 * Personal access tokens: bearer values a user creates in Settings and pastes into any MCP client.
 * Each is an OAuthGrant of kind "token" holding only the value's SHA-256 hash, so drafts, rate
 * limits, Logs and revoking work exactly as they do for apps connected through OAuth.
 */

type Db = PrismaClient;

export class TokenError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function newPersonalToken() {
  const value = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { value, hash: hashSecret(value), hint: value.slice(-4) };
}

export function cleanTokenName(value: string) {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point.
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replace(/\s+/g, " ").trim();
  if (!name) throw new TokenError("Give the token a name, such as the agent or computer that will use it.");
  if (name.length > TOKEN_NAME_MAX) throw new TokenError(`Keep the name under ${TOKEN_NAME_MAX} characters.`);
  return name;
}

function checkExpiryChoice(days: number | null) {
  if (!TOKEN_EXPIRY_CHOICES.includes(days)) throw new TokenError("Choose one of the listed expiry options.");
}

export interface TokenSnapshot { name: string; scopes: string[]; expiresAt: Date | null }
export interface TokenPatch { name?: string; scopes?: string[]; expiresInDays?: number | null }

/**
 * Works out an edit without touching the database, so the route can ask for the password first.
 * The expiry restarts from now only when a new one is chosen. Writing access needs the password
 * whenever the edit leaves the token able to write and changes what it can do or how long it lasts.
 */
export function planTokenUpdate(current: TokenSnapshot, patch: TokenPatch, now = new Date()) {
  const name = patch.name === undefined ? current.name : cleanTokenName(patch.name);
  if (patch.expiresInDays !== undefined) checkExpiryChoice(patch.expiresInDays);
  const expiresAt = patch.expiresInDays === undefined ? current.expiresAt : expiresAtFor(patch.expiresInDays, now);
  const access = checkTokenAccess({ scopes: patch.scopes ?? current.scopes, expiresAt, now });
  if (!access.ok) throw new TokenError(access.message);
  const scopesChanged = access.scopes.join(" ") !== [...current.scopes].join(" ");
  const expiryChanged = (expiresAt?.getTime() ?? null) !== (current.expiresAt?.getTime() ?? null);
  return {
    data: { name, scopes: access.scopes, expiresAt },
    needsPassword: grantsWrite(access.scopes) && (scopesChanged || expiryChanged),
    changed: name !== current.name || scopesChanged || expiryChanged,
  };
}

/** Checks a new token's settings. Writing access always needs the password. */
export function planNewToken(input: { name: string; scopes: string[]; expiresInDays: number | null }, now = new Date()) {
  const name = cleanTokenName(input.name);
  checkExpiryChoice(input.expiresInDays);
  const expiresAt = expiresAtFor(input.expiresInDays, now);
  const access = checkTokenAccess({ scopes: input.scopes, expiresAt, now });
  if (!access.ok) throw new TokenError(access.message);
  return { data: { name, scopes: access.scopes, expiresAt }, needsPassword: grantsWrite(access.scopes) };
}

const activeTokenWhere = (userId: string, now: Date) => ({ userId, kind: "token", revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] });

/** Creates a token and returns its value, which is never shown again. */
export async function createToken(db: Db, userId: string, data: { name: string; scopes: AgentScope[]; expiresAt: Date | null }) {
  const token = newPersonalToken();
  const now = new Date();
  // Serialised per user so two quick clicks can't both slip under the cap.
  const grant = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-tokens:${userId}`}))`;
    const active = await tx.oAuthGrant.count({ where: activeTokenWhere(userId, now) });
    if (active >= MAX_ACTIVE_TOKENS) throw new TokenError(`You can have ${MAX_ACTIVE_TOKENS} active tokens. Delete one you no longer use first.`, 409);
    return tx.oAuthGrant.create({
      data: { userId, kind: "token", name: data.name, scopes: data.scopes, expiresAt: data.expiresAt, tokenHash: token.hash, tokenHint: token.hint },
      select: { id: true },
    });
  });
  return { id: grant.id, token: token.value };
}

/** The token's current settings, or null when it isn't the user's or was deleted. */
export async function findToken(db: Db, userId: string, id: string) {
  const grant = await db.oAuthGrant.findFirst({ where: { id, userId, kind: "token", revokedAt: null }, select: { id: true, name: true, scopes: true, expiresAt: true } });
  return grant ? { id: grant.id, name: grant.name ?? "", scopes: grant.scopes, expiresAt: grant.expiresAt } : null;
}

export async function updateToken(db: Db, userId: string, id: string, data: { name: string; scopes: AgentScope[]; expiresAt: Date | null }) {
  const updated = await db.oAuthGrant.updateMany({ where: { id, userId, kind: "token", revokedAt: null }, data });
  return updated.count === 1;
}

/**
 * Replaces the token's value, keeping its name, access, expiry and history. The old value stops
 * working at once. An expired token can't be rotated; make a new one.
 */
export async function rotateToken(db: Db, userId: string, id: string) {
  const token = newPersonalToken();
  const updated = await db.oAuthGrant.updateMany({
    where: { id, userId, kind: "token", revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    data: { tokenHash: token.hash, tokenHint: token.hint },
  });
  return updated.count === 1 ? token.value : null;
}
