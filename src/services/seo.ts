import { config } from '../config.js';
import { q } from '../db.js';

const MAX_URLS = 45_000;                                       // лимит протокола sitemap — 50 000
const STATIC_PAGES = ['/', '/cars/', '/calculator/', '/calculator/driver/', '/calculator/owner/', '/privacy/', '/terms/', '/delete-account/'];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** sitemap.xml: публичные страницы и ТОЛЬКО активные объявления (снятые, сданные, на модерации, отклонённые — нет). Исключения: SEO_EXCLUDE_LISTING_IDS (тестовые). */
export async function buildSitemap(): Promise<string> {
  const base = new URL(config.siteUrl).origin;
  const rows = await q(
    `SELECT l.id, l.updated_at, l.section FROM listings l WHERE l.status='active' AND (l.section='taxi' OR $2::boolean) AND NOT (l.id = ANY($1::bigint[])) AND NOT l.is_test ORDER BY l.id LIMIT ${MAX_URLS}`,
    [config.seoExcludeListingIds, config.specialPublic],
  );
  // Раздел спецтехники попадает в sitemap только после открытия (SPECIAL_PUBLIC).
  const urls = [...STATIC_PAGES, ...(config.specialPublic ? ['/special/'] : [])].map((p) => `<url><loc>${esc(base + p)}</loc></url>`);
  for (const r of rows) urls.push(`<url><loc>${esc(`${base}${r.section === 'special' ? '/special/' : '/car/'}?id=${Number(r.id)}`)}</loc><lastmod>${new Date(r.updated_at).toISOString()}</lastmod></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}
