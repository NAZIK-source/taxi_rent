// Логика кнопок связи без DOM: один клик — один запрос и ровно одна навигация; проверка адреса перехода; тексты ошибок.
// Вынесено отдельно, чтобы тестироваться в Node (test/contact_buttons.test.ts) и в настоящем браузере.

// Разрешены только эти три вида адресов. Всё остальное (javascript:, data:, чужие домены, лишние символы) отбрасывается.
const ALLOWED = {
  call: /^tel:\+[0-9]{10,15}$/,
  whatsapp: /^https:\/\/wa\.me\/[0-9]{10,15}$/,
  telegram: /^https:\/\/t\.me\/[A-Za-z0-9_]{5,32}$/,
};

export function safeContactUrl(kind, url) {
  return typeof url === 'string' && ALLOWED[kind] && ALLOWED[kind].test(url) ? url : null;
}

export const WA_TEXT = 'Здравствуйте! Я пишу с сайта TaxiRent. Ваш автомобиль ещё доступен для аренды?';

/** Для WhatsApp добавляет готовый текст сообщения (в поле ввода, без автоотправки). Остальные адреса — без изменений. */
export function contactNavUrl(url) {
  return typeof url === 'string' && ALLOWED.whatsapp.test(url) ? `${url}?text=${encodeURIComponent(WA_TEXT)}` : url;
}

/** Текст ошибки для пользователя: без адреса, телефона, username и технических подробностей. */
export function contactErrorMessage(e) {
  const s = e && typeof e === 'object' ? e.status : 0;
  if (s === 429) return 'Слишком много обращений. Попробуйте через несколько минут.';
  if (s === 404) return 'Этот способ связи сейчас недоступен.';
  return 'Не удалось получить контакт. Попробуйте ещё раз.';
}

/**
 * Возвращает run(kind). Пока обращение выполняется (и короткое время после успешного перехода) повторные нажатия игнорируются.
 * navigate вызывается не более одного раза за нажатие; window.open не используется (его результат при noopener ненадёжен
 * и зависит от блокировщика всплывающих окон).
 */
export function createContactAction({ fetchContact, navigate, onStart = () => {}, onEnd = () => {}, onError = () => {}, onNavigated = () => {}, cooldownMs = 1500, setTimer = setTimeout }) {
  let busy = false;
  async function run(kind) {
    if (busy) return false;
    busy = true;
    onStart(kind);
    let navigated = false;
    try {
      const r = await fetchContact(kind);
      const url = safeContactUrl(kind, r && r.url);
      if (!url) { const err = new Error('bad contact url'); err.status = 0; throw err; }
      navigate(url);
      navigated = true;
      try { onNavigated(kind); } catch { /* интерфейс не должен ломать переход */ }
      return true;
    } catch (e) {
      onError(contactErrorMessage(e));
      return false;
    } finally {
      if (navigated) setTimer(() => { busy = false; onEnd(true); }, cooldownMs);
      else { busy = false; onEnd(false); }
    }
  }
  run.reset = () => { busy = false; onEnd(false); };
  return run;
}
