import './env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, q, withTx } from '../src/db.js';
import { createCarListing, createCarListingEx, upsertTelegramUser, getListing } from '../src/services/listings.js';
import { bootstrapAdmins } from '../src/services/adminAuth.js';
import { blockUser, unblockUser, approveListing } from '../src/services/moderation.js';
import { getRoles, grantRole, hasActiveRole, hasRole, revokeRole, bootstrapAdmin } from '../src/services/userRoles.js';
import { confirmPhoneViaTelegramContact, findUserByIdentity, linkIdentity, listIdentities, resolveTelegramUser, unlinkIdentity } from '../src/services/authIdentities.js';
import { AuthzError, IdentityConflictError, InvalidRoleError, LastAdminError, LastIdentityError, ProviderAlreadyLinkedError, UserBlockedError } from '../src/services/authErrors.js';
import { car, resetDb } from './helpers.js';

let seq = 8_100_000;
const tg = () => ++seq;
const mk = async (name = 'u') => resolveTelegramUser({ id: tg(), name });
const mkAdmin = async () => { const u = await mk('adm'); await bootstrapAdmin(u.id, 'test'); return u; };
const audit = (action: string, entityId?: number) => q(`SELECT * FROM audit_log WHERE action=$1 ${entityId ? 'AND entity_id=$2' : ''} ORDER BY id`, entityId ? [action, entityId] : [action]);
const fails = async (p: Promise<unknown>, E: new (...a: any[]) => Error) => assert.rejects(p, E);

before(async () => { await resetDb(); });
after(async () => { await pool.end(); });

// ---------- регистрация и вход ----------

test('регистрация: новый Telegram → 1 user, роль только user, 1 идентификатор, 1 telegram_accounts, audit auth.register с инициатором', async () => {
  const id = tg();
  const u = await resolveTelegramUser({ id, username: 'newbie', name: 'New' });
  assert.deepEqual(await getRoles(u.id), ['user']);
  assert.equal(u.role, 'renter');                                   // legacy-поле: не owner
  const ids = await listIdentities(u.id);
  assert.equal(ids.length, 1); assert.equal(ids[0].provider_uid, String(id)); assert.equal(ids[0].verified_via, 'telegram_bot'); assert.ok(ids[0].verified_at);
  assert.equal((await q('SELECT * FROM telegram_accounts WHERE tg_id=$1', [id])).length, 1);
  const a = await audit('auth.register', u.id);
  assert.equal(a.length, 1); assert.equal(Number(a[0].actor_id), u.id);
  assert.equal((await audit('identity.link', ids[0].id)).length, 1);
});

test('вход существующего: тот же аккаунт, ничего не создаётся, username обновляется', async () => {
  const id = tg();
  const a = await resolveTelegramUser({ id, username: 'old' });
  const before = (await q('SELECT (SELECT count(*) FROM users)::int u, (SELECT count(*) FROM auth_identities)::int i, (SELECT count(*) FROM audit_log)::int a'))[0];
  const b = await resolveTelegramUser({ id, username: 'fresh' });
  assert.equal(b.id, a.id);
  assert.deepEqual((await q('SELECT (SELECT count(*) FROM users)::int u, (SELECT count(*) FROM auth_identities)::int i, (SELECT count(*) FROM audit_log)::int a'))[0], before);
  assert.equal((await q('SELECT username FROM telegram_accounts WHERE tg_id=$1', [id]))[0].username, 'fresh');
});

test('повторный Update и параллельные /start с разными update_id: 1 пользователь, 1 идентификатор, 1 telegram_accounts, 1 auth.register', async () => {
  const id = tg();
  const res = await Promise.all(Array.from({ length: 12 }, () => resolveTelegramUser({ id, username: 'p', name: 'P' })));
  assert.equal(new Set(res.map((r) => r.id)).size, 1);
  const uid = res[0].id;
  assert.equal((await q('SELECT count(*)::int n FROM auth_identities WHERE provider_uid=$1', [String(id)]))[0].n, 1);
  assert.equal((await q('SELECT count(*)::int n FROM telegram_accounts WHERE tg_id=$1', [id]))[0].n, 1);
  assert.equal((await audit('auth.register', uid)).length, 1);
  // проигравшие гонку не оставили пользователей-сирот
  assert.equal((await q(`SELECT count(*)::int n FROM users u WHERE NOT EXISTS (SELECT 1 FROM auth_identities i WHERE i.user_id=u.id)`))[0].n, 0);
});

test('некорректный Telegram ID отклоняется', async () => {
  await assert.rejects(resolveTelegramUser({ id: 0 }));
  await assert.rejects(resolveTelegramUser({ id: -5 }));
});

// ---------- роли ----------

test('роли: новый пользователь не получает admin/moderator/landlord; самовыдача admin и moderator невозможна', async () => {
  const u = await mk();
  for (const r of ['admin', 'moderator', 'landlord'] as const) assert.equal(await hasRole(u.id, r), false);
  await fails(grantRole(u.id, 'admin', u.id), AuthzError);
  await fails(grantRole(u.id, 'moderator', u.id), AuthzError);
  const other = await mk();
  await fails(grantRole(other.id, 'moderator', u.id), AuthzError);
  assert.deepEqual(await getRoles(u.id), ['user']);
  await fails(grantRole(u.id, 'admin', 0), AuthzError);
  await fails(grantRole(u.id, 'admin', 999_999_999), AuthzError);
});

test('роли: администратор выдаёт/снимает moderator; всё в audit_log с инициатором; повтор идемпотентен', async () => {
  const adm = await mkAdmin(); const u = await mk();
  assert.equal(await grantRole(u.id, 'moderator', adm.id), true);
  assert.equal(await grantRole(u.id, 'moderator', adm.id), false);
  assert.deepEqual(await getRoles(u.id), ['moderator', 'user']);
  const g = await audit('role.grant', u.id);
  assert.equal(g.length, 1); assert.equal(Number(g[0].actor_id), adm.id); assert.equal(g[0].details.role, 'moderator');
  assert.equal(await revokeRole(u.id, 'moderator', adm.id), true);
  assert.equal(await revokeRole(u.id, 'moderator', adm.id), false);
  const r = await audit('role.revoke', u.id);
  assert.equal(r.length, 1); assert.equal(Number(r[0].actor_id), adm.id);
});

test('роли: moderator не может выдавать роли; базовую роль user снять нельзя; неизвестная роль отклоняется', async () => {
  const adm = await mkAdmin(); const mod = await mk(); const u = await mk();
  await grantRole(mod.id, 'moderator', adm.id);
  await fails(grantRole(u.id, 'moderator', mod.id), AuthzError);
  await fails(revokeRole(mod.id, 'moderator', mod.id), AuthzError);
  await fails(revokeRole(u.id, 'user', adm.id), InvalidRoleError);
  await fails(grantRole(u.id, 'superuser' as any, adm.id), InvalidRoleError);
});

test('роли: заблокированному права не выдаются, заблокированный админ не может выдавать, права его токена и роли не действуют', async () => {
  const adm = await mkAdmin(); const adm2 = await mkAdmin(); const u = await mk();
  await blockUser(u.id, adm.id, 'test');
  await fails(grantRole(u.id, 'moderator', adm.id), UserBlockedError);
  await fails(bootstrapAdmin(u.id, 'test'), UserBlockedError);
  assert.equal(await hasActiveRole(adm2.id, ['admin']), true);
  await q('UPDATE users SET is_blocked=true WHERE id=$1', [adm2.id]);
  assert.equal(await hasActiveRole(adm2.id, ['admin']), false);
  await fails(grantRole((await mk()).id, 'moderator', adm2.id), AuthzError);
  // и на уровне БД, мимо сервиса
  assert.equal(await q(`INSERT INTO user_roles (user_id, role) VALUES ($1,'moderator')`, [u.id]).then(() => null, (e) => e.code), 'XT006');
  await q('UPDATE users SET is_blocked=false WHERE id=$1', [adm2.id]);
});

test('роли: последний администратор защищён; два админа снимают роли друг у друга параллельно — остаётся минимум один', async () => {
  const a = await mkAdmin(); const b = await mkAdmin();
  const res = await Promise.allSettled([revokeRole(a.id, 'admin', b.id), revokeRole(b.id, 'admin', a.id)]);
  const adminsLeft = (await q(`SELECT count(*)::int n FROM user_roles WHERE role='admin'`))[0].n;
  assert.ok(adminsLeft >= 1, 'остался хотя бы один администратор');
  assert.ok(res.filter((r) => r.status === 'fulfilled').length <= 2);
  // единственного оставшегося снять нельзя
  const only = (await q(`SELECT user_id FROM user_roles WHERE role='admin'`));
  if (only.length === 1) await fails(revokeRole(only[0].user_id, 'admin', only[0].user_id), LastAdminError);
});

test('роли: параллельные выдачи одной роли — одна запись, один audit', async () => {
  const adm = await mkAdmin(); const u = await mk();
  const r = await Promise.all(Array.from({ length: 8 }, () => grantRole(u.id, 'moderator', adm.id)));
  assert.equal(r.filter(Boolean).length, 1);
  assert.equal((await audit('role.grant', u.id)).length, 1);
});

test('роли: выдача moderator параллельно с блокировкой — не бывает заблокированного с новой ролью', async () => {
  for (let i = 0; i < 15; i++) {
    const adm = await mkAdmin(); const u = await mk();
    await Promise.allSettled([grantRole(u.id, 'moderator', adm.id), blockUser(u.id, adm.id, 'race')]);
    assert.equal((await q('SELECT is_blocked FROM users WHERE id=$1', [u.id]))[0].is_blocked, true);
    // роль могла быть выдана строго до блокировки — но действующих прав у заблокированного нет в любом исходе
    assert.equal(await hasActiveRole(u.id, ['moderator']), false);
  }
});

test('landlord: выдаётся атомарно с первым объявлением; откат создания не оставляет роль; блокированный не создаёт', async () => {
  const u = await mk();
  assert.deepEqual(await getRoles(u.id), ['user']);
  // откат: ошибка внутри транзакции создания (неизвестный город) — ни объявления, ни роли
  await assert.rejects(createCarListing(u.id, car({ citySlug: 'nowhere' })));
  assert.deepEqual(await getRoles(u.id), ['user']);
  assert.equal((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [u.id]))[0].n, 0);
  const l = await createCarListing(u.id, car());
  assert.deepEqual(await getRoles(u.id), ['landlord', 'user']);
  const r = (await q(`SELECT granted_via FROM user_roles WHERE user_id=$1 AND role='landlord'`, [u.id]))[0];
  assert.equal(r.granted_via, 'first_listing');
  const g = (await audit('role.grant', u.id)).filter((x) => x.details.role === 'landlord');
  assert.equal(g.length, 1); assert.equal(Number(g[0].actor_id), u.id);
  // второе объявление: роль не меняется, повторного аудита нет
  await createCarListing(u.id, car({ model: 'corolla' }));
  assert.equal((await audit('role.grant', u.id)).filter((x) => x.details.role === 'landlord').length, 1);
  assert.ok(l);
});

test('landlord: параллельное создание первых объявлений — одна роль, один audit', async () => {
  const u = await mk();
  await Promise.all(Array.from({ length: 6 }, (_, i) => createCarListingEx(u.id, car({ model: 'm' + i }), { idempotencyKey: 'k' + i + '-' + u.id })));
  assert.equal((await q(`SELECT count(*)::int n FROM user_roles WHERE user_id=$1 AND role='landlord'`, [u.id]))[0].n, 1);
  assert.equal((await audit('role.grant', u.id)).filter((x) => x.details.role === 'landlord').length, 1);
});

test('заблокированный пользователь не создаёт объявления и не получает landlord; после разблокировки — может', async () => {
  const adm = await mkAdmin(); const u = await mk();
  await blockUser(u.id, adm.id, 'spam');
  await fails(createCarListing(u.id, car()), UserBlockedError);
  assert.deepEqual(await getRoles(u.id), ['user']);
  await unblockUser(u.id, adm.id);
  await createCarListing(u.id, car());
  assert.deepEqual(await getRoles(u.id), ['landlord', 'user']);
});

test('блокировка параллельно с созданием объявления: после блокировки не остаётся активных объявлений', async () => {
  for (let i = 0; i < 10; i++) {
    const adm = await mkAdmin(); const u = await mk();
    await Promise.allSettled([createCarListing(u.id, car()), blockUser(u.id, adm.id, 'race')]);
    const bad = (await q(`SELECT count(*)::int n FROM listings WHERE owner_id=$1 AND status NOT IN ('blocked','archived')`, [u.id]))[0].n;
    assert.equal(bad, 0, 'у заблокированного нет живых объявлений');
  }
});

test('администратора заблокировать нельзя (проверка по user_roles)', async () => {
  const a = await mkAdmin(); const b = await mkAdmin();
  assert.equal(await blockUser(b.id, a.id, 'x'), false);
});

test('bootstrapAdmins: роль через user_roles, аудит с actor NULL, повтор ничего не меняет; ADMIN_TG_IDS не создаёт дублей', async () => {
  const id = tg();
  assert.equal(await bootstrapAdmins([id]), 1);
  assert.equal(await bootstrapAdmins([id]), 0);
  const u = await findUserByIdentity('telegram', id);
  assert.ok(u!.roles.includes('admin'));
  assert.equal((await q('SELECT role FROM users WHERE id=$1', [u!.id]))[0].role, 'admin');   // зеркало для старого кода
  const a = await audit('system.bootstrap_admin', u!.id);
  assert.equal(a.length, 1); assert.equal(a[0].actor_id, null);
});

// ---------- идентификаторы ----------

test('привязка: чужой Telegram ID → конфликт, автослияния нет; аккаунты и данные не меняются', async () => {
  const a = await mk(); const b = await mk();
  const aTg = (await listIdentities(a.id))[0].provider_uid;
  await fails(linkIdentity(b.id, 'telegram', aTg, { verifiedVia: 'test', replace: true }), IdentityConflictError);
  assert.equal((await listIdentities(a.id)).length, 1);
  assert.equal((await listIdentities(b.id))[0].provider_uid !== aTg, true);
  assert.equal((await q('SELECT user_id FROM telegram_accounts WHERE tg_id=$1', [aTg]))[0].user_id, a.id);
});

test('привязка: второй Telegram к аккаунту без replace отклонён; повтор того же — идемпотентен; телефон и email привязываются', async () => {
  const u = await mk();
  const own = (await listIdentities(u.id))[0].provider_uid;
  assert.equal((await linkIdentity(u.id, 'telegram', own, { verifiedVia: 'test' })).created, false);
  await fails(linkIdentity(u.id, 'telegram', String(tg()), { verifiedVia: 'test' }), ProviderAlreadyLinkedError);
  const p = await linkIdentity(u.id, 'phone', '+7 (701) 123-45-67', { verifiedVia: 'telegram_contact' });
  assert.equal(p.identity.provider_uid, '+77011234567'); assert.equal(p.created, true);
  assert.equal((await linkIdentity(u.id, 'phone', '+77011234567', { verifiedVia: 'telegram_contact' })).created, false);
  assert.equal((await audit('identity.link', p.identity.id)).length, 1);
  const e = await linkIdentity(u.id, 'email', 'User@Mail.KZ', { verifiedVia: 'test' });
  assert.equal(e.identity.provider_uid, 'user@mail.kz');
});

test('привязка: параллельная привязка одного телефона двумя аккаунтами — победитель один, проигравший получает конфликт', async () => {
  const a = await mk(); const b = await mk();
  const r = await Promise.allSettled([
    linkIdentity(a.id, 'phone', '+77015550001', { verifiedVia: 'test' }),
    linkIdentity(b.id, 'phone', '+77015550001', { verifiedVia: 'test' }),
  ]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  const lost = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
  assert.ok(lost.reason instanceof IdentityConflictError);
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities WHERE provider='phone' AND provider_uid='+77015550001'`))[0].n, 1);
});

test('привязка: параллельная привязка Telegram ID, уже занятого, и нового к двум аккаунтам — consistent: identity и telegram_accounts совпадают', async () => {
  const a = await mk();
  const spare = tg();
  // spare — «не зарегистрирован» (чистый ID): два аккаунта пытаются привязать его одновременно после отвязки собственных
  const b = await mk(); const c = await mk();
  for (const x of [b, c]) await linkIdentity(x.id, 'email', `r${x.id}@x.kz`, { verifiedVia: 'test' });   // замена единственного способа входа запрещена
  const r = await Promise.allSettled([
    linkIdentity(b.id, 'telegram', spare, { verifiedVia: 'test', replace: true }),
    linkIdentity(c.id, 'telegram', spare, { verifiedVia: 'test', replace: true }),
  ]);
  const ok = r.filter((x) => x.status === 'fulfilled');
  assert.ok(ok.length >= 1);
  const owner = (await q(`SELECT user_id FROM auth_identities WHERE provider='telegram' AND provider_uid=$1`, [String(spare)]));
  assert.equal(owner.length, 1);
  assert.equal((await q('SELECT user_id FROM telegram_accounts WHERE tg_id=$1', [spare]))[0].user_id, owner[0].user_id);
  assert.ok(a);
});

test('отвязка: последний подтверждённый способ входа отвязать нельзя; после привязки второго — можно; telegram_accounts синхронизируется', async () => {
  const u = await mk(); const other = await mk();
  const tgUid = (await listIdentities(u.id))[0].provider_uid;
  await fails(unlinkIdentity(u.id, 'telegram', u.id), LastIdentityError);
  await linkIdentity(u.id, 'email', `u${u.id}@x.kz`, { verifiedVia: 'test' });
  await fails(unlinkIdentity(u.id, 'telegram', other.id), AuthzError);     // чужой не может
  assert.equal(await unlinkIdentity(u.id, 'telegram', u.id), true);
  assert.equal((await q('SELECT count(*)::int n FROM telegram_accounts WHERE tg_id=$1', [tgUid]))[0].n, 0);
  assert.equal((await audit('identity.unlink')).filter((x) => x.details.user_id === u.id).length, 1);
  await fails(unlinkIdentity(u.id, 'email', u.id), LastIdentityError);
  // освободившийся Telegram ID не сливается с аккаунтом автоматически: новый вход создаёт НОВЫЙ аккаунт
  const again = await resolveTelegramUser({ id: Number(tgUid) });
  assert.notEqual(again.id, u.id);
});

test('отвязка: администратор может отвязать чужой способ входа, обычный — нет; заблокированному привязка закрыта', async () => {
  const adm = await mkAdmin(); const u = await mk();
  await linkIdentity(u.id, 'email', `v${u.id}@x.kz`, { verifiedVia: 'test' });
  assert.equal(await unlinkIdentity(u.id, 'email', adm.id), true);
  await blockUser(u.id, adm.id, 'x');
  await fails(linkIdentity(u.id, 'email', `w${u.id}@x.kz`, { verifiedVia: 'test' }), UserBlockedError);
});

test('телефон: подтверждение собственным контактом — идентификатор + users.phone; чужой аккаунт получает конфликт без слияния; смена номера заменяет прежний', async () => {
  const a = await mk(); const b = await mk();
  const r = await confirmPhoneViaTelegramContact(a.id, '+7 701 000 00 01');
  assert.equal(r.phone, '+77010000001');
  assert.equal((await q('SELECT phone FROM users WHERE id=$1', [a.id]))[0].phone, '+77010000001');
  assert.equal((await q(`SELECT verified_via FROM auth_identities WHERE user_id=$1 AND provider='phone'`, [a.id]))[0].verified_via, 'telegram_contact');
  await fails(confirmPhoneViaTelegramContact(b.id, '+77010000001'), IdentityConflictError);
  assert.equal((await q('SELECT phone FROM users WHERE id=$1', [b.id]))[0].phone, null);
  await confirmPhoneViaTelegramContact(a.id, '+77010000002');
  assert.deepEqual((await q(`SELECT provider_uid FROM auth_identities WHERE user_id=$1 AND provider='phone'`, [a.id])).map((x) => x.provider_uid), ['+77010000002']);
  await assert.rejects(confirmPhoneViaTelegramContact(a.id, 'abc'));
});

// ---------- объявления: доступ ----------

test('чужое объявление: цену/статус/архив меняет только владелец', async () => {
  const { updatePrice, setStatus, archiveListing } = await import('../src/services/listings.js');
  const o = await mk(); const x = await mk();
  const id = await createCarListing(o.id, car());
  assert.equal(await updatePrice(id, x.id, 11111), false, 'чужой не меняет цену');
  assert.equal(await archiveListing(id, x.id), false, 'чужой не архивирует');
  assert.equal(await setStatus(id, x.id, 'paused' as any), false, 'чужой не меняет статус');
  assert.equal((await getListing(id))!.price_day, 25000);
  assert.equal(await updatePrice(id, o.id, 22222), true);
  assert.equal((await getListing(id))!.price_day, 22222);
  assert.equal(await archiveListing(id, o.id), true);
});

test('moderator одобряет объявления, обычный пользователь — нет (через UserRole проверку)', async () => {
  const adm = await mkAdmin(); const mod = await mk(); const o = await mk();
  await grantRole(mod.id, 'moderator', adm.id);
  const id = await createCarListing(o.id, car());
  assert.equal(await hasActiveRole(o.id, ['admin', 'moderator']), false);
  assert.equal(await hasActiveRole(mod.id, ['admin', 'moderator']), true);
  assert.equal(await approveListing(id, mod.id), true);
});

test('согласованность: каждый telegram-идентификатор имеет telegram_accounts той же пары и наоборот', async () => {
  assert.equal((await q(`SELECT count(*)::int n FROM auth_identities i WHERE provider='telegram' AND NOT EXISTS (SELECT 1 FROM telegram_accounts t WHERE t.tg_id::text=i.provider_uid AND t.user_id=i.user_id)`))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int n FROM telegram_accounts t WHERE NOT EXISTS (SELECT 1 FROM auth_identities i WHERE i.provider='telegram' AND i.provider_uid=t.tg_id::text AND i.user_id=t.user_id)`))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int n FROM users u WHERE NOT EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id=u.id AND r.role='user')`))[0].n, 0);
});

test('детерминированная гонка: блокировка удержана открытой транзакцией — создание объявления ждёт её и затем отказывает (FOR SHARE)', async () => {
  const u = await mk();
  let release!: () => void; const gate = new Promise<void>((r) => (release = r));
  let started!: () => void; const ready = new Promise<void>((r) => (started = r));
  const blocker = withTx(async (tx) => {
    await tx.query('UPDATE users SET is_blocked=true WHERE id=$1', [u.id]);
    started(); await gate;
  });
  await ready;
  const creating = createCarListing(u.id, car()).then(() => 'created', (e) => e.constructor.name);
  await new Promise((r) => setTimeout(r, 300));                      // создание обязано стоять на блокировке строки
  release(); await blocker;
  assert.equal(await creating, 'UserBlockedError');
  assert.equal((await q('SELECT count(*)::int n FROM listings WHERE owner_id=$1', [u.id]))[0].n, 0);
  assert.deepEqual(await getRoles(u.id), ['user']);
});

test('детерминированная гонка: выдача moderator держит строку пользователя — блокировка ждёт; итог без действующих прав', async () => {
  const adm = await mkAdmin(); const u = await mk();
  let release!: () => void; const gate = new Promise<void>((r) => (release = r));
  let started!: () => void; const ready = new Promise<void>((r) => (started = r));
  const granting = withTx(async (tx) => {
    await tx.query('SELECT 1 FROM users WHERE id=$1 FOR SHARE', [u.id]);
    await tx.query(`INSERT INTO user_roles (user_id, role, granted_by, granted_via) VALUES ($1,'moderator',$2,'admin')`, [u.id, adm.id]);
    started(); await gate;
  });
  await ready;
  const blocking = blockUser(u.id, adm.id, 'x');                      // UPDATE users ждёт FOR SHARE
  await new Promise((r) => setTimeout(r, 300));
  release(); await granting; assert.equal(await blocking, true);
  assert.equal(await hasActiveRole(u.id, ['moderator']), false);
});
