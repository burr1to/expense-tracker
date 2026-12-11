import { describe, expect, it } from "vitest";
import {
  accessSummary, checkTokenAccess, connectionState, effectiveScopes, expiresAtFor, expiryChoicesFor, normalizeScopes, presetFor, WRITE_MAX_DAYS,
} from "./agent-access";

const now = new Date("2026-12-11T00:00:00Z");
const days = (count: number) => new Date(now.getTime() + count * 86_400_000);

describe("scopes", () => {
  it("normalises order, duplicates, unknown words and the summaries scope under full reading", () => {
    expect(normalizeScopes(["ledger:write", "nope", "ledger:read", "ledger:read", "reports:read"])).toEqual(["ledger:read", "ledger:write"]);
    expect(normalizeScopes(["reports:read", "ledger:draft"])).toEqual(["reports:read", "ledger:draft"]);
  });
  it("expands full reading to include summaries, and nothing else", () => {
    expect(effectiveScopes(["ledger:read"])).toEqual(["reports:read", "ledger:read"]);
    expect(effectiveScopes(["reports:read"])).toEqual(["reports:read"]);
    expect(effectiveScopes(["ledger:write"])).toEqual(["ledger:write"]);
  });
  it("names presets and falls back to the scope labels", () => {
    expect(presetFor(["ledger:draft", "ledger:read"])?.id).toBe("suggest");
    expect(accessSummary(["ledger:read", "ledger:draft", "ledger:write"])).toBe("Full access");
    expect(accessSummary(["reports:read", "ledger:draft"])).toBe("Sees totals and trends · Sends messages for review");
    expect(accessSummary([])).toBe("No access");
  });
});

describe("checkTokenAccess", () => {
  it("accepts read access that never expires", () => {
    expect(checkTokenAccess({ scopes: ["ledger:read"], expiresAt: null, now })).toEqual({ ok: true, scopes: ["ledger:read"] });
  });
  it("caps writing at 90 days and never leaves it open-ended", () => {
    const full = ["ledger:read", "ledger:draft", "ledger:write"];
    expect(checkTokenAccess({ scopes: full, expiresAt: days(WRITE_MAX_DAYS), now }).ok).toBe(true);
    expect(checkTokenAccess({ scopes: full, expiresAt: days(WRITE_MAX_DAYS + 1), now }).ok).toBe(false);
    expect(checkTokenAccess({ scopes: full, expiresAt: null, now }).ok).toBe(false);
  });
  it("requires full reading alongside writing", () => {
    expect(checkTokenAccess({ scopes: ["ledger:write"], expiresAt: days(7), now }).ok).toBe(false);
    expect(checkTokenAccess({ scopes: ["reports:read", "ledger:write"], expiresAt: days(7), now }).ok).toBe(false);
  });
  it("refuses unknown scopes, no scopes and a past expiry", () => {
    expect(checkTokenAccess({ scopes: ["admin"], expiresAt: null, now }).ok).toBe(false);
    expect(checkTokenAccess({ scopes: [], expiresAt: null, now }).ok).toBe(false);
    expect(checkTokenAccess({ scopes: ["ledger:read"], expiresAt: days(-1), now }).ok).toBe(false);
  });
});

describe("expiry", () => {
  it("offers never and a year only without writing", () => {
    expect(expiryChoicesFor(["ledger:read"])).toEqual([7, 30, 90, 365, null]);
    expect(expiryChoicesFor(["ledger:read", "ledger:write"])).toEqual([7, 30, 90]);
  });
  it("turns days into a date", () => {
    expect(expiresAtFor(30, now)).toEqual(days(30));
    expect(expiresAtFor(null, now)).toBeNull();
  });
  it("flags connections that end within a week", () => {
    expect(connectionState(null, now)).toBe("active");
    expect(connectionState(days(30), now)).toBe("active");
    expect(connectionState(days(3), now)).toBe("expiring");
    expect(connectionState(days(-1), now)).toBe("expired");
  });
});
