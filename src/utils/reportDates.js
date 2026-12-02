const config = require('../config');

function partsAt(date, timeZone = config.reportTimeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

function zonedDateTimeToUtc(year, month, day, hour = 0, minute = 0, second = 0, timeZone = config.reportTimeZone) {
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const p = partsAt(new Date(guess), timeZone);
    const represented = Date.UTC(
      Number(p.year), Number(p.month) - 1, Number(p.day),
      Number(p.hour), Number(p.minute), Number(p.second)
    );
    guess += target - represented;
  }
  return new Date(guess);
}

function localDateString(date = new Date(), timeZone = config.reportTimeZone) {
  const p = partsAt(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

function dateRangeForLocalDay(dateString, timeZone = config.reportTimeZone) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateString))) {
    throw new Error('صيغة التاريخ يجب أن تكون YYYY-MM-DD');
  }
  const [year, month, day] = dateString.split('-').map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    throw new Error('التاريخ غير صحيح');
  }
  const start = zonedDateTimeToUtc(year, month, day, 0, 0, 0, timeZone);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const end = zonedDateTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0, timeZone);
  return { start: start.toISOString(), end: end.toISOString() };
}

function daysAgoDateString(days, from = new Date(), timeZone = config.reportTimeZone) {
  const p = partsAt(from, timeZone);
  const date = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) - days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

module.exports = { localDateString, dateRangeForLocalDay, daysAgoDateString };
