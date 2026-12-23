// Отчёт по объявлениям: общий для кабинета (свои) и админки (все). Только textContent; «—» = нет данных.
const PERIODS = [['today', 'Сегодня'], ['yesterday', 'Вчера'], ['7d', '7 дней'], ['30d', '30 дней'], ['all', 'Всё время'], ['custom', 'Даты']];
const GROUPS = [['listing', 'Объявления'], ['owner', 'Арендодатели'], ['category', 'Категории'], ['city', 'Города'], ['make', 'Марки'], ['model', 'Модели'], ['source', 'Источники']];
const el = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids.filter((k) => k !== null && k !== undefined)); return n; };
const v = (x, suffix = '') => (x === null || x === undefined ? '—' : x.toLocaleString('ru-RU') + suffix);
// «≥»: у части кликов уникальность неизвестна, показано минимальное число
const pair = (total, unique, unknown) => `${v(total)} / ${unknown && unique !== null ? '≥ ' : ''}${v(unique)}`;
const fields = (m) => [
  ['Показы', v(m.impressions)], ['Переходы', v(m.clicks)], ['Просмотры', v(m.views)], ['Посетители', v(m.visitors)],
  ['Клики: все / уник.', pair(m.contacts, m.contactsUnique, m.contactsUnknown)], ['WhatsApp', pair(m.whatsapp, m.whatsappUnique, m.whatsappUnknown)],
  ['Звонок', pair(m.call, m.callUnique, m.callUnknown)], ['Telegram', pair(m.telegram, m.telegramUnique, m.telegramUnknown)], ['Конверсия', v(m.conversion, '%')],
];
const grid = (m, cls) => el('dl', cls, ...fields(m).map(([k, val]) => el('div', '', el('dt', '', k), el('dd', '', val))));

/** base — адрес отчёта; load(url) → Response с уже обновлённой сессией. */
export function mountStats(box, { base, admin = false, load }) {
  const state = { period: '7d', groupBy: 'listing', section: '', from: '', to: '' };
  let seq = 0;
  const query = () => {
    const u = new URLSearchParams({ period: state.period });
    if (state.period === 'custom') { u.set('from', state.from); u.set('to', state.to); }
    if (admin) { u.set('groupBy', state.groupBy); if (state.section) u.set('section', state.section); }
    return u.toString();
  };
  const select = (label, key, options) => {
    const s = el('select', 'st-in', ...options.map(([val, text]) => { const o = el('option', '', text); o.value = val; return o; }));
    s.value = state[key]; s.setAttribute('aria-label', label);
    s.addEventListener('change', () => { state[key] = s.value; dates.hidden = state.period !== 'custom'; refresh(); });
    return s;
  };
  const dateIn = (key, label) => { const i = el('input', 'st-in'); i.type = 'date'; i.max = new Date(Date.now() + 5 * 36e5).toISOString().slice(0, 10); i.setAttribute('aria-label', label); i.addEventListener('change', () => { state[key] = i.value; refresh(); }); return i; };
  const dates = el('span', 'st-dates', dateIn('from', 'С даты'), dateIn('to', 'По дату')); dates.hidden = true;
  const xlsx = el('button', 'btn btn-line btn-sm', 'Скачать Excel'); xlsx.type = 'button';
  const out = el('div', ''); out.setAttribute('aria-live', 'polite');
  box.replaceChildren(el('div', 'st-bar', select('Период', 'period', PERIODS), dates,
    admin ? select('Группировка', 'groupBy', GROUPS) : null, admin ? select('Раздел', 'section', [['', 'Все разделы'], ['taxi', 'Такси'], ['special', 'Спецтехника']]) : null, xlsx), out);

  const ready = () => state.period !== 'custom' || (state.from && state.to && state.from <= state.to);
  xlsx.addEventListener('click', async () => {
    if (!ready()) return;
    xlsx.disabled = true;
    try {
      const r = await load(`${base}.xlsx?${query()}`);
      if (!r.ok) throw new Error(String(r.status));
      const a = el('a', ''); a.href = URL.createObjectURL(await r.blob()); a.download = 'taxirent-stats.xlsx';
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch { out.prepend(el('p', 'st-note', 'Не удалось скачать отчёт.')); }
    xlsx.disabled = false;
  });

  async function refresh() {
    const my = ++seq;
    if (!ready()) { out.replaceChildren(el('p', 'st-note', 'Выберите даты «с» и «по».')); return; }
    out.replaceChildren(el('p', 'st-note', 'Загрузка…'));
    let d;
    try { const r = await load(`${base}?${query()}`); if (!r.ok) throw new Error(String(r.status)); d = await r.json(); }
    catch { if (my === seq) out.replaceChildren(el('p', 'st-note', 'Не удалось загрузить статистику.')); return; }
    if (my !== seq) return;
    const notes = [
      d.trackingSince ? `Показы, переходы и источники собираются с ${d.trackingSince}; более ранняя история неполная.` : 'Показы и переходы ещё не собирались.',
      d.total.contactsUnknown ? `Кликов из истории без признака уникальности: ${d.total.contactsUnknown}. В «уникальные» они не входят.` : null,
      ...d.notes,
      'Нажатие на контакт не означает состоявшуюся аренду.',
    ].filter(Boolean).map((t) => el('p', 'st-note', t));
    const max = Math.max(1, ...d.days.map((x) => x.views));
    const days = d.days.map((x) => { const bar = el('span', 'st-bar-v'); bar.style.width = `${(x.views / max) * 100}%`;
      return el('li', '', el('span', '', x.day.slice(5).split('-').reverse().join('.')), el('span', 'st-track', bar), el('span', '', `${x.views} просм. · ${x.contacts} кл.`)); });
    out.replaceChildren(grid(d.total, 'st-tiles'), ...notes,
      el('h3', '', admin ? GROUPS.find((g) => g[0] === state.groupBy)[1] : 'По объявлениям'),
      d.rows.length ? el('div', 'st-rows', ...d.rows.map((r) => el('article', 'st-row', el('b', '', r.label), grid(r, 'st-mini')))) : el('p', 'st-note', 'За период данных нет.'),
      el('h3', '', 'По дням'), el('ul', 'st-days', ...days));
  }
  refresh();
}
