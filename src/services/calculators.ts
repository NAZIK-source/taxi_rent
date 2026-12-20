// Калькуляторы бота TaxiRent: чистая логика без Telegram и БД (тестируется отдельно).
// Все суммы — в тенге, расчёт — на месяц из 30 календарных дней. Это ориентир для решения, а не бухгалтерия или налоговая консультация.

export type CalcKind = 'driver' | 'owner';
export type Step = {
  key: string;
  prompt: string;
  /** Значение по умолчанию: если задано, шаг можно пропустить кнопкой. */
  def?: number;
  min: number;
  max: number;
  /** percent — ввод «15» или «15%»; money — суммы с «к/тыс/млн»; days/number — число. */
  unit: 'money' | 'percent' | 'days';
};

export const MONTH_DAYS = 30;

export const DRIVER_STEPS: Step[] = [
  { key: 'revenue', unit: 'money', min: 0, max: 10_000_000, prompt: 'Сколько вы зарабатываете за один рабочий день (выручка до вычета комиссии, ₸)? Например: 35000' },
  { key: 'workDays', unit: 'days', min: 1, max: 30, def: 26, prompt: 'Сколько дней в месяц вы работаете? Целое число от 1 до 30 (расчётный месяц — 30 дней).' },
  { key: 'rent', unit: 'money', min: 0, max: 1_000_000, prompt: 'Аренда автомобиля в сутки, ₸ (если свой автомобиль — 0).' },
  { key: 'rentDays', unit: 'days', min: 0, max: 30, prompt: 'За сколько оплачиваемых дней аренды в месяц вы платите? Целое число от 0 до 30 (если арендуете на все сутки месяца — 30; свой автомобиль — 0).' },
  { key: 'fuel', unit: 'money', min: 0, max: 1_000_000, prompt: 'Топливо (газ или бензин) за рабочий день, ₸.' },
  { key: 'commission', unit: 'percent', min: 0, max: 99, def: 0, prompt: 'Комиссия сервиса или таксопарка, % от выручки (0–99). Если комиссии нет — 0.' },
  { key: 'tax', unit: 'percent', min: 0, max: 99, def: 0, prompt: 'Налоги, % от дохода после комиссии (0–99). Ставку определяете вы или бухгалтер; если налог не платите — 0.' },
  { key: 'other', unit: 'money', min: 0, max: 10_000_000, def: 0, prompt: 'Прочие расходы в месяц, ₸: мойка, штрафы, мелкий ремонт, связь.' },
];

export const OWNER_STEPS: Step[] = [
  { key: 'carPrice', unit: 'money', min: 1, max: 1_000_000_000, prompt: 'Стоимость автомобиля, ₸. Например: 9 млн или 9000000' },
  { key: 'rentDay', unit: 'money', min: 0, max: 1_000_000, prompt: 'Аренда в сутки, ₸.' },
  { key: 'downtime', unit: 'days', min: 0, max: 30, def: 4, prompt: 'Простой в месяц: сколько дней автомобиль не сдан? Целое число от 0 до 30.' },
  { key: 'service', unit: 'money', min: 0, max: 10_000_000, def: 0, prompt: 'Обслуживание в месяц, ₸: ТО, шины, мелкий ремонт.' },
  { key: 'otherYear', unit: 'money', min: 0, max: 100_000_000, def: 0, prompt: 'Прочие расходы в год, ₸: страховка, налог на транспорт, техосмотр.' },
  { key: 'tax', unit: 'percent', min: 0, max: 99, def: 0, prompt: 'Налог, % от выручки (0–99). Ставку определяете вы или бухгалтер; если нет — 0.' },
  { key: 'deprec', unit: 'percent', min: 0, max: 100, def: 10, prompt: 'Амортизация: на сколько % в год дешевеет автомобиль? (0–100)' },
];

export const stepsOf = (k: CalcKind) => (k === 'driver' ? DRIVER_STEPS : OWNER_STEPS);

/**
 * Разбор числа со строгими единицами по типу шага:
 *  money   — «35000», «35 000 ₸», «35к», «35 тыс», «9 млн», «12,5 млн»; процент и «дн.» не принимаются;
 *  percent — «15», «12,5», «15%»; тенге и «к/млн» не принимаются;
 *  days    — только целое число без единиц и дробей.
 * null — не число, чужие единицы или вне диапазона.
 */
export function parseAmount(raw: string, step: Pick<Step, 'min' | 'max' | 'unit'>): number | null {
  let s = String(raw ?? '').toLowerCase().trim().replace(/\u00a0/g, ' ');
  if (!s || s.length > 30) return null;
  let mult = 1;
  if (step.unit === 'days') {
    if (!/^\d{1,3}$/.test(s)) return null;
  } else if (step.unit === 'percent') {
    s = s.replace(/\s*%$/, '');
    if (!/^\d{1,3}([.,]\d{1,2})?$/.test(s)) return null;
    s = s.replace(',', '.');
  } else {
    s = s.replace(/\s*(₸|тг|тенге)$/, '');
    const m = s.match(/^(.*?)\s*(к|k|тыс\.?|тысяч|млн\.?|миллион(?:а|ов)?|m)$/);
    if (m) { mult = /^(к|k|тыс)/.test(m[2]) ? 1000 : 1_000_000; s = m[1].trim(); }
    s = s.replace(/\s+/g, '').replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  }
  const n = Number(s) * mult;
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n * 100) / 100;
  return r >= step.min && r <= step.max ? r : null;
}

/** 1234567 → «1 234 567 ₸» (обычные пробелы, без зависимости от локали ICU). */
export const money = (n: number) => `${Math.round(n) < 0 ? '−' : ''}${String(Math.abs(Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} ₸`;
export const pct = (n: number) => `${(Math.round(n * 10) / 10).toString().replace('.', ',')}%`;

export type DriverInput = { revenue: number; workDays: number; rent: number; rentDays: number; fuel: number; commission: number; tax: number; other: number };
export function driverCalc(i: DriverInput) {
  const rentDays = i.rentDays;
  const gross = i.revenue * i.workDays;
  const commission = gross * i.commission / 100;
  const afterCommission = gross - commission;
  const rent = i.rent * rentDays;
  const fuel = i.fuel * i.workDays;
  const taxable = Math.max(0, afterCommission);
  const tax = taxable * i.tax / 100;
  const net = afterCommission - tax - rent - fuel - i.other;
  const k = (1 - i.commission / 100) * (1 - i.tax / 100);
  // Выручка в день, при которой чистый заработок = 0.
  const breakEvenDay = k > 0 ? (rent + fuel + i.other) / (i.workDays * k) : null;
  return { gross, commission, tax, rent, fuel, other: i.other, net, netPerWorkDay: net / i.workDays, breakEvenDay, rentDays };
}

export type OwnerInput = { carPrice: number; rentDay: number; downtime: number; service: number; otherYear: number; tax: number; deprec: number };
export function ownerCalc(i: OwnerInput) {
  const rentedDays = Math.max(0, MONTH_DAYS - i.downtime);
  const revenue = i.rentDay * rentedDays;
  const tax = revenue * i.tax / 100;
  const otherMonth = i.otherYear / 12;
  const cash = revenue - tax - i.service - otherMonth;         // денежный поток до амортизации
  const depMonth = i.carPrice * i.deprec / 100 / 12;
  const afterDep = cash - depMonth;
  return {
    rentedDays, occupancy: rentedDays / MONTH_DAYS * 100, revenue, tax, service: i.service, otherMonth, cash, depMonth, afterDep,
    yieldYear: cash * 12 / i.carPrice * 100, yieldYearAfterDep: afterDep * 12 / i.carPrice * 100,
    paybackYears: cash > 0 ? i.carPrice / (cash * 12) : null,
  };
}

export function driverText(v: DriverInput): string {
  const r = driverCalc(v);
  const lines = [
    '🧮 Чистый заработок водителя (в месяц)',
    '',
    `Выручка: ${money(r.gross)}`,
    `− комиссия (${pct(v.commission)}): ${money(r.commission)}`,
    `− аренда (${r.rentDays} дн. × ${money(v.rent)}): ${money(r.rent)}`,
    `− топливо: ${money(r.fuel)}`,
    `− налоги (${pct(v.tax)}): ${money(r.tax)}`,
    `− прочее: ${money(r.other)}`,
    '',
    `${r.net >= 0 ? '✅' : '⚠️'} На руки: ${money(r.net)} в месяц`,
    `≈ ${money(r.netPerWorkDay)} за рабочий день`,
  ];
  if (r.breakEvenDay !== null) lines.push(`Чтобы выйти в ноль, нужна выручка не меньше ${money(r.breakEvenDay)} в день.`);
  lines.push('', 'Расчёт приблизительный: налог считается от дохода после комиссии, месяц — 30 дней. Это не налоговая консультация.');
  return lines.join('\n');
}

export function ownerText(v: OwnerInput): string {
  const r = ownerCalc(v);
  const lines = [
    '🧮 Доходность арендодателя (в месяц)',
    '',
    `Занятость: ${r.rentedDays} из ${MONTH_DAYS} дн. (${pct(r.occupancy)})`,
    `Выручка: ${money(r.revenue)}`,
    `− налог (${pct(v.tax)}): ${money(r.tax)}`,
    `− обслуживание: ${money(r.service)}`,
    `− прочие расходы (год ÷ 12): ${money(r.otherMonth)}`,
    '',
    `${r.cash >= 0 ? '✅' : '⚠️'} Чистый доход: ${money(r.cash)} в месяц`,
    `− амортизация (${pct(v.deprec)} в год): ${money(r.depMonth)}`,
    `С учётом амортизации: ${money(r.afterDep)} в месяц`,
    '',
    `Доходность в год: ${pct(r.yieldYear)} от стоимости авто (${pct(r.yieldYearAfterDep)} с амортизацией)`,
    r.paybackYears !== null ? `Окупаемость по чистому доходу: ${(Math.round(r.paybackYears * 10) / 10).toString().replace('.', ',')} г. (без учёта перепродажи)` : 'При таких условиях автомобиль не окупается: доход не покрывает расходы.',
    '',
    'Расчёт приблизительный: страховые случаи, ремонт после аварий и простой между арендаторами лучше заложить с запасом.',
  ];
  return lines.join('\n');
}
