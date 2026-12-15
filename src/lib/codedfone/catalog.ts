import { query } from '@/lib/db';
import { ensureCodedfoneTables } from './schema';

/** Platform ids match the frontend's SOCIAL_BRANDS keys; anything else is 'other'. */
export type PlatformId =
  | 'instagram'
  | 'tiktok'
  | 'facebook'
  | 'youtube'
  | 'x'
  | 'telegram'
  | 'spotify'
  | 'linkedin'
  | 'twitch'
  | 'snapchat'
  | 'gmail'
  | 'whatsapp'
  | 'other';

const PLATFORM_RULES: [PlatformId, RegExp][] = [
  ['instagram', /instagram|\big\b|\binsta\b/i],
  ['tiktok', /tik\s?tok/i],
  ['facebook', /facebook|\bfb\b/i],
  ['youtube', /you\s?tube/i],
  ['x', /twitter|\(x\)|^x\s*-|\bx\.com\b/i],
  ['telegram', /telegram/i],
  ['spotify', /spotify/i],
  ['linkedin', /linked\s?in/i],
  ['twitch', /twitch/i],
  ['snapchat', /snapchat/i],
  ['whatsapp', /whats\s?app/i],
  ['gmail', /gmail|google/i],
];

export function detectPlatform(...texts: (string | null | undefined)[]): PlatformId {
  const t = texts.filter(Boolean).join(' ');
  for (const [id, re] of PLATFORM_RULES) if (re.test(t)) return id;
  return 'other';
}

const LIVE_NUMBER = `s.is_active = 1 AND s.is_available = 1 AND s.stock > 0 AND c.is_active = 1 AND c.is_available = 1`;

/** Buy Numbers step 1: every service that has stock somewhere. */
export async function numberServices() {
  await ensureCodedfoneTables();
  const rows = await query<any>(
    `SELECT s.service_code AS code, MIN(s.name) AS name, COUNT(*) AS countries,
            MIN(COALESCE(s.custom_price, s.price)) AS fromPrice, SUM(s.stock) AS stock
       FROM cf_number_services s JOIN cf_countries c ON c.id = s.country_id
      WHERE ${LIVE_NUMBER}
      GROUP BY s.service_code
      ORDER BY countries DESC, name ASC`
  );
  return rows.map((r: any) => ({
    code: r.code,
    name: r.name,
    countries: Number(r.countries),
    fromPrice: Number(r.fromPrice),
    stock: Number(r.stock),
    platform: detectPlatform(r.name),
  }));
}

/** Buy Numbers step 2: countries (cheapest first) for one service. */
export async function numberCountries(service: string) {
  await ensureCodedfoneTables();
  const rows = await query<any>(
    `SELECT c.id, c.name, COALESCE(s.custom_price, s.price) AS price, s.stock
       FROM cf_number_services s JOIN cf_countries c ON c.id = s.country_id
      WHERE s.service_code = ? AND ${LIVE_NUMBER}
      ORDER BY price ASC, c.name ASC`,
    [service]
  );
  return rows.map((r: any) => ({ id: Number(r.id), name: r.name, price: Number(r.price), stock: Number(r.stock) }));
}

/** Buy Account: all live products (descriptions trimmed for the list). */
export async function accountProducts() {
  await ensureCodedfoneTables();
  const rows = await query<any>(
    `SELECT sku, category, name, LEFT(COALESCE(description, ''), 600) AS description, icon_url,
            COALESCE(custom_price, price) AS price, stock, in_stock, min_qty, max_qty
       FROM cf_log_products
      WHERE is_active = 1 AND is_available = 1 AND (COALESCE(custom_price, price)) > 0
      ORDER BY in_stock DESC, category ASC, price ASC`
  );
  return rows.map((r: any) => ({
    sku: r.sku,
    category: r.category,
    name: r.name,
    description: r.description,
    price: Number(r.price),
    stock: Number(r.stock),
    inStock: !!Number(r.in_stock),
    min: Number(r.min_qty) || 1,
    max: Number(r.max_qty) || 1,
    platform: detectPlatform(r.category, r.name),
    /** Sujan's own image for this product (or its platform/category), when it sends one */
    icon: r.icon_url || null,
  }));
}

/** Boost step 1: categories that have at least one orderable service. */
export async function boostCategories() {
  await ensureCodedfoneTables();
  const rows = await query<any>(
    `SELECT category, COUNT(*) AS services, MIN(COALESCE(custom_price_per_1000, price_per_1000)) AS fromRate
       FROM cf_smm_services
      WHERE is_active = 1 AND is_available = 1 AND orderable = 1
      GROUP BY category
      ORDER BY services DESC, category ASC`
  );
  return rows.map((r: any) => ({
    category: r.category,
    services: Number(r.services),
    fromRate: Number(r.fromRate),
    platform: detectPlatform(r.category),
  }));
}

/** Boost step 2: services in one category. */
export async function boostServices(category: string) {
  await ensureCodedfoneTables();
  const rows = await query<any>(
    `SELECT sku, name, COALESCE(custom_price_per_1000, price_per_1000) AS rate, min_qty, max_qty
       FROM cf_smm_services
      WHERE category = ? AND is_active = 1 AND is_available = 1 AND orderable = 1
      ORDER BY rate ASC, name ASC`,
    [category]
  );
  return rows.map((r: any) => ({
    sku: r.sku,
    name: r.name,
    rate: Number(r.rate),
    min: Number(r.min_qty) || 1,
    max: Number(r.max_qty) || 1,
  }));
}
