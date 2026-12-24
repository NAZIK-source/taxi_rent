import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../config.js';
import { getListing, PUBLIC_STATUSES, toPublic } from './listings.js';

/** Страница карточки /car/?id=N с серверной SEO-разметкой: уникальные title, description, canonical, Open Graph, Twitter, JSON-LD.
 *  Шаблон — тот же site/car/index.html (в образе копируется в site-templates/car.html), страница остаётся прежней: интерфейс рисует car.js.
 *  Несуществующее, снятое, скрытое (SEO_EXCLUDE_LISTING_IDS) объявление — настоящий HTTP 404; сдано/приостановлено — 200 с noindex. */
let tpl: string | null = null;
function template(): string {
  if (tpl) return tpl;
  const p = [resolve(process.cwd(), 'site-templates/car.html'), resolve(process.cwd(), 'site/car/index.html')].find((x) => existsSync(x));
  if (!p) throw new Error('шаблон карточки не найден');
  return (tpl = readFileSync(p, 'utf8'));
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
const STRIP = /<title>[^<]*<\/title>\s*|<meta (?:name="(?:description|robots|twitter:[^"]*)"|property="og:[^"]*")[^>]*>\s*|<link rel="canonical"[^>]*>\s*/g;

function build(head: { title: string; desc: string; url?: string; image: string; robots?: string; ld?: object }): string {
  const t = esc(head.title), d = esc(head.desc), img = esc(head.image);
  const m = (a: string, b: string, c: string) => `<meta ${a}="${b}" content="${c}">`;
  const lines = [
    `<title>${t}</title>`, m('name', 'description', d),
    ...(head.robots ? [m('name', 'robots', head.robots)] : []),
    ...(head.url ? [`<link rel="canonical" href="${esc(head.url)}">`, m('property', 'og:url', esc(head.url))] : []),
    m('property', 'og:type', 'website'), m('property', 'og:site_name', 'TaxiRent'), m('property', 'og:locale', 'ru_RU'),
    m('property', 'og:title', t), m('property', 'og:description', d), m('property', 'og:image', img),
    m('name', 'twitter:card', 'summary_large_image'), m('name', 'twitter:title', t), m('name', 'twitter:description', d), m('name', 'twitter:image', img),
  ];
  if (head.ld) lines.push(`<script type="application/ld+json">${JSON.stringify(head.ld).replace(/</g, '\\u003c')}</script>`);
  let page = template().replace(STRIP, '').replace('</head>', lines.join('\n') + '\n</head>');
  // Пункт меню раздела спецтехники — только после открытия (статические страницы получают его при публикации сайта).
  if (config.specialPublic) page = page.replace(/<a href="\/cars\/"( aria-current="page")?>Каталог<\/a>(?=\s*<a href="\/#how">)/g, '$&<a class="nav-x" href="/special/">Аренда спецтехники</a>');
  if (config.specialPublic && page.includes('class="nav-x"')) page = page.replace('</header>', '</header>\n<div class="xsw-bar"><div class="wrap"><a class="nav-x" href="/special/">Аренда спецтехники</a></div></div>');
  return page;
}

export async function renderCarPage(rawId: unknown): Promise<{ status: number; html: string }> {
  const base = new URL(config.siteUrl).origin;
  const dflt = `${base}/assets/img/og-default.jpg`;
  const notFound = () => ({ status: 404, html: build({ title: 'Объявление не найдено — TaxiRent', desc: 'Объявление не найдено или снято с публикации.', image: dflt, robots: 'noindex, follow' }) });
  const id = /^[1-9][0-9]{0,15}$/.test(String(rawId ?? '')) ? Number(rawId) : 0;
  if (!id || !Number.isSafeInteger(id)) return notFound();
  const l = await getListing(id);
  if (!l || !PUBLIC_STATUSES.includes(l.status) || config.seoExcludeListingIds.includes(id) || l.is_test) return notFound();
  const p: any = toPublic(l);
  const url = `${base}/car/?id=${id}`;
  const price = p.price_day || p.price_week || p.price_month;
  const title = `${p.title} — аренда под такси${p.city ? ', ' + p.city : ''} | TaxiRent`;
  const own = String(p.description ?? '').replace(/\s+/g, ' ').trim();
  const desc = (own || `${p.title}: аренда для работы в такси${p.city ? ' в г. ' + p.city : ''}.${p.price_day ? ` От ${money(p.price_day)} ₸ в сутки.` : ''}${p.deposit ? ` Залог ${money(p.deposit)} ₸.` : ''}`).slice(0, 200);
  const pid = Array.isArray(p.photo_ids) && p.photo_ids[0];
  const image = pid ? `${base}/api/photos/${Number(pid)}` : dflt;
  const active = p.status === 'active';
  const ld = {
    '@context': 'https://schema.org', '@type': 'Product', name: p.title, description: desc, url, image,
    ...(p.make ? { brand: { '@type': 'Brand', name: p.make } } : {}),
    ...(price ? { offers: { '@type': 'Offer', url, priceCurrency: 'KZT', price: String(price), availability: active ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock' } } : {}),
  };
  return { status: 200, html: build({ title, desc, url, image, ld, robots: active ? undefined : 'noindex, follow' }) };
}
