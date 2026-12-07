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

export function isHoliday(symbolId, now, holidaysCfg, tz = '+05:30') {
  const list = Array.isArray(holidaysCfg) ? holidaysCfg : (holidaysCfg || {})[symbolId] || []
  const { dateStr } = symbolDateParts(now, parseOffsetMinutes(tz))
  return list.map((d) => String(d)).includes(dateStr)
}

export function inHours(hoursCfg, now) {
  const h = hoursCfg || { open: '00:00', close: '23:59' }
  const offset = parseOffsetMinutes(h.tz)
  const minutes = symbolMinutes(now, offset)
  const open = toMinutes(h.open)
  const close = toMinutes(h.close)
  if (open <= close) return minutes >= open && minutes < close
  return minutes >= open || minutes < close
}

// Returns market status info for a symbol:
// { symbolId, status: 'open' | 'closed', reason: 'open'|'closed_hours'|'closed_holiday'|'closed_weekend',
//   openAt, closeAt, tz, isHoliday, nextOpenAt (HH:MM in symbol tz) }
export function marketStatus(hoursCfg, holidays, symbolId, now = new Date()) {
  const h = hoursCfg || { open: '00:00', close: '23:59' }
  const tz = String(h.tz || '+00:00')
  const offset = parseOffsetMinutes(tz)
  const minutes = symbolMinutes(now, offset)
  const open = toMinutes(h.open)
  const close = toMinutes(h.close)
  const { dateStr, day } = symbolDateParts(now, offset)
  const list = Array.isArray(holidays) ? holidays : (holidays || {})[symbolId] || []
  const holiday = list.map((d) => String(d)).includes(dateStr)
  const weekend = h.weekendClosed !== false && [0, 6].includes(day)
  const inside = open <= close ? minutes >= open && minutes < close : minutes >= open || minutes < close
  const openStr = pad(Math.floor(open / 60)) + ':' + pad(open % 60)
  const closeStr = pad(Math.floor(close / 60)) + ':' + pad(close % 60)
  if (holiday) return { symbolId, status: 'closed', reason: 'closed_holiday', openAt: openStr, closeAt: closeStr, tz, isHoliday: true, nextOpenAt: openStr }
  if (weekend) return { symbolId, status: 'closed', reason: 'closed_weekend', openAt: openStr, closeAt: closeStr, tz, isHoliday: false, nextOpenAt: openStr }
  if (inside) return { symbolId, status: 'open', reason: 'open', openAt: openStr, closeAt: closeStr, tz, isHoliday: false, nextOpenAt: openStr }
  return { symbolId, status: 'closed', reason: 'closed_hours', openAt: openStr, closeAt: closeStr, tz, isHoliday: false, nextOpenAt: openStr }
}
