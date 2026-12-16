import { InlineKeyboard } from 'grammy';
import type { Api } from 'grammy';
import type { LoginNotice, StartInfo } from '../services/telegramLogin.js';

/** Тексты бота для входа и привязки. Данные об устройстве определены сервером по запросу (User-Agent/IP), а не присланы клиентом. */
const when = (d: Date) => d.toLocaleString('ru-RU', { timeZone: 'Asia/Almaty', hour12: false, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const ago = (d: Date) => { const s = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 1000)); return s < 90 ? `${s} с назад` : `${Math.round(s / 60)} мин назад`; };

export function startMessage(info: StartInfo): { text: string; kb: InlineKeyboard } {
  const what = info.purpose === 'link' ? '🔗 Привязка этого Telegram к аккаунту TaxiRent' : '🔐 Запрос входа в TaxiRent';
  const lines = [what, '', `Клиент: ${info.summary ?? 'неизвестен'}`, ...(info.ipHint ? [`Сеть (IP): ${info.ipHint}`] : []), `Запрос создан: ${ago(info.createdAt)}`, '',
    '⚠️ Подтверждайте только вход, который вы начали сами прямо сейчас. Никому не пересылайте эту ссылку и не называйте число — сотрудники TaxiRent никогда не просят подтвердить вход за другого человека.',
    '',
    'Выберите число, которое показано на экране входа. Одна ошибка — и запрос будет отклонён.',
    'Данные о клиенте определены по запросу и могут быть неточными: главное — число на вашем экране.'];
  const kb = new InlineKeyboard();
  info.options.forEach((n, i) => { kb.text(String(n), `ac:${info.id}:${n}`); if (i % 3 === 2) kb.row(); });
  kb.row().text('❌ Это не я', `ac:${info.id}:no`);
  return { text: lines.join('\n'), kb };
}

export function noticeText(kind: 'login' | 'link', n: LoginNotice): string {
  const head = kind === 'login' ? '✅ Выполнен вход в TaxiRent' : '🔗 Этот Telegram привязан к аккаунту TaxiRent';
  return [head, '', `Клиент: ${n.summary ?? 'неизвестен'}`, ...(n.ipHint ? [`Сеть (IP): ${n.ipHint}`] : []), `Время: ${when(n.at)}`, '', 'Если это были не вы — нажмите кнопку ниже: все сессии будут завершены.'].join('\n');
}

/** Уведомление пользователю после успешного входа/привязки. Ошибка отправки (бот заблокирован и т. п.) на вход не влияет. */
export async function notifyAuthEvent(api: Pick<Api, 'sendMessage'> | undefined, kind: 'login' | 'link', n: LoginNotice): Promise<void> {
  if (!api) return;
  try { await api.sendMessage(n.tgId, noticeText(kind, n), { reply_markup: new InlineKeyboard().text('🚪 Завершить все сессии', 'la') }); } catch { /* не критично */ }
}
