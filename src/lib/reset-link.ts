/**
 * The password reset link to email, always finishing on the app's main domain.
 *
 * Whoever asks for a reset also picks the page the link ends on, and that page receives the reset
 * token. Any trusted origin is accepted there, including a user's own custom domain, so its owner
 * could otherwise collect the token for someone else's account.
 */
export function mainDomainResetUrl(url: string) {
  const link = new URL(url);
  link.searchParams.set("callbackURL", `${link.origin}/?reset=1`);
  return link.toString();
}
