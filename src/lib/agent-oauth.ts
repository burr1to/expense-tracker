import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AGENT_SCOPE_IDS, AGENT_SCOPES, isAgentScope, normalizeScopes, type AgentScope } from "./agent-access";

/**
 * OAuth 2.1 authorization for agents such as Muse that call the ledger's MCP endpoint.
 *
 * Deliberately small: one grant type (authorization code with S256 PKCE), clients registered by
 * an operator script or by themselves (RFC 7591), a consent screen on every authorization where
 * the user may narrow what is granted, and only SHA-256 hashes of codes, tokens and client
 * secrets in the database. Personal access tokens from Settings are the other way in; see
 * agent-token-store.ts.
 */

export { AGENT_SCOPES, isAgentScope, type AgentScope };

export const MCP_PATH = "/api/mcp";
export const AUTHORIZE_PATH = "/oauth/authorize";
export const TOKEN_PATH = "/api/oauth/token";
export const REVOKE_PATH = "/api/oauth/revoke";
export const REGISTER_PATH = "/api/oauth/register";

export const CODE_TTL_SECONDS = 10 * 60;
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
/** Rolling: each refresh issues a new refresh token with a fresh window, so an agent that checks in monthly stays connected. */
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Scope words that standard OAuth clients add by habit. They grant nothing here and are dropped, not refused. */
export const IGNORED_SCOPES = new Set(["openid", "profile", "email", "offline_access"]);

export function hashSecret(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Compares a presented secret with a stored SHA-256 hex hash in constant time. */
export function secretMatches(presented: string, storedHash: string) {
  const a = Buffer.from(hashSecret(presented), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A random bearer value. The prefix only makes a leaked value recognisable in logs and scanners. */
export function newSecret(prefix: string) {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) must equal the challenge. */
export function pkceMatches(verifier: string, challenge: string) {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/**
 * The scopes to grant: what the client asked for, limited to what it is registered for (where
 * ledger:read also covers reports:read). An empty request means everything the client is
 * registered for. Words that aren't ledger scopes are ignored. Returns null when the request
 * names a ledger scope the client may not have, or nothing grantable remains.
 */
export function grantableScopes(requested: string | null | undefined, clientScopes: readonly string[]): AgentScope[] | null {
  const allowed = new Set<AgentScope>(clientScopes.filter(isAgentScope));
  if (allowed.has("ledger:read")) allowed.add("reports:read");
  const words = (requested ?? "").split(/\s+/).filter((word) => word && !IGNORED_SCOPES.has(word) && isAgentScope(word)) as AgentScope[];
  if (words.length === 0) {
    const all = normalizeScopes([...allowed]);
    return all.length ? all : null;
  }
  if (words.some((word) => !allowed.has(word))) return null;
  const granted = normalizeScopes(words);
  return granted.length ? granted : null;
}

/** The public origin that names this server in tokens and metadata. */
export function appOrigin(request: Request) {
  const configured = process.env.BETTER_AUTH_URL?.trim();
  if (configured) {
    try { return new URL(configured).origin; } catch { /* fall back to the request */ }
  }
  return new URL(request.url).origin;
}

export function mcpResource(origin: string) {
  return `${origin}${MCP_PATH}`;
}

export interface AuthorizeClient {
  id: string;
  clientId: string;
  name: string;
  redirectUris: string[];
  scopes: string[];
  disabled: boolean;
  /** "operator" for apps registered with the script, "dynamic" for apps that registered themselves. */
  registration: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a presented redirect URI is one the client registered. Exact match, except that a
 * loopback http address may use any port, as native apps pick a free one each time (RFC 8252 §7.3).
 */
export function redirectUriMatches(registered: readonly string[], presented: string) {
  if (registered.includes(presented)) return true;
  let url: URL;
  try { url = new URL(presented); } catch { return false; }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return false;
  return registered.some((candidate) => {
    try {
      const known = new URL(candidate);
      return known.protocol === "http:" && known.hostname === url.hostname && known.pathname === url.pathname && known.search === url.search;
    } catch { return false; }
  });
}

export interface AuthorizeRequest {
  client: AuthorizeClient;
  /** Whether the app named its scopes, rather than leaving the choice to its registration. */
  scopesRequested: boolean;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scopes: AgentScope[];
  resource: string;
}

/**
 * Errors before the redirect URI is trusted are shown on our own page; after it is trusted they
 * go back to the client, as RFC 6749 §4.1.2.1 requires, so a forged link can never bounce a user
 * to an unregistered address.
 */
export type AuthorizeCheck =
  | { ok: true; request: AuthorizeRequest }
  | { ok: false; redirect: null; message: string }
  | { ok: false; redirect: string; message: string };

export function errorRedirect(redirectUri: string, error: string, description: string, state: string | null) {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  url.searchParams.set("error_description", description);
  if (state) url.searchParams.set("state", state);
  return url.toString();
}

export function checkAuthorizeRequest(params: URLSearchParams, client: AuthorizeClient | null, origin: string): AuthorizeCheck {
  if (!client || client.disabled) return { ok: false, redirect: null, message: "This app is not registered to connect to SaveYoRupee." };
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!redirectUriMatches(client.redirectUris, redirectUri)) return { ok: false, redirect: null, message: "This app sent an address SaveYoRupee does not recognise, so it was not opened." };
  const state = params.get("state");
  const fail = (error: string, message: string): AuthorizeCheck => ({ ok: false, redirect: errorRedirect(redirectUri, error, message, state), message });
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
  const codeChallenge = params.get("code_challenge") ?? "";
  if (!/^[A-Za-z0-9\-_]{43}$/.test(codeChallenge) || params.get("code_challenge_method") !== "S256") return fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  const resource = params.get("resource") ?? mcpResource(origin);
  if (resource !== mcpResource(origin)) return fail("invalid_target", "Unknown resource.");
  const scopes = grantableScopes(params.get("scope"), client.scopes);
  if (!scopes) return fail("invalid_scope", "The requested scope is not available to this app.");
  const scopesRequested = (params.get("scope") ?? "").split(/\s+/).some(isAgentScope);
  return { ok: true, request: { client, scopesRequested, redirectUri, state, codeChallenge, scopes, resource } };
}

export function successRedirect(redirectUri: string, code: string, state: string | null, issuer: string) {
  const url = new URL(redirectUri);
  url.searchParams.set("code", code);
  if (state) url.searchParams.set("state", state);
  // RFC 9207: lets the client confirm which server answered.
  url.searchParams.set("iss", issuer);
  return url.toString();
}

export interface ClientCredentials { clientId: string; clientSecret: string | null }

/**
 * Reads client credentials from HTTP Basic (preferred) or the form body. A public client sends
 * only client_id; whether that is enough is decided against the registered client.
 */
export function clientCredentials(authorization: string | null, body: URLSearchParams): ClientCredentials | null {
  if (authorization?.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon < 1) return null;
      const clientSecret = decodeURIComponent(decoded.slice(colon + 1));
      return { clientId: decodeURIComponent(decoded.slice(0, colon)), clientSecret: clientSecret || null };
    } catch {
      return null;
    }
  }
  const clientId = body.get("client_id");
  return clientId ? { clientId, clientSecret: body.get("client_secret") || null } : null;
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
    token_endpoint: `${origin}${TOKEN_PATH}`,
    revocation_endpoint: `${origin}${REVOKE_PATH}`,
    registration_endpoint: `${origin}${REGISTER_PATH}`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [...TOKEN_AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...TOKEN_AUTH_METHODS],
    scopes_supported: AGENT_SCOPE_IDS,
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResource(origin),
    authorization_servers: [origin],
    scopes_supported: AGENT_SCOPE_IDS,
    bearer_methods_supported: ["header"],
    resource_name: "SaveYoRupee ledger",
  };
}

export function protectedResourceMetadataUrl(origin: string) {
  return `${origin}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

export const TOKEN_AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
export type TokenAuthMethod = typeof TOKEN_AUTH_METHODS[number];

/** Schemes a native app's private-use redirect may never take: they run code or read local files. */
const FORBIDDEN_REDIRECT_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "about:", "blob:", "ftp:", "ws:", "wss:", "mailto:", "tel:", "chrome:", "chrome-extension:"]);
export const MAX_REDIRECT_URIS = 10;
export const CLIENT_NAME_MAX = 80;

/**
 * A redirect URI an app may register for itself: https anywhere, http only on this machine
 * (loopback), or a native app's own scheme such as cursor://. Returns the normalised URI or why not.
 */
export function checkRedirectUri(value: unknown): { ok: true; uri: string } | { ok: false; message: string } {
  if (typeof value !== "string" || !value || value.length > 2_000) return { ok: false, message: "Each redirect URI must be a string under 2000 characters." };
  let url: URL;
  try { url = new URL(value); } catch { return { ok: false, message: `Not a URI: ${value.slice(0, 200)}` }; }
  if (url.hash || value.includes("#")) return { ok: false, message: "Redirect URIs cannot contain a fragment." };
  if (url.username || url.password) return { ok: false, message: "Redirect URIs cannot contain credentials." };
  if (url.protocol === "https:") return { ok: true, uri: url.toString() };
  if (url.protocol === "http:") {
    return LOOPBACK_HOSTS.has(url.hostname) ? { ok: true, uri: url.toString() } : { ok: false, message: "http redirect URIs must point at localhost, 127.0.0.1 or [::1]." };
  }
  if (FORBIDDEN_REDIRECT_SCHEMES.has(url.protocol) || !/^[a-z][a-z0-9+.-]*:$/.test(url.protocol)) return { ok: false, message: `The ${url.protocol} scheme can't be used for redirects.` };
  return { ok: true, uri: value };
}

/** Control characters and bidi overrides could make a self-chosen name look like another app's. */
function cleanClientName(value: unknown) {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point.
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, CLIENT_NAME_MAX) : null;
}

export interface RegistrationRequest {
  name: string;
  redirectUris: string[];
  authMethod: TokenAuthMethod;
  scopes: AgentScope[];
}

export type RegistrationCheck =
  | { ok: true; request: RegistrationRequest }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; message: string };

/**
 * Validates an RFC 7591 registration. Only what this server uses is read; unknown metadata is
 * ignored as the RFC allows. Scope words it doesn't know (an app asking for "mcp", say) are
 * dropped, and no scope at all means the app may ask for any of them on the consent screen.
 */
export function checkRegistration(body: unknown): RegistrationCheck {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "invalid_client_metadata", message: "Send the client metadata as a JSON object." };
  const metadata = body as Record<string, unknown>;
  const uris = metadata.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0) return { ok: false, error: "invalid_redirect_uri", message: "redirect_uris must list at least one URI." };
  if (uris.length > MAX_REDIRECT_URIS) return { ok: false, error: "invalid_redirect_uri", message: `Register at most ${MAX_REDIRECT_URIS} redirect URIs.` };
  const redirectUris: string[] = [];
  for (const uri of uris) {
    const checked = checkRedirectUri(uri);
    if (!checked.ok) return { ok: false, error: "invalid_redirect_uri", message: checked.message };
    if (!redirectUris.includes(checked.uri)) redirectUris.push(checked.uri);
  }
  const grantTypes = metadata.grant_types ?? ["authorization_code"];
  if (!Array.isArray(grantTypes) || !grantTypes.includes("authorization_code") || grantTypes.some((type) => type !== "authorization_code" && type !== "refresh_token")) {
    return { ok: false, error: "invalid_client_metadata", message: "grant_types may only be authorization_code and refresh_token." };
  }
  const responseTypes = metadata.response_types ?? ["code"];
  if (!Array.isArray(responseTypes) || responseTypes.some((type) => type !== "code")) return { ok: false, error: "invalid_client_metadata", message: "response_types may only be code." };
  const authMethod = metadata.token_endpoint_auth_method ?? "client_secret_basic";
  if (!(TOKEN_AUTH_METHODS as readonly unknown[]).includes(authMethod)) return { ok: false, error: "invalid_client_metadata", message: `token_endpoint_auth_method must be one of ${TOKEN_AUTH_METHODS.join(", ")}.` };
  if (metadata.scope !== undefined && typeof metadata.scope !== "string") return { ok: false, error: "invalid_client_metadata", message: "scope must be a space-separated string." };
  const asked = normalizeScopes((metadata.scope ?? "").split(/\s+/));
  // Registering for ledger:read alone should still let the app ask for summaries only.
  const scopes = asked.length ? [...new Set<AgentScope>([...asked, ...(asked.includes("ledger:read") ? ["reports:read" as const] : [])])] : [...AGENT_SCOPE_IDS];
  return {
    ok: true,
    request: { name: cleanClientName(metadata.client_name) ?? "Unnamed app", redirectUris, authMethod: authMethod as TokenAuthMethod, scopes: AGENT_SCOPE_IDS.filter((scope) => scopes.includes(scope)) },
  };
}

/**
 * The scopes the user ticked on the consent screen, which may only narrow what the app asked for.
 * An empty choice is refused rather than read as "everything".
 */
export function chosenScopes(requested: readonly AgentScope[], chosen: readonly string[] | undefined): AgentScope[] | null {
  if (chosen === undefined) return [...requested];
  const allowed = new Set<string>(requested);
  // Summaries are part of full reading, so a user may narrow ledger:read down to reports:read.
  if (allowed.has("ledger:read")) allowed.add("reports:read");
  if (chosen.some((scope) => !allowed.has(scope))) return null;
  const scopes = normalizeScopes(chosen);
  // As with tokens, an app that changes entries must be able to read the whole ledger.
  if (scopes.includes("ledger:write") && !scopes.includes("ledger:read")) return null;
  return scopes.length ? scopes : null;
}
