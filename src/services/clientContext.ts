/**
 * Контекст клиента, определяемый СЕРВЕРОМ по запросу (User-Agent и IP). Показывается пользователю в Telegram перед подтверждением входа.
 * Это справочная информация, а не граница безопасности: User-Agent при желании подделывается. Свободная метка устройства от клиента
 * нигде не используется. Соглашение для приложений: User-Agent начинается с «TaxiRent-Android/<версия>» или «TaxiRent-iOS/<версия>».
 */
export type ClientKind = 'web' | 'android' | 'ios' | 'unknown';
export type ClientContext = { kind: ClientKind; summary: string; userAgent: string | null; ipHint: string | null };

const KIND_LABEL: Record<ClientKind, string> = { web: 'Сайт', android: 'Приложение Android', ios: 'Приложение iOS', unknown: 'Неизвестный клиент' };

function browserOf(ua: string): string | null {
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/Firefox\/|FxiOS\//.test(ua)) return 'Firefox';
  if (/Chrome\/|CriOS\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return null;
}
function osOf(ua: string): string | null {
  if (/Windows NT/.test(ua)) return 'Windows';
  if (/Android/.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
  if (/Mac OS X|Macintosh/.test(ua)) return 'macOS';
  if (/Linux|X11/.test(ua)) return 'Linux';
  return null;
}

/** IPv4 → «a.b.x.x», IPv6 → первые две группы; полный адрес пользователю не показывается и в БД не хранится открыто. */
export function ipHintOf(ip?: string | null): string | null {
  if (!ip) return null;
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/i.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.x.x`;
  const g = ip.split(':').filter(Boolean).slice(0, 2);
  return g.length && /^[0-9a-f:]+$/i.test(ip) ? g.join(':') + '::' : null;
}

export function describeClient(userAgent?: string | null, ip?: string | null): ClientContext {
  const ua = (userAgent ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);
  let kind: ClientKind = 'unknown';
  if (/^TaxiRent-Android\//i.test(ua)) kind = 'android';
  else if (/^TaxiRent-iOS\//i.test(ua)) kind = 'ios';
  else if (/^Mozilla\//.test(ua)) kind = 'web';
  const detail = kind === 'web' ? [browserOf(ua), osOf(ua)].filter(Boolean).join(', ') : '';
  return { kind, summary: KIND_LABEL[kind] + (detail ? ` · ${detail}` : ''), userAgent: ua || null, ipHint: ipHintOf(ip) };
}
