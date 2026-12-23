import type { Api } from 'grammy';
import { q } from '../db.js';
import { config } from '../config.js';
import { cleanupStaging } from './photoStaging.js';
import { processDeletionRequests } from './compliance.js';
import { forgetOldVisitors } from './listingEvents.js';

/** Чистка служебных таблиц, чтобы они не росли бесконечно. Безопасно вызывать в любой момент. */
export async function runMaintenance(api?: Api) {
  const r = {
    updates: (await q(`DELETE FROM processed_updates WHERE received_at < now() - interval '7 days' RETURNING 1`)).length,
    whatsapp: (await q(`DELETE FROM whatsapp_webhook_events WHERE received_at < now() - interval '30 days' RETURNING 1`)).length,
    whatsappMessages: (await q(`DELETE FROM whatsapp_messages WHERE created_at < now() - make_interval(days => $1) RETURNING 1`, [config.whatsappRetentionDays])).length,
    views: (await q(`DELETE FROM listing_views WHERE day < current_date - 3 RETURNING 1`)).length,
    visitorIds: await forgetOldVisitors(),               // идентификаторы посетителей в статистике старше 12 месяцев
    // отозванные/истёкшие более 30 дней назад сессии (refresh-токены удаляются каскадом)
    sessions: (await q(`DELETE FROM auth_sessions WHERE COALESCE(revoked_at, expires_at) < now() - interval '30 days' RETURNING 1`)).length,
    challenges: (await q(`DELETE FROM auth_challenges WHERE expires_at < now() - interval '1 day' RETURNING 1`)).length,
    emailAttempts: (await q(`DELETE FROM auth_email_attempts WHERE expires_at < now() - interval '1 day' RETURNING 1`)).length,     // только временные хэши кодов; контакты и фото здесь не трогаются
    replay: (await q(`DELETE FROM telegram_auth_replay WHERE used_at < now() - interval '1 day' RETURNING 1`)).length,
    throttle: (await q(`DELETE FROM auth_throttle WHERE window_start < now() - interval '1 day' RETURNING 1`)).length,
    botStates: (await q(`DELETE FROM bot_state WHERE updated_at < now() - interval '24 hours' RETURNING 1`)).length,
    deletions: (await processDeletionRequests(20, api)).erased,      // запросы на удаление аккаунта: стирание данных и файлов
    staging: (await cleanupStaging()).removed,      // просроченные и потраченные загрузки с сайта (файлы удаляются раньше строк)
  };
  return r;
}

export function startMaintenance(everyMs = 10 * 60_000, api?: Api) {
  const run = () => runMaintenance(api).catch((e) => console.error('maintenance error', e));
  const timer = setInterval(run, everyMs);
  timer.unref();
  run();
  return { stop: () => clearInterval(timer) };
}
