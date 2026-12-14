import { describe, expect, it } from "vitest";
import { clientAddress } from "./client-address";

const request = (headers: Record<string, string>) => new Request("https://ledger.example/api", { headers });

describe("client address", () => {
  it("prefers headers the platform sets over ones the client can send", () => {
    expect(clientAddress(request({ "x-forwarded-for": "1.1.1.1", "x-vercel-forwarded-for": "9.9.9.9" }))).toBe("9.9.9.9");
    expect(clientAddress(request({ "x-forwarded-for": "1.1.1.1", "x-real-ip": "8.8.8.8" }))).toBe("8.8.8.8");
  });

  it("takes the entry the nearest proxy appended when only x-forwarded-for is present", () => {
    expect(clientAddress(request({ "x-forwarded-for": "6.6.6.6, 7.7.7.7" }))).toBe("7.7.7.7");
    expect(clientAddress(request({}))).toBe("unknown");
  });
});
