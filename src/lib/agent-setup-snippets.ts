/**
 * Copy-ready setup for common MCP clients, shown once with a new token. Formats follow each
 * client's own docs (checked December 2026). Safe to import in the browser.
 */

export interface SetupSnippet {
  id: string;
  label: string;
  /** Where the snippet goes, in a few words. */
  where: string;
  code: string;
}

export const MCP_SERVER_NAME = "saveyorupee";

export function mcpUrl(origin: string) {
  return `${origin.replace(/\/$/, "")}/api/mcp`;
}

export function setupSnippets(url: string, token: string): SetupSnippet[] {
  const header = `Bearer ${token}`;
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      where: "Run in a terminal. Remove --scope user to add it to this project only.",
      // add-json sets the header reliably; `claude mcp add -H` has dropped headers in some versions.
      code: `claude mcp add-json ${MCP_SERVER_NAME} '${JSON.stringify({ type: "http", url, headers: { Authorization: header } })}' --scope user`,
    },
    {
      id: "cursor",
      label: "Cursor",
      where: "Add to ~/.cursor/mcp.json, then reload MCP servers.",
      code: json({ mcpServers: { [MCP_SERVER_NAME]: { url, headers: { Authorization: header } } } }),
    },
    {
      id: "vscode",
      label: "VS Code",
      where: "Add to .vscode/mcp.json, or run “MCP: Open User Configuration”.",
      code: json({ servers: { [MCP_SERVER_NAME]: { type: "http", url, headers: { Authorization: header } } } }),
    },
    {
      id: "codex",
      label: "Codex",
      where: "Keep the token in your shell profile, then add the server once.",
      code: `export SAVEYORUPEE_TOKEN=${token}\ncodex mcp add ${MCP_SERVER_NAME} --url ${url} --bearer-token-env-var SAVEYORUPEE_TOKEN`,
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      where: "Add to claude_desktop_config.json (Settings → Developer → Edit Config). Needs Node.js 18+.",
      // No spaces in the arg: Claude Desktop on Windows splits args at spaces.
      code: json({ mcpServers: { [MCP_SERVER_NAME]: { command: "npx", args: ["-y", "mcp-remote", url, "--header", "Authorization:${AUTH_HEADER}"], env: { AUTH_HEADER: header } } } }),
    },
    {
      id: "other",
      label: "Other",
      where: "Any MCP client that speaks Streamable HTTP and can send a header.",
      code: `URL: ${url}\nHeader: Authorization: ${header}`,
    },
  ];
}
