import { GrammyError, type Api } from 'grammy';
import { pool, q } from '../db.js';
import { config } from '../config.js';
import { ChannelUncertainError, syncChannel } from './channel.js';

export const MAX_ATTEMPTS = 8;
const STALE_LOCK_MIN = 5;

type Queryable = { query: (text: string, params?: unknown[]) => Promise<unknown> };

/**
 * Ставит объявление в очередь синхронизации с каналом. Безопасно вызывать сколько угодно раз:
 * на объявление всегда одна строка, повторные запросы лишь поднимают версию.
 * Можно вызывать внутри транзакции (передать клиент) — тогда задача появится атомарно с изменением данных.
 */
export async function enqueueChannelSync(listingId: number, db: Queryable = pool): Promise<void> {
  await db.query(
    `INSERT INTO channel_jobs (listing_id) SELECT $1::bigint WHERE NOT EXISTS (SELECT 1 FROM listings WHERE id=$1::bigint AND is_test)   -- объявления тестового аккаунта в канал не попадают
     ON CONFLICT (listing_id) DO UPDATE SET
       version = channel_jobs.version + 1,
       requested_at = clock_timestamp(),
       status = CASE WHEN channel_jobs.status = 'processing' THEN 'processing'::job_status ELSE 'pending'::job_status END,
       attempts = CASE WHEN channel_jobs.status = 'processing' THEN channel_jobs.attempts ELSE 0 END,
       next_attempt_at = CASE WHEN channel_jobs.status = 'processing' THEN channel_jobs.next_attempt_at ELSE now() END,
       updated_at = now()`,
    [listingId],
  );
}

type Job = { listing_id: number; version: number; attempts: number };

/** Забирает одну готовую задачу. FOR UPDATE SKIP LOCKED: два воркера никогда не возьмут одну и ту же. */
export async function claimJob(): Promise<Job | null> {
  const r = await q<Job>(
    `UPDATE channel_jobs SET status='processing', locked_at=now(), updated_at=now()
     WHERE listing_id = (
       SELECT listing_id FROM channel_jobs
       WHERE (status='pending' AND next_attempt_at <= now())
          OR (status='processing' AND locked_at < now() - make_interval(mins => ${STALE_LOCK_MIN}))
       ORDER BY next_attempt_at
       LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING listing_id, version, attempts`,
  );
  return r[0] ?? null;
}

export function classifyError(e: unknown): { permanent: boolean; retryAfterSec?: number; message: string } {
  if (e instanceof ChannelUncertainError) return { permanent: true, message: `UNCERTAIN: ${e.message}` };       // автоповтор запрещён: ручная сверка
  if (e instanceof GrammyError) {
    const msg = `${e.error_code} ${e.description}`;
    if (e.error_code === 429) return { permanent: false, retryAfterSec: (e.parameters?.retry_after ?? 30) + 1, message: msg };
    if (e.error_code >= 500) return { permanent: false, message: msg };
    return { permanent: true, message: msg }; // 400/401/403/404: повтор не поможет, нужно вмешательство
  }
  return { permanent: false, message: String((e as any)?.message ?? e) }; // сеть, БД и прочее — повторяем
}

const backoffSec = (attempts: number) => Math.min(30 * 2 ** (attempts - 1), 3600);

export type JobOutcome = 'done' | 'requeued' | 'retry' | 'failed';

export async function runJob(api: Api, job: Job): Promise<JobOutcome> {
  try {
    await syncChannel(api, job.listing_id);
    // Если пока мы работали пришёл новый запрос (версия выросла) — задача остаётся pending и выполнится снова.
    const r = await q<{ status: string }>(
      `UPDATE channel_jobs SET
         status = CASE WHEN version = $2 THEN 'done'::job_status ELSE 'pending'::job_status END,
         next_attempt_at = CASE WHEN version = $2 THEN next_attempt_at ELSE now() END,
         attempts = 0, last_error = NULL, locked_at = NULL, last_success_at = now(), updated_at = now()
       WHERE listing_id = $1 RETURNING status`,
      [job.listing_id, job.version],
    );
    return r[0]?.status === 'pending' ? 'requeued' : 'done';
  } catch (e) {
    const info = classifyError(e);
    const attempts = job.attempts + 1;
    const dead = info.permanent || attempts >= MAX_ATTEMPTS;
    const delay = info.retryAfterSec ?? backoffSec(attempts);
    // Если пока шла эта попытка пришёл более свежий запрос (version изменилась), ошибка относится к устаревшей версии:
    // не помечаем задачу failed и не откладываем её backoff'ом — свежая версия получает чистую попытку сразу.
    const r = await q<{ superseded: boolean }>(
      `UPDATE channel_jobs SET
         status = CASE WHEN version <> $6 THEN 'pending'::job_status WHEN $2::boolean THEN 'failed'::job_status ELSE 'pending'::job_status END,
         attempts = CASE WHEN version <> $6 THEN 0 ELSE $3 END,
         next_attempt_at = CASE WHEN version <> $6 THEN now() ELSE now() + make_interval(secs => $5) END,
         last_error = $4, locked_at = NULL, updated_at = now()
       WHERE listing_id = $1 RETURNING (version <> $6) AS superseded`,
      [job.listing_id, dead, attempts, info.message.slice(0, 500), delay, job.version],
    );
    if (r[0]?.superseded) {
      console.error(`channel job ${job.listing_id}: попытка не удалась (${info.message}), но пришла новая версия — повтор сразу`);
      return 'requeued';
    }
    console.error(`channel job ${job.listing_id}: ${dead ? 'FAILED' : 'retry in ' + delay + 's'} — ${info.message}`);
    return dead ? 'failed' : 'retry';
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Обрабатывает готовые задачи (не больше limit). minIntervalMs держит скорость ниже лимита Telegram на канал. */
export async function processChannelJobs(api: Api, o: { limit?: number; minIntervalMs?: number } = {}) {
  const stats: Record<JobOutcome, number> = { done: 0, requeued: 0, retry: 0, failed: 0 };
  for (let i = 0; i < (o.limit ?? 20); i++) {
    const job = await claimJob();
    if (!job) break;
    stats[await runJob(api, job)]++;
    if (o.minIntervalMs) await sleep(o.minIntervalMs);
  }
  return stats;
}

export function startChannelWorker(api: Api, intervalMs = 2000) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const tick = () => {
    running = (async () => {
      try { await processChannelJobs(api, { limit: 10, minIntervalMs: config.channelMinIntervalMs }); }
      catch (e) { console.error('channel worker error', e); }
      if (!stopped) timer = setTimeout(tick, intervalMs);
    })();
  };
  timer = setTimeout(tick, 0);
  return { async stop() { stopped = true; if (timer) clearTimeout(timer); await running; } };
}

// ---- для админки ----
export async function queueStats() {
  const rows = await q<{ status: string; n: number }>(`SELECT status, count(*)::int n FROM channel_jobs GROUP BY status`);
  return Object.fromEntries(['pending', 'processing', 'done', 'failed'].map((s) => [s, rows.find((r) => r.status === s)?.n ?? 0]));
}
export async function listJobs(status?: string, limit = 100) {
  return q(
    `SELECT j.listing_id, j.status, j.attempts, j.last_error, j.next_attempt_at, j.last_success_at, j.updated_at,
            g.listing_id IS NOT NULL AS needs_reconcile, g.message_id AS guard_message_id
     FROM channel_jobs j LEFT JOIN channel_send_guard g ON g.listing_id = j.listing_id
     WHERE ($1::text IS NULL OR j.status = $1::job_status) ORDER BY j.updated_at DESC LIMIT $2`,
    [status ?? null, limit],
  );
}
