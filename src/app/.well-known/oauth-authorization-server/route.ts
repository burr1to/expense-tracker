import { NextResponse } from "next/server";
import { appOrigin, authorizationServerMetadata } from "../../../lib/agent-oauth";
import { corsPreflight, OAUTH_CORS } from "../../../lib/oauth-cors";

export const dynamic = "force-dynamic";

/** RFC 8414 metadata, so an MCP client such as Muse can find the authorize and token endpoints. */
export function GET(request: Request) {
  return NextResponse.json(authorizationServerMetadata(appOrigin(request)), { headers: { "Cache-Control": "public, max-age=300", ...OAUTH_CORS } });
}

export const OPTIONS = corsPreflight;
