import { fail } from './util.mjs';

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function parts(date) {
  return Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
}

export function localDay(date = new Date()) {
  const p = parts(new Date(date));
  return `${p.year}-${p.month}-${p.day}`;
}

export const localMonth = (date = new Date()) => localDay(date).slice(0, 7);

export function validDay(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(`${day}T00:00:00Z`)) &&
    new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
}

export function validMonth(month) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    fail(400, 'ENTRADA_INVALIDA', 'Informe o mês no formato AAAA-MM.');
  }
  return month;
}

export function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function addMonths(month, n) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

export function dayInMonth(month, day) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

export function startOfDay(day) {
  const utc = Date.parse(`${day}T00:00:00Z`);
  let result = utc;
  for (let i = 0; i < 2; i++) {
    const p = parts(new Date(result));
    const represented = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
    result += utc - represented;
  }
  return new Date(result).toISOString();
}

export function monthRange(month) {
  validMonth(month);
  return [startOfDay(`${month}-01`), startOfDay(`${addMonths(month, 1)}-01`)];
}

export function closingOnOrAfter(day, closingDay = 31) {
  const month = day.slice(0, 7);
  const candidate = dayInMonth(month, closingDay);
  return candidate >= day ? candidate : dayInMonth(addMonths(month, 1), closingDay);
}

export function cycleStart(end, closingDay = 31) {
  return addDays(dayInMonth(addMonths(end.slice(0, 7), -1), closingDay), 1);
}

export function dueDate(end, dueDay = 10) {
  const month = end.slice(0, 7);
  const candidate = dayInMonth(month, dueDay);
  return candidate > end ? candidate : dayInMonth(addMonths(month, 1), dueDay);
}
