export const MILIERX_REPOSITORY_URL = "https://github.com/hw10181913/MilierX";
export const MILIERX_RELEASES_URL = `${MILIERX_REPOSITORY_URL}/releases`;

/** Old persisted DBX update metadata must not send MilierX users to its releases. */
export function projectReleaseNavigationUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() === "github.com" && /^\/t8y2\/dbx(?:\/|$)/i.test(parsed.pathname)) return MILIERX_RELEASES_URL;
  } catch {
    /* Non-URL fallbacks retain their caller's existing behavior. */
  }
  return url;
}
