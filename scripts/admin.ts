// Управление администраторами. Токен показывается ОДИН раз и в базе не хранится (только хэш).
//   npm run admin -- create --tg-id 123456789 [--label ноутбук]
//   npm run admin -- list
//   npm run admin -- revoke --id 3
import { pool, q } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { createAdminToken, listAdminTokens, revokeAdminToken } from '../src/services/adminAuth.js';
import { upsertTelegramUser } from '../src/services/listings.js';

const [cmd, ...rest] = process.argv.slice(2);
const arg = (name: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };

await migrate();
try {
  if (cmd === 'create') {
    const tgId = Number(arg('tg-id'));
    if (!Number.isInteger(tgId) || tgId <= 0) throw new Error('Укажите --tg-id (ваш числовой Telegram id, его показывает @userinfobot)');
    const u = await upsertTelegramUser({ id: tgId });
    if (u.role !== 'admin') {
      await q(`UPDATE users SET role='admin' WHERE id=$1`, [u.id]);
      await q(`INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES (NULL,'system.grant_admin','user',$1,$2)`, [u.id, { via: 'cli' }]);
    }
    const { id, token } = await createAdminToken(u.id, arg('label'));
    console.log(`Администратор: user #${u.id} (tg ${tgId}), токен #${id}\nТОКЕН (сохраните сейчас, повторно он не покажется):\n${token}`);
  } else if (cmd === 'list') {
    console.table(await listAdminTokens());
  } else if (cmd === 'revoke') {
    const id = Number(arg('id'));
    console.log(await revokeAdminToken(id, null) ? `Токен #${id} отозван` : 'Токен не найден или уже отозван');
  } else {
    console.log('Команды: create --tg-id N [--label X] | list | revoke --id N');
  }
} finally {
  await pool.end();
}
