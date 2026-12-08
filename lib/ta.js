// Pure technical-analysis helpers on arrays of bars: { t, open, high, low, close, volume }
// Indicator arrays are aligned to the input array (same length), with NaN during warm-up.

export function toFiniteArray(arr) {
  return (arr || []).map((v) =>
    v === null || v === undefined ? NaN : Number.isFinite(Number(v)) ? Number(v) : NaN
  )
}

// Exponential moving average. Returns array with NaN until warm-up is complete.
export function ema(values, period) {
  const n = values.length
  const out = new Array(n).fill(NaN)
  if (!Number.isInteger(period) || period < 1) return out
  let prev = NaN
  const k = 2 / (period + 1)
  for (let i = 0; i < n; i++) {
    const v = values[i]
    if (!Number.isFinite(v)) continue
    prev = Number.isNaN(prev) ? v : prev + k * (v - prev)
    out[i] = prev
  }
  return out
}

// Simple moving average.
export function sma(values, period) {
  const n = values.length
  const out = new Array(n).fill(NaN)
  if (!Number.isInteger(period) || period < 1) return out
  let sum = 0
  const q = []
  for (let i = 0; i < n; i++) {
    const v = values[i]
    if (Number.isFinite(v)) {
      sum += v
      q.push(v)
      while (q.length > period) sum -= q.shift()
    }
    if (q.length === period) out[i] = sum / period
  }
  return out
}

// Wilder's RSI. Returns array with NaN during warm-up.
export function rsi(values, period = 14) {
  const n = values.length
  const out = new Array(n).fill(NaN)
  if (n <= period) return out
  const deltas = []
  for (let i = 1; i < n; i++) deltas.push(values[i] - values[i - 1])
  const rsiAt = (up, down) => {
    if (up === 0 && down === 0) return 50
    if (down === 0) return 100
    if (up === 0) return 0
    return 100 - 100 / (1 + up / down)
  }
  let upAvg = 0
  let downAvg = 0
  for (let i = 0; i < period; i++) {
    const d = deltas[i]
    if (!Number.isFinite(d)) continue
    if (d > 0) upAvg += d
    else downAvg += -d
  }
  upAvg /= period
  downAvg /= period
  out[period] = rsiAt(upAvg, downAvg)
  for (let i = period; i < n; i++) {
    const d = deltas[i - 1]
    if (!Number.isFinite(d)) continue
    const up = Math.max(d, 0)
    const down = Math.max(-d, 0)
    upAvg = (upAvg * (period - 1) + up) / period
    downAvg = (downAvg * (period - 1) + down) / period
    out[i] = rsiAt(upAvg, downAvg)
  }
  return out
}

// Average true range.
export function atr(bars, period = 14) {
  const n = bars.length
  const out = new Array(n).fill(NaN)
  if (n < period + 1) return out
  const trs = new Array(n).fill(NaN)
  for (let i = 1; i < n; i++) {
    const b = bars[i]
    const prev = bars[i - 1]
    const ok =
      b &&
      prev &&
      [b.high, b.low, b.close, prev.high, prev.low, prev.close].every((x) => Number.isFinite(Number(x)) && Number(x) > 0)
    if (!ok) continue
    const tr = Math.max(
      Number(b.high) - Number(b.low),
      Math.abs(Number(b.high) - Number(prev.close)),
      Math.abs(Number(b.low) - Number(prev.close))
    )
    trs[i] = tr
  }
  let sum = 0
  for (let i = 1; i <= period; i++) if (Number.isFinite(trs[i])) sum += trs[i]
  out[period] = sum / period
  let prevAtr = out[period]
  for (let i = period + 1; i < n; i++) {
    if (!Number.isFinite(trs[i])) continue
    const v = Number.isNaN(prevAtr) ? trs[i] : (prevAtr * (period - 1) + trs[i]) / period
    out[i] = v
    prevAtr = v
  }
  return out
}

// Wilder's ADX, +DI, -DI. Returns { adx, plusDi, minusDi }.
export function adx(bars, period = 14) {
  const n = (bars || []).length
  const adxArr = new Array(n).fill(NaN)
  const plusDi = new Array(n).fill(NaN)
  const minusDi = new Array(n).fill(NaN)
  if (n < period * 2 + 1) return { adx: adxArr, plusDi, minusDi }

  const tr = new Array(n).fill(0)
  const dmPlus = new Array(n).fill(0)
  const dmMinus = new Array(n).fill(0)
  for (let i = 1; i < n; i++) {
    const c = bars[i]
    const p = bars[i - 1]
    if (!c || !p) continue
    const ch = Number(c.high), cl = Number(c.low), pc = Number(p.close)
    const ph = Number(p.high), pl = Number(p.low)
    if (![ch, cl, pc, ph, pl].every(Number.isFinite)) continue
    tr[i] = Math.max(ch - cl, Math.abs(ch - pc), Math.abs(cl - pc))
    const upMove = ch - ph
    const downMove = pl - cl
    dmPlus[i] = upMove > downMove && upMove > 0 ? upMove : 0
    dmMinus[i] = downMove > upMove && downMove > 0 ? downMove : 0
  }

  let sTr = 0, sP = 0, sM = 0
  for (let i = 1; i <= period; i++) {
    sTr += tr[i]
    sP += dmPlus[i]
    sM += dmMinus[i]
  }

  const dx = new Array(n).fill(NaN)
  for (let i = period; i < n; i++) {
    if (i > period) {
      sTr = sTr - sTr / period + tr[i]
      sP = sP - sP / period + dmPlus[i]
      sM = sM - sM / period + dmMinus[i]
    }
    const pdi = sTr > 0 ? (100 * sP) / sTr : 0
    const mdi = sTr > 0 ? (100 * sM) / sTr : 0
    plusDi[i] = pdi
    minusDi[i] = mdi
    const denom = pdi + mdi
    dx[i] = denom > 0 ? (100 * Math.abs(pdi - mdi)) / denom : 0
  }

  const startAdx = period * 2 - 1
  if (startAdx < n) {
    let sumDx = 0
    for (let i = period; i <= startAdx; i++) sumDx += dx[i]
    let prevAdx = sumDx / period
    adxArr[startAdx] = prevAdx
    for (let i = startAdx + 1; i < n; i++) {
      prevAdx = (prevAdx * (period - 1) + dx[i]) / period
      adxArr[i] = prevAdx
    }
  }
  return { adx: adxArr, plusDi, minusDi }
}

// Bollinger Bands (SMA middle band +- mult standard deviations).
export function bollinger(values, period = 20, mult = 2) {
  const n = values.length
  const middle = sma(values, period)
  const upper = new Array(n).fill(NaN)
  const lower = new Array(n).fill(NaN)
  for (let i = 0; i < n; i++) {
    if (i < period - 1) continue
    const win = values.slice(i - period + 1, i + 1)
    if (win.some((v) => !Number.isFinite(v))) continue
    const m = middle[i]
    if (!Number.isFinite(m)) continue
    let acc = 0
    for (const v of win) acc += (v - m) * (v - m)
    const sd = Math.sqrt(acc / period)
    upper[i] = m + mult * sd
    lower[i] = m - mult * sd
  }
  return { middle, upper, lower }
}

export function barsHaveVolume(bars) {
  const recent = (bars || []).slice(-60)
  if (!recent.length) return false
  const withVol = recent.filter((b) => Number(b.volume) > 0).length
  return withVol / recent.length >= 0.2
}

// Rolling VWAP over the last `period` bars, using typical price and volume weights.
export function vwap(bars, period = 30) {
  const n = (bars || []).length
  const out = new Array(n).fill(NaN)
  let pv = 0
  let vol = 0
  const q = []
  for (let i = 0; i < n; i++) {
    const b = bars[i]
    const tp = (Number(b.high) + Number(b.low) + Number(b.close)) / 3
    if (!Number.isFinite(tp) || tp <= 0) {
      out[i] = vol > 0 ? pv / vol : NaN
      continue
    }
    const w = Number(b.volume) > 0 ? Number(b.volume) : 1
    pv += tp * w
    vol += w
    q.push({ pv: tp * w, v: w })
    while (q.length > period) {
      const o = q.shift()
      pv -= o.pv
      vol -= o.v
    }
    out[i] = vol > 0 ? pv / vol : tp
  }
  return out
}

// Relative volume = current volume / SMA(volume, period). Returns NaN if feed has no volume.
export function relativeVolume(bars, period = 20) {
  const n = (bars || []).length
  const out = new Array(n).fill(NaN)
  if (!barsHaveVolume(bars)) return out
  const vols = bars.map((b) => (Number(b.volume) > 0 ? Number(b.volume) : 0))
  const avg = sma(vols, period)
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(avg[i]) && avg[i] > 0 && vols[i] > 0) {
      out[i] = vols[i] / avg[i]
    }
  }
  return out
}

// Resample lower-timeframe bars (e.g. 5m) into targetMinutes bars (e.g. 15m or 60m).
export function resampleBars(bars, targetMinutes = 15) {
  const stepMs = targetMinutes * 60 * 1000
  const buckets = new Map()
  for (const b of bars || []) {
    const ms = Date.parse(b.t)
    if (!Number.isFinite(ms)) continue
    const bucketMs = Math.floor(ms / stepMs) * stepMs
    const prev = buckets.get(bucketMs)
    if (!prev) {
      buckets.set(bucketMs, {
        t: new Date(bucketMs).toISOString(),
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        volume: Number(b.volume) || 0,
        isClosed: b.isClosed !== false
      })
    } else {
      prev.high = Math.max(prev.high, Number(b.high))
      prev.low = Math.min(prev.low, Number(b.low))
      prev.close = Number(b.close)
      prev.volume += Number(b.volume) || 0
      prev.isClosed = prev.isClosed && b.isClosed !== false
    }
  }
  return [...buckets.values()].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))
}

// MACD line, signal line and histogram.
export function macd(values, fast = 12, slow = 26, signalPeriod = 9) {
  const n = values.length
  const ef = ema(values, fast)
  const es = ema(values, slow)
  const line = new Array(n).fill(NaN)
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(ef[i]) && Number.isFinite(es[i])) line[i] = ef[i] - es[i]
  }
  const signal = ema(line, signalPeriod)
  const hist = new Array(n).fill(NaN)
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(line[i]) && Number.isFinite(signal[i])) hist[i] = line[i] - signal[i]
  }
  return { macd: line, signal, hist }
}

export function crossedUp(prev, curr) {
  return Number.isFinite(prev) && Number.isFinite(curr) && curr > prev
}

export function crossedDown(prev, curr) {
  return Number.isFinite(prev) && Number.isFinite(curr) && curr < prev
}

// Supertrend indicator (ATR trailing trend band).
// Returns { line, dir } where dir is +1 (bullish) or -1 (bearish).
export function supertrend(bars, period = 10, mult = 3) {
  const n = (bars || []).length
  const line = new Array(n).fill(NaN)
  const dir = new Array(n).fill(0)
  if (n < period + 2) return { line, dir }

  const a = atr(bars, period)
  const upperBand = new Array(n).fill(NaN)
  const lowerBand = new Array(n).fill(NaN)

  for (let i = 0; i < n; i++) {
    const b = bars[i]
    const atrVal = a[i]
    if (!b || !Number.isFinite(atrVal)) continue
    const hl2 = (Number(b.high) + Number(b.low)) / 2
    const basicUpper = hl2 + mult * atrVal
    const basicLower = hl2 - mult * atrVal
    const close = Number(b.close)
    const prevClose = i > 0 ? Number(bars[i - 1].close) : close

    if (!Number.isFinite(upperBand[i - 1])) {
      upperBand[i] = basicUpper
      lowerBand[i] = basicLower
      dir[i] = close >= hl2 ? 1 : -1
      line[i] = dir[i] === 1 ? lowerBand[i] : upperBand[i]
      continue
    }

    upperBand[i] = (basicUpper < upperBand[i - 1] || prevClose > upperBand[i - 1]) ? basicUpper : upperBand[i - 1]
    lowerBand[i] = (basicLower > lowerBand[i - 1] || prevClose < lowerBand[i - 1]) ? basicLower : lowerBand[i - 1]

    const prevDir = dir[i - 1]
    if (prevDir === -1 && close > upperBand[i - 1]) dir[i] = 1
    else if (prevDir === 1 && close < lowerBand[i - 1]) dir[i] = -1
    else dir[i] = prevDir || (close >= hl2 ? 1 : -1)

    line[i] = dir[i] === 1 ? lowerBand[i] : upperBand[i]
  }
  return { line, dir }
}

// Stochastic RSI (%K and %D in 0..100).
export function stochRsi(values, rsiPeriod = 14, stochPeriod = 14, kSmooth = 3, dSmooth = 3) {
  const n = values.length
  const r = rsi(values, rsiPeriod)
  const rawK = new Array(n).fill(NaN)
  for (let i = stochPeriod - 1; i < n; i++) {
    const win = r.slice(i - stochPeriod + 1, i + 1)
    if (win.some((v) => !Number.isFinite(v))) continue
    const lo = Math.min(...win)
    const hi = Math.max(...win)
    rawK[i] = hi > lo ? ((r[i] - lo) / (hi - lo)) * 100 : 50
  }
  const k = sma(rawK, kSmooth)
  const d = sma(k, dSmooth)
  return { k, d }
}

// Compute Previous Day High/Low/Close + Classic Pivot Points (PP, R1, S1, R2, S2)
// grouped by UTC/symbol date. Falls back to prior half-window if only 1 day exists.
export function sessionKeyLevels(bars, tzOffsetMinutes = 330) {
  const list = bars || []
  if (list.length < 10) return null

  const byDay = new Map()
  for (const b of list) {
    const ms = Date.parse(b.t)
    if (!Number.isFinite(ms)) continue
    const shifted = new Date(ms + tzOffsetMinutes * 60000)
    const dayKey = `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`
    const prev = byDay.get(dayKey)
    if (!prev) {
      byDay.set(dayKey, { day: dayKey, high: Number(b.high), low: Number(b.low), close: Number(b.close), count: 1 })
    } else {
      prev.high = Math.max(prev.high, Number(b.high))
      prev.low = Math.min(prev.low, Number(b.low))
      prev.close = Number(b.close)
      prev.count++
    }
  }

  const days = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1))
  let ref = days.length >= 2 ? days[days.length - 2] : null
  if (!ref || ref.count < 3) {
    const half = Math.max(5, Math.floor(list.length / 2))
    const slice = list.slice(0, half)
    ref = {
      day: 'prior-window',
      high: Math.max(...slice.map((b) => Number(b.high))),
      low: Math.min(...slice.map((b) => Number(b.low))),
      close: Number(slice[slice.length - 1].close)
    }
  }
  const pdh = ref.high
  const pdl = ref.low
  const pdc = ref.close
  const pp = (pdh + pdl + pdc) / 3
  const r1 = 2 * pp - pdl
  const s1 = 2 * pp - pdh
  const r2 = pp + (pdh - pdl)
  const s2 = pp - (pdh - pdl)
  return { refDay: ref.day, pdh, pdl, pdc, pp, r1, s1, r2, s2 }
}

// Rolling ATR percentile rank (0-100) over lookback bars for uniform volatility scaling.
export function atrPercentile(atrSeries, lookback = 100) {
  const n = (atrSeries || []).length
  const out = new Array(n).fill(NaN)
  const lb = Math.max(15, Number(lookback) || 100)
  for (let i = 0; i < n; i++) {
    const cur = Number(atrSeries[i])
    if (!Number.isFinite(cur) || cur <= 0) continue
    const start = Math.max(0, i - lb + 1)
    let total = 0
    let leCount = 0
    for (let j = start; j <= i; j++) {
      const v = Number(atrSeries[j])
      if (!Number.isFinite(v) || v <= 0) continue
      total++
      if (v <= cur) leCount++
    }
    if (total >= 15) out[i] = Math.round((leCount / total) * 100)
  }
  return out
}
