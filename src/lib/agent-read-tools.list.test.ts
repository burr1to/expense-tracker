import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../generated/prisma/client";
import { ledgerReadTools } from "./agent-read-tools";

vi.mock("server-only", () => ({}));
// list_transactions must never fall back to loading the whole ledger.
vi.mock("./ledger-snapshot", async (original) => ({ ...await original<typeof import("./ledger-snapshot")>(), loadLedger: vi.fn(() => { throw new Error("loaded the whole ledger"); }) }));

function fakeDb() {
  const row = { id: "t1", userId: "u1", occurredOn: new Date("2026-12-10T00:00:00Z"), kind: "expense", amountMinor: 1250, category: "food", subcategory: null, area: null, note: "Tea", locationLabel: null, paymentMode: "cash", paymentAccountId: null, groupId: null, shared: false, receipt: null, receiptScanId: null };
  return {
    householdMember: { findUnique: vi.fn(async () => null) },
    user: { findUniqueOrThrow: vi.fn(async () => ({ currency: "NPR" })) },
    transaction: {
      findMany: vi.fn<(query: unknown) => Promise<typeof row[]>>(async () => [row]),
      groupBy: vi.fn(async () => [{ kind: "expense", _sum: { amountMinor: 99_000 }, _count: { _all: 42 } }]),
    },
    paymentAccount: { findMany: vi.fn(async () => []) },
    transactionGroup: { findMany: vi.fn(async () => []) },
    customCategory: { findMany: vi.fn(async () => []) },
  };
}

describe("list_transactions", () => {
  it("filters, totals and limits in the database", async () => {
    const db = fakeDb();
    const tool = ledgerReadTools(db as unknown as PrismaClient, { userId: "u1", grantId: "g1", clientName: "Test", kind: "token", scopes: ["reports:read", "ledger:read"] })
      .find((item) => item.name === "list_transactions")!;
    const result = await tool.run({ from: "2026-12-01", to: "2026-12-14", limit: 1, group_id: "grp" }) as { matched: number; returned: number; totals: { expense: { minor: number } } };

    const query = db.transaction.findMany.mock.calls[0]?.[0] as { take: number; where: { AND: Record<string, unknown>[] } };
    expect(query.take).toBe(1);
    expect(query.where.AND).toContainEqual({ occurredOn: { gte: new Date("2026-12-01T00:00:00.000Z"), lte: new Date("2026-12-14T00:00:00.000Z") } });
    expect(query.where.AND).toContainEqual({ groupId: "grp", userId: "u1" });
    expect(result).toMatchObject({ matched: 42, returned: 1, totals: { expense: { minor: 99_000 } } });
  });
});
