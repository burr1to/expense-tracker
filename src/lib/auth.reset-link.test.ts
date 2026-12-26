import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MAIN = "https://app.example";
const CUSTOM = "https://finance.example.net";

vi.mock("better-auth/adapters/prisma", async () => {
  const { memoryAdapter } = await import("better-auth/adapters/memory");
  const now = new Date();
  return {
    prismaAdapter: () => memoryAdapter({
      user: [{ id: "u1", email: "sita@example.com", name: "Sita", emailVerified: true, createdAt: now, updatedAt: now }],
      session: [], account: [], verification: [],
    }),
  };
});
vi.mock("./prisma", () => ({ getPrisma: () => ({}) }));
vi.mock("./activity-recorder", () => ({ recordActivitySafely: vi.fn() }));
vi.mock("./receipt-storage", () => ({ removeStoredReceipts: vi.fn() }));

describe("password reset links", () => {
  const send = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BETTER_AUTH_URL", MAIN);
    vi.stubEnv("BETTER_AUTH_SECRET", "a-long-test-value-that-is-not-used-anywhere");
    vi.stubEnv("BETTER_AUTH_TRUSTED_ORIGINS", CUSTOM);
    vi.stubEnv("RESEND_API_KEY", "test");
    vi.stubEnv("AUTH_EMAIL_FROM", "SaveYoRupee <ledger@example.com>");
    send.mockReset().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", send);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  async function requestReset(origin: string, redirectTo: string) {
    const { auth } = await import("./auth");
    // Better Auth turns its origin check off under NODE_ENV=test; production has it on.
    (await auth.$context).skipOriginCheck = false;
    const response = await auth.handler(new Request(`${origin}/api/auth/request-password-reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ email: "sita@example.com", redirectTo }),
    }));
    return { auth, response };
  }

  it.each([
    ["the main domain", MAIN, `${MAIN}/?reset=1`],
    ["a trusted custom domain", CUSTOM, `${CUSTOM}/?reset=1`],
    ["the main domain, aimed at a custom one", MAIN, `${CUSTOM}/collect`],
  ])("finishes on the main domain when requested from %s", async (_label, origin, redirectTo) => {
    const { auth, response } = await requestReset(origin, redirectTo);
    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);

    const { html } = JSON.parse(send.mock.calls[0][1].body) as { html: string };
    const link = html.match(/href="([^"]+)"/)![1];
    expect(link).not.toContain("finance.example.net");

    const followed = await auth.handler(new Request(link));
    const destination = new URL(followed.headers.get("location")!);
    expect(destination.origin).toBe(MAIN);
    expect(destination.searchParams.get("reset")).toBe("1");
    expect(destination.searchParams.get("token")).toBeTruthy();
  });

  it("refuses a domain that is not trusted", async () => {
    const { response } = await requestReset(MAIN, "https://evil.example/collect");
    expect(response.status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });
});
