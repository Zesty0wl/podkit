/** Country names and flags for ISO 3166-1 alpha-2 codes (from request.cf.country). */

let names: Intl.DisplayNames | null = null;

/** English (UK) country name, e.g. "GB" -> "United Kingdom". Unknown codes come back unchanged. */
export function countryName(code: string | null | undefined): string {
  const c = (code || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(c) || c === 'XX') return '';
  if (c === 'T1') return 'Tor network';
  try {
    names ??= new Intl.DisplayNames(['en-GB'], { type: 'region', fallback: 'code' });
    return names.of(c) ?? c;
  } catch {
    return c;
  }
}

/** Regional-indicator flag emoji for a two-letter code, or '' for anything else. */
export function countryFlag(code: string | null | undefined): string {
  const c = (code || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(c) || c === 'XX' || c === 'T1') return '';
  return String.fromCodePoint(...[...c].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}
