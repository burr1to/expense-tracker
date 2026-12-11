import { NextResponse } from "next/server";
import { appOrigin, protectedResourceMetadata } from "../../../../lib/agent-oauth";
import { corsPreflight, OAUTH_CORS } from "../../../../lib/oauth-cors";

export const dynamic = "force-dynamic";

/** RFC 9728 metadata for the MCP endpoint, served at both the bare path and the path-suffixed form (`…/api/mcp`). */
export function GET(request: Request) {
  return NextResponse.json(protectedResourceMetadata(appOrigin(request)), { headers: { "Cache-Control": "public, max-age=300", ...OAUTH_CORS } });
}

export const OPTIONS = corsPreflight;
