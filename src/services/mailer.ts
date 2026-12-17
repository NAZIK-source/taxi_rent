import { config } from '../config.js';

/** Отправка писем через настраиваемый SMTP (nodemailer). Реальные письма уходят только при заполненных SMTP_*; в тестах транспорт подменяется. */
export type Mail = { to: string; subject: string; text: string };
export type MailTransport = { send(m: Mail): Promise<void> };

let override: MailTransport | null = null;
/** Только для тестов: имитация доставки (без сети). В production и development не доступна. */
export function setMailTransportForTests(t: MailTransport | null) {
  if (config.nodeEnv !== 'test') throw new Error('Подмена почтового транспорта допустима только в тестах');
  override = t;
}
export const mailConfigured = () => !!override || !!(config.smtp.host && config.smtp.from);
/** Вход по email доступен, только если включён флагом И почта настроена. */
export const emailLoginEnabled = () => config.emailLogin && mailConfigured();

let smtp: MailTransport | null = null;
async function smtpTransport(): Promise<MailTransport> {
  if (smtp) return smtp;
  const nm = await import('nodemailer');
  const t = nm.default.createTransport({
    host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure, requireTLS: !config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
  });
  smtp = { send: async (m) => { await t.sendMail({ from: config.smtp.from, to: m.to, subject: m.subject, text: m.text }); } };
  return smtp;
}
export async function sendMail(m: Mail): Promise<void> {
  const t = override ?? await smtpTransport();
  await t.send(m);
}
