/** Единые «часы» авторизации: в тестах подменяются, чтобы проверять истечение сроков без ожидания. */
let offsetMs = 0;
export const authNow = (): Date => new Date(Date.now() + offsetMs);
/** Только для тестов: сдвиг времени относительно реального. */
export function setAuthClockOffset(ms: number) { offsetMs = ms; }
