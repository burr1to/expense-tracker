/**
 * The caller's address for rate limits. Headers the hosting platform sets itself come first: on
 * Vercel `x-vercel-forwarded-for` and `x-real-ip` are written by the edge and can't be chosen by the
 * client, while the first `x-forwarded-for` entry is whatever the client sent when no proxy rewrote it.
 */
export function clientAddress(request: Request) {
  const platform = request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip")?.trim();
  if (platform) return platform;
  // Without a platform header, the right-most entry is the one the nearest proxy appended.
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").map((part) => part.trim()).filter(Boolean);
  return forwarded?.at(-1) || "unknown";
}
