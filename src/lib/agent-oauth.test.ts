import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  authorizationServerMetadata, checkAuthorizeRequest, checkRedirectUri, checkRegistration, chosenScopes, clientCredentials, grantableScopes, hashSecret, pkceMatches,
  redirectUriMatches, secretMatches, type AuthorizeClient,
} from "./agent-oauth";

const origin = "https://ledger.example";
const client: AuthorizeClient = { id: "c1", clientId: "syr_client_muse", name: "Muse", redirectUris: ["https://muse.example/callback"], scopes: ["ledger:read", "ledger:draft"], disabled: false, registration: "operator" };
const verifier = "a".repeat(43) + "-._~xyz";
const challenge = createHash("sha256").update(verifier).digest("base64url");

function params(overrides: Record<string, string | null> = {}) {
  const base: Record<string, string> = {
    response_type: "code", client_id: client.clientId, redirect_uri: client.redirectUris[0], state: "s1",
    code_challenge: challenge, code_challenge_method: "S256", scope: "ledger:read ledger:draft",
  };
  const merged = { ...base, ...overrides };
  return new URLSearchParams(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== null));
}

describe("grantableScopes", () => {
  it("drops habitual OIDC words and keeps registered ledger scopes", () => {
    expect(grantableScopes("openid offline_access ledger:read", client.scopes)).toEqual(["ledger:read"]);
  });
  it("grants everything the client is registered for when nothing is asked", () => {
    expect(grantableScopes("", ["ledger:draft"])).toEqual(["ledger:draft"]);
  });
  it("refuses a scope the client is not registered for", () => {
    expect(grantableScopes("ledger:read ledger:draft", ["ledger:draft"])).toBeNull();
    expect(grantableScopes("ledger:write", client.scopes)).toBeNull();
  });
});

describe("PKCE and secrets", () => {
  it("accepts the matching S256 verifier only", () => {
    expect(pkceMatches(verifier, challenge)).toBe(true);
    expect(pkceMatches("b".repeat(50), challenge)).toBe(false);
    expect(pkceMatches("short", challenge)).toBe(false);
  });
  it("compares secrets by hash", () => {
    expect(secretMatches("s3cret", hashSecret("s3cret"))).toBe(true);
    expect(secretMatches("s3cret!", hashSecret("s3cret"))).toBe(false);
    expect(secretMatches("s3cret", "not-hex")).toBe(false);
  });
});

describe("checkAuthorizeRequest", () => {
  it("accepts a complete request and defaults the resource to the MCP endpoint", () => {
    const result = checkAuthorizeRequest(params(), client, origin);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.request).toMatchObject({ resource: `${origin}/api/mcp`, scopes: ["ledger:read", "ledger:draft"], state: "s1" });
  });

  it("never redirects to an unregistered address", () => {
    const result = checkAuthorizeRequest(params({ redirect_uri: "https://evil.example/cb" }), client, origin);
    expect(result).toMatchObject({ ok: false, redirect: null });
    expect(checkAuthorizeRequest(params(), null, origin)).toMatchObject({ ok: false, redirect: null });
    expect(checkAuthorizeRequest(params(), { ...client, disabled: true }, origin)).toMatchObject({ ok: false, redirect: null });
  });

  it("sends errors after a trusted redirect back to the client with state", () => {
    const result = checkAuthorizeRequest(params({ code_challenge_method: "plain" }), client, origin);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const url = new URL(result.redirect!);
      expect(url.origin + url.pathname).toBe(client.redirectUris[0]);
      expect(url.searchParams.get("error")).toBe("invalid_request");
      expect(url.searchParams.get("state")).toBe("s1");
    }
  });

  it("requires PKCE, the code flow, a known resource and an allowed scope", () => {
    expect(checkAuthorizeRequest(params({ code_challenge: null }), client, origin).ok).toBe(false);
    expect(checkAuthorizeRequest(params({ response_type: "token" }), client, origin).ok).toBe(false);
    expect(checkAuthorizeRequest(params({ resource: "https://other.example/mcp" }), client, origin).ok).toBe(false);
    expect(checkAuthorizeRequest(params({ scope: "ledger:write" }), client, origin).ok).toBe(false);
  });
});

describe("clientCredentials", () => {
  it("reads HTTP Basic and form credentials", () => {
    const basic = `Basic ${Buffer.from("syr_client_muse:p%40ss").toString("base64")}`;
    expect(clientCredentials(basic, new URLSearchParams())).toEqual({ clientId: "syr_client_muse", clientSecret: "p@ss" });
    expect(clientCredentials(null, new URLSearchParams({ client_id: "a", client_secret: "b" }))).toEqual({ clientId: "a", clientSecret: "b" });
    expect(clientCredentials(null, new URLSearchParams())).toBeNull();
  });
  it("reads a public client's id with no secret", () => {
    expect(clientCredentials(null, new URLSearchParams({ client_id: "a" }))).toEqual({ clientId: "a", clientSecret: null });
    expect(clientCredentials(null, new URLSearchParams({ client_id: "a", client_secret: "" }))).toEqual({ clientId: "a", clientSecret: null });
    expect(clientCredentials(`Basic ${Buffer.from("a:").toString("base64")}`, new URLSearchParams())).toEqual({ clientId: "a", clientSecret: null });
  });
});

describe("summaries-only scope", () => {
  it("lets an app registered for full reading ask for summaries only", () => {
    expect(grantableScopes("reports:read", client.scopes)).toEqual(["reports:read"]);
    expect(grantableScopes("reports:read", ["reports:read"])).toEqual(["reports:read"]);
  });
  it("never lets an app registered for summaries ask for the whole ledger", () => {
    expect(grantableScopes("ledger:read", ["reports:read"])).toBeNull();
  });
  it("folds summaries into full reading and ignores words it doesn't know", () => {
    expect(grantableScopes("ledger:read reports:read", client.scopes)).toEqual(["ledger:read"]);
    expect(grantableScopes("mcp ledger:draft", client.scopes)).toEqual(["ledger:draft"]);
  });
});

describe("redirect URIs", () => {
  it("matches exactly, or a loopback address on any port", () => {
    expect(redirectUriMatches(["https://app.example/cb"], "https://app.example/cb")).toBe(true);
    expect(redirectUriMatches(["https://app.example/cb"], "https://app.example/cb2")).toBe(false);
    expect(redirectUriMatches(["http://127.0.0.1:3000/callback"], "http://127.0.0.1:51234/callback")).toBe(true);
    expect(redirectUriMatches(["http://127.0.0.1/callback"], "http://127.0.0.1:51234/other")).toBe(false);
    expect(redirectUriMatches(["http://localhost:3000/callback"], "http://127.0.0.1:3000/callback")).toBe(false);
    expect(redirectUriMatches(["https://app.example:443/cb"], "https://app.example:8443/cb")).toBe(false);
  });
  it("allows https, loopback http and native app schemes only", () => {
    expect(checkRedirectUri("https://claude.ai/api/mcp/auth_callback")).toEqual({ ok: true, uri: "https://claude.ai/api/mcp/auth_callback" });
    expect(checkRedirectUri("http://localhost:6274/oauth/callback").ok).toBe(true);
    expect(checkRedirectUri("cursor://anysphere.cursor-retrieval/oauth/user-saveyorupee/callback").ok).toBe(true);
    expect(checkRedirectUri("http://evil.example/cb").ok).toBe(false);
    expect(checkRedirectUri("javascript:alert(1)").ok).toBe(false);
    expect(checkRedirectUri("data:text/html,hi").ok).toBe(false);
    expect(checkRedirectUri("file:///etc/passwd").ok).toBe(false);
    expect(checkRedirectUri("https://app.example/cb#frag").ok).toBe(false);
    expect(checkRedirectUri("https://user:pw@app.example/cb").ok).toBe(false);
    expect(checkRedirectUri(42).ok).toBe(false);
  });
});

describe("checkRegistration", () => {
  const base = { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
  it("accepts a typical MCP client as a public client for every scope", () => {
    expect(checkRegistration(base)).toEqual({ ok: true, request: { name: "Claude", redirectUris: base.redirect_uris, authMethod: "none", scopes: ["reports:read", "ledger:read", "ledger:draft", "ledger:write"] } });
  });
  it("defaults to a confidential client, as RFC 7591 does", () => {
    const result = checkRegistration({ ...base, token_endpoint_auth_method: undefined });
    expect(result.ok && result.request.authMethod).toBe("client_secret_basic");
  });
  it("keeps only known scopes, and summaries come with full reading", () => {
    const result = checkRegistration({ ...base, scope: "mcp ledger:read" });
    expect(result.ok && result.request.scopes).toEqual(["reports:read", "ledger:read"]);
  });
  it("cleans the name an app gives itself", () => {
    const result = checkRegistration({ ...base, client_name: "  Mu\u202ese\u0000  app  " });
    expect(result.ok && result.request.name).toBe("Muse app");
    const unnamed = checkRegistration({ ...base, client_name: undefined });
    expect(unnamed.ok && unnamed.request.name).toBe("Unnamed app");
    const long = checkRegistration({ ...base, client_name: "x".repeat(500) });
    expect(long.ok && long.request.name.length).toBe(80);
  });
  it("refuses what this server can't honour", () => {
    expect(checkRegistration(null)).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(checkRegistration([])).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(checkRegistration({ ...base, redirect_uris: [] })).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
    expect(checkRegistration({ ...base, redirect_uris: ["http://evil.example/cb"] })).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
    expect(checkRegistration({ ...base, redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) })).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
    expect(checkRegistration({ ...base, grant_types: ["client_credentials"] })).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(checkRegistration({ ...base, grant_types: ["refresh_token"] })).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(checkRegistration({ ...base, response_types: ["token"] })).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(checkRegistration({ ...base, token_endpoint_auth_method: "private_key_jwt" })).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(checkRegistration({ ...base, scope: ["ledger:read"] })).toMatchObject({ ok: false, error: "invalid_client_metadata" });
  });
});

describe("chosenScopes", () => {
  it("keeps the request when the user changes nothing", () => {
    expect(chosenScopes(["ledger:read", "ledger:draft"], undefined)).toEqual(["ledger:read", "ledger:draft"]);
  });
  it("lets the user narrow, including full reading down to summaries", () => {
    expect(chosenScopes(["ledger:read", "ledger:draft", "ledger:write"], ["ledger:read"])).toEqual(["ledger:read"]);
    expect(chosenScopes(["ledger:read"], ["reports:read"])).toEqual(["reports:read"]);
  });
  it("never widens and never grants nothing", () => {
    expect(chosenScopes(["ledger:read"], ["ledger:read", "ledger:write"])).toBeNull();
    expect(chosenScopes(["reports:read"], ["ledger:read"])).toBeNull();
    expect(chosenScopes(["ledger:read"], [])).toBeNull();
    expect(chosenScopes(["ledger:read", "ledger:write"], ["reports:read", "ledger:write"])).toBeNull();
  });
});

describe("metadata", () => {
  it("advertises open registration and public clients", () => {
    const metadata = authorizationServerMetadata(origin);
    expect(metadata.registration_endpoint).toBe(`${origin}/api/oauth/register`);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.scopes_supported).toEqual(["reports:read", "ledger:read", "ledger:draft", "ledger:write"]);
  });
});
