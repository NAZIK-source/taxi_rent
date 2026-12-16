// Тестовые объявления ТОЛЬКО для локального просмотра сайта. Работает лишь на БД с именем *_test / *_dev.
// Все записи принадлежат арендодателю «ТЕСТОВЫЕ ДАННЫЕ», телефон вымышленный. Production не затрагивается.
import { dbNameOf } from '../src/config.js';
import { pool, q } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { createCarListingEx } from '../src/services/listings.js';
import { resolveTelegramUser } from '../src/services/authIdentities.js';

const url = process.env.DATABASE_URL ?? '';
const name = url ? dbNameOf(url) : '';
if (!/_(test|dev)$/.test(name)) { console.error(`Отказ: БД «${name}» не заканчивается на _test/_dev`); process.exit(2); }
await migrate();

const owner = await resolveTelegramUser({ id: 9_900_000_001, username: 'test_owner', name: 'Тест' });
await q(`UPDATE users SET fleet_name='ТЕСТОВЫЕ ДАННЫЕ' WHERE id=$1`, [owner.id]);

// SEED_PROFILE=dev — публичный стенд dev.taxirent.kz: номер заведомо несуществующий (+7 000…), Telegram-контакта нет, текст явно демонстрационный.
const dev = process.env.SEED_PROFILE === 'dev';
const base = dev
  ? { contactPhone: '+70000000000', description: 'ДЕМОНСТРАЦИОННОЕ ОБЪЯВЛЕНИЕ для проверки сайта. Не настоящее предложение, номер телефона вымышленный.' }
  : { contactPhone: '+77000000000', contactTelegram: 'taxirent_test', description: 'Тестовое объявление для локальной проверки сайта. Не настоящее предложение.' };
const rows = [
  { make: 'toyota', model: 'camry', year: 2021, citySlug: 'almaty', priceDay: 18000, priceWeek: 110000, priceMonth: 420000, deposit: 100000, gearbox: 'auto', fuel: 'petrol', taxiApps: ['yandex_go', 'indrive'], noDownpayment: true, delivery: true, fleetTerms: 'Тест: договор на 1 месяц.' },
  { make: 'hyundai', model: 'sonata', year: 2019, citySlug: 'astana', priceDay: 15000, priceWeek: 95000, deposit: 0, gearbox: 'auto', fuel: 'gas', taxiApps: ['yandex_go'], buyout: true, mileageLimitKm: 300 },
  { make: 'kia', model: 'rio', year: 2020, citySlug: 'almaty', priceDay: 11000, priceMonth: 290000, deposit: 50000, gearbox: 'manual', fuel: 'petrol', taxiApps: ['indrive'], noDownpayment: true },
  { make: 'toyota', model: 'corolla', year: 2018, citySlug: 'shymkent', priceDay: 12500, deposit: 60000, gearbox: 'auto', fuel: 'petrol', taxiApps: ['yandex_go', 'indrive', 'other'], delivery: true },
  { make: 'chevrolet', model: 'nexia', year: 2017, citySlug: 'almaty', priceDay: 8000, priceWeek: 50000, deposit: 30000, gearbox: 'manual', fuel: 'gas', taxiApps: ['indrive'], buyout: true },
  { make: 'skoda', model: 'octavia', year: 2022, citySlug: 'astana', priceDay: 20000, priceMonth: 520000, deposit: 150000, gearbox: 'auto', fuel: 'petrol', taxiApps: ['yandex_go'], noDownpayment: true, buyout: true },
  { make: 'kia', model: 'k5', year: 2021, citySlug: 'almaty', priceDay: 19000, priceWeek: 120000, deposit: 80000, gearbox: 'auto', fuel: 'hybrid', taxiApps: ['yandex_go', 'indrive'] },
  { make: 'hyundai', model: 'accent', year: 2016, citySlug: 'karaganda', priceDay: 9000, deposit: 0, gearbox: 'auto', fuel: 'petrol', taxiApps: ['indrive'], mileageLimitKm: 250 },
] as const;

const cities = (await q<{ slug: string }>('SELECT slug FROM cities')).map((c) => c.slug);
let n = 0;
for (const [i, r] of rows.entries()) {
  const input = { ...base, ...r, taxiApps: [...r.taxiApps], citySlug: cities.includes(r.citySlug) ? r.citySlug : cities[0] } as any;
  const { id, created } = await createCarListingEx(owner.id, input, { source: 'web', idempotencyKey: `site-seed-${i}`, photoFileIds: i < 6 ? Array.from({ length: i === 0 ? 4 : 2 }, (_, k) => `LOCAL-TEST-${i}-${k}`) : [] });
  await q(`UPDATE listings SET status='active', published_at=COALESCE(published_at, now() - ($2 || ' hours')::interval) WHERE id=$1`, [id, String(i * 7)]);
  if (created) n++;
}
console.log(`Готово: создано ${n}, БД ${name}. Фото в БД — локальные заглушки (без Telegram).`);
await pool.end();
