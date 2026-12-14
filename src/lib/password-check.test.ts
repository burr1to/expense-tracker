import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const verifyPassword = vi.fn();
vi.mock("./auth", () => ({ auth: { api: { verifyPassword: (...args: unknown[]) => verifyPassword(...args) } } }));

/** An activity log that, like Postgres, lets parallel requests interleave between their own steps. */
let rows: { id: string; userId: string; action: string; createdAt: Date }[] = [];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const db = {
  activityLog: {
    create: async ({ data }: { data: { userId: string; action: string } }) => { await tick(); const row = { id: `a${rows.length}`, ...data, createdAt: new Date() }; rows.push(row); return { id: row.id }; },
    count: async ({ where }: { where: { userId: string; action: { in: string[] } } }) => { await tick(); return rows.filter((row) => row.userId === where.userId && where.action.in.includes(row.action)).length; },
    deleteMany: async ({ where }: { where: { id: string } }) => { rows = rows.filter((row) => row.id !== where.id); return { count: 1 }; },
  },
};
vi.mock("./prisma", () => ({ getPrisma: () => db }));

const { confirmPassword, PASSWORD_ATTEMPTS } = await import("./password-check");

describe("confirmPassword", () => {
  beforeEach(() => { rows = []; verifyPassword.mockReset(); });

  it("checks at most the allowed number of passwords, even when guesses arrive in parallel", async () => {
    verifyPassword.mockRejectedValue(new Error("wrong"));
    const results = await Promise.all(Array.from({ length: 25 }, () => confirmPassword("u1", new Headers(), "guess", "Wrong password")));
    expect(verifyPassword.mock.calls.length).toBeLessThanOrEqual(PASSWORD_ATTEMPTS);
    expect(results.filter((result) => !result.ok && result.reason === "locked").length).toBeGreaterThanOrEqual(25 - PASSWORD_ATTEMPTS);
  });

  it("logs each wrong password and leaves nothing behind for a right one", async () => {
    verifyPassword.mockRejectedValueOnce(new Error("wrong")).mockResolvedValueOnce({ status: true });
    expect(await confirmPassword("u1", new Headers(), "wrong", "Wrong password")).toEqual({ ok: false, reason: "wrong" });
    expect(await confirmPassword("u1", new Headers(), "right", "Wrong password")).toEqual({ ok: true });
    expect(rows).toHaveLength(1);
  });

  it("refuses once the limit is reached, without checking the password", async () => {
    verifyPassword.mockRejectedValue(new Error("wrong"));
    for (let attempt = 0; attempt < PASSWORD_ATTEMPTS; attempt += 1) await confirmPassword("u1", new Headers(), "guess", "Wrong password");
    verifyPassword.mockReset();
    expect(await confirmPassword("u1", new Headers(), "right", "Wrong password")).toEqual({ ok: false, reason: "locked" });
    expect(verifyPassword).not.toHaveBeenCalled();
  });
});
