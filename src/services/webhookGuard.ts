/**
 * Защита чужого webhook. При старте приложение вызывает setWebhook (режим webhook) или deleteWebhook (polling) —
 * оба действия затирают webhook, который у бота уже стоит. Если он стоит и это не наш адрес, запуск останавливается,
 * пока владелец явно не разрешит перезапись (ALLOW_WEBHOOK_OVERWRITE=true). В сообщениях адрес показывается без пути и параметров:
 * в них у чужих webhook бывают секреты.
 */
export function maskUrl(u: string): string {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.hostname}${x.port ? ':' + x.port : ''}/…`;   // без логина, пути и query
  } catch {
    return '(адрес нечитаем)';
  }
}

export type WebhookCheck = { ok: true; existing: string; overwrite: boolean } | { ok: false; reason: string };

/** ownUrl — адрес, который мы собираемся установить; для polling передаётся пустая строка. */
export async function checkForeignWebhook(
  api: { getWebhookInfo(): Promise<{ url?: string }> },
  ownUrl: string,
  allowOverwrite: boolean,
): Promise<WebhookCheck> {
  const existing = (await api.getWebhookInfo()).url ?? '';
  if (!existing || existing === ownUrl) return { ok: true, existing, overwrite: false };
  if (allowOverwrite) return { ok: true, existing, overwrite: true };
  return {
    ok: false,
    reason: `У бота уже установлен чужой webhook (${maskUrl(existing)}). Запуск остановлен, чтобы его не затереть. ` +
      `Если это действительно нужно, задайте ALLOW_WEBHOOK_OVERWRITE=true и перезапустите приложение.`,
  };
}
