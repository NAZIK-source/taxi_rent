// Размещение и правка спецтехники: арендодатель (свои), администратор (черновики за арендодателя).
import { auth, onAuth, openLogin, refreshOnce } from './auth.js?v=616ff0052b';
import { emptyState, errorState, h, initChrome, toast } from './ui.js?v=4933c79bf1';

initChrome();
const root = document.getElementById('splace');
const Q = new URLSearchParams(location.search);
const EDIT = Number(Q.get('edit')) || 0;                                     // своё объявление
const DRAFT = Number(Q.get('draft')) || 0;                                   // черновик администратора
const FOR = /^(owner|prospect)-(\d+)$/.exec(Q.get('for') || '');             // новый черновик администратора
const ADMIN = !!(DRAFT || FOR);
const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json' };
const MAX_PHOTOS = 10;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
const draftId = uuid();
let photos = [], busy = 0;

async function call(method, path, body, type) {
  const go = async () => {
    try {
      const r = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store', headers: body ? { ...HDR, 'Content-Type': type || 'application/json' } : HDR,
        body: body && !type ? JSON.stringify(body) : body });
      let data = null; try { data = await r.json(); } catch { /* пусто */ }
      return { status: r.status, data };
    } catch { return { status: 0, data: null }; }
  };
  let r = await go();
  if (r.status === 401 && await refreshOnce()) r = await go();
  return r;
}
const why = (r) => (r.status === 0 ? 'Нет связи с сервером. Повторите.' : (r.data && r.data.message) || 'Не удалось выполнить. Повторите позже.');

async function shrink(file) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob((b) => res(b || file), 'image/jpeg', 0.85));
  } catch { return file; }
}

const thumbs = h('div', { class: 'sp-thumbs' });
function drawPhotos() {
  thumbs.replaceChildren(...photos.map((p, i) => {
    const b = (label, title, fn) => h('button', { class: 'btn btn-line btn-sm', type: 'button', title, 'aria-label': title, onclick: fn }, label);
    return h('div', { class: 'sp-thumb' }, h('img', { src: p.url, alt: `Фото ${i + 1}` }),
      h('div', {}, i ? b('←', 'Переместить раньше', () => { [photos[i - 1], photos[i]] = [photos[i], photos[i - 1]]; drawPhotos(); }) : null,
        b('✕', 'Убрать фото', () => { photos.splice(i, 1); if (!p.old) call('DELETE', `/api/web/me/staged-photos/${p.id}?draft=${draftId}`); drawPhotos(); })));
  }));
}
async function addFiles(files) {
  for (const f of [...files].slice(0, Math.max(0, MAX_PHOTOS - photos.length))) {
    busy++;
    const r = await call('POST', `/api/web/me/staged-photos?draft=${draftId}`, await shrink(f), 'image/jpeg');
    busy--;
    const id = r.data?.photo?.id;
    if ((r.status === 201 || r.status === 200) && id) { if (!photos.some((p) => p.id === id)) photos.push({ id, url: `/api/web/me/staged-photos/${id}?draft=${draftId}` }); drawPhotos(); }
    else toast(why(r), 'error');
  }
}

const field = (label, control) => h('label', { class: 'field' }, h('span', {}, label), control);
const input = (name, label, value, attrs = {}) => field(label, h('input', { class: 'inp', name, value: value ?? '', ...attrs }));
const select = (name, label, options, value) => { const s = h('select', { class: 'sel', name, required: true }, options.map(([v, t]) => h('option', { value: v }, t))); s.value = value || ''; return field(label, s); };
const check = (name, label, on) => h('label', { class: 'sp-check' }, h('input', { type: 'checkbox', name, checked: on }), label);
const area = (name, label, value, max) => { const t = h('textarea', { class: 'inp', name, rows: 4, maxlength: max }); t.value = value || ''; return field(label, t); };
const state = (title, text, ...actions) => root.replaceChildren(emptyState({ title, text, actions }));

function form(meta, l, phone) {
  const specBox = h('div', { class: 'sp-row' });
  const drawSpecs = (cat) => specBox.replaceChildren(...(meta.categories[cat]?.fields || []).map(([k, label, max]) => input('spec_' + k, label, l?.category === cat ? l.specs?.[k] : '',
    k === 'kind' ? { maxlength: max } : { type: 'number', step: 'any', min: 0, max, inputmode: 'decimal' })));
  const submit = h('button', { class: 'btn btn-y', type: 'submit' }, DRAFT || EDIT ? 'Сохранить' : ADMIN ? 'Создать черновик' : 'Отправить на модерацию');
  const err = h('p', { class: 'modal-err', role: 'alert', hidden: true });
  const fail = (t) => { err.textContent = t; err.hidden = false; };
  const f = h('form', { class: 'sp-form' },
    h('div', { class: 'sp-row' }, select('category', 'Категория', [['', 'Выберите'], ...Object.entries(meta.categories).map(([k, v]) => [k, v.name])], l?.category),
      select('city', 'Город', meta.cities.map((c) => [c.slug, c.name]), l?.city || 'almaty')),
    h('div', { class: 'sp-row' }, input('make', 'Марка', l?.make, { required: true, maxlength: 40 }), input('model', 'Модель', l?.model, { required: true, maxlength: 40 })),
    input('year', 'Год выпуска', l?.year, { type: 'number', required: true, inputmode: 'numeric', min: 1950, max: new Date().getFullYear() + 1 }),
    h('p', { class: 'cab-note' }, 'Цены: заполните хотя бы одну.'),
    h('div', { class: 'sp-row' }, [['hour', 'За час, ₸'], ['shift', 'За смену, ₸'], ['day', 'За сутки, ₸'], ['trip', 'За рейс, ₸']].map(([u, t]) => input('price_' + u, t, l?.['price_' + u], { type: 'number', min: 1, inputmode: 'numeric' }))),
    check('with_operator', 'С оператором', l?.with_operator), check('delivery', 'Есть доставка', l?.delivery),
    specBox, area('description', 'Описание', l?.description, 2000), area('terms', 'Условия аренды', l?.terms, 500),
    field('Фотографии (от 1 до 10)', h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', multiple: true, onchange: (e) => { addFiles(e.target.files); e.target.value = ''; } })),
    thumbs,
    ADMIN ? h('p', { class: 'note' }, 'Арендодатель проверит черновик и подтвердит отправку на модерацию в своём кабинете.')
      : [h('p', { class: 'cab-note' }, 'Контактный номер в объявлении: ' + phone), check('accept_terms', 'Принимаю правила сервиса', false), h('a', { href: '/terms/', target: '_blank', rel: 'noopener' }, 'Правила сервиса')],
    err, submit);
  f.elements.category.addEventListener('change', (e) => drawSpecs(e.target.value));
  drawSpecs(l?.category);
  f.addEventListener('submit', async (e) => {
    e.preventDefault(); err.hidden = true;
    const d = new FormData(f), num = (k) => (d.get(k) ? Number(d.get(k)) : undefined);
    if (busy) return fail('Дождитесь загрузки фотографий');
    if (!photos.length) return fail('Добавьте хотя бы одну фотографию');
    if (!['hour', 'shift', 'day', 'trip'].some((u) => num('price_' + u))) return fail('Укажите хотя бы одну цену');
    if (!ADMIN && !d.get('accept_terms')) return fail('Примите правила сервиса');
    const specs = {};
    for (const [k] of meta.categories[d.get('category')]?.fields || []) { const v = String(d.get('spec_' + k) || '').trim(); if (v) specs[k] = k === 'kind' ? v : Number(v); }
    const body = { draft_id: draftId, accept_terms: true, category: d.get('category'), city: d.get('city'), make: d.get('make').trim(), model: d.get('model').trim(), year: num('year'),
      price_hour: num('price_hour'), price_shift: num('price_shift'), price_day: num('price_day'), price_trip: num('price_trip'),
      with_operator: !!d.get('with_operator'), delivery: !!d.get('delivery'), specs, description: d.get('description').trim() || undefined, terms: d.get('terms').trim() || undefined,
      photo_ids: photos.filter((p) => !p.old).map((p) => p.id), keep_ids: l ? photos.filter((p) => p.old).map((p) => p.id) : undefined,
      contact_phone: ADMIN ? undefined : phone };
    const [method, path] = DRAFT ? ['PUT', '/api/web/admin/special-drafts/' + DRAFT] : FOR ? ['POST', `/api/web/admin/${FOR[1] === 'owner' ? 'users' : 'prospects'}/${FOR[2]}/special`]
      : EDIT ? ['PUT', '/api/web/me/special/' + EDIT] : ['POST', '/api/web/me/special'];
    submit.disabled = true;
    const r = await call(method, path, body);
    if (r.status === 200 || r.status === 201) {
      if (ADMIN) return state('Черновик сохранён', 'Он появится в кабинете арендодателя.', h('a', { class: 'btn btn-y', href: '/admin/landlords/' }, 'К арендодателям'));
      return state('Отправлено на модерацию', 'Статус виден в личном кабинете.', h('a', { class: 'btn btn-y', href: '/account/' }, 'В кабинет'));
    }
    submit.disabled = false; fail(why(r));
  });
  root.replaceChildren(h('h1', {}, DRAFT || EDIT ? 'Редактирование объявления' : 'Разместить спецтехнику'), f);
  drawPhotos();
}

async function start() {
  if (auth.status === 'loading') return;
  if (auth.status !== 'auth') return state('Войдите, чтобы продолжить', 'Один аккаунт TaxiRent для такси и спецтехники.', h('button', { class: 'btn btn-y', type: 'button', onclick: openLogin }, 'Войти'));
  const meta = await (await fetch('/api/special/meta', { credentials: 'same-origin' })).json().catch(() => null);
  if (!meta) return root.replaceChildren(errorState(null, () => location.reload()));
  let l = null, phone = '';
  if (EDIT || DRAFT) {
    const r = await call('GET', DRAFT ? '/api/web/admin/special-drafts/' + DRAFT : '/api/web/me/special/' + EDIT);
    if (r.status !== 200) return state('Объявление недоступно', why(r), h('a', { class: 'btn btn-line', href: '/account/' }, 'В кабинет'));
    l = r.data.listing;
    photos = l.photo_ids.map((id) => ({ id, old: true, url: DRAFT ? `/api/special/admin-photos/${id}` : `/api/web/me/photos/${id}` }));
  }
  if (!ADMIN) {
    const r = await call('GET', '/api/web/me/listing-form');
    phone = r.data?.contact_phone || '';
    if (!phone) return state('Нужен контактный номер', 'Укажите и подтвердите номер в личном кабинете.', h('a', { class: 'btn btn-y', href: '/account/' }, 'В кабинет'));
  }
  form(meta, l, phone);
}

let last = null;
const run = () => { if (auth.status !== last) { last = auth.status; start().catch(() => root.replaceChildren(errorState(null, () => location.reload()))); } };
onAuth(run); run();
