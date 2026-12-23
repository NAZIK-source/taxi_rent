// Админ-страница «Арендодатели»: предварительные карточки, черновики объявлений, передача аккаунту. Всё выводится только через textContent.
const BASE = '/api/web/admin';
const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json' };
const $ = (id) => document.getElementById(id);
const PHONE_BAD = 'Проверьте номер: нужен казахстанский номер в формате +7…';
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const button = (text, fn, cls = 'btn btn-line btn-sm') => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; };
const note = (t) => { $('note').textContent = t || ''; };
const MSG = { 401: 'Войдите в личный кабинет (/account/) под администратором и вернитесь.', 403: 'Нет прав: нужна роль администратора.', 429: 'Слишком часто. Подождите немного.', 503: 'Недоступно на сервере (проверьте загрузку фото и настройки).' };
const why = (r) => (r.data && r.data.message) || MSG[r.status] || 'Не получилось. Проверьте данные.';
const STATUS = { draft: 'черновик', pending: 'на модерации', active: 'опубликовано', rejected: 'отклонено', archived: 'в архиве', blocked: 'заблокировано' };

async function api(path, opts = { headers: HDR }, retried = false) {
  const res = await fetch(BASE + path, opts);
  if (res.status === 401 && !retried) {
    const r = await fetch('/api/web/auth/refresh', { method: 'POST', headers: HDR });
    if (r.ok) return api(path, opts, true);
  }
  let data = null;
  try { data = await res.json(); } catch { /* пустой ответ */ }
  return { status: res.status, ok: res.ok, data };
}
const send = (method, body) => ({ method, headers: { ...HDR, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

let busy = false, view = { prospect: null, ownerId: null, ownerName: '' };
async function run(fn) {
  if (busy) return;
  busy = true; document.body.setAttribute('aria-busy', 'true');
  try { await fn(); } catch { note('Нет связи. Проверьте список и повторите.'); }
  finally { busy = false; document.body.removeAttribute('aria-busy'); }
}
const show = (name) => { for (const id of ['home', 'detail', 'car']) $(id).hidden = id !== name; $('back').hidden = name === 'home'; if (name === 'home') $('title').textContent = 'Арендодатели'; };

// ---------- главная ----------
async function loadHome() {
  show('home');
  const r = await api('/prospects' + ($('flt').value ? '?status=' + $('flt').value : ''));
  if (!r.ok) { $('plist').replaceChildren(); return note(why(r)); }
  $('plist').replaceChildren(...r.data.items.map((p) => {
    const b = button('', () => { note(''); run(() => openProspect(p.id)); }, 'll-row');
    b.append(el('strong', '', p.name), el('div', '', `${p.kind === 'company' ? 'Компания' : 'Частное лицо'}${p.city ? ' · ' + p.city : ''}`),
      el('span', 'll-meta', `${p.status_label} · авто: ${p.cars} (черновиков: ${p.drafts})`));
    return b;
  }));
  if (!r.data.items.length) $('plist').replaceChildren(el('p', 'll-meta', 'Карточек пока нет.'));
}

async function loadMeta() {
  try {
    const m = await (await fetch('/api/meta')).json();
    $('np-city').replaceChildren(...m.cities.map((c) => { const o = el('option', '', c.name); o.value = c.slug; return o; }));
    const apps = $('c-apps');
    apps.replaceChildren(...m.taxiApps.map((a) => { const l = el('label', 'll-chk'); const i = document.createElement('input'); i.type = 'checkbox'; i.value = a.id; l.append(i, document.createTextNode(' ' + a.name)); return l; }));
    $('makes').replaceChildren(...m.makes.map((x) => { const o = document.createElement('option'); o.value = x.make; return o; }));
  } catch { /* справочник необязателен: поля ручные */ }
}

$('flt').addEventListener('change', () => run(loadHome));
$('find').addEventListener('submit', (e) => {
  e.preventDefault();
  run(async () => {
    const r = await api('/landlords/search?phone=' + encodeURIComponent($('find-phone').value));
    const out = $('found'); out.replaceChildren();
    if (!r.ok) return note(r.status === 422 ? PHONE_BAD : why(r));
    note('');
    for (const a of r.data.accounts) {
      const c = el('div', 'll-card');
      c.append(el('strong', '', a.name || 'Аккаунт №' + a.user_id), el('span', 'll-meta', a.blocked ? 'заблокирован' : a.phone_verified ? 'номер подтверждён через Telegram' : 'номер введён вручную, не подтверждён'));
      if (!a.blocked) { const acts = el('div', 'll-acts'); acts.append(button('Подготовить объявление', () => openCar({ ownerId: a.user_id, ownerName: a.name || '№' + a.user_id })), specialLink('owner-' + a.user_id)); c.append(acts); }
      out.append(c);
    }
    for (const p of r.data.prospects) {
      const c = el('div', 'll-card');
      c.append(el('strong', '', 'Карточка: ' + p.name), el('span', 'll-meta', `авто: ${p.cars}`));
      const acts = el('div', 'll-acts'); acts.append(button('Открыть', () => run(() => openProspect(p.id)))); c.append(acts); out.append(c);
    }
    if (!r.data.accounts.length && !r.data.prospects.length) {
      const c = el('div', 'll-card'); c.append(el('div', '', 'Ничего не найдено.'));
      const acts = el('div', 'll-acts'); acts.append(button('Создать карточку с этим номером', () => { $('np-phone').value = $('find-phone').value; $('np-name').focus(); })); c.append(acts); out.append(c);
    }
  });
});
$('newp').addEventListener('submit', (e) => {
  e.preventDefault();
  run(async () => {
    const r = await api('/prospects', send('POST', { kind: $('np-kind').value, name: $('np-name').value.trim(), city: $('np-city').value || undefined, phone: $('np-phone').value, consent_note: $('np-consent').value.trim() }));
    if (!r.ok) return note(r.data && r.data.error === 'invalid' && r.data.field === 'phone' ? PHONE_BAD : why(r));
    $('newp').reset(); note('Карточка создана.'); await openProspect(r.data.id);
  });
});

// ---------- карточка ----------
async function openProspect(id) {
  const r = await api('/prospects/' + id);
  if (!r.ok) { show('home'); return note(why(r)); }
  const p = r.data; view = { prospect: p, ownerId: null, ownerName: '' };
  show('detail'); $('title').textContent = p.name;
  const d = $('detail'); d.replaceChildren();
  const head = el('div', 'll-card');
  head.append(el('strong', '', p.name), el('div', '', `${p.kind === 'company' ? 'Компания' : 'Частное лицо'} · ${p.phone}`),
    el('span', 'll-meta', `${{ active: 'Ожидает регистрации', linked: 'Подключён', archived: 'В архиве' }[p.status]} · согласие: ${p.consent_note}`));
  d.append(head);
  d.append(el('h2', '', `Объявления (${p.cars.length})`));
  for (const c of p.cars) {
    const box = el('div', 'll-card');
    box.append(el('strong', '', c.title || 'Авто №' + c.id), el('span', 'll-meta', `${STATUS[c.status] || c.status} · фото: ${c.photos}`));
    if (c.status === 'draft' && p.status === 'active') {
      const acts = el('div', 'll-acts');
      if (c.section === 'special') { const a = el('a', 'btn btn-line btn-sm', 'Изменить'); a.href = '/special/place/?draft=' + c.id; acts.append(a); }
      acts.append(button('Удалить черновик', () => {
        const yes = button('Да, удалить', () => run(async () => { const x = await api('/draft-listings/' + c.id, send('DELETE')); note(x.ok ? '' : why(x)); await openProspect(id); }));
        acts.replaceChildren(yes, button('Нет', () => run(() => openProspect(id))));
      }));
      box.append(acts);
    }
    d.append(box);
  }
  if (p.status === 'active') {
    const acts = el('div', 'll-acts');
    acts.append(button('Добавить авто', () => openCar({ prospect: p }), 'btn btn-y btn-sm'), specialLink('prospect-' + p.id));
    if (!p.cars.length) acts.append(button('В архив', () => run(async () => { const x = await api('/prospects/' + id + '/archive', send('POST', {})); note(x.ok ? 'Карточка в архиве.' : why(x)); await loadHome(); })));
    d.append(acts);
    d.append(el('h2', '', 'Передача арендодателю'));
    if (!p.candidates.length) d.append(el('p', 'll-meta', 'Аккаунта с этим номером пока нет. Когда арендодатель зарегистрируется и подтвердит номер в Telegram-боте, он появится здесь.'));
    for (const a of p.candidates) {
      const box = el('div', 'll-card');
      const ok = a.phone_verified && !a.blocked;
      box.append(el('strong', '', a.name || 'Аккаунт №' + a.user_id),
        el('span', 'll-meta', a.blocked ? 'заблокирован' : a.phone_verified ? 'номер подтверждён через Telegram' : 'номер не подтверждён — передача невозможна, пока арендодатель не подтвердит номер в боте'));
      const acts = el('div', 'll-acts');
      const ask = button('Передать…', () => {
        const yes = button(`Да, передать ${p.cars.length} авто этому аккаунту`, () => { yes.disabled = true; run(async () => {
          const x = await api('/prospects/' + id + '/transfer', send('POST', { user_id: a.user_id }));
          note(x.ok ? 'Передано. Арендодатель увидит черновики в кабинете.' : why(x)); await openProspect(id); }); }, 'btn btn-y btn-sm');
        acts.replaceChildren(el('span', 'll-meta', 'Проверьте: это тот же человек, что дал согласие.'), yes, button('Отмена', () => run(() => openProspect(id))));
      });
      ask.disabled = !ok; acts.append(ask); box.append(acts); d.append(box);
    }
  }
}

const specialLink = (target) => { const a = el('a', 'btn btn-line btn-sm', 'Добавить спецтехнику'); a.href = '/special/place/?for=' + target; return a; };

// ---------- форма авто ----------
const APPS_RESET = () => $('c-apps').querySelectorAll('input').forEach((i) => { i.checked = false; });
function openCar(t) {
  view = { prospect: t.prospect || null, ownerId: t.ownerId || null, ownerName: t.ownerName || '' };
  $('car').reset(); APPS_RESET(); $('c-km').disabled = true;
  show('car'); $('title').textContent = t.prospect ? t.prospect.name : t.ownerName;
  $('car-title').textContent = 'Новое авто (черновик)';
  $('car').hidden = false; $('home').hidden = true; $('detail').hidden = true; $('back').hidden = false;
  $('car').dataset.draft = crypto.randomUUID();
}
$('c-mil').addEventListener('change', () => { $('c-km').disabled = $('c-mil').value !== 'lim'; });
const num = (id) => { const v = $(id).value.trim(); return v === '' ? undefined : Number(v); };
$('car').addEventListener('submit', (e) => {
  e.preventDefault();
  run(async () => {
    const draft = $('car').dataset.draft;
    const ids = [];
    for (const f of $('c-photos').files) {
      const r = await api('/staged-photos?draft=' + draft, { method: 'POST', headers: { ...HDR, 'Content-Type': f.type }, body: f });
      if (!r.ok) return note('Фото «' + f.name + '» не принято: ' + why(r));
      ids.push(r.data.photo.id);
    }
    const body = {
      draft_id: draft, make: $('c-make').value.trim(), model: $('c-model').value.trim(), year: num('c-year'),
      price_day: num('c-day'), price_week: num('c-week'), price_month: num('c-month'), deposit: num('c-deposit'),
      gearbox: $('c-gear').value || undefined, fuel: $('c-fuel').value || undefined,
      taxi_apps: [...$('c-apps').querySelectorAll('input:checked')].map((i) => i.value),
      no_downpayment: $('c-nodown').checked, buyout: $('c-buyout').checked, delivery: $('c-deliv').checked,
      fleet_terms: $('c-terms').value.trim() || undefined, description: $('c-desc').value.trim() || undefined,
      photo_ids: ids,
    };
    if ($('c-mil').value === 'lim') body.mileage_limit_km = num('c-km'); else body.mileage_unlimited = true;
    if (view.prospect && view.prospect.city) body.city = view.prospect.city;
    const path = view.prospect ? `/prospects/${view.prospect.id}/listings` : `/users/${view.ownerId}/draft-listings`;
    const r = await api(path, send('POST', body));
    if (!r.ok) return note(why(r) + (r.data && r.data.field ? ' (поле: ' + r.data.field + ')' : ''));
    note(r.data.similar ? `Черновик сохранён. Внимание: у этого арендодателя уже есть похожих авто: ${r.data.similar}.` : 'Черновик сохранён.');
    if (view.prospect) await openProspect(view.prospect.id); else { show('home'); }
  });
});
$('car-cancel').addEventListener('click', () => { note(''); if (view.prospect) run(() => openProspect(view.prospect.id)); else run(loadHome); });
$('back').addEventListener('click', () => { note(''); run(loadHome); });

loadMeta();
run(loadHome);
