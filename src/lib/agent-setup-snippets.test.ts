import { describe, expect, it } from "vitest";
import { mcpUrl, setupSnippets } from "./agent-setup-snippets";

const url = mcpUrl("https://ledger.example/");
const token = "syr_pat_abc-DEF_123";

describe("setupSnippets", () => {
  const snippets = Object.fromEntries(setupSnippets(url, token).map((snippet) => [snippet.id, snippet.code]));

  it("builds the MCP URL from the origin", () => {
    expect(url).toBe("https://ledger.example/api/mcp");
  });

  it("gives valid JSON for every JSON config", () => {
    for (const id of ["cursor", "vscode", "claude-desktop"]) expect(() => JSON.parse(snippets[id])).not.toThrow();
    expect(JSON.parse(snippets.cursor).mcpServers.saveyorupee).toEqual({ url, headers: { Authorization: `Bearer ${token}` } });
    expect(JSON.parse(snippets.vscode).servers.saveyorupee.type).toBe("http");
    expect(JSON.parse(snippets["claude-desktop"]).mcpServers.saveyorupee.args).toEqual(["-y", "mcp-remote", url, "--header", "Authorization:${AUTH_HEADER}"]);
  });

  it("quotes the Claude Code command so a shell passes the JSON through whole", () => {
    const match = /^claude mcp add-json saveyorupee '(.+)' --scope user$/.exec(snippets["claude-code"]);
    expect(match).not.toBeNull();
    expect(JSON.parse(match![1])).toEqual({ type: "http", url, headers: { Authorization: `Bearer ${token}` } });
  });

  it("keeps the token out of Codex's config, in an environment variable", () => {
    expect(snippets.codex).toContain(`export SAVEYORUPEE_TOKEN=${token}`);
    expect(snippets.codex).toContain("--bearer-token-env-var SAVEYORUPEE_TOKEN");
  });
});
