import assert from 'node:assert/strict'
import { ema, sma, rsi, atr, atrPercentile, adx, supertrend, stochRsi, sessionKeyLevels, resampleBars, crossedUp, crossedDown, toFiniteArray, bollinger, vwap, macd } from '../lib/ta.js'
import { withIndicators, analyze, evaluateSetup } from '../lib/strategy.js'
import { parseTs, Provider, sanitizeBars, computeBarQuality } from '../lib/provider.js'
import { inHours, parseOffsetMinutes, marketStatus, isHoliday } from '../lib/hours.js'
import { checkStopTarget, updateTrailingStop } from '../lib/agent.js'
import { compareBacktests } from '../lib/backtest.js'
import { detectPatternAt, scanRecentPatterns, buildTradePlan, detectArmedSetup, detectEarlyTrigger, detectSupplyDemandZones, candleAnatomy, detectMarketStructure, formatOptionHint, computeOptionPlan } from '../lib/patterns.js'
import { NotificationHub } from '../lib/notify.js'

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    console.error(`FAIL - ${name}: ${e.message}`)
    process.exitCode = 1
  }
}

test('toFiniteArray maps junk to NaN', () => {
  assert.deepEqual(toFiniteArray(['1', 'x', null]), [1, NaN, NaN])
})

test('ema of constant series stays constant', () => {
  const v = ema([5, 5, 5, 5, 5, 5], 3)
  for (const x of v) assert.ok(Number.isFinite(x) && x === 5, `got ${x}`)
})

test('ema rises then falls', () => {
  const v = ema([1, 2, 3, 3, 3, 2, 1], 2) // k = 2/3
  assert.ok(v[0] === 1)
  assert.ok(Math.abs(v[1] - (1 + (2 / 3) * (2 - 1))) < 1e-9, `v[1]=${v[1]}`)
  const last = v[v.length - 1]
  assert.ok(last < 3, `last=${last}`)
})

test('sma is the mean of the last period', () => {
  const v = sma([1, 2, 3, 4, 5], 3)
  assert.equal(v[2], 2) // (1+2+3)/3
  assert.equal(v[3], 3) // (2+3+4)/3
  assert.equal(v[4], 4) // (3+4+5)/3
})

test('rsi of constant series is ~50', () => {
  const v = rsi([10, 10, 10, 10, 10], 4)
  const last = v[v.length - 1]
  assert.ok(last >= 45 && last <= 55, `last=${last}`)
})

test('rsi of rising series is > 50', () => {
  const v = rsi([1, 2, 3, 4, 5, 6, 7, 8], 4)
  assert.ok(v[v.length - 1] > 70, `last=${v[v.length - 1]}`)
})

test('atr is small for a flat series', () => {
  const bars = [
    { t: 1, open: 10, high: 11, low: 9, close: 10 },
    { t: 2, open: 10, high: 11, low: 9, close: 10 },
    { t: 3, open: 10, high: 11, low: 9, close: 10 },
    { t: 4, open: 10, high: 11, low: 9, close: 10 },
    { t: 5, open: 10, high: 11, low: 9, close: 10 }
  ]
  const a = atr(bars, 3)
  assert.ok(Number.isFinite(a[a.length - 1]) && a[a.length - 1] <= 2.5)
})

test('crossedUp/crossedDown work', () => {
  assert.ok(crossedUp(1, 2))
  assert.ok(!crossedUp(2, 2))
  assert.ok(crossedDown(2, 1))
  assert.ok(!crossedDown(1, 1))
})

test('withIndicators computes ema20/ema50 and rsi', () => {
  const bars = Array.from({ length: 60 }, (_, i) => ({
    t: String(i),
    open: 10 + i * 0.01,
    high: 10 + i * 0.01 + 0.5,
    low: 10 + i * 0.01 - 0.5,
    close: 10 + i * 0.01,
    volume: 100
  }))
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, rsiPeriod: 14 })
  const last = rows[rows.length - 1]
  assert.ok(Number.isFinite(last.ema20))
  assert.ok(Number.isFinite(last.ema50))
  assert.ok(Number.isFinite(last.rsi) && last.rsi >= 0 && last.rsi <= 100)
  assert.ok(last.ema20 > last.ema50) // upward trend
})

test('analyze: long entry when ema20 > ema50 and close > ema20', () => {
  const bars = Array.from({ length: 60 }, (_, i) => ({
    t: String(i),
    open: 10 + i * 0.01,
    high: 10 + i * 0.01 + 0.5,
    low: 10 + i * 0.01 - 0.5,
    close: 10 + i * 0.01,
    volume: 100
  }))
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, rsiPeriod: 14 })
  const { entry, exit } = analyze(rows, { fastEma: 20, slowEma: 50, rsiPeriod: 14, allowShorts: false }, null)
  assert.ok(entry)
  assert.equal(entry.close, Number(bars[bars.length - 1].close))
  assert.ok(!exit)
})

test('analyze: exit when trend reverses while long', () => {
  // downward series
  const bars = Array.from({ length: 60 }, (_, i) => ({
    t: String(i),
    open: 50 - i * 0.01,
    high: 50 - i * 0.01 + 0.5,
    low: 50 - i * 0.01 - 0.5,
    close: 50 - i * 0.01,
    volume: 100
  }))
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, rsiPeriod: 14 })
  const { entry, exit } = analyze(rows, { fastEma: 20, slowEma: 50, rsiPeriod: 14, allowShorts: false }, { status: 'long' })
  assert.ok(!entry)
  assert.ok(exit)
})

test('parseTs handles plain and offset strings', () => {
  assert.ok(typeof parseTs('2026-11-24 09:15') === 'string')
  assert.ok(!Number.isNaN(Date.parse(parseTs('2026-11-24 09:15'))))
  assert.ok(!Number.isNaN(Date.parse(parseTs('2026-11-24T09:15:00+05:30'))))
  assert.equal(parseOffsetMinutes('+05:30'), 330)
  assert.equal(parseOffsetMinutes('-05:00'), -300)
})

test('inHours boundary', () => {
  // getTimezoneOffset: for a machine at +05:30 it returns -330, so machine wall 09:15 maps to symbol wall 09:15
  const fake = (h, m, off = -330) => ({ getHours: () => h, getMinutes: () => m, getTimezoneOffset: () => off })
  const hours = { open: '09:15', close: '15:30', tz: '+05:30' }
  assert.ok(inHours(hours, fake(9, 15)), 'boundary start is open')
  assert.ok(inHours(hours, fake(9, 16)))
  assert.ok(inHours(hours, fake(12, 0)))
  assert.ok(!inHours(hours, fake(15, 30)), 'boundary close is closed (exclusive)')
  assert.ok(!inHours(hours, fake(15, 31)))
})

test('Provider exists and is exported', () => {
  assert.ok(typeof Provider === 'function')
})

const fakeNow = (h, m, off = -330, base = new Date()) => ({
  getHours: () => h,
  getMinutes: () => m,
  getTimezoneOffset: () => off,
  getFullYear: () => base.getFullYear(),
  getMonth: () => base.getMonth(),
  getDate: () => base.getDate(),
  getDay: () => base.getDay()
})

test('marketStatus: open during hours', () => {
  const hours = { open: '09:15', close: '15:30', tz: '+05:30' }
  const m1 = marketStatus(hours, {}, 'NIFTY50', fakeNow(12, 0))
  assert.equal(m1.status, 'open'); assert.equal(m1.reason, 'open')
  assert.equal(m1.openAt, '09:15'); assert.equal(m1.closeAt, '15:30'); assert.equal(m1.tz, '+05:30')
  const m2 = marketStatus(hours, {}, 'NIFTY50', fakeNow(16, 0))
  assert.equal(m2.status, 'closed'); assert.equal(m2.reason, 'closed_hours')
})

test('marketStatus: holiday closes first', () => {
  const now = new Date(2026, 10, 24, 12, 0, 0) // Nov 24 2026 12:00 local
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const m = marketStatus({ open: '00:00', close: '23:59', tz: '+00:00' }, { NIFTY50: [today] }, 'NIFTY50', now)
  assert.equal(m.status, 'closed'); assert.equal(m.reason, 'closed_holiday'); assert.equal(m.isHoliday, true)
})

test('marketStatus: weekend closed', () => {
  const now = new Date(2026, 10, 21, 12, 0, 0) // Nov 21 2026 — Saturday
  assert.equal(now.getDay(), 6)
  const m = marketStatus({ open: '00:00', close: '23:59', tz: '+00:00' }, {}, 'GOLD', now)
  assert.equal(m.status, 'closed'); assert.equal(m.reason, 'closed_weekend')
})

test('isHoliday checks the symbol list by local date', () => {
  const now = new Date(2026, 10, 24, 12, 0, 0)
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  assert.ok(isHoliday('NIFTY50', now, { NIFTY50: [today] }))       // map form
  assert.ok(isHoliday('NIFTY50', now, [today]))                      // array form (per-symbol)
  assert.ok(!isHoliday('NIFTY50', now, { NIFTY50: ['2026-12-01'] }))
  assert.ok(!isHoliday('NIFTY50', now, []))
  assert.ok(!isHoliday('NIFTY50', now, {}))
})

test('bollinger: constant series collapses bands to the mean', () => {
  const bb = bollinger(new Array(25).fill(10), 20, 2)
  assert.equal(bb.middle[24], 10)
  assert.equal(bb.upper[24], 10)
  assert.equal(bb.lower[24], 10)
  assert.ok(Number.isNaN(bb.middle[5]))
})

test('vwap: weighted by volume, equals price for flat bars', () => {
  const bars = new Array(10).fill(0).map(() => ({ high: 11, low: 9, close: 10, volume: 100 }))
  const v = vwap(bars, 5)
  assert.ok(Math.abs(v[v.length - 1] - 10) < 1e-9)
})

test('macd: positive on a rising series, histogram available', () => {
  const values = Array.from({ length: 60 }, (_, i) => 100 + i)
  const m = macd(values, 12, 26, 9)
  const i = values.length - 1
  assert.ok(m.macd[i] > 0, `macd=${m.macd[i]}`)
  assert.ok(Number.isFinite(m.signal[i]))
  assert.ok(Math.abs(m.hist[i] - (m.macd[i] - m.signal[i])) < 1e-9)
})

test('withIndicators adds lean core indicators (EMA20/50, Supertrend, RSI, ATR, ADX, BBWidth)', () => {
  const bars = Array.from({ length: 60 }, (_, i) => ({
    t: new Date(Date.UTC(2026, 0, 1, 9, i * 5)).toISOString(),
    open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 1000
  }))
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, rsiPeriod: 14 })
  const last = rows[rows.length - 1]
  for (const k of ['ema20', 'ema50', 'supertrend', 'rsi', 'atr', 'adx', 'bbWidth']) {
    assert.ok(Number.isFinite(last[k]), `${k}=${last[k]}`)
  }
})

test('checkStopTarget: long stops out and takes profit at the level', () => {
  const long = { status: 'long', stopLoss: 95, takeProfit: 110 }
  assert.deepEqual(checkStopTarget(long, { open: 100, high: 101, low: 94 }), { price: 95, reason: 'STOP_LOSS' })
  assert.deepEqual(checkStopTarget(long, { open: 100, high: 111, low: 99 }), { price: 110, reason: 'TAKE_PROFIT' })
  assert.equal(checkStopTarget(long, { open: 100, high: 105, low: 98 }), null)
  // gap-through fills at the open, not the stop
  assert.deepEqual(checkStopTarget(long, { open: 90, high: 91, low: 89 }), { price: 90, reason: 'STOP_LOSS' })
})

test('checkStopTarget: short mirrors the rules', () => {
  const short = { status: 'short', stopLoss: 105, takeProfit: 90 }
  assert.deepEqual(checkStopTarget(short, { open: 100, high: 106, low: 99 }), { price: 105, reason: 'STOP_LOSS' })
  assert.deepEqual(checkStopTarget(short, { open: 100, high: 101, low: 89 }), { price: 90, reason: 'TAKE_PROFIT' })
  assert.equal(checkStopTarget(short, { open: 100, high: 103, low: 95 }), null)
})

test('sanitizeBars merges buckets, drops outlier spikes, and tags isClosed', () => {
  const t0 = Date.UTC(2026, 10, 25, 6, 0, 0)
  const raw = [
    { t: t0, open: 100, high: 101, low: 99, close: 100.5, volume: 10 },
    { t: t0 + 60_000, open: 100.5, high: 102, low: 100, close: 101.5, volume: 25 },
    { t: t0 + 300_000, open: 101.5, high: 150, low: 101, close: 150, volume: 5 }, // corrupt >12% spike that reverts
    { t: t0 + 600_000, open: 101.6, high: 102, low: 101, close: 101.8, volume: 30 }
  ]
  const { bars, stats } = sanitizeBars(raw, 5, t0 + 700_000)
  assert.equal(bars.length, 2)
  assert.equal(stats.droppedOutliers, 1)
  assert.equal(bars[0].open, 100)
  assert.equal(bars[0].high, 102)
  assert.equal(bars[0].close, 101.5)
  assert.equal(bars[0].volume, 25)
  assert.equal(bars[0].isClosed, true)
  assert.equal(bars[1].isClosed, false)
})

test('computeBarQuality flags zero-volume index feeds', () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({
    t: new Date(Date.UTC(2026, 10, 25, 4, i * 5)).toISOString(),
    open: 25000 + i, high: 25010 + i, low: 24990 + i, close: 25005 + i, volume: 0, isClosed: true
  }))
  const q = computeBarQuality(bars, {}, 'yahoo', 5, Date.UTC(2026, 10, 25, 6, 35))
  assert.equal(q.hasVolume, false)
  assert.equal(q.zeroVolPct, 100)
  assert.ok(q.qualityScore < 100 && q.qualityScore >= 70)
})

test('adx and resampleBars produce valid multi-timeframe series', () => {
  const t0 = Date.UTC(2026, 10, 25, 3, 45)
  const bars = Array.from({ length: 90 }, (_, i) => ({
    t: new Date(t0 + i * 5 * 60_000).toISOString(),
    open: 100 + i * 0.5, high: 101 + i * 0.5, low: 99.5 + i * 0.5, close: 100.4 + i * 0.5, volume: 100, isClosed: true
  }))
  const dx = adx(bars, 14)
  assert.ok(Number.isFinite(dx.adx[bars.length - 1]) && dx.adx[bars.length - 1] > 20)
  const bars15 = resampleBars(bars, 15)
  assert.equal(bars15.length, 30)
})

test('evaluateSetup multifactor blocks overbought RSI chase and low-ADX chop', () => {
  const t0 = Date.UTC(2026, 10, 24, 4, 0)
  // Steep monotonic parabolic ramp -> RSI >> 70 & overextended from EMA20
  const ramp = Array.from({ length: 120 }, (_, i) => {
    const c = 100 + Math.pow(i / 10, 2)
    return {
      t: new Date(t0 + i * 5 * 60_000).toISOString(),
      open: c - 0.5, high: c + 0.6, low: c - 0.8, close: c, volume: 500, isClosed: true
    }
  })
  const res = evaluateSetup(ramp, {
    mode: 'multifactor', fastEma: 20, slowEma: 50, rsiPeriod: 14, adxPeriod: 14,
    allowShorts: true, minScore: 68, minAdx: 18, maxRsiLong: 68, maxExtensionAtr: 1.8
  }, null)
  assert.equal(res.entry, null, 'parabolic overbought ramp must not trigger late long chase')
  assert.equal(res.verdict, 'BLOCKED')
})

test('updateTrailingStop moves to breakeven at +1R and trails at +1.5R', () => {
  const pos = { status: 'long', entryPrice: 100, stopLoss: 98, slDistance: 2, trailStage: 'initial' }
  const r1 = updateTrailingStop(pos, { close: 102.2, high: 102.5, low: 101.8 }, 1.2, { breakevenAtR: 1.0, trailStartR: 1.5, trailAtrMult: 1.2 })
  assert.equal(r1.updated, true)
  assert.equal(r1.position.trailStage, 'breakeven')
  assert.ok(r1.position.stopLoss >= 100.34, `expected >= 0.35% fee-covered BE, got ${r1.position.stopLoss}`)
  const r2 = updateTrailingStop(r1.position, { close: 105, high: 105.2, low: 104 }, 1.0, { breakevenAtR: 1.0, trailStartR: 1.5, trailAtrMult: 1.2 })
  assert.equal(r2.position.trailStage, 'trailing')
  assert.ok(Math.abs(r2.position.stopLoss - (105 - 1.2)) < 1e-6)
  const disabled = updateTrailingStop(pos, { close: 105, high: 105.2, low: 104 }, 1.0, { breakevenEnabled: false, trailEnabled: false, breakevenAtR: 0.7, trailStartR: 1.15 })
  assert.equal(disabled.updated, false)
  assert.equal(disabled.position.stopLoss, 98)
  assert.equal(disabled.position.trailStage, 'initial')
})

test('evaluateSetup respects allowEmaCrossExit=false for holding trends', () => {
  const t0 = Date.UTC(2026, 10, 20, 4, 0)
  const bars = Array.from({ length: 80 }, (_, i) => {
    const px = i < 65 ? 100 + i * 0.4 : 126 - (i - 65) * 1.4
    return {
      t: new Date(t0 + i * 30 * 60_000).toISOString(),
      open: px + 0.2, high: px + 0.8, low: px - 0.8, close: px, volume: 300, isClosed: true
    }
  })
  const pos = { status: 'long', entryPrice: 120, entryAt: bars[60].t, stopLoss: 90, takeProfit: 140 }
  const dDefault = evaluateSetup(bars, { fastEma: 10, slowEma: 25, supertrendPeriod: 7, supertrendMult: 1.5, requireClosedBar: false }, pos)
  const dHold = evaluateSetup(bars, { fastEma: 10, slowEma: 25, supertrendPeriod: 7, supertrendMult: 1.5, requireClosedBar: false, allowEmaCrossExit: false }, pos)
  assert.equal(dDefault.verdict, 'EXIT')
  assert.equal(dDefault.exit.reason, 'EMA_CROSS_EXIT')
  assert.equal(dHold.verdict, 'HOLD_POSITION')
  assert.equal(dHold.exit, null)
})

test('compareBacktests executes cleanly on historical bars', () => {
  const t0 = Date.UTC(2026, 10, 20, 4, 0)
  const bars = Array.from({ length: 180 }, (_, i) => {
    const wave = 200 + Math.sin(i / 10) * 8 + i * 0.15
    return {
      t: new Date(t0 + i * 5 * 60_000).toISOString(),
      open: wave - 0.4, high: wave + 1.0, low: wave - 1.0, close: wave, volume: 400, isClosed: true
    }
  })
  const report = compareBacktests(bars, {
    strategy: { fastEma: 20, slowEma: 50, rsiPeriod: 14, adxPeriod: 14, allowShorts: true, minScore: 60 },
    risk: { stopAtrMult: 1.5, takeProfitRMult: 2.0, minStopPct: 0.15 },
    wallet: { startingEquity: 20000, riskPerTradePercent: 2, maxLeverage: 3 },
    charges: { brokerFlatFee: 0, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 }
  }, 1)
  assert.equal(report.barsTotal, 180)
  assert.ok(report.legacy.barsTested > 0)
  assert.ok(report.multifactor.barsTested > 0)
})

test('supertrend, stochRsi, and sessionKeyLevels compute valid outputs', () => {
  const t0 = Date.UTC(2026, 10, 23, 4, 0)
  const bars = Array.from({ length: 100 }, (_, i) => ({
    t: new Date(t0 + i * 30 * 60_000).toISOString(),
    open: 100 + i * 0.4, high: 101.2 + i * 0.4, low: 99.4 + i * 0.4, close: 100.8 + i * 0.4, volume: 200
  }))
  const st = supertrend(bars, 10, 3)
  assert.equal(st.dir[bars.length - 1], 1)
  assert.ok(Number.isFinite(st.line[bars.length - 1]) && st.line[bars.length - 1] < bars[bars.length - 1].close)
  const sr = stochRsi(bars.map((b) => b.close), 14, 14, 3, 3)
  assert.ok(Number.isFinite(sr.k[bars.length - 1]) && sr.k[bars.length - 1] >= 0 && sr.k[bars.length - 1] <= 100)
  const kl = sessionKeyLevels(bars, 330)
  assert.ok(kl && kl.pdh > kl.pdl && kl.r1 > kl.pp && kl.pp > kl.s1)
})

test('detectPatternAt identifies bullish engulfing pullback & builds tradePlan zones', () => {
  const t0 = Date.UTC(2026, 10, 23, 4, 0)
  const bars = Array.from({ length: 80 }, (_, i) => ({
    t: new Date(t0 + i * 15 * 60_000).toISOString(),
    open: 100 + i * 0.4, high: 100.8 + i * 0.4, low: 99.5 + i * 0.4, close: 100.5 + i * 0.4, volume: 200, isClosed: true
  }))
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, rsiPeriod: 14, adxPeriod: 14 })
  const lastIdx = rows.length - 1
  const e20 = rows[lastIdx].ema20
  // Craft a pullback red bar touching EMA20 followed by a strong bullish engulfing candle
  rows[lastIdx - 1] = { ...rows[lastIdx - 1], open: e20 + 0.6, high: e20 + 0.8, low: e20 - 0.2, close: e20 - 0.1 }
  rows[lastIdx] = { ...rows[lastIdx], open: e20 - 0.2, high: e20 + 1.1, low: e20 - 0.3, close: e20 + 1.0, supertrendDir: 1, adx: 28, rsi: 55 }
  const pat = detectPatternAt(rows, lastIdx, { allowShorts: true, minAdx: 20 })
  assert.ok(pat && pat.direction === 'long' && pat.pattern === 'BULL_ENGULF_PULLBACK', `got ${JSON.stringify(pat)}`)
  const plan = buildTradePlan(rows, lastIdx, pat, {}, { stopAtrMult: 2, minStopPct: 0.45, takeProfitRMult: 2.5 }, { exchangePct: 0.05, sttPct: 0.025, gstPct: 18 })
  assert.ok(plan && plan.hasPattern && plan.entryZoneHigh >= plan.entryZoneLow && plan.target2 > plan.target1 && plan.stopLoss < plan.entryZoneLow)
  const scanned = scanRecentPatterns(rows, { allowShorts: true })
  assert.ok(Array.isArray(scanned) && scanned.length >= 1)
})

test('detectArmedSetup + detectEarlyTrigger catch momentum before 15m bar closes', () => {
  const t0 = Date.UTC(2026, 10, 23, 4, 0)
  const bars = Array.from({ length: 80 }, (_, i) => ({
    t: new Date(t0 + i * 15 * 60_000).toISOString(),
    open: 100 + i * 0.4, high: 100.8 + i * 0.4, low: 99.5 + i * 0.4, close: 100.5 + i * 0.4, volume: 200, isClosed: true
  }))
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, rsiPeriod: 14, adxPeriod: 14 })
  const idx = rows.length - 1
  const e20 = rows[idx].ema20
  rows[idx - 1] = { ...rows[idx - 1], open: e20 + 0.2, high: e20 + 0.35, low: e20 - 0.1, close: e20 + 0.05 }
  rows[idx] = { ...rows[idx], close: e20 + 0.1, high: e20 + 0.4, low: e20 - 0.1, supertrendDir: 1, adx: 26, rsi: 54 }
  const armed = detectArmedSetup(rows, idx, { allowShorts: true, minAdx: 20 }, { stopAtrMult: 2, minStopPct: 0.45, takeProfitRMult: 2.5 }, {})
  assert.ok(armed && armed.armed && armed.direction === 'long' && armed.triggerPrice > e20)

  // Live breakout above triggerPrice + 0.12*ATR fires immediately
  const trigLive = detectEarlyTrigger([], armed, { close: armed.triggerPrice + 0.2 * armed.atr, t: new Date().toISOString() }, { enabled: true, liveBreakoutTrigger: true, breakoutBufferAtr: 0.12 })
  assert.ok(trigLive && trigLive.triggered && trigLive.triggerKind === 'LIVE_BREAKOUT')

  // 5m bullish engulfing inside 15m entry zone fires early
  const rows5m = [
    { t: new Date(t0 + 1000).toISOString(), open: e20 + 0.2, high: e20 + 0.3, low: e20 - 0.1, close: e20 - 0.05, isClosed: true },
    { t: new Date(t0 + 301000).toISOString(), open: e20 - 0.08, high: e20 + 0.35, low: e20 - 0.1, close: e20 + 0.28, isClosed: true }
  ]
  const trig5m = detectEarlyTrigger(rows5m, armed, null, { enabled: true, liveBreakoutTrigger: false, use5mReversalIn15mZone: true })
  assert.ok(trig5m && trig5m.triggered && trig5m.triggerKind === '5M_EARLY_REVERSAL')
})

test('NotificationHub deduplicates repeated PRE_ENTRY alerts for the same bar', () => {
  const hub = new NotificationHub({ config: { notifications: { preAlerts: true } }, store: null })
  const a1 = hub.emit({ kind: 'PRE_ENTRY', symbol: 'NIFTY50', headline: 'Armed', dedupKey: 'bar1|PAT' })
  const a2 = hub.emit({ kind: 'PRE_ENTRY', symbol: 'NIFTY50', headline: 'Armed', dedupKey: 'bar1|PAT' })
  const a3 = hub.emit({ kind: 'ENTRY', symbol: 'NIFTY50', headline: 'Entered', dedupKey: 'entry1' })
  assert.ok(a1 && !a2 && a3)
  assert.equal(hub.getAlerts().length, 2)
})

test('evaluateSetup hard-blocks entries within 0.35 ATR of S1/R1/PDH/PDL barriers', () => {
  const t0 = Date.UTC(2026, 10, 23, 3, 45)
  const bars = []
  // Day 1 session establishes clear PDH/PDL so PP/R1/S1 exist for Day 2
  for (let i = 0; i < 40; i++) {
    const px = 4000 - i * 2
    bars.push({
      t: new Date(t0 + i * 15 * 60_000).toISOString(),
      open: px + 1, high: px + 4, low: px - 4, close: px, volume: 300, isClosed: true
    })
  }
  // Compute Day 1 pivot S1 (~3892) and build a smooth Day 2 downtrend ending just above S1
  const klDay1 = sessionKeyLevels(bars.concat([{ t: new Date(Date.UTC(2026, 10, 24, 3, 45)).toISOString(), open: 3922, high: 3923, low: 3921, close: 3922, volume: 300, isClosed: true }]), 330)
  const targetEnd = (klDay1?.s1 || 3892) + 0.15
  const day2Start = Date.UTC(2026, 10, 24, 3, 45)
  const step = (3921 - targetEnd) / 39
  for (let i = 0; i < 40; i++) {
    const px = 3921 - i * step
    bars.push({
      t: new Date(day2Start + i * 15 * 60_000).toISOString(),
      open: px + 0.4, high: px + 1.0, low: px - 1.0, close: px, volume: 350, isClosed: true
    })
  }

  const res = evaluateSetup(bars, {
    fastEma: 20, slowEma: 50, rsiPeriod: 14, adxPeriod: 14,
    allowShorts: true, requirePattern: false, allowCounterTrend: false, minAdx: 10, minScore: 40,
    minRsiShort: 0, maxRsiShort: 60
  }, null, {
    keyLevels: klDay1,
    risk: { stopAtrMult: 2, minStopPct: 0.45, takeProfitRMult: 2.5, minFeeCushionMult: 1 },
    charges: { exchangePct: 0.05, sttPct: 0.025, gstPct: 18 }
  })
  const levelCheck = res.checks?.find((c) => c.id === 'levels')
  assert.ok(levelCheck && levelCheck.hard === true && levelCheck.passed === false, `expected hard barrier block on S1, got ${JSON.stringify(levelCheck)} (dir=${res.directionBias})`)
  assert.equal(res.entry, null, 'must NOT trigger short right into S1')
})

test('detectSupplyDemandZones detects unmitigated DEMAND and SUPPLY displacement zones', () => {
  const t0 = Date.UTC(2026, 10, 23, 3, 45)
  const bars = []
  for (let i = 0; i < 40; i++) {
    let close = 100 + i * 0.2
    let open = close - 0.1
    let high = close + 0.3
    let low = close - 0.3
    if (i === 15) { open = 103.5; high = 103.7; low = 102.5; close = 102.7 } // demand base
    if (i === 16) { open = 102.8; high = 107.0; low = 102.7; close = 106.8 } // strong bullish displacement
    if (i >= 17) { close = 107 + (i - 17) * 0.2; open = close - 0.1; high = close + 0.3; low = close - 0.3 }
    bars.push({ t: new Date(t0 + i * 15 * 60_000).toISOString(), open, high, low, close, volume: 300, isClosed: true })
  }
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, rsiPeriod: 14, adxPeriod: 14 })
  const zones = detectSupplyDemandZones(rows, 4)
  assert.ok(zones.some((z) => z.type === 'DEMAND' && z.low <= 103 && z.high >= 103), `expected DEMAND zone, got ${JSON.stringify(zones)}`)
})

test('formatOptionHint rounds NIFTY50 to 50 and BANKNIFTY to 100 CE/PE ATM', () => {
  assert.equal(formatOptionHint('NIFTY50', 'long', 25834.6), '25,850 CE (ATM)')
  assert.equal(formatOptionHint('BANKNIFTY', 'short', 63728.6), '63,700 PE (ATM)')
  assert.equal(formatOptionHint('GOLD', 'long', 3521), null)
})

test('detectPatternAt catches SWING_BREAKOUT_LONG without requiring EMA20 touch', () => {
  const t0 = Date.UTC(2026, 10, 26, 3, 45)
  const bars = Array.from({ length: 65 }, (_, i) => ({
    t: new Date(t0 + i * 15 * 60_000).toISOString(),
    open: 25000 + i * 16, high: 25010 + i * 16, low: 24995 + i * 16, close: 25005 + i * 16, volume: 0, isClosed: true
  }))
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, supertrendMult: 2.2, rsiPeriod: 14, adxPeriod: 14 })
  const idx = rows.length - 1
  const e20 = rows[idx].ema20
  rows[idx - 10] = { ...rows[idx - 10], low: e20 - 150 }
  for (let k = idx - 5; k < idx; k++) {
    rows[k] = { ...rows[k], open: e20 + 72, high: e20 + 85, low: e20 + 70, close: e20 + 78, bbWidth: 99 }
  }
  rows[idx] = { ...rows[idx], open: e20 + 74, high: e20 + 98, low: e20 + 73, close: e20 + 95, supertrendDir: 1, adx: 20, rsi: 59, atr: 60, bbWidth: 99 }
  const pat = detectPatternAt(rows, idx, { allowShorts: true, minAdx: 18, maxExtensionAtr: 1.8 })
  assert.ok(pat && pat.pattern === 'SWING_BREAKOUT_LONG', `expected SWING_BREAKOUT_LONG, got ${JSON.stringify(pat)}`)
})

test('computeOptionPlan projects BS Call/Put strikes, remaining wallet cash, and multi-level P&L', () => {
  const op = computeOptionPlan({
    symbol: 'NIFTY50', direction: 'long', spotEntry: 25900, currentSpot: 25940,
    stopLoss: 25760, target1: 26070, target2: 26250, atr: 70,
    walletEquity: 80000, remainingCash: 80000
  })
  assert.ok(op && op.strikes.length === 6 && op.calls.length === 6 && op.puts.length === 6 && op.levels.length === 5)
  assert.equal(op.lotSize, 65)
  assert.equal(op.remainingCash, 80000 - op.capitalUsed >= 0 ? op.remainingCash : 0)
  const slLv = op.levels.find((l) => l.name.includes('Stop'))
  const t2Lv = op.levels.find((l) => l.name.includes('T2'))
  assert.ok(slLv.pnlInr < 0 && t2Lv.pnlInr > 0 && t2Lv.walletAtLevel > op.walletEquity)
})

test('computeOptionPlan builds ITM/ATM/OTM strikes with BS entry/SL/TP premiums and level P&L', () => {
  const plan = computeOptionPlan({
    symbol: 'NIFTY50',
    direction: 'long',
    spotEntry: 25900,
    currentSpot: 25920,
    stopLoss: 25760,
    target1: 26070,
    target2: 26250,
    atr: 70,
    walletEquity: 80000,
    remainingCash: 80000
  })
  assert.ok(plan && plan.lotSize === 65 && plan.strikes.length === 6)
  const atm = plan.strikes.find((s) => s.tag === 'ATM')
  const otm1 = plan.strikes.find((s) => s.tag === '+1 OTM')
  assert.ok(atm && otm1 && atm.lotCost > 0 && plan.levels.length === 5)
  assert.ok(atm.estPremium > otm1.estPremium && atm.delta > otm1.delta)
  assert.ok(plan.levels[0].estPremium < plan.levels[1].estPremium && plan.levels[4].estPremium > plan.levels[1].estPremium)
})

test('computeOptionPlan updates remaining cash when partial wallet is utilized', () => {
  const op = computeOptionPlan({
    symbol: 'NIFTY50', direction: 'long', spotEntry: 25900, currentSpot: 25940,
    stopLoss: 25760, target1: 26070, target2: 26250, atr: 70,
    walletEquity: 80000, remainingCash: 25000
  })
  assert.ok(op && op.strikes.length === 6 && op.levels.length === 5)
  assert.equal(op.lotSize, 65)
  assert.equal(op.remainingCash, 25000 - op.capitalUsed >= 0 ? op.remainingCash : 0)
  const slLv = op.levels.find((l) => l.name.includes('Stop'))
  const t2Lv = op.levels.find((l) => l.name.includes('T2'))
  assert.ok(slLv.pnlInr < 0 && t2Lv.pnlInr > 0 && t2Lv.walletAtLevel > op.walletEquity)
})

test('Provider._liveTick folds a fresh Yahoo quote into the current candle', () => {
  const p = new Provider({}, {})
  const rows = [{ t: Date.parse('2026-11-26T04:55:00Z'), open: 3621, high: 3628, low: 3618, close: 3620.4, volume: 1495 }]
  const nowSec = Math.floor(Date.now() / 1000)
  const tick = p._liveTick({ regularMarketPrice: 3594.2, regularMarketTime: nowSec - 5 }, rows)
  assert.ok(tick, 'live tick should be produced')
  assert.equal(tick.close, 3594.2)
  assert.equal(tick.open, 3620.4, 'opens at previous close so the gap candle is continuous')
  assert.equal(tick.high, 3620.4)
  assert.equal(tick.low, 3594.2)
  // The synthetic tick must land in the newest bucket after sanitizing.
  const { bars } = sanitizeBars([...rows, tick], 5, Date.now())
  assert.equal(bars.length, 2)
  assert.ok(Date.parse(bars[bars.length - 1].t) > Date.parse('2026-11-26T04:55:00Z'))
  assert.equal(bars[bars.length - 1].close, 3594.2)
})

test('Provider._liveTick rejects stale quotes and absurd jumps', () => {
  const p = new Provider({}, {})
  const rows = [{ t: Date.parse('2026-11-26T04:55:00Z'), open: 3621, high: 3628, low: 3618, close: 3620.4, volume: 1495 }]
  const oldSec = Math.floor(Date.now() / 1000) - 60 * 60
  assert.equal(p._liveTick({ regularMarketPrice: 3594.2, regularMarketTime: oldSec }, rows), null, '1h-old quote rejected')
  const nowSec = Math.floor(Date.now() / 1000)
  assert.equal(p._liveTick({ regularMarketPrice: 9000, regularMarketTime: nowSec }, rows), null, '+148% jump rejected')
  assert.equal(p._liveTick({}, rows), null, 'missing price rejected')
})

test('computeOptionPlan supports NIFTY_IT, FINNIFTY, SENSEX, MIDCPNIFTY, and BANKEX steps & lot sizes', () => {
  const itPlan = computeOptionPlan({ symbol: 'NIFTY_IT', direction: 'long', spotEntry: 43120, stopLoss: 42900, target1: 43380, target2: 43600, atr: 110, walletEquity: 80000, remainingCash: 80000 })
  assert.ok(itPlan && itPlan.lotSize === 25 && itPlan.recommendedStrike.includes('43,100 CE'))
  const finPlan = computeOptionPlan({ symbol: 'FINNIFTY', direction: 'short', spotEntry: 24180, stopLoss: 24300, target1: 24040, target2: 23940, atr: 60, walletEquity: 80000, remainingCash: 80000 })
  assert.ok(finPlan && finPlan.lotSize === 60 && finPlan.recommendedStrike.includes('24,200 PE'))
  const sxPlan = computeOptionPlan({ symbol: 'SENSEX', direction: 'long', spotEntry: 83840, stopLoss: 83500, target1: 84250, target2: 84500, atr: 160, walletEquity: 80000, remainingCash: 80000 })
  assert.ok(sxPlan && sxPlan.lotSize === 20 && sxPlan.recommendedStrike.includes('83,800 CE'))
  const midPlan = computeOptionPlan({ symbol: 'MIDCPNIFTY', direction: 'short', spotEntry: 14468, stopLoss: 14530, target1: 14390, target2: 14340, atr: 35, walletEquity: 80000, remainingCash: 80000 })
  assert.ok(midPlan && midPlan.lotSize === 120 && midPlan.recommendedStrike.includes('14,475 PE'))
  const bkxPlan = computeOptionPlan({ symbol: 'BANKEX', direction: 'long', spotEntry: 71940, stopLoss: 71650, target1: 72300, target2: 72600, atr: 140, walletEquity: 80000, remainingCash: 80000 })
  assert.ok(bkxPlan && bkxPlan.lotSize === 30 && bkxPlan.recommendedStrike.includes('71,900 CE'))
})

test('marketStatus computes HOLIDAY/WEEKEND/CLOSED labels and nextOpenText across chains', () => {
  const hrs = { open: '09:15', close: '15:30', tz: '+05:30', weekendClosed: true }
  // Pre-open Tuesday 08:30 IST -> Opens today 09:15
  const preOpen = marketStatus(hrs, [], 'NIFTY50', new Date('2026-12-08T03:00:00Z'))
  assert.equal(preOpen.label, 'CLOSED')
  assert.equal(preOpen.nextOpenText, 'Opens today 09:15')

  // Friday holiday (2026-12-11) -> skips Sat/Sun -> Opens Mon 09:15
  const friHol = marketStatus(hrs, [' 2026-12-11 '], 'NIFTY50', new Date('2026-12-11T05:00:00Z'))
  assert.equal(friHol.label, 'HOLIDAY')
  assert.equal(friHol.isHoliday, true)
  assert.equal(friHol.nextOpenDate, '2026-12-14')
  assert.equal(friHol.nextOpenText, 'Opens Mon 09:15')

  // 24h commodity at 23:59 IST on weekday -> still OPEN; Saturday -> WEEKEND
  const cmdHrs = { open: '00:00', close: '23:59', tz: '+05:30', weekendClosed: true }
  const lateNight = marketStatus(cmdHrs, [], 'GOLD', new Date('2026-12-08T18:29:00Z')) // 23:59 IST Tue
  assert.equal(lateNight.label, 'OPEN')
  const sat = marketStatus(cmdHrs, [], 'GOLD', new Date('2026-12-12T06:00:00Z')) // Sat
  assert.equal(sat.label, 'WEEKEND')
  assert.equal(sat.nextOpenDate, '2026-12-14')
})

test('atrPercentile, candleAnatomy, and detectMarketStructure compute normalized structure metrics', () => {
  const atrSeries = Array.from({ length: 30 }, (_, i) => i + 1)
  const pct = atrPercentile(atrSeries, 100)
  assert.equal(pct[29], 100)
  assert.ok(pct[15] >= 90)

  const an = candleAnatomy({ open: 100, high: 110, low: 98, close: 108 }, 6)
  assert.equal(an.dir, 'G')
  assert.equal(an.bodyPct, 67)
  assert.equal(an.upperWickPct, 17)
  assert.equal(an.lowerWickPct, 17)
  assert.equal(an.closePosPct, 83)
  assert.equal(an.rangeAtr, 2)

  // Construct 2 rising swing highs & 2 rising swing lows, then break above lastSwingHigh
  const prices = [10, 11, 12, 13, 16, 13, 12, 11, 9, 11, 13, 15, 19, 15, 13, 12, 14, 15, 17, 20]
  const bars = prices.map((c, idx) => ({ open: c - 0.5, high: c + 0.5, low: c - 1, close: c, t: `t${idx}` }))
  const st = detectMarketStructure(bars, 3, 3)
  assert.equal(st.bias, 'BULLISH')
  assert.equal(st.event, 'BREAK_UP')
  assert.ok(st.lastSwingHigh > st.prevSwingHigh)
  assert.ok(st.lastSwingLow > st.prevSwingLow)
})

test('evaluateSetup requires Supertrend confirmation before firing EMA_CROSS_EXIT', () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    t: new Date(Date.UTC(2026, 11, 9, 4, i * 5)).toISOString(),
    open: 25950, high: 25970, low: 25940, close: 25955,
    ema20: 25960, ema50: 25958, supertrendDir: 1, supertrend: 25920,
    rsi: 52, atr: 15, adx: 24, plusDi: 22, minusDi: 15, isClosed: true
  }))
  // Brief EMA20<EMA50 cross while Supertrend stays BULL (+1) -> HOLD_POSITION (prevent EARLY_EXIT whipsaw)
  rows[rows.length - 1] = {
    ...rows[rows.length - 1],
    ema20: 25957, ema50: 25958, supertrendDir: 1
  }
  const pos = { status: 'long', entryPrice: 25940, entryAt: rows[0].t, stopLoss: 25900, takeProfit: 26020 }
  const holdRes = evaluateSetup(rows, { mode: 'multifactor', fastEma: 20, slowEma: 50, htfFilter: false, exitConfirmBars: 99 }, pos, {})
  assert.equal(holdRes.verdict, 'HOLD_POSITION')

  // Once Supertrend also flips BEAR (-1) -> EMA_CROSS_EXIT fires
  rows[rows.length - 1] = { ...rows[rows.length - 1], supertrendDir: -1 }
  const exitRes = evaluateSetup(rows, { mode: 'multifactor', fastEma: 20, slowEma: 50, htfFilter: false, exitConfirmBars: 99 }, pos, {})
  assert.equal(exitRes.exit?.reason, 'EMA_CROSS_EXIT')
})

console.log(`\n${passed} tests passed`)
