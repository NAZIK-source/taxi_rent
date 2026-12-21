// Калькуляторы TaxiRent для сайта: точная копия формул бота (src/services/calculators.ts) без типов.
// Совпадение сайта и бота проверяет test/web_calculators.test.ts. Правя формулу, меняйте ОБА файла.

export const MONTH_DAYS = 30;

export const DRIVER_STEPS = [
  { key: 'revenue', unit: 'money', min: 0, max: 10_000_000, prompt: 'Сколько вы зарабатываете за один рабочий день (выручка до вычета комиссии, ₸)? Например: 35000' },
  { key: 'workDays', unit: 'days', min: 1, max: 30, def: 26, prompt: 'Сколько дней в месяц вы работаете? Целое число от 1 до 30 (расчётный месяц — 30 дней).' },
  { key: 'rent', unit: 'money', min: 0, max: 1_000_000, prompt: 'Аренда автомобиля в сутки, ₸ (если свой автомобиль — 0).' },
  { key: 'rentDays', unit: 'days', min: 0, max: 30, prompt: 'За сколько оплачиваемых дней аренды в месяц вы платите? Целое число от 0 до 30 (если арендуете на все сутки месяца — 30; свой автомобиль — 0).' },
  { key: 'fuel', unit: 'money', min: 0, max: 1_000_000, prompt: 'Топливо (газ или бензин) за рабочий день, ₸.' },
  { key: 'commission', unit: 'percent', min: 0, max: 99, def: 0, prompt: 'Комиссия сервиса или таксопарка, % от выручки (0–99). Если комиссии нет — 0.' },
  { key: 'tax', unit: 'percent', min: 0, max: 99, def: 0, prompt: 'Налоги, % от дохода после комиссии (0–99). Ставку определяете вы или бухгалтер; если налог не платите — 0.' },
  { key: 'other', unit: 'money', min: 0, max: 10_000_000, def: 0, prompt: 'Прочие расходы в месяц, ₸: мойка, штрафы, мелкий ремонт, связь.' },
];

export const OWNER_STEPS = [
  { key: 'carPrice', unit: 'money', min: 1, max: 1_000_000_000, prompt: 'Стоимость автомобиля, ₸. Например: 9 млн или 9000000' },
  { key: 'rentDay', unit: 'money', min: 0, max: 1_000_000, prompt: 'Аренда в сутки, ₸.' },
  { key: 'downtime', unit: 'days', min: 0, max: 30, def: 4, prompt: 'Простой в месяц: сколько дней автомобиль не сдан? Целое число от 0 до 30.' },
  { key: 'service', unit: 'money', min: 0, max: 10_000_000, def: 0, prompt: 'Обслуживание в месяц, ₸: ТО, шины, мелкий ремонт.' },
  { key: 'otherYear', unit: 'money', min: 0, max: 100_000_000, def: 0, prompt: 'Прочие расходы в год, ₸: страховка, налог на транспорт, техосмотр.' },
  { key: 'tax', unit: 'percent', min: 0, max: 99, def: 0, prompt: 'Налог, % от выручки (0–99). Ставку определяете вы или бухгалтер; если нет — 0.' },
  { key: 'deprec', unit: 'percent', min: 0, max: 100, def: 10, prompt: 'Амортизация: на сколько % в год дешевеет автомобиль? (0–100)' },
];

export const stepsOf = (k) => (k === 'driver' ? DRIVER_STEPS : OWNER_STEPS);

/**
 * Разбор числа со строгими единицами по типу шага:
 *  money   — «35000», «35 000 тг», «35к», «35 тыс», «9 млн», «12,5 млн»; процент и «дн.» не принимаются;
 *  percent — «15», «12,5», «15%»; тенге и «к/млн» не принимаются;
 *  days    — только целое число без единиц и дробей.
 * null — не число, чужие единицы или вне диапазона.
 */
export function parseAmount(raw, step) {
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

/** число → строка с пробелами-разделителями и знаком тенге (обычные пробелы, без зависимости от локали ICU). */
export const money = (n) => `${Math.round(n) < 0 ? '−' : ''}${String(Math.abs(Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} ₸`;
export const pct = (n) => `${(Math.round(n * 10) / 10).toString().replace('.', ',')}%`;

export function driverCalc(i) {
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

export function ownerCalc(i) {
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


const fmtN = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
/** Понятное сообщение об ошибке по типу поля; null — значение корректно. */
export function errorOf(step, raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'Введите значение';
  if (/^[-−–]/.test(s)) return 'Значение не может быть отрицательным';
  if (parseAmount(s, step) !== null) return null;
  if (step.unit === 'money') return `Введите сумму от ${fmtN(step.min)} до ${fmtN(step.max)} ₸ (можно «35к» или «9 млн»)`;
  if (step.unit === 'percent') return `Введите процент от ${step.min} до ${step.max}`;
  return `Введите целое число от ${step.min} до ${step.max}`;
}

