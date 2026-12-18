/** Разбор аргументов scripts/photo-migrate.ts. Строгий: неизвестные и повторяющиеся параметры, позиционные аргументы,
 *  формы вроде --limit=5, нечисловые и нулевые значения отклоняются (иначе опечатка могла бы запустить «перенос всего»). */
export class UsageError extends Error { constructor(m: string) { super(m); this.name = 'UsageError'; } }

export type MigrateArgs = { apply: boolean; verify: boolean; help: boolean; limit?: number; listingId?: number; delayMs: number; maxAttempts: number };

const BOOL = new Set(['--apply', '--verify', '--help']);
const NUM: Record<string, { min: number; max: number; key: 'limit' | 'listingId' | 'delayMs' | 'maxAttempts' }> = {
  '--limit': { min: 1, max: 1_000_000, key: 'limit' },
  '--listing': { min: 1, max: 999_999_999_999, key: 'listingId' },
  '--delay-ms': { min: 0, max: 60_000, key: 'delayMs' },
  '--max-attempts': { min: 1, max: 100, key: 'maxAttempts' },
};

export const USAGE = `Использование: photo-migrate.js [--apply] [--verify] [--limit N] [--listing ID] [--delay-ms N] [--max-attempts N]
  без --apply — только подсчёт (dry-run); --verify — проверить целостность файлов уже перенесённых фото (с --apply — перенести повреждённые заново);
  --limit N ≥ 1; --listing ID ≥ 1; --delay-ms 0..60000 (по умолчанию 300); --max-attempts 1..100 (по умолчанию 3). Значения — отдельным словом: --limit 5.`;

export function parseMigrateArgs(argv: string[]): MigrateArgs {
  const out: MigrateArgs = { apply: false, verify: false, help: false, delayMs: 300, maxAttempts: 3 };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new UsageError(`лишний аргумент «${a}»`);
    if (seen.has(a)) throw new UsageError(`параметр ${a} указан дважды`);
    if (BOOL.has(a)) {
      seen.add(a);
      if (a === '--apply') out.apply = true; else if (a === '--verify') out.verify = true; else out.help = true;
      continue;
    }
    const spec = NUM[a];
    if (!spec) throw new UsageError(`неизвестный параметр «${a.slice(0, 40)}»`);
    seen.add(a);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--') || !/^[0-9]{1,12}$/.test(v)) throw new UsageError(`${a}: нужно целое число`);
    const n = Number(v);
    if (n < spec.min || n > spec.max) throw new UsageError(`${a}: допустимо ${spec.min}..${spec.max}`);
    out[spec.key] = n;
  }
  return out;
}
