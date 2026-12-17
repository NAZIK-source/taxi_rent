import { q } from '../db.js';

/**
 * Уровни арендодателя — единое место правил (первая версия; одинаково для частных лиц и компаний).
 * Уровень отражает ТОЛЬКО стаж размещения и считается на сервере из фактов в БД. Не зависит от платежей, просмотров, числа машин,
 * частоты нажатий, имени/бренда/типа профиля, статусов модерации отдельных объявлений; не влияет на выдачу, контакты и модерацию.
 *
 * Стаж = самая ранняя ОДОБРЕННАЯ публикация владельца. listings.published_at перезаписывается при каждом повторном одобрении
 * (например, после unblockUser → снова pending → approve), поэтому берём минимум из published_at и записей audit_log 'approve':
 * повторное одобрение стаж не обнуляет. Отклонённые объявления (published_at не задан, approve нет) стажа не дают.
 * Объявления в архиве/блокировке остаются в истории: стаж сохраняется, но «Активный» и выше требуют действующего объявления.
 */
/** Управляемое время для проверок (сдвиг только для уровней; сессии и cookies не затрагиваются). В проде всегда 0. */
let clockOffsetMs = 0;
export const setLevelClockOffset = (ms: number) => { clockOffsetMs = ms; };
export const levelNow = () => new Date(Date.now() + clockOffsetMs);
export const DAY_MS = 86_400_000;
export const RULES = { activeAfterDays: 30, experiencedAfterDays: 90 } as const;
export const LIVE_STATUSES = ['active', 'rented', 'paused'] as const;
export const LEVEL_CAPTION = 'Уровень отражает стаж размещения. Отзывы водителей пока не учитываются.';
const LIVE_TXT = 'хотя бы одно действующее объявление (в статусе «Свободна», «Занята» или «На паузе»)';

export type LevelKey = 'novice' | 'active' | 'experienced' | 'reliable' | 'leader';
export const LEVELS: ReadonlyArray<{ n: 1 | 2 | 3 | 4 | 5; key: LevelKey; title: string; criteria: string; available: boolean }> = [
  { n: 1, key: 'novice', title: 'Новичок', criteria: 'есть первая одобренная публикация', available: true },
  { n: 2, key: 'active', title: 'Активный', criteria: `не менее ${RULES.activeAfterDays} дней с первой одобренной публикации и ${LIVE_TXT}`, available: true },
  { n: 3, key: 'experienced', title: 'Опытный', criteria: `не менее ${RULES.experiencedAfterDays} дней с первой одобренной публикации и ${LIVE_TXT}`, available: true },
  { n: 4, key: 'reliable', title: 'Надёжный', criteria: 'станет доступен после запуска подтверждённых отзывов водителей', available: false },
  { n: 5, key: 'leader', title: 'Лидер', criteria: 'станет доступен после запуска подтверждённых отзывов водителей', available: false },
];

export type OwnerFacts = { firstPublishedAt: Date | null; hasLive: boolean };

/** Чистая функция: факты + «сейчас» → достигнутый уровень (0 — нет публикаций). */
export function levelNumber(f: OwnerFacts, now: Date): 0 | 1 | 2 | 3 {
  if (!f.firstPublishedAt) return 0;
  const age = now.getTime() - f.firstPublishedAt.getTime();
  if (f.hasLive && age >= RULES.experiencedAfterDays * DAY_MS) return 3;
  if (f.hasLive && age >= RULES.activeAfterDays * DAY_MS) return 2;
  return 1;
}

/** Факты по нескольким владельцам одним запросом (без запроса на каждую карточку). */
export async function ownerFacts(ownerIds: number[]): Promise<Map<number, OwnerFacts>> {
  const ids = [...new Set(ownerIds)];
  const out = new Map<number, OwnerFacts>();
  if (!ids.length) return out;
  const rows = await q<{ owner_id: string; first_at: Date | null; has_live: boolean }>(
    `SELECT u.id AS owner_id,
            (SELECT min(t) FROM (
               SELECT l.published_at AS t FROM listings l WHERE l.owner_id=u.id AND l.published_at IS NOT NULL
               UNION ALL
               SELECT a.created_at FROM audit_log a JOIN listings l ON l.id=a.entity_id
                WHERE a.entity='listing' AND a.action='approve' AND l.owner_id=u.id) x) AS first_at,
            EXISTS (SELECT 1 FROM listings l WHERE l.owner_id=u.id AND l.status = ANY($2::listing_status[])) AS has_live
       FROM unnest($1::bigint[]) AS u(id)`, [ids, [...LIVE_STATUSES]]);
  for (const r of rows) out.set(Number(r.owner_id), { firstPublishedAt: r.first_at, hasLive: r.has_live });
  return out;
}

/** Публично: только номер/ключ/название и короткое пояснение критерия. Уровни 4 и 5 пока не присваиваются никому. */
export function publicLevel(f: OwnerFacts | undefined, now: Date = levelNow()) {
  const n = f ? levelNumber(f, now) : 0;
  if (n === 0) return null;
  const L = LEVELS[n - 1];
  return { level: L.n, key: L.key, title: L.title, criteria: L.criteria, caption: LEVEL_CAPTION };
}

/** Личный кабинет: текущий и следующий уровень, что осталось сделать, список всех уровней. */
export function cabinetLevel(f: OwnerFacts, now: Date = levelNow()) {
  const n = levelNumber(f, now);
  const ageMs = f.firstPublishedAt ? now.getTime() - f.firstPublishedAt.getTime() : 0;
  const daysLeft = (target: number) => Math.max(0, Math.ceil((target * DAY_MS - ageMs) / DAY_MS));
  const need: string[] = [];
  let next: (typeof LEVELS)[number] | null = null;
  if (n === 0) { next = LEVELS[0]; need.push('Разместите объявление в Telegram-боте и дождитесь одобрения модератором — это первая одобренная публикация.'); }
  else if (n < 3) {
    next = LEVELS[n];                                            // 1 → Активный, 2 → Опытный
    const target = n === 1 ? RULES.activeAfterDays : RULES.experiencedAfterDays;
    const d = daysLeft(target);
    if (d > 0) need.push(`Дождитесь ${target} дней с первой одобренной публикации — осталось ${d} дн.`);
    if (!f.hasLive) need.push(`Необходимо ${LIVE_TXT}.`);
  } else next = LEVELS[3];                                       // Надёжный — пока недоступен
  const nextAvailable = !!next && next.available;
  // одна короткая строка для свёрнутого блока в кабинете
  let short: string;
  if (n === 0) short = 'Пока нет публикаций';
  else if (n === 3) short = 'Следующие уровни — после запуска отзывов водителей';
  else {
    const d = daysLeft(n === 1 ? RULES.activeAfterDays : RULES.experiencedAfterDays);
    const parts = [d > 0 ? `ещё ${d} дн.` : '', f.hasLive ? '' : 'нужно действующее объявление'].filter(Boolean);
    short = `Далее «${next!.title}»: ${parts.join(', ')}`;
  }
  const live = f.hasLive;
  return {
    current: n ? { level: LEVELS[n - 1].n, key: LEVELS[n - 1].key, title: LEVELS[n - 1].title, criteria: LEVELS[n - 1].criteria } : null,
    title: n ? LEVELS[n - 1].title : 'Пока нет публикаций',
    short,
    first_published_at: f.firstPublishedAt ? f.firstPublishedAt.toISOString() : null,
    has_live_listing: live,
    note: n && !live ? 'Нет действующих объявлений' : null,
    next: next ? { level: next.n, key: next.key, title: next.title, available: nextAvailable, criteria: next.criteria } : null,
    need: nextAvailable ? need : [`Уровень «${next?.title ?? ''}» ${LEVELS[3].criteria}.`],
    levels: LEVELS.map((L) => ({ level: L.n, key: L.key, title: L.title, criteria: L.criteria, available: L.available, state: !L.available ? 'unavailable' : L.n <= n ? (L.n === n ? 'current' : 'reached') : 'locked' })),
    caption: LEVEL_CAPTION,
    empty_hint: n === 0 ? 'Уровень появится после первой одобренной публикации: разместите объявление в Telegram-боте. Первый уровень «Новичок» присваивается сразу после одобрения.' : null,
  };
}

export async function levelForOwner(ownerId: number, now: Date = levelNow()) {
  return cabinetLevel((await ownerFacts([ownerId])).get(ownerId) ?? { firstPublishedAt: null, hasLive: false }, now);
}
