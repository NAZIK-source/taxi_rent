// Калькуляторы заработка водителя и доходности авто. Формулы — calc-core.js (копия формул бота, совпадение проверяет тест).
import { initChrome } from './ui.js?v=b89b4ebfc7';
import './auth.js?v=0';
import { stepsOf, parseAmount, errorOf, driverCalc, ownerCalc, money, pct, MONTH_DAYS } from './calc-core.js?v=bc684be1d6';

initChrome();

const kind = document.body.dataset.calc;                       // 'driver' | 'owner'
const steps = Object.fromEntries(stepsOf(kind).map((s) => [s.key, s]));
const form = document.getElementById('kc-form');
const out = document.getElementById('kc-out');
const sticky = document.getElementById('kc-sticky');
const fields = [...form.querySelectorAll('[data-k]')];
const fmtNum = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const neg = (n) => (n > 0 ? '−' + money(n) : money(n));
const rub = (n) => money(n);

function read() {
  const v = {}; let ok = true;
  for (const el of fields) {
    const k = el.dataset.k; const err = errorOf(steps[k], el.value);
    const box = el.closest('.kc-f'); box.classList.toggle('bad', !!err);
    el.setAttribute('aria-invalid', err ? 'true' : 'false');
    box.querySelector('.kc-e').textContent = err || '';
    if (err) ok = false; else v[k] = parseAmount(el.value, steps[k]);
  }
  return ok ? v : null;
}

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
function row(tbl, label, value, cls) { const tr = el('tr', cls === 'tot' ? 'kc-tot' : ''); tr.append(el('th', '', label)); tr.lastChild.scope = 'row'; tr.append(el('td', cls === 'tot' ? '' : cls || '', value)); tbl.append(tr); }
function sec(tbl, label) { const tr = el('tr', 'kc-sec'); const th = el('th', '', label); th.colSpan = 2; tr.append(th); tbl.append(tr); }
const COLORS = { net: '#86EFAC', commission: '#FDBA74', rent: '#93C5FD', fuel: '#FDE047', tax: '#C4B5FD', other: '#CBD5E1', service: '#93C5FD', dep: '#FDBA74' };

function bar(parts, total) {
  const wrap = el('div'); const b = el('div', 'kc-bar'); b.setAttribute('role', 'img'); const leg = el('ul', 'kc-leg');
  b.setAttribute('aria-label', 'Структура: ' + parts.filter((p) => p.v > 0).map((p) => `${p.name} ${pct(p.v / total * 100)}`).join(', '));
  for (const p of parts) { if (!(p.v > 0)) continue; const i = el('i'); i.style.width = (p.v / total * 100) + '%'; i.style.background = COLORS[p.k]; b.append(i);
    const li = el('li'); const d = el('i'); d.style.background = COLORS[p.k]; li.append(d, `${p.name} ${pct(p.v / total * 100)}`); leg.append(li); }
  wrap.append(b, leg); return wrap;
}

function renderDriver(v) {
  const r = driverCalc(v); const card = el('div', 'kc-card');
  card.append(el('div', 'kc-cap', 'На руки в месяц (ориентир)'), el('div', 'kc-big' + (r.net < 0 ? ' neg' : ''), rub(r.net)), el('div', 'kc-sub', `≈ ${rub(r.netPerWorkDay)} за рабочий день`));
  if (r.net < 0) card.append(el('p', 'kc-warn', 'При таких условиях расходы больше выручки — вы работаете в минус.'));
  const t = el('table', 'kc-tbl'); t.append(el('caption', 'sr', 'Разбивка доходов и расходов за месяц'));
  sec(t, 'Доход'); row(t, `Выручка (${v.workDays} дн. × ${rub(v.revenue)})`, rub(r.gross), 'plus');
  sec(t, 'Расходы');
  row(t, `Комиссия (${pct(v.commission)})`, neg(r.commission), 'minus');
  row(t, `Аренда авто (${r.rentDays} дн. × ${rub(v.rent)})`, neg(r.rent), 'minus');
  row(t, `Топливо (${v.workDays} дн. × ${rub(v.fuel)})`, neg(r.fuel), 'minus');
  row(t, `Налоги (${pct(v.tax)})`, neg(r.tax), 'minus');
  row(t, 'Прочие расходы', neg(r.other), 'minus');
  row(t, 'Итого на руки', rub(r.net), 'tot');
  card.append(t);
  const exp = [{ k: 'commission', name: 'комиссия', v: r.commission }, { k: 'rent', name: 'аренда', v: r.rent }, { k: 'fuel', name: 'топливо', v: r.fuel }, { k: 'tax', name: 'налоги', v: r.tax }, { k: 'other', name: 'прочее', v: r.other }];
  const spent = exp.reduce((a, p) => a + p.v, 0);
  if (r.gross > 0 && spent > 0) { const parts = r.net > 0 ? [...exp, { k: 'net', name: 'на руки', v: r.net }] : exp; card.append(bar(parts, r.net > 0 ? r.gross : spent)); }
  if (r.breakEvenDay !== null) card.append(el('div', 'kc-sub', `Чтобы выйти в ноль, нужна выручка не меньше ${rub(r.breakEvenDay)} в день.`));
  return { card, main: rub(r.net), neg: r.net < 0 };
}

function renderOwner(v) {
  const r = ownerCalc(v); const card = el('div', 'kc-card');
  card.append(el('div', 'kc-cap', 'Чистый доход в месяц (ориентир)'), el('div', 'kc-big' + (r.cash < 0 ? ' neg' : ''), rub(r.cash)),
    el('div', 'kc-sub', `Доходность ${pct(r.yieldYear)} годовых от стоимости авто (${pct(r.yieldYearAfterDep)} с амортизацией)`));
  if (r.cash < 0) card.append(el('p', 'kc-warn', 'При таких условиях расходы больше выручки.'));
  const t = el('table', 'kc-tbl'); t.append(el('caption', 'sr', 'Разбивка доходов и расходов за месяц'));
  sec(t, 'Доход'); row(t, `Выручка (${r.rentedDays} дн. × ${rub(v.rentDay)})`, rub(r.revenue), 'plus');
  sec(t, 'Расходы');
  row(t, `Налог (${pct(v.tax)})`, neg(r.tax), 'minus');
  row(t, 'Обслуживание', neg(r.service), 'minus');
  row(t, 'Прочие расходы (год ÷ 12)', neg(r.otherMonth), 'minus');
  row(t, 'Чистый доход до амортизации', rub(r.cash), 'tot');
  sec(t, 'Амортизация');
  row(t, `Удешевление авто (${pct(v.deprec)} в год)`, neg(r.depMonth), 'minus');
  row(t, 'С учётом амортизации', rub(r.afterDep), 'tot');
  card.append(t);
  const exp = [{ k: 'tax', name: 'налог', v: r.tax }, { k: 'service', name: 'обслуживание', v: r.service }, { k: 'other', name: 'прочее', v: r.otherMonth }];
  const spent = exp.reduce((a, p) => a + p.v, 0);
  if (r.revenue > 0 && spent > 0) card.append(bar(r.cash > 0 ? [...exp, { k: 'net', name: 'чистый доход', v: r.cash }] : exp, r.cash > 0 ? r.revenue : spent));
  card.append(el('div', 'kc-sub', `Занятость: ${r.rentedDays} из ${MONTH_DAYS} дн. (${pct(r.occupancy)})`));
  card.append(el('div', 'kc-sub', r.paybackYears !== null ? `Окупаемость по чистому доходу: ${(Math.round(r.paybackYears * 10) / 10).toString().replace('.', ',')} г. (без учёта перепродажи)` : 'При таких условиях автомобиль не окупается: доход не покрывает расходы.'));
  return { card, main: rub(r.cash), neg: r.cash < 0 };
}

function update() {
  const v = read(); out.replaceChildren();
  if (!v) { const c = el('div', 'kc-card'); c.append(el('p', 'kc-empty', 'Исправьте выделенные поля — расчёт появится сразу.')); out.append(c); if (sticky) sticky.hidden = true; return; }
  const res = kind === 'driver' ? renderDriver(v) : renderOwner(v);
  out.append(res.card);
  if (sticky) { sticky.hidden = false; const sv = sticky.querySelector('.kc-sv'); sv.textContent = res.main; sv.classList.toggle('neg', res.neg); }
}

for (const f of fields) {
  f.addEventListener('input', update);
  f.addEventListener('blur', () => { const s = steps[f.dataset.k]; const n = parseAmount(f.value, s); if (n !== null && s.unit === 'money') f.value = fmtNum(n); });
}
form.addEventListener('submit', (e) => e.preventDefault());
document.getElementById('kc-reset')?.addEventListener('click', () => { for (const f of fields) f.value = f.defaultValue; update(); });
update();
