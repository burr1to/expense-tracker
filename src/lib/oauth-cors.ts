import { NextResponse } from "next/server";

/**
 * OAuth discovery, registration, token and revocation endpoints answer browser-based MCP clients
 * (such as MCP Inspector) from any origin. None of them read cookies, so this exposes nothing a
 * server-side client couldn't already do. The MCP endpoint itself keeps refusing foreign origins.
 */
export const OAUTH_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
} as const;

export function corsPreflight() {
  return new NextResponse(null, { status: 204, headers: OAUTH_CORS });
}

/** Copies the CORS headers onto a response. */
export function withCors<T extends Response>(response: T): T {
  for (const [key, value] of Object.entries(OAUTH_CORS)) response.headers.set(key, value);
  return response;
}
