/**
 * What an agent may do with a ledger, and the rules for personal access tokens. Shared by the MCP
 * server, the token API and Settings, so it must stay safe to import in the browser (no node:crypto).
 */

export const AGENT_SCOPES = {
  "reports:read": "See totals and trends: monthly reports, budgets, savings goals and cash forecasts, without individual entries, notes or places",
  "ledger:read": "See your whole ledger: entries, balances, budgets, dues, goals and reports",
  "ledger:draft": "Send bank and wallet messages for you to review before anything is saved",
  "ledger:write": "Add, edit and delete your entries and transfers directly, without asking you first",
} as const;
export type AgentScope = keyof typeof AGENT_SCOPES;
export const AGENT_SCOPE_IDS = Object.keys(AGENT_SCOPES) as AgentScope[];

/** Short names for lists. */
export const AGENT_SCOPE_LABELS: Record<AgentScope, string> = {
  "reports:read": "Sees totals and trends",
  "ledger:read": "Reads your whole ledger",
  "ledger:draft": "Sends messages for review",
  "ledger:write": "Adds, edits and deletes entries",
};

export function isAgentScope(value: string): value is AgentScope {
  return Object.hasOwn(AGENT_SCOPES, value);
}

/** Known scopes, once each, in canonical order. reports:read is dropped when ledger:read already covers it. */
export function normalizeScopes(scopes: readonly string[]): AgentScope[] {
  const known = new Set(scopes.filter(isAgentScope));
  if (known.has("ledger:read")) known.delete("reports:read");
  return AGENT_SCOPE_IDS.filter((scope) => known.has(scope));
}

/** What a connection may actually call: ledger:read includes everything reports:read allows. */
export function effectiveScopes(scopes: readonly string[]): AgentScope[] {
  const known = new Set(scopes.filter(isAgentScope));
  if (known.has("ledger:read")) known.add("reports:read");
  return AGENT_SCOPE_IDS.filter((scope) => known.has(scope));
}

export interface AccessPreset { id: "summaries" | "read" | "suggest" | "full"; label: string; hint: string; scopes: AgentScope[] }

export const ACCESS_PRESETS: readonly AccessPreset[] = [
  { id: "summaries", label: "Summaries only", hint: "Monthly reports, budgets, goals and forecasts. No individual entries, notes or places.", scopes: ["reports:read"] },
  { id: "read", label: "Read only", hint: "Everything in your ledger, but it can’t send or change anything.", scopes: ["ledger:read"] },
  { id: "suggest", label: "Read and suggest", hint: "Reads your ledger and sends messages that wait for your review.", scopes: ["ledger:read", "ledger:draft"] },
  { id: "full", label: "Full access", hint: "Also adds, edits and deletes entries without asking. Lasts at most 90 days.", scopes: ["ledger:read", "ledger:draft", "ledger:write"] },
];
export const DEFAULT_PRESET: AccessPreset["id"] = "suggest";

export function presetFor(scopes: readonly string[]): AccessPreset | null {
  const normalized = normalizeScopes(scopes).join(" ");
  return ACCESS_PRESETS.find((preset) => preset.scopes.join(" ") === normalized) ?? null;
}

/** One line for a list row: the preset's name, or the scopes it adds up to. */
export function accessSummary(scopes: readonly string[]) {
  const preset = presetFor(scopes);
  if (preset) return preset.label;
  const normalized = normalizeScopes(scopes);
  return normalized.length ? normalized.map((scope) => AGENT_SCOPE_LABELS[scope]).join(" · ") : "No access";
}

export const TOKEN_PREFIX = "syr_pat_";
export const TOKEN_NAME_MAX = 60;
export const MAX_ACTIVE_TOKENS = 10;
/** Writing access never lasts longer than this, for tokens and for apps connected through OAuth. */
export const WRITE_MAX_DAYS = 90;
export const DEFAULT_EXPIRY_DAYS = 30;
/** null means the token never expires, which only read and review access may choose. */
export const TOKEN_EXPIRY_CHOICES: readonly (number | null)[] = [7, 30, 90, 365, null];
const DAY_MS = 24 * 60 * 60 * 1000;

export function grantsWrite(scopes: readonly string[]) {
  return scopes.includes("ledger:write");
}

export function expiryChoicesFor(scopes: readonly string[]) {
  return grantsWrite(scopes) ? TOKEN_EXPIRY_CHOICES.filter((days): days is number => days !== null && days <= WRITE_MAX_DAYS) : [...TOKEN_EXPIRY_CHOICES];
}

export function expiryLabel(days: number | null) {
  if (days === null) return "Never";
  if (days === 365) return "1 year";
  return `${days} days`;
}

export function expiresAtFor(days: number | null, now = new Date()) {
  return days === null ? null : new Date(now.getTime() + days * DAY_MS);
}

export function isPersonalToken(value: string) {
  return value.startsWith(TOKEN_PREFIX);
}

export type AccessCheck = { ok: true; scopes: AgentScope[] } | { ok: false; message: string };

/**
 * The rules every personal access token must meet, on creation and after every edit: at least one
 * known scope, writing only together with full reading, and writing never open-ended or past 90 days.
 */
export function checkTokenAccess(input: { scopes: readonly string[]; expiresAt: Date | null; now?: Date }): AccessCheck {
  if (input.scopes.some((scope) => !isAgentScope(scope))) return { ok: false, message: "That access level is not available." };
  const scopes = normalizeScopes(input.scopes);
  if (!scopes.length) return { ok: false, message: "Choose what this token can do." };
  if (grantsWrite(scopes) && !scopes.includes("ledger:read")) return { ok: false, message: "A token that changes entries must also be able to read the whole ledger." };
  const now = input.now ?? new Date();
  if (input.expiresAt && input.expiresAt <= now) return { ok: false, message: "Choose an expiry in the future." };
  if (grantsWrite(scopes)) {
    if (!input.expiresAt) return { ok: false, message: `A token that changes entries must expire within ${WRITE_MAX_DAYS} days.` };
    // A minute of slack so a token created "90 days from now" a moment ago still passes on edit.
    if (input.expiresAt.getTime() > now.getTime() + WRITE_MAX_DAYS * DAY_MS + 60_000) return { ok: false, message: `A token that changes entries must expire within ${WRITE_MAX_DAYS} days. Choose a new expiry.` };
  }
  return { ok: true, scopes };
}

export type ConnectionState = "active" | "expiring" | "expired";

/** Expiring means within a week, so Settings can nudge before an agent suddenly stops working. */
export function connectionState(expiresAt: string | Date | null, now = new Date()): ConnectionState {
  if (!expiresAt) return "active";
  const at = new Date(expiresAt).getTime();
  if (at <= now.getTime()) return "expired";
  return at - now.getTime() <= 7 * DAY_MS ? "expiring" : "active";
}
