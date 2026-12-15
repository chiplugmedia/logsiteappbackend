import { queryRow } from '@/lib/db';

/* Public site identity, set in Admin → Settings → Site Settings (sitedetails table).
   Only the public fields — never the payment keys stored in the same row. */

export const DEFAULT_SITE_NAME = 'Logtek';
/** Names left over from the old site; treated as "not set" */
const LEGACY_NAMES = new Set(['emmmar motors', 'emmmar motors company limited', 'trendeve']);

/** tagline = "Customer Support 1" (sitetag), phone = "Customer Support 2" (sitedesc) in Admin → Settings.
    telegram = Customer Support 1 read as a Telegram link (the floating Telegram support button); '' when it isn't one. */
export type SiteInfo = { name: string; tagline: string; phone: string; telegram: string };

/** "@logteksupport", "logteksupport", "t.me/logteksupport", "https://telegram.me/x" → "https://t.me/…"; anything else → '' */
export function telegramLink(raw: string): string {
  let v = String(raw || '').trim();
  if (!v) return '';
  if (/^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(v)) return `https://t.me/${v.replace(/^@/, '')}`;
  v = v.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  const m = v.match(/^(?:t\.me|telegram\.me|telegram\.dog)\/([A-Za-z0-9_+\-\/]{2,100})$/i);
  return m ? `https://t.me/${m[1].replace(/\/+$/, '')}` : '';
}

let cache: { at: number; info: SiteInfo } | null = null;

export async function getSiteInfo(): Promise<SiteInfo> {
  if (cache && Date.now() - cache.at < 60_000) return cache.info;
  let info: SiteInfo = { name: DEFAULT_SITE_NAME, tagline: '', phone: '', telegram: '' };
  try {
    const row = await queryRow<any>('SELECT sitename, sitetag, sitedesc FROM sitedetails ORDER BY id DESC LIMIT 1');
    const name = String(row?.sitename || '').trim().slice(0, 60);
    info = {
      name: name && !LEGACY_NAMES.has(name.toLowerCase()) ? name : DEFAULT_SITE_NAME,
      tagline: String(row?.sitetag || '').trim().slice(0, 120),
      phone: String(row?.sitedesc || '').trim().slice(0, 40),
      telegram: telegramLink(String(row?.sitetag || '')),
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
