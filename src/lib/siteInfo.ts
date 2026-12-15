import { queryRow } from '@/lib/db';

/* Public site identity, set in Admin → Settings → Site Settings (sitedetails table).
   Only the public fields — never the payment keys stored in the same row. */

export const DEFAULT_SITE_NAME = 'Logtek';
/** Names left over from the old site; treated as "not set" */
const LEGACY_NAMES = new Set(['emmmar motors', 'emmmar motors company limited', 'trendeve']);

/** tagline = "Customer Support 1" (sitetag), phone = "Customer Support 2" (sitedesc) in Admin → Settings */
export type SiteInfo = { name: string; tagline: string; phone: string };

let cache: { at: number; info: SiteInfo } | null = null;

export async function getSiteInfo(): Promise<SiteInfo> {
  if (cache && Date.now() - cache.at < 60_000) return cache.info;
  let info: SiteInfo = { name: DEFAULT_SITE_NAME, tagline: '', phone: '' };
  try {
    const row = await queryRow<any>('SELECT sitename, sitetag, sitedesc FROM sitedetails ORDER BY id DESC LIMIT 1');
    const name = String(row?.sitename || '').trim().slice(0, 60);
    info = {
      name: name && !LEGACY_NAMES.has(name.toLowerCase()) ? name : DEFAULT_SITE_NAME,
      tagline: String(row?.sitetag || '').trim().slice(0, 120),
      phone: String(row?.sitedesc || '').trim().slice(0, 40),
    };
  } catch (err) {
    console.error('[siteInfo]', err);
  }
  cache = { at: Date.now(), info };
  return info;
}

/** Call after Admin saves Site Settings so the new name shows straight away */
export const clearSiteInfoCache = () => {
  cache = null;
};
