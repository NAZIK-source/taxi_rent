// Общая навигация админ-страниц (/admin/…). Доступ к данным проверяет сервер на каждом запросе; здесь только подсказка интерфейса:
// не админ (или нет входа) — вместо содержимого страницы короткое пояснение. Всё выводится через textContent.
const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json' };
const ITEMS = [
  { href: '/admin/', text: 'Панель' },
  { href: '/admin/landlords/', text: 'Арендодатели' },
  { href: '/admin/whatsapp/', text: 'WhatsApp' },
  { href: '/cars/', text: 'Объявления' },
  { href: 'https://t.me/TaxiRent_kz_bot', text: 'Модерация', ext: true },
  { href: '/account/', text: 'Личный кабинет' },
];
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };

async function session() {
  const get = async () => { const r = await fetch('/api/web/session', { headers: HDR }); return r.ok ? r.json() : { authenticated: false }; };
  let d = await get();
  if (!d.authenticated) {                                   // как на остальных страницах: одно обновление сессии
    const r = await fetch('/api/web/auth/refresh', { method: 'POST', headers: HDR });
    if (r.ok) d = await get();
  }
  return d;
}

function render() {
  const box = document.getElementById('adm-nav'); if (!box) return;
  const here = location.pathname.replace(/index\.html$/, '');
  const nav = el('nav', 'adm-nav'); nav.setAttribute('aria-label', 'Разделы администратора');
  for (const it of ITEMS) {
    const a = el('a', 'adm-link', it.text); a.href = it.href;
    if (it.ext) { a.target = '_blank'; a.rel = 'noopener'; }
    if (!it.ext && it.href === here) a.setAttribute('aria-current', 'page');
    nav.append(a);
  }
  box.replaceChildren(nav);
}

function deny(text) {
  const main = document.querySelector('main'); if (main) main.hidden = true;
  const box = document.getElementById('adm-nav'); if (!box) return;
  const p = el('p', 'adm-deny', text); const a = el('a', 'btn btn-y btn-sm', 'Войти в личный кабинет'); a.href = '/account/';
  box.replaceChildren(p, a);
}

(async () => {
  try {
    const d = await session();
    if (d.authenticated && d.user && d.user.admin === true) render();
    else deny(d.authenticated ? 'Раздел доступен только администратору.' : 'Войдите в личный кабинет под администратором и вернитесь.');
  } catch { deny('Нет связи. Обновите страницу.'); }
})();
