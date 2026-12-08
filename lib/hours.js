// Trading hours helpers. Times are "HH:MM" strings; tz is "+05:30" style offsets.
// marketStatus also reports holiday/weekend closure and the next open minute,
// evaluating dates and weekdays in the symbol's configured timezone.

function pad(n) { return String(n).padStart(2, '0') }

export function parseOffsetMinutes(tz) {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(String(tz || '+00:00').trim())
  if (!m) return 0
  const total = parseInt(m[2], 10) * 60 + parseInt(m[3], 10)
  return m[1] === '-' ? -total : total
}

function toMinutes(hms) {
  const [h, m] = String(hms).split(':').map(Number)
  return h * 60 + m
}

// Compute wall-clock date/day in the symbol's timezone when `now` is a real Date,
// falling back safely for mock objects used in unit tests.
function symbolDateParts(now, offsetMinutes) {
  if (typeof now?.getTime === 'function') {
    const shifted = new Date(now.getTime() + offsetMinutes * 60000)
    return {
      dateStr: `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`,
      day: shifted.getUTCDay()
    }
  }
  return {
    dateStr: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    day: now.getDay()
  }
}

// Add the symbol offset to local wall time -> minutes in symbol timezone.
function symbolMinutes(now, offset) {
  if (typeof now?.getTime === 'function') {
    const shifted = new Date(now.getTime() + offset * 60000)
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  }
  return now.getHours() * 60 + now.getMinutes() + now.getTimezoneOffset() + offset
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function normalizeHolidaySet(holidays, symbolId) {
  const list = Array.isArray(holidays) ? holidays : (holidays || {})[symbolId] || []
  return new Set(list.map((d) => String(d || '').trim()).filter(Boolean))
}

function shiftDays(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return {
    dateStr: `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`,
    day: dt.getUTCDay()
  }
}

function computeNextOpen(dateStr, day, minutes, open, close, weekendClosed, holidaySet, openStr) {
  const canOpenToday = !(weekendClosed && [0, 6].includes(day)) && !holidaySet.has(dateStr)
  if (canOpenToday && open <= close && minutes < open) {
    return { nextOpenDate: dateStr, nextOpenText: `Opens today ${openStr}` }
  }
  for (let i = 1; i <= 14; i++) {
    const next = shiftDays(dateStr, i)
    if (weekendClosed && [0, 6].includes(next.day)) continue
    if (holidaySet.has(next.dateStr)) continue
    const when = i === 1 ? 'tomorrow' : DAY_NAMES[next.day]
    return { nextOpenDate: next.dateStr, nextOpenText: `Opens ${when} ${openStr}` }
  }
  return { nextOpenDate: null, nextOpenText: `Opens ${openStr}` }
}

export function isHoliday(symbolId, now, holidaysCfg, tz = '+05:30') {
  const holidaySet = normalizeHolidaySet(holidaysCfg, symbolId)
  const { dateStr } = symbolDateParts(now, parseOffsetMinutes(tz))
  return holidaySet.has(dateStr)
}

export function inHours(hoursCfg, now) {
  const h = hoursCfg || { open: '00:00', close: '23:59' }
  const offset = parseOffsetMinutes(h.tz)
  const minutes = symbolMinutes(now, offset)
  const open = toMinutes(h.open)
  const close = toMinutes(h.close)
  if (open === 0 && close >= 1439) return true
  if (open <= close) return minutes >= open && minutes < close
  return minutes >= open || minutes < close
}

// Returns market status info for a symbol:
// { symbolId, status: 'open' | 'closed', reason: 'open'|'closed_hours'|'closed_holiday'|'closed_weekend',
//   label: 'OPEN'|'HOLIDAY'|'WEEKEND'|'CLOSED', openAt, closeAt, tz, isHoliday, nextOpenAt, nextOpenDate, nextOpenText }
export function marketStatus(hoursCfg, holidays, symbolId, now = new Date()) {
  const h = hoursCfg || { open: '00:00', close: '23:59' }
  const tz = String(h.tz || '+00:00')
  const offset = parseOffsetMinutes(tz)
  const minutes = symbolMinutes(now, offset)
  const open = toMinutes(h.open)
  const close = toMinutes(h.close)
  const { dateStr, day } = symbolDateParts(now, offset)
  const holidaySet = normalizeHolidaySet(holidays, symbolId)
  const holiday = holidaySet.has(dateStr)
  const weekendClosed = h.weekendClosed !== false
  const weekend = weekendClosed && [0, 6].includes(day)
  const isAllDay = open === 0 && close >= 1439
  const inside = isAllDay ? true : (open <= close ? minutes >= open && minutes < close : minutes >= open || minutes < close)
  const openStr = pad(Math.floor(open / 60)) + ':' + pad(open % 60)
  const closeStr = pad(Math.floor(close / 60)) + ':' + pad(close % 60)
  const next = computeNextOpen(dateStr, day, minutes, open, close, weekendClosed, holidaySet, openStr)
  if (holiday) return { symbolId, status: 'closed', reason: 'closed_holiday', label: 'HOLIDAY', openAt: openStr, closeAt: closeStr, tz, isHoliday: true, nextOpenAt: openStr, ...next }
  if (weekend) return { symbolId, status: 'closed', reason: 'closed_weekend', label: 'WEEKEND', openAt: openStr, closeAt: closeStr, tz, isHoliday: false, nextOpenAt: openStr, ...next }
  if (inside) return { symbolId, status: 'open', reason: 'open', label: 'OPEN', openAt: openStr, closeAt: closeStr, tz, isHoliday: false, nextOpenAt: openStr, nextOpenDate: dateStr, nextOpenText: `Open ${openStr}–${closeStr}` }
  return { symbolId, status: 'closed', reason: 'closed_hours', label: 'CLOSED', openAt: openStr, closeAt: closeStr, tz, isHoliday: false, nextOpenAt: openStr, ...next }
}
