/**
 * External URL validation for "open in browser" actions.
 *
 * Terminal output is untrusted: a hyperlink rendered from shell output must
 * never be able to open arbitrary schemes (javascript:, file:, app launchers,
 * ...). Only http(s) URLs — clicked links and detected local dev servers —
 * are allowed through to the OS opener.
 */
export function validateExternalUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http(s) URLs can be opened in the browser (got ${parsed.protocol})`);
  }
  return parsed.href;
}
