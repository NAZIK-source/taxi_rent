/** Типизированные ошибки авторизационных сервисов: вызывающий код (бот, API) отличает их от сбоев. */
export class AuthError extends Error {
  constructor(message: string, readonly code: string) { super(message); this.name = new.target.name; }
}
export class AuthzError extends AuthError { constructor(m = 'Недостаточно прав') { super(m, 'forbidden'); } }
export class UserBlockedError extends AuthError { constructor(m = 'Пользователь заблокирован') { super(m, 'user_blocked'); } }
export class NotFoundError extends AuthError { constructor(m = 'Не найдено') { super(m, 'not_found'); } }
export class InvalidRoleError extends AuthError { constructor(m = 'Недопустимая роль') { super(m, 'invalid_role'); } }
export class InvalidIdentityError extends AuthError { constructor(m = 'Некорректный идентификатор') { super(m, 'invalid_identity'); } }
/** Идентификатор уже принадлежит ДРУГОМУ аккаунту. Автоматического слияния нет — только явная процедура поддержки. */
export class IdentityConflictError extends AuthError { constructor(m = 'Этот идентификатор уже привязан к другому аккаунту') { super(m, 'identity_conflict'); } }
export class ProviderAlreadyLinkedError extends AuthError { constructor(m = 'К аккаунту уже привязан другой идентификатор этого типа') { super(m, 'provider_already_linked'); } }
export class LastIdentityError extends AuthError { constructor(m = 'Нельзя отвязать последний подтверждённый способ входа') { super(m, 'last_identity'); } }
export class LastAdminError extends AuthError { constructor(m = 'Нельзя снять роль admin у последнего администратора') { super(m, 'last_admin'); } }

/** Переводит коды ошибок БД (триггеры миграций 004/007) в типизированные ошибки. */
export function mapDbError(e: any): never {
  switch (e?.code) {
    case 'XT001': throw new LastAdminError();
    case 'XT002': throw new LastIdentityError();
    case 'XT006': throw new UserBlockedError('Заблокированному пользователю нельзя выдавать права');
    default: throw e;
  }
}
