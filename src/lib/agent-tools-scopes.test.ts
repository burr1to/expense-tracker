import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../generated/prisma/client";
import { effectiveScopes, type AgentScope } from "./agent-access";
import { ledgerTools } from "./agent-tools";
import { handleMessage, InsufficientScopeError } from "./mcp-protocol";

vi.mock("server-only", () => ({}));

// Listing and refusing never touch the database, so a stand-in is enough here.
const db = {} as PrismaClient;
const toolsFor = (scopes: AgentScope[]) => ledgerTools(db, { userId: "u1", grantId: "g1", clientName: "Test", kind: "token", scopes: effectiveScopes(scopes) }, "https://ledger.example");

async function listed(scopes: AgentScope[]) {
  const response = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, toolsFor(scopes), effectiveScopes(scopes));
  return (response as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name).sort();
}

const SUMMARY_TOOLS = ["get_budgets", "get_cash_forecast", "get_ledger_context", "get_month_overview", "get_monthly_report", "get_savings_goals"];

describe("what each access level can call", () => {
  it("summaries only: totals and plans, nothing with individual entries", async () => {
    expect(await listed(["reports:read"])).toEqual(SUMMARY_TOOLS);
  });

  it("full reading includes every summary tool and the detailed ones", async () => {
    const names = await listed(["ledger:read"]);
    expect(names).toEqual(expect.arrayContaining([...SUMMARY_TOOLS, "list_transactions", "list_transfers", "get_place_trends", "get_activity_log"]));
    expect(names).not.toContain("send_for_review");
    expect(names).not.toContain("add_transaction");
  });

  it("refuses a detailed tool to a summaries-only connection with insufficient_scope", async () => {
    const call = { jsonrpc: "2.0" as const, id: 2, method: "tools/call", params: { name: "list_transactions", arguments: {} } };
    await expect(handleMessage(call, toolsFor(["reports:read"]), ["reports:read"])).rejects.toBeInstanceOf(InsufficientScopeError);
  });

  it("review-only access sees just the review queue tools", async () => {
    expect(await listed(["ledger:draft"])).toEqual(["list_review_queue", "send_for_review"]);
  });

  it("full access adds the write tools", async () => {
    const names = await listed(["ledger:read", "ledger:draft", "ledger:write"]);
    expect(names).toEqual(expect.arrayContaining(["add_transaction", "edit_transaction", "delete_transaction", "add_transfer", "delete_transfer", "recategorize_transactions"]));
  });
});
