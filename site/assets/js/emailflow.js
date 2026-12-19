// Вход, регистрация и привязка почты по одноразовому коду. Общий для окна входа и кабинета. Код и адрес нигде не сохраняются в браузере
// (ни localStorage, ни sessionStorage); секрет попытки лежит в HttpOnly-cookie. Все тексты из API вставляются через textContent (h()).
import { h } from './ui.js?v=5f16326445';

const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web', Accept: 'application/json', 'Content-Type': 'application/json' };
async function post(path, body) {
  try {
    const res = await fetch(path, { method: 'POST', headers: HDR, credentials: 'same-origin', cache: 'no-store', body: JSON.stringify(body || {}) });
    let data = null; try { data = await res.json(); } catch { /* пусто */ }
    return { net: false, status: res.status, data };
  } catch { return { net: true, status: 0, data: null }; }
}
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.max(0, s) % 60).padStart(2, '0')}`;
export const EMAIL_MSG = {
  net: 'Нет соединения с сервером. Проверьте интернет и попробуйте ещё раз.',
  rate: 'Слишком много попыток. Подождите немного и попробуйте снова.',
  down: 'Вход по почте сейчас недоступен. Попробуйте позже или войдите через Telegram.',
  send: 'Не удалось отправить письмо. Проверьте адрес и попробуйте ещё раз.',
  gone: 'Попытка устарела. Запросите код заново.',
  expired: 'Срок действия кода истёк. Запросите новый код.',
  failed: 'Не удалось подтвердить адрес. Начните заново.',
  taken: 'Этот адрес уже используется в другом аккаунте. Войдите через него или укажите другой адрес.',
  linked: 'Почта уже подключена к вашему аккаунту.',
  reauth: 'Для безопасности войдите в кабинет заново и повторите.',
  privileged: 'Для аккаунтов администраторов и модераторов вход по почте и паролю отключён. Войдите через Telegram.',
  badpw: 'Неверная почта или пароль. Если пароль забыт, нажмите «Забыли пароль?».',
};

/**
 * mode: 'login' (вход/регистрация) или 'link' (добавить почту в кабинете).
 * o: { mode, startPath, setTitle(t), onLogin(pending), onLinked(), onBack(), backText }
 * Возвращает { destroy() }: гасит таймеры и отменяет незавершённую попытку.
 */
export function mountEmailFlow(box, o) {
  let id = null, timers = [], gen = 0, dead = false;
  const clear = () => { timers.forEach(clearInterval); timers = []; };
  const cancel = () => { if (id) { post(`/api/web/auth/email/${encodeURIComponent(id)}/cancel`); id = null; } };
  const show = (...n) => { clear(); box.replaceChildren(...n.filter(Boolean)); const f = box.querySelector('[data-autofocus]'); if (f) f.focus(); };
  const err = () => h('p', { class: 'modal-err', role: 'alert', hidden: true });
  const say = (el, t) => { el.textContent = t; el.hidden = false; };
  const back = () => (o.onBack ? h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => { cancel(); o.onBack(); } }, o.backText || 'Назад к выбору способа') : null);

  function viewEmail(msg) {
    o.setTitle && o.setTitle(o.mode === 'link' ? 'Добавить почту' : 'Вход по электронной почте');
    const e = err(); if (msg) say(e, msg);
    const inp = h('input', { id: 'em-in', type: 'email', inputmode: 'email', autocomplete: 'email', autocapitalize: 'off', spellcheck: 'false', maxlength: '254', placeholder: 'name@example.com', 'data-autofocus': '', 'aria-label': 'Электронная почта' });
    const go = h('button', { class: 'btn btn-y btn-block', type: 'submit' }, 'Получить код');
    const form = h('form', { class: 'em-form', novalidate: true }, inp, e, go);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault(); if (go.disabled) return;
      const v = inp.value.trim(); e.hidden = true;
      if (!v || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return say(e, 'Проверьте адрес электронной почты');
      go.disabled = true; go.textContent = 'Отправляем…'; const my = ++gen;
      const r = await post(o.startPath, { email: v });
      if (dead || my !== gen) return;
      go.disabled = false; go.textContent = 'Получить код';
      if (r.net) return say(e, EMAIL_MSG.net);
      if (r.status === 201 && r.data) { id = r.data.attempt_id; return viewCode(r.data, v); }
      if (r.status === 422) return say(e, (r.data && r.data.message) || 'Проверьте адрес электронной почты');
      if (r.status === 429) return say(e, EMAIL_MSG.rate);
      if (r.status === 502) return say(e, EMAIL_MSG.send);
      if (r.status === 503) return say(e, EMAIL_MSG.down);
      if (r.status === 409) return say(e, EMAIL_MSG.linked);
      if (r.status === 403 && r.data && r.data.error === 'reauth_required') return say(e, EMAIL_MSG.reauth);
      if (r.status === 403) return say(e, 'Запрос отклонён. Обновите страницу (или приложение) и повторите.');
      say(e, 'Не удалось отправить код. Попробуйте ещё раз.');
    });
    const toPw = o.mode === 'login' ? h('button', { class: 'btn btn-line btn-block', type: 'button', 'data-login-password': '', onclick: () => viewPassword() }, 'Войти по паролю') : null;
    show(h('p', { class: 'modal-p' }, o.mode === 'link' ? 'Мы отправим код на новую почту. Войти по ней можно будет в тот же аккаунт.' : 'Мы отправим на почту одноразовый код. Пароль не нужен.'), form, toPw, back());
  }

  function viewCode(d, typed) {
    o.setTitle && o.setTitle('Введите код из письма');
    const my = ++gen; let left = d.expires_in, wait = d.resend_after;
    const e = err(), inp = h('input', { id: 'em-code', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]*', maxlength: '12', class: 'em-code', 'aria-label': 'Код из письма', placeholder: '000000', 'data-autofocus': '' });
    const life = h('p', { class: 'modal-note' }), resend = h('button', { class: 'btn btn-line btn-block', type: 'button' });
    let busy = false;
    const tick = () => { life.textContent = left > 0 ? `Код действует ещё ${clock(left)}` : 'Срок действия кода истёк'; resend.disabled = wait > 0; resend.textContent = wait > 0 ? `Повторить через ${wait} с` : 'Отправить ещё раз'; };
    const verify = async () => {
      const code = inp.value.replace(/\D/g, '').slice(0, 6); if (busy || code.length !== 6) return; busy = true; e.hidden = true; inp.disabled = true;
      const r = await post(`/api/web/auth/email/${encodeURIComponent(id)}/verify`, { code });
      busy = false; if (dead || my !== gen) return; inp.disabled = false;
      const st = r.data && r.data.status;
      if (r.net) { say(e, EMAIL_MSG.net); return inp.focus(); }
      if (r.status === 200 && st === 'ok') { id = null; return o.onLogin(r.data.registration === 'pending'); }
      if (r.status === 200 && st === 'linked') { id = null; return o.onLinked && o.onLinked(); }
      if (r.status === 200 && st === 'choose') return viewChoose(r.data.masked_email || d.masked_email);
      if (r.status === 422 && st === 'wrong') { inp.value = ''; say(e, `Неверный код. Осталось попыток: ${r.data.attempts_left}.`); return inp.focus(); }
      if (r.status === 429) { say(e, EMAIL_MSG.rate); return inp.focus(); }
      id = null;
      if (r.status === 410) return viewEmail(EMAIL_MSG.expired);
      if (r.status === 409) return viewEmail(st === 'already_linked' ? EMAIL_MSG.linked : EMAIL_MSG.taken);
      if (r.status === 403 && st === 'reauth_required') return viewEmail(EMAIL_MSG.reauth);
      if (r.status === 403 && st === 'privileged') return viewEmail(EMAIL_MSG.privileged);
      if (r.status === 403) return viewEmail(EMAIL_MSG.failed);
      viewEmail(EMAIL_MSG.gone);
    };
    inp.addEventListener('input', () => { inp.value = inp.value.replace(/\D/g, '').slice(0, 6); if (inp.value.length === 6) verify(); });   // вставка кода целиком и автозаполнение
    resend.addEventListener('click', async () => {
      if (wait > 0 || resend.disabled) return; resend.disabled = true; e.hidden = true;
      const r = await post(`/api/web/auth/email/${encodeURIComponent(id)}/resend`);
      if (dead || my !== gen) return;
      if (r.status === 200 && r.data) { left = r.data.expires_in; wait = r.data.resend_after; inp.value = ''; say(e, 'Новый код отправлен. Прежний больше не действует.'); e.classList.add('ok'); tick(); return; }
      e.classList.remove('ok');
      if (r.net) say(e, EMAIL_MSG.net); else if (r.status === 429 && r.data && r.data.error === 'too_soon') wait = r.data.retry_after || 60;
      else if (r.status === 429) say(e, r.data && r.data.error === 'resend_limit' ? 'Достигнут предел отправок. Начните заново с другого адреса или позже.' : EMAIL_MSG.rate);
      else if (r.status === 502) say(e, EMAIL_MSG.send); else if (r.status === 404) { id = null; return viewEmail(EMAIL_MSG.gone); } else say(e, 'Не удалось отправить код. Попробуйте ещё раз.');
      tick();
    });
    const change = h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => { cancel(); viewEmail(); } }, 'Изменить адрес');
    show(h('p', { class: 'modal-p' }, 'Код отправлен на адрес:'), h('p', { class: 'em-addr' }, d.masked_email || typed), h('p', { class: 'modal-note' }, 'Проверьте также папку «Спам».'), inp, e, life, resend, change, back());
    tick(); timers.push(setInterval(() => { left = Math.max(0, left - 1); wait = Math.max(0, wait - 1); tick(); }, 1000));
  }

  function viewChoose(masked) {
    o.setTitle && o.setTitle('Этот адрес ещё не зарегистрирован');
    const e = err(); const mine = id;
    const create = h('button', { class: 'btn btn-y btn-block', type: 'button', 'data-autofocus': '' }, 'Создать аккаунт');
    const have = h('button', { class: 'btn btn-line btn-block', type: 'button' }, 'У меня уже есть аккаунт');
    create.addEventListener('click', async () => {
      create.disabled = have.disabled = true; e.hidden = true;
      const r = await post(`/api/web/auth/email/${encodeURIComponent(mine)}/create`);
      if (dead) return;
      if (r.status === 200) { id = null; const pend = r.data && r.data.registration === 'pending'; return viewOffer(() => o.onLogin(pend)); }
      create.disabled = have.disabled = false;
      if (r.net) return say(e, EMAIL_MSG.net);
      id = null; viewEmail(r.status === 410 ? EMAIL_MSG.expired : r.status === 403 && r.data && r.data.status === 'privileged' ? EMAIL_MSG.privileged : r.status === 403 ? EMAIL_MSG.failed : EMAIL_MSG.gone);
    });
    have.addEventListener('click', async () => {
      create.disabled = have.disabled = true;
      const r = await post(`/api/web/auth/email/${encodeURIComponent(mine)}/existing`); if (dead) return;
      if (r.net) { create.disabled = have.disabled = false; return say(e, EMAIL_MSG.net); }
      id = null; viewExisting();
    });
    show(h('p', { class: 'modal-p' }, 'Этот адрес подтверждён, но аккаунта с ним пока нет:'), h('p', { class: 'em-addr' }, masked), h('p', { class: 'modal-p' }, 'Что сделать?'), create, have, e);
  }
  function viewExisting() {
    o.setTitle && o.setTitle('Войдите прежним способом');
    show(h('p', { class: 'modal-p' }, 'Чтобы не создавать второй аккаунт, войдите так, как входили раньше (Telegram). Затем в кабинете откройте «Способы входа» и нажмите «Добавить почту».'),
      o.onBack ? h('button', { class: 'btn btn-y btn-block', type: 'button', 'data-autofocus': '', onclick: () => o.onBack() }, 'Вернуться ко входу') : null);
  }

  // ───── вход по паролю, восстановление, предложение пароля после регистрации ─────
  const pwInput = (idv, label, ac, first) => h('input', { id: idv, type: 'password', autocomplete: ac, maxlength: '128', 'aria-label': label, placeholder: label, ...(first ? { 'data-autofocus': '' } : {}) });
  const showPw = (...inps) => h('label', { class: 'em-show' }, h('input', { type: 'checkbox', onchange: (ev) => inps.forEach((i) => { i.type = ev.target.checked ? 'text' : 'password'; }) }), ' Показать пароль');
  const MAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

  function viewPassword(msg, typed) {
    o.setTitle && o.setTitle('Вход по паролю');
    const e = err(); if (msg) say(e, msg);
    const em = h('input', { id: 'pw-email', type: 'email', inputmode: 'email', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false', maxlength: '254', placeholder: 'name@example.com', 'aria-label': 'Электронная почта', value: typed || '', ...(typed ? {} : { 'data-autofocus': '' }) });
    const pw = pwInput('pw-in', 'Пароль', 'current-password', !!typed);
    const go = h('button', { class: 'btn btn-y btn-block', type: 'submit' }, 'Войти');
    const form = h('form', { class: 'em-form', novalidate: true }, em, pw, showPw(pw), e, go);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault(); if (go.disabled) return; e.hidden = true;
      const v = em.value.trim(); if (!MAIL_RE.test(v)) return say(e, 'Проверьте адрес электронной почты');
      if (!pw.value) return say(e, 'Введите пароль');
      go.disabled = true; go.textContent = 'Входим…'; const my = ++gen;
      const r = await post('/api/web/auth/password/login', { email: v, password: pw.value });
      if (dead || my !== gen) return; go.disabled = false; go.textContent = 'Войти'; pw.value = '';
      if (r.net) return say(e, EMAIL_MSG.net);
      if (r.status === 200 && r.data && r.data.status === 'ok') return o.onLogin(r.data.registration === 'pending');
      if (r.status === 401) return say(e, EMAIL_MSG.badpw);
      if (r.status === 429) return say(e, EMAIL_MSG.rate);
      if (r.status === 403 && r.data && r.data.status === 'privileged') return say(e, EMAIL_MSG.privileged);
      if (r.status === 503) return say(e, EMAIL_MSG.down);
      say(e, 'Не удалось войти. Попробуйте ещё раз.');
    });
    const forgot = h('button', { class: 'btn btn-line btn-block', type: 'button', 'data-forgot': '', onclick: () => viewForgot(em.value.trim()) }, 'Забыли пароль?');
    const code = h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => viewEmail() }, 'Войти по коду из письма');
    show(form, forgot, code, back());
  }

  function viewForgot(typed, msg) {
    o.setTitle && o.setTitle('Восстановление пароля');
    const e = err(); if (msg) say(e, msg);
    const inp = h('input', { id: 'rs-in', type: 'email', inputmode: 'email', autocomplete: 'email', autocapitalize: 'off', spellcheck: 'false', maxlength: '254', placeholder: 'name@example.com', 'aria-label': 'Электронная почта', value: typed || '', 'data-autofocus': '' });
    const go = h('button', { class: 'btn btn-y btn-block', type: 'submit' }, 'Получить код');
    const form = h('form', { class: 'em-form', novalidate: true }, inp, e, go);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault(); if (go.disabled) return; e.hidden = true;
      const v = inp.value.trim(); if (!MAIL_RE.test(v)) return say(e, 'Проверьте адрес электронной почты');
      go.disabled = true; go.textContent = 'Отправляем…'; const my = ++gen;
      const r = await post('/api/web/auth/password/reset/start', { email: v });
      if (dead || my !== gen) return; go.disabled = false; go.textContent = 'Получить код';
      if (r.net) return say(e, EMAIL_MSG.net);
      if (r.status === 201 && r.data) { id = r.data.attempt_id; return viewReset(r.data); }
      if (r.status === 429) return say(e, EMAIL_MSG.rate);
      if (r.status === 502) return say(e, EMAIL_MSG.send);
      if (r.status === 503) return say(e, EMAIL_MSG.down);
      say(e, 'Не удалось отправить код. Попробуйте ещё раз.');
    });
    show(h('p', { class: 'modal-p' }, 'Мы отправим на почту одноразовый код, по которому вы зададите новый пароль.'), form,
      h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => viewPassword(null, inp.value.trim()) }, 'Назад ко входу по паролю'));
  }

  function viewReset(d) {
    o.setTitle && o.setTitle('Новый пароль');
    const my = ++gen; let left = d.expires_in, wait = d.resend_after;
    const e = err();
    const code = h('input', { id: 'rs-code', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]*', maxlength: '12', class: 'em-code', 'aria-label': 'Код из письма', placeholder: '000000', 'data-autofocus': '' });
    const pw = pwInput('rs-pw', 'Новый пароль (от 6 символов)', 'new-password');
    const go = h('button', { class: 'btn btn-y btn-block', type: 'submit' }, 'Сохранить пароль и войти');
    const life = h('p', { class: 'modal-note' }), resend = h('button', { class: 'btn btn-line btn-block', type: 'button' });
    const tick = () => { life.textContent = left > 0 ? `Код действует ещё ${clock(left)}` : 'Срок действия кода истёк'; resend.disabled = wait > 0; resend.textContent = wait > 0 ? `Повторить через ${wait} с` : 'Отправить ещё раз'; };
    const form = h('form', { class: 'em-form', novalidate: true }, code, pw, showPw(pw), e, go);
    code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 6); });
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault(); if (go.disabled) return; e.hidden = true;
      if (code.value.length !== 6) return say(e, 'Введите 6 цифр из письма');
      go.disabled = true; const r = await post(`/api/web/auth/password/reset/${encodeURIComponent(id)}/confirm`, { code: code.value, password: pw.value });
      if (dead || my !== gen) return; go.disabled = false; const st = r.data && r.data.status;
      if (r.net) return say(e, EMAIL_MSG.net);
      if (r.status === 200 && st === 'ok') { id = null; return o.onLogin(r.data.registration === 'pending'); }
      if (r.status === 422 && st === 'weak') return say(e, r.data.message || 'Пароль не подходит');
      if (r.status === 422 && st === 'wrong') { code.value = ''; say(e, `Неверный код. Осталось попыток: ${r.data.attempts_left}.`); return code.focus(); }
      if (r.status === 429) return say(e, EMAIL_MSG.rate);
      id = null;
      if (r.status === 410) return viewForgot('', EMAIL_MSG.expired);
      if (r.status === 403 && st === 'privileged') return viewPassword(EMAIL_MSG.privileged);
      if (r.status === 403) return viewForgot('', EMAIL_MSG.failed);
      viewForgot('', EMAIL_MSG.gone);
    });
    resend.addEventListener('click', async () => {
      if (wait > 0 || resend.disabled) return; resend.disabled = true; e.hidden = true;
      const r = await post(`/api/web/auth/email/${encodeURIComponent(id)}/resend`);
      if (dead || my !== gen) return;
      if (r.status === 200 && r.data) { left = r.data.expires_in; wait = r.data.resend_after; code.value = ''; say(e, 'Новый код отправлен. Прежний больше не действует.'); e.classList.add('ok'); tick(); return; }
      e.classList.remove('ok'); if (r.status === 429 && r.data && r.data.error === 'too_soon') wait = r.data.retry_after || 60; else say(e, r.status === 429 ? EMAIL_MSG.rate : 'Не удалось отправить код. Попробуйте ещё раз.');
      tick();
    });
    show(h('p', { class: 'modal-p' }, 'Если такой аккаунт есть, код отправлен на адрес:'), h('p', { class: 'em-addr' }, d.masked_email), h('p', { class: 'modal-note' }, 'Проверьте также папку «Спам».'), form, life, resend,
      h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => { cancel(); viewPassword(); } }, 'Назад ко входу по паролю'));
    tick(); timers.push(setInterval(() => { left = Math.max(0, left - 1); wait = Math.max(0, wait - 1); tick(); }, 1000));
  }

  // После регистрации по коду предлагаем (не навязываем) создать пароль.
  function viewOffer(done) {
    o.setTitle && o.setTitle('Создайте пароль');
    const e = err(); const pw = pwInput('of-pw', 'Пароль (от 6 символов)', 'new-password', true);
    const go = h('button', { class: 'btn btn-y btn-block', type: 'submit' }, 'Сохранить пароль');
    const form = h('form', { class: 'em-form', novalidate: true }, pw, showPw(pw), e, go);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault(); if (go.disabled) return; e.hidden = true; go.disabled = true;
      const r = await post('/api/web/auth/password/set', { password: pw.value });
      if (dead) return; go.disabled = false;
      if (r.net) return say(e, EMAIL_MSG.net);
      if (r.status === 200) return done();
      if (r.status === 422) return say(e, (r.data && r.data.message) || 'Пароль не подходит');
      say(e, 'Не удалось сохранить пароль. Его можно задать позже в кабинете.');
    });
    show(h('p', { class: 'modal-p' }, 'Так вы сможете входить по почте и паролю. Это необязательно: вход по коду из письма останется.'), form,
      h('button', { class: 'btn btn-line btn-block', type: 'button', 'data-skip-password': '', onclick: () => done() }, 'Пропустить'));
  }

  viewEmail();
  return { destroy() { dead = true; clear(); cancel(); } };
}

/** Установка/смена пароля в кабинете. o: { hasPassword, onDone(), onClose() } */
export function mountPasswordSet(box, o) {
  const e = h('p', { class: 'modal-err', role: 'alert', hidden: true });
  const say = (t) => { e.textContent = t; e.hidden = false; };
  const mk = (idv, label, ac, first) => h('input', { id: idv, type: 'password', autocomplete: ac, maxlength: '128', 'aria-label': label, placeholder: label, ...(first ? { 'data-autofocus': '' } : {}) });
  const cur = o.hasPassword ? mk('pc-cur', 'Текущий пароль', 'current-password', true) : null;
  const pw = mk('pc-new', 'Новый пароль (от 6 символов)', 'new-password', !o.hasPassword);
  const go = h('button', { class: 'btn btn-y btn-block', type: 'submit' }, o.hasPassword ? 'Изменить пароль' : 'Сохранить пароль');
  const show = h('label', { class: 'em-show' }, h('input', { type: 'checkbox', onchange: (ev) => [cur, pw].filter(Boolean).forEach((i) => { i.type = ev.target.checked ? 'text' : 'password'; }) }), ' Показать пароль');
  const form = h('form', { class: 'em-form', novalidate: true }, cur, pw, show, e, go);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); if (go.disabled) return; e.hidden = true; go.disabled = true;
    const r = await post('/api/web/auth/password/set', { password: pw.value, current_password: cur ? cur.value : undefined });
    go.disabled = false;
    if (r.net) return say(EMAIL_MSG.net);
    if (r.status === 200) { if (cur) cur.value = ''; pw.value = ''; return o.onDone && o.onDone(); }
    if (r.status === 422) return say((r.data && r.data.message) || 'Пароль не подходит');
    if (r.status === 403 && r.data && r.data.error === 'wrong_current') return say('Текущий пароль указан неверно.');
    if (r.status === 403) return say(EMAIL_MSG.reauth);
    if (r.status === 429) return say(EMAIL_MSG.rate);
    if (r.status === 409) return say('Сначала подключите почту.');
    say('Не удалось сохранить пароль. Попробуйте ещё раз.');
  });
  box.replaceChildren(h('p', { class: 'modal-p' }, o.hasPassword ? 'Введите текущий пароль и новый.' : 'Пароль позволит входить по почте без кода. Вход по коду и через Telegram сохранится.'), form,
    h('button', { class: 'btn btn-line btn-block', type: 'button', onclick: () => o.onClose && o.onClose() }, 'Отмена'));
  const f = box.querySelector('[data-autofocus]'); if (f) f.focus();
  return { destroy() { pw.value = ''; if (cur) cur.value = ''; } };
}
