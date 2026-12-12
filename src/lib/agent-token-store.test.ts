import { describe, expect, it } from "vitest";
import { cleanTokenName, newPersonalToken, planNewToken, planTokenUpdate, TokenError } from "./agent-token-store";

const now = new Date("2026-12-11T00:00:00Z");
const days = (count: number) => new Date(now.getTime() + count * 86_400_000);
const full = ["ledger:read", "ledger:draft", "ledger:write"];

describe("personal tokens", () => {
  it("are long, prefixed and only shown by hint", () => {
    const token = newPersonalToken();
    expect(token.value).toMatch(/^syr_pat_[A-Za-z0-9_-]{43}$/);
    expect(token.hint).toBe(token.value.slice(-4));
    expect(token.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(newPersonalToken().value).not.toBe(token.value);
  });
  it("clean their names", () => {
    expect(cleanTokenName("  Claude   Code\u0000 ")).toBe("Claude Code");
    expect(() => cleanTokenName("   ")).toThrow(TokenError);
    expect(() => cleanTokenName("x".repeat(61))).toThrow(TokenError);
  });
});

describe("planNewToken", () => {
  it("needs the password only for writing access", () => {
    expect(planNewToken({ name: "Cursor", scopes: ["ledger:read"], expiresInDays: null }, now)).toEqual({ data: { name: "Cursor", scopes: ["ledger:read"], expiresAt: null }, needsPassword: false });
    expect(planNewToken({ name: "Cursor", scopes: full, expiresInDays: 90 }, now)).toMatchObject({ data: { expiresAt: days(90) }, needsPassword: true });
  });
  it("refuses writing that lasts too long and expiry values that aren't offered", () => {
    expect(() => planNewToken({ name: "a", scopes: full, expiresInDays: 365 }, now)).toThrow(/90 days/);
    expect(() => planNewToken({ name: "a", scopes: full, expiresInDays: null }, now)).toThrow(/90 days/);
    expect(() => planNewToken({ name: "a", scopes: ["ledger:read"], expiresInDays: 12 }, now)).toThrow(/expiry/);
  });
});

describe("planTokenUpdate", () => {
  const readToken = { name: "Cursor", scopes: ["ledger:read"], expiresAt: null };
  const writeToken = { name: "Claude Code", scopes: full, expiresAt: days(30) };

  it("renames without a password, even with writing access", () => {
    expect(planTokenUpdate(writeToken, { name: "Laptop" }, now)).toMatchObject({ data: { name: "Laptop", expiresAt: days(30) }, needsPassword: false, changed: true });
  });
  it("needs the password to add writing, and a new expiry when the old one is too far or never", () => {
    expect(() => planTokenUpdate(readToken, { scopes: full }, now)).toThrow(/90 days/);
    expect(planTokenUpdate(readToken, { scopes: full, expiresInDays: 30 }, now)).toMatchObject({ needsPassword: true, data: { expiresAt: days(30) } });
  });
  it("needs the password to extend a writing token, not to narrow it", () => {
    expect(planTokenUpdate(writeToken, { expiresInDays: 90 }, now).needsPassword).toBe(true);
    expect(planTokenUpdate(writeToken, { scopes: ["ledger:read"] }, now)).toMatchObject({ needsPassword: false, data: { scopes: ["ledger:read"], expiresAt: days(30) } });
  });
  it("lets read access be extended to never without a password", () => {
    expect(planTokenUpdate({ ...readToken, expiresAt: days(5) }, { expiresInDays: null }, now)).toMatchObject({ needsPassword: false, data: { expiresAt: null } });
  });
  it("reports when nothing changed", () => {
    expect(planTokenUpdate(readToken, { name: "Cursor", scopes: ["ledger:read"] }, now).changed).toBe(false);
  });
});
