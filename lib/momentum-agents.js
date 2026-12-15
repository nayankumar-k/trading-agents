// Per-Symbol 1-Minute Pre-Momentum Algo Agents
// Each enabled index or commodity runs its own independent 1m (60s) scanner
// to catch volatility compression, EMA/volume ignition & pre-breakout coiling
// BEFORE the move explodes, confirms via LLM (Ollama -> Gemini), and notifies.

import { marketStatus, parseOffsetMinutes } from './hours.js'
import { atrPercentile, sessionKeyLevels, resampleBars } from './ta.js'
import { withIndicators, classifyRegime } from './strategy.js'
import { candleAnatomy, detectMarketStructure, detectSupplyDemandZones, computeVolumeSupportResistance, formatOptionHint, computeOptionPlan, getIndexOptionMeta } from './patterns.js'
import { computePositionLiveMetrics } from './options.js'
import { buildMarketPacket } from './ai.js'
import { checkStopTarget } from './sizing.js'

function fmtNum(v, d = 2) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(d) : '—'
}

/**
 * Detect pre-breakout momentum & early ignition on 1m indicator-enriched bars.
 * Looks for volatility coiling + EMA compression + directional pressure + volume/MACD inflection
 * BEFORE price runs far away from value.
 */
export function detectPreMomentum(barsOrRows, opts = {}) {
  const minScore = Number(opts.minIgnitionScore) > 0 ? Number(opts.minIgnitionScore) : 65
  const symbol = opts.symbol || ''
  if (!Array.isArray(barsOrRows) || barsOrRows.length < 30) {
    return {
      phase: 'WARMING_UP',
      direction: 'neutral',
      ignitionScore: 0,
      shouldConsultAi: false,
      signals: ['Waiting for >= 30 1m bars'],
      metrics: {}
    }
  }

  const rows = ('ema20' in barsOrRows[barsOrRows.length - 1])
    ? barsOrRows
    : withIndicators(barsOrRows, { fastEma: 20, slowEma: 50, rsiPeriod: 14, adxPeriod: 14, supertrendPeriod: 10, supertrendMult: 2.2 })

  const idx = rows.length - 1
  const cur = rows[idx]
  const prev = rows[idx - 1]
  const close = Number(cur.close)
  const ema20 = Number(cur.ema20)
  const atr = Number(cur.atr)
  const rsi = Number(cur.rsi)
  const adx = Number(cur.adx)

  if (![close, ema20, atr].every(Number.isFinite) || atr <= 0) {
    return {
      phase: 'WARMING_UP',
      direction: 'neutral',
      ignitionScore: 0,
      shouldConsultAi: false,
      signals: ['Indicators warming up'],
      metrics: {}
    }
  }

  // 1. Determine emerging directional bias from micro-slope, DI, MACD hist, and structure
  const prev3 = rows[Math.max(0, idx - 3)]
  const slope3 = (close - Number(prev3.close || close)) / atr
  const macdDelta = (Number.isFinite(cur.macdHist) && Number.isFinite(prev3.macdHist))
    ? Number(cur.macdHist) - Number(prev3.macdHist)
    : 0
  const diDiff = (Number.isFinite(cur.plusDi) && Number.isFinite(cur.minusDi))
    ? Number(cur.plusDi) - Number(cur.minusDi)
    : 0
  const emaSlope = Number.isFinite(cur.ema20Slope) ? Number(cur.ema20Slope) : 0
  const structure = detectMarketStructure(rows, 3, 2)

  let bullVotes = 0
  let bearVotes = 0
  if (close > ema20) bullVotes += 2; else if (close < ema20) bearVotes += 2
  if (slope3 > 0.15) bullVotes += 2; else if (slope3 < -0.15) bearVotes += 2
  if (macdDelta > 0) bullVotes += 1.5; else if (macdDelta < 0) bearVotes += 1.5
  if (diDiff > 2) bullVotes += 1.5; else if (diDiff < -2) bearVotes += 1.5
  if (emaSlope > 0) bullVotes += 1; else if (emaSlope < 0) bearVotes += 1
  if (structure.bias === 'BULLISH') bullVotes += 1; else if (structure.bias === 'BEARISH') bearVotes += 1

  const direction = bullVotes > bearVotes ? 'long' : bearVotes > bullVotes ? 'short' : 'neutral'
  if (direction === 'neutral') {
    return {
      phase: 'QUIET',
      direction: 'neutral',
      ignitionScore: 20,
      shouldConsultAi: false,
      price: close,
      atr,
      signals: ['Balanced two-way tape — no directional coil'],
      metrics: { rsi: Number.isFinite(rsi) ? Math.round(rsi * 10) / 10 : null }
    }
  }

  const isLong = direction === 'long'
  const signals = []
  let score = 0

  // 2. Bollinger Squeeze Compression (max 22 pts)
  const bbWindow = rows.slice(Math.max(0, idx - 35), idx + 1).map((r) => Number(r.bbWidth)).filter(Number.isFinite)
  let bbRank = null
  if (bbWindow.length >= 15 && Number.isFinite(cur.bbWidth)) {
    const curW = Number(cur.bbWidth)
    bbRank = Math.round((bbWindow.filter((w) => w <= curW).length / bbWindow.length) * 100)
    if (bbRank <= 30) {
      score += 22
      signals.push(`BB Squeeze tight (${bbRank}th pct)`)
    } else if (bbRank <= 50) {
      score += 12
      signals.push(`Volatility coiling (${bbRank}th pct)`)
    }
  }

  // 3. Breakout Proximity Pre-calc + EMA20 Extension + ATR percentile (max 18 pts)
  const lookWin = rows.slice(Math.max(0, idx - 12), idx)
  const rangeHigh = Math.max(...lookWin.map((r) => Number(r.high)))
  const rangeLow = Math.min(...lookWin.map((r) => Number(r.low)))
  const triggerPrice = isLong ? rangeHigh : rangeLow
  const distToTrigAtr = isLong ? (rangeHigh - close) / atr : (close - rangeLow) / atr
  const rsiHealthy = !Number.isFinite(rsi) || (isLong ? rsi <= 74 : rsi >= 26)
  const breakoutPiercing = Boolean(rsiHealthy && distToTrigAtr >= -1.25 && distToTrigAtr <= 0.05)

  const signedDistAtr = isLong ? (close - ema20) / atr : (ema20 - close) / atr
  const atrPctRaw = atrPercentile(rows.map((r) => r.atr), 50)[idx]
  const atrPctRank = Number.isFinite(atrPctRaw) ? Math.round(atrPctRaw) : null
  if (signedDistAtr >= -0.25 && signedDistAtr <= 0.95) {
    score += 12
    signals.push(`Coiled near EMA20 (${signedDistAtr.toFixed(2)} ATR)`)
  } else if (signedDistAtr > (breakoutPiercing ? 2.3 : 1.8)) {
    score -= 15
    signals.push(`Overextended from EMA20 (${signedDistAtr.toFixed(2)} ATR)`)
  }
  if (atrPctRank != null && atrPctRank <= 45) {
    score += 6
  } else if (atrPctRank != null && atrPctRank >= 90) {
    score -= 8
    signals.push(`Exhaustion ATR spike (${atrPctRank}th pct)`)
  }

  // 4. Micro Higher-Lows (long) or Lower-Highs (short) Coil Pressure (max 16 pts)
  const b1 = rows[idx - 1], b2 = rows[idx - 2], b3 = rows[idx - 3]
  const coilPressure = isLong
    ? (Number(b1.low) >= Number(b2.low) && Number(b2.low) >= Number(b3.low))
    : (Number(b1.high) <= Number(b2.high) && Number(b2.high) <= Number(b3.high))
  if (coilPressure) {
    score += 16
    signals.push(isLong ? '3-bar Higher-Low coil' : '3-bar Lower-High coil')
  }

  // 5. Micro Breakout Level Proximity / Fresh Piercing (max 20 pts)
  if (breakoutPiercing) {
    score += 20
    signals.push(`Breakout ignition past ${fmtNum(triggerPrice)}`)
  } else if (distToTrigAtr > 0.05 && distToTrigAtr <= 0.55) {
    score += 16
    signals.push(`${distToTrigAtr.toFixed(2)} ATR below ${isLong ? 'high' : 'low'} ${fmtNum(triggerPrice)}`)
  }

  // 6. Volume Ignition (max 14 pts, neutral 6 for zero-volume index feeds)
  const vols = rows.slice(Math.max(0, idx - 20), idx).map((r) => Number(r.volume) || 0)
  const avgVol = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : 0
  const volBar = (cur.isClosed === false && !(Number(cur.volume) > 0) && prev) ? prev : cur
  const curVol = Number(volBar.volume) || 0
  let volRatio = null
  if (avgVol > 0) {
    volRatio = Math.round((curVol / avgVol) * 100) / 100
    if (volRatio >= 1.6) {
      score += 14
      signals.push(`Volume surge ${volRatio}x avg`)
    } else if (volRatio >= 1.25) {
      score += 9
      signals.push(`Rising volume ${volRatio}x avg`)
    }
  } else {
    score += 6
  }

  // 7. MACD Histogram Turn & RSI Sweet Window (max 14 pts)
  const macdAligned = isLong ? macdDelta > 0 : macdDelta < 0
  if (macdAligned) {
    score += 7
    signals.push('MACD impulse turning')
  }
  if (Number.isFinite(rsi)) {
    const sweet = isLong ? (rsi >= 48 && rsi <= 68) : (rsi >= 32 && rsi <= 52)
    const exhausted = isLong ? rsi > 76 : rsi < 24
    if (exhausted) {
      score -= 15
      signals.push(`RSI exhausted (${rsi.toFixed(1)})`)
    } else if (sweet) {
      score += 7
      signals.push(`RSI build zone (${rsi.toFixed(1)})`)
    }
  }

  // 8. Price Action Candle Conviction + ADX Chop / Counter-Trend Guard (max +10 / penalties)
  const signalBar = (cur.isClosed === false && prev && Number(cur.high) - Number(cur.low) <= atr * 0.2) ? prev : cur
  const pa = candleAnatomy(signalBar, atr) || { dir: '-', bodyPct: 0, upperWickPct: 0, lowerWickPct: 0, closePosPct: 50 }
  const paBodyRatio = (pa.bodyPct || 0) / 100
  const paUpperWickRatio = (pa.upperWickPct || 0) / 100
  const paLowerWickRatio = (pa.lowerWickPct || 0) / 100
  const paClosePos = (pa.closePosPct ?? 50) / 100
  const paOk = isLong
    ? (pa.dir === 'G' && paBodyRatio >= 0.35 && paClosePos >= 0.55 && paUpperWickRatio < 0.4)
    : (pa.dir === 'R' && paBodyRatio >= 0.35 && paClosePos <= 0.45 && paLowerWickRatio < 0.4)
  const paRejected = isLong
    ? (paUpperWickRatio >= 0.45 && paClosePos < 0.45)
    : (paLowerWickRatio >= 0.45 && paClosePos > 0.55)
  if (paRejected) {
    score -= 18
    signals.push(`Blocked by PA wick rejection (${isLong ? pa.upperWickPct : pa.lowerWickPct}% wick)`)
  } else if (paOk) {
    score += 10
    signals.push(`PA ${isLong ? 'bullish' : 'bearish'} impulse body (${pa.bodyPct}%)`)
  } else if (paBodyRatio < 0.22 && breakoutPiercing) {
    score -= 10
    signals.push(`Weak PA doji on breakout (${pa.bodyPct}% body)`)
  }

  const ema50 = Number(cur.ema50)
  const htfBias = opts.htfBias || 'neutral'
  const htfOpposes = (isLong && htfBias === 'bearish') || (!isLong && htfBias === 'bullish')
  const ema50Opposes = Number.isFinite(ema50) && (isLong ? (close < ema50 && ema20 < ema50) : (close > ema50 && ema20 > ema50))
  const lowAdxChop = Number.isFinite(adx) && adx < 18
  if (lowAdxChop && (htfOpposes || ema50Opposes)) {
    score -= 18
    signals.push(`Blocked by counter-trend chop (ADX ${adx.toFixed(1)}, HTF ${htfBias})`)
  } else if (ema50Opposes && htfBias !== (isLong ? 'bullish' : 'bearish')) {
    score -= 10
    signals.push(`Counter-EMA50 (${isLong ? 'below' : 'above'} 1m EMA50)`)
  } else if (lowAdxChop && !breakoutPiercing) {
    score -= 10
    signals.push(`Low-ADX chop (${adx.toFixed(1)})`)
  }

  // 9. Demand/Supply Zones + Volume/Pivot Support & Resistance + Room-to-Target SL/TP
  const sdZones = detectSupplyDemandZones(rows, 4)
  const sr = computeVolumeSupportResistance(rows, opts.keyLevels || null, sdZones, { lookback: 180, maxLevels: 4 })
  const demands = sdZones.filter((z) => z.type === 'DEMAND')
  const supplies = sdZones.filter((z) => z.type === 'SUPPLY')

  const supRef = sr.nearestSupport
  const resRef = sr.nearestResistance
  const distToSupAtr = supRef ? (close - supRef.price) / atr : null
  const distToResAtr = resRef ? (resRef.price - close) / atr : null

  // Real institutional/pivot S/R barriers never vanish just because 12m micro-range pierced!
  const strongBarrierRx = /SUPPLY|DEMAND|PDH|PDL|PIVOT/i
  const checkBarrierCleared = (b) => {
    if (!b || !strongBarrierRx.test(String(b.source || ''))) return true
    if (isLong) {
      const top = Number(b.zoneHigh || b.price)
      return paOk && close > top + 0.12 * atr
    }
    const bottom = Number(b.zoneLow || b.price)
    return paOk && close < bottom - 0.12 * atr
  }
  const aheadBarriers = (isLong ? sr.resistances : sr.supports).filter((b) => {
    if (!b || !strongBarrierRx.test(String(b.source || ''))) return false
    const refPx = isLong ? Number(b.zoneLow || b.price) : Number(b.zoneHigh || b.price)
    const gapAtr = isLong ? (refPx - close) / atr : (close - refPx) / atr
    const insideZone = b.zoneLow != null && b.zoneHigh != null && close >= b.zoneLow - 0.08 * atr && close <= b.zoneHigh + 0.08 * atr
    return insideZone || (gapAtr > -0.15 && gapAtr < 0.85)
  })
  const blockingLevel = aheadBarriers.find((b) => !checkBarrierCleared(b))

  if (isLong) {
    if (distToSupAtr != null && distToSupAtr >= -0.2 && distToSupAtr <= 1.0) {
      score += 8
      signals.push(`Backed by ${supRef.source} @ ${fmtNum(supRef.price)}`)
    }
    if (blockingLevel) {
      const gapAtr = (Number(blockingLevel.zoneLow || blockingLevel.price) - close) / atr
      score -= 16
      signals.push(`Blocked by ${blockingLevel.source} @ ${fmtNum(blockingLevel.price)} (${gapAtr.toFixed(2)} ATR)`)
    } else if (distToResAtr != null && distToResAtr >= 1.5) {
      score += 4
    }
  } else {
    if (distToResAtr != null && distToResAtr >= -0.2 && distToResAtr <= 1.0) {
      score += 8
      signals.push(`Rejected at ${resRef.source} @ ${fmtNum(resRef.price)}`)
    }
    if (blockingLevel) {
      const gapAtr = (close - Number(blockingLevel.zoneHigh || blockingLevel.price)) / atr
      score -= 16
      signals.push(`Blocked by ${blockingLevel.source} @ ${fmtNum(blockingLevel.price)} (${gapAtr.toFixed(2)} ATR)`)
    } else if (distToSupAtr != null && distToSupAtr >= 1.5) {
      score += 4
    }
  }

  // Structure & Volume-Weighted Stop Loss + Targets (floored by HTF ATR when available)
  const htfAtr = Number(opts.htfAtr) || 0
  const minSlDist = htfAtr > 0
    ? Math.max(atr * 1.6, htfAtr * 0.45, (close * 0.28) / 100)
    : Math.max(atr * 1.35, (close * 0.25) / 100)
  const maxSlDist = Math.max(minSlDist * 1.4, atr * 3.0)
  const clampSlDist = (d) => Math.max(minSlDist, Math.min(maxSlDist, d))

  let stopLoss
  let slReason = '1.8x ATR volatility stop'
  if (isLong) {
    const structSup = demands.find((z) => z.low < close - 0.5 * atr && (close - z.low) <= 2.6 * atr)
    const volSup = sr.supports.find((s) => (s.zoneLow || s.price) < close - 0.5 * atr && (close - (s.zoneLow || s.price)) <= 2.6 * atr)
    if (structSup) {
      const slDistStruct = clampSlDist(close - (structSup.low - 0.25 * atr))
      stopLoss = close - slDistStruct
      slReason = `Below DEMAND ${fmtNum(structSup.low)} (-0.25 ATR)`
    } else if (volSup) {
      const anchor = volSup.zoneLow || volSup.price
      const slDistStruct = clampSlDist(close - (anchor - 0.25 * atr))
      stopLoss = close - slDistStruct
      slReason = `Below ${volSup.source} ${fmtNum(anchor)} (-0.25 ATR)`
    } else {
      const slDistAtr = Math.max(atr * 1.8, minSlDist)
      stopLoss = close - slDistAtr
    }
  } else {
    const structRes = supplies.find((z) => z.high > close + 0.5 * atr && (z.high - close) <= 2.6 * atr)
    const volRes = sr.resistances.find((r) => (r.zoneHigh || r.price) > close + 0.5 * atr && ((r.zoneHigh || r.price) - close) <= 2.6 * atr)
    if (structRes) {
      const slDistStruct = clampSlDist((structRes.high + 0.25 * atr) - close)
      stopLoss = close + slDistStruct
      slReason = `Above SUPPLY ${fmtNum(structRes.high)} (+0.25 ATR)`
    } else if (volRes) {
      const anchor = volRes.zoneHigh || volRes.price
      const slDistStruct = clampSlDist((anchor + 0.25 * atr) - close)
      stopLoss = close + slDistStruct
      slReason = `Above ${volRes.source} ${fmtNum(anchor)} (+0.25 ATR)`
    } else {
      const slDistAtr = Math.max(atr * 1.8, minSlDist)
      stopLoss = close + slDistAtr
    }
  }

  const slDist = Math.abs(close - stopLoss)
  // Penalize (or block if < 0.85 ATR) when a real opposing barrier sits inside the initial target path
  const isSyntheticWindow = opts.keyLevels?.refDay === 'prior-window'
  const roomBarrier = (isLong ? sr.resistances : sr.supports).find((b) => {
    if (!b || !/SUPPLY|DEMAND|PDH|PDL|PIVOT_R1|PIVOT_S1/i.test(String(b.source || ''))) return false
    if (isSyntheticWindow && /PDH|PDL|PIVOT/i.test(String(b.source || ''))) return false
    const edge = isLong ? Number(b.zoneLow || b.price) : Number(b.zoneHigh || b.price)
    const dist = isLong ? (edge - close) : (close - edge)
    return dist > 0 && dist < Math.min(slDist * 0.9, atr * 1.35)
  })
  if (roomBarrier && !blockingLevel) {
    score -= 12
    signals.push(`Tight R:R room before ${roomBarrier.source} @ ${fmtNum(roomBarrier.price)}`)
  }

  const ignitionScore = Math.max(0, Math.min(100, Math.round(score)))
  const phase = ignitionScore >= 75 && breakoutPiercing
    ? 'IGNITION'
    : ignitionScore >= minScore
      ? 'PRE_MOMENTUM'
      : ignitionScore >= 45
        ? 'COILING'
        : 'QUIET'
  let target1 = isLong ? close + slDist * 1.6 : close - slDist * 1.6
  let target2 = isLong ? close + slDist * 2.6 : close - slDist * 2.6
  let tpReason = '1.6R / 2.6R ATR targets'
  if (isLong) {
    const t1Res = sr.resistances.find((r) => r.price >= close + slDist * 1.35)
    if (t1Res && t1Res.price <= close + slDist * 2.2) {
      target1 = t1Res.price - 0.1 * atr
      tpReason = `T1 ahead of ${t1Res.source} ${fmtNum(t1Res.price)}`
      const t2Res = sr.resistances.find((r) => r.price >= close + slDist * 2.3)
      if (t2Res) target2 = t2Res.price - 0.1 * atr
    }
  } else {
    const t1Sup = sr.supports.find((s) => s.price <= close - slDist * 1.35)
    if (t1Sup && t1Sup.price >= close - slDist * 2.2) {
      target1 = t1Sup.price + 0.1 * atr
      tpReason = `T1 ahead of ${t1Sup.source} ${fmtNum(t1Sup.price)}`
      const t2Sup = sr.supports.find((s) => s.price <= close - slDist * 2.3)
      if (t2Sup) target2 = t2Sup.price + 0.1 * atr
    }
  }
  const rewardToRisk = slDist > 0 ? Math.round((Math.abs(target1 - close) / slDist) * 100) / 100 : 1.6
  const anat = candleAnatomy(cur, atr)

  return {
    phase,
    direction,
    ignitionScore,
    shouldConsultAi: ignitionScore >= minScore,
    price: close,
    atr,
    triggerPrice,
    stopLoss,
    slReason,
    target1,
    target2,
    tpReason,
    rewardToRisk,
    slDistance: slDist,
    optionHint: formatOptionHint(symbol, direction, close),
    regime: classifyRegime(cur, opts),
    structure,
    supplyDemandZones: sdZones,
    volumeProfile: { poc: sr.poc, hasVolume: sr.hasVolume },
    supports: sr.supports,
    resistances: sr.resistances,
    nearestSupport: sr.nearestSupport,
    nearestResistance: sr.nearestResistance,
    barTime: cur.t,
    signals,
    metrics: {
      bbRank,
      atrPctRank,
      volRatio,
      distToTrigAtr: Math.round(distToTrigAtr * 100) / 100,
      rsi: Number.isFinite(rsi) ? Math.round(rsi * 10) / 10 : null,
      adx: Number.isFinite(adx) ? Math.round(adx * 10) / 10 : null,
      bodyPct: anat.bodyPct
    }
  }
}

const waitMs = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Coordinates independent 1-minute per-symbol pre-momentum watchers.
 * Each symbol has its own timer, auto-execution (with Quant 100% fast-track + async AI),
 * per-agent session P&L tracking, and deduplicated alerts.
 */
export class MomentumAgentManager {
  constructor({ config, store, provider, ai = null, notify = null, checkEntryGuards = null, executeEntry = null, executeExit = null, resolveFxRate = null }) {
    this.config = config
    this.store = store
    this.provider = provider
    this.ai = ai
    this.notify = notify
    this.checkEntryGuards = checkEntryGuards
    this.executeEntry = executeEntry
    this.executeExit = executeExit
    this.resolveFxRate = resolveFxRate
    this.agents = new Map() // symbolId -> state object

    const saved = store?.getRuntime?.()?.momentumAgents || {}
    this.defaultIntervalMs = Number(saved.intervalMs) > 0 ? Number(saved.intervalMs) : 60_000
    this.defaultMinIgnitionScore = Number(saved.minIgnitionScore) > 0 ? Number(saved.minIgnitionScore) : 65
    this.tradeMinScore = Number(saved.tradeMinScore) > 0 ? Number(saved.tradeMinScore) : 76
    this.quantFastTrackScore = Number(saved.quantFastTrackScore) > 0 ? Number(saved.quantFastTrackScore) : 84
    this.aiFastWaitMs = Number(saved.aiFastWaitMs) > 0 ? Number(saved.aiFastWaitMs) : 3500
    this.sessionStartedAt = saved.sessionStartedAt || new Date().toISOString()
    const enabledMap = saved.enabledSymbols || {}
    const autoTradeMap = saved.autoTradeSymbols || {}
    const savedStats = saved.statsBySymbol || {}
    const startedAtMap = saved.startedAtBySymbol || {}

    const ledgerClosed = (store?.getLedger?.(500) || []).filter((r) => r.status === 'closed')

    for (const sym of (config?.symbols || [])) {
      const symClosed = ledgerClosed.filter((r) => r.symbol === sym.id)
      const prevStat = savedStats[sym.id]
      const sessClosed = symClosed.filter((r) => String(r.exitAt || '') >= this.sessionStartedAt)
      const baseStat = prevStat || {
        sessionTrades: sessClosed.length,
        sessionWins: sessClosed.filter((r) => Number(r.netPnl) > 0).length,
        sessionLosses: sessClosed.filter((r) => Number(r.netPnl) < 0).length,
        sessionNetPnl: sessClosed.reduce((s, r) => s + (Number(r.netPnl) || 0), 0),
        totalTrades: symClosed.length,
        totalWins: symClosed.filter((r) => Number(r.netPnl) > 0).length,
        totalLosses: symClosed.filter((r) => Number(r.netPnl) < 0).length,
        totalNetPnl: symClosed.reduce((s, r) => s + (Number(r.netPnl) || 0), 0)
      }
      this.agents.set(sym.id, {
        symbol: sym.id,
        type: sym.type,
        currency: sym.currency || 'INR',
        enabled: Boolean(enabledMap[sym.id]),
        autoTrade: autoTradeMap[sym.id] !== false,
        running: false,
        intervalMs: this.defaultIntervalMs,
        minIgnitionScore: this.defaultMinIgnitionScore,
        startedAt: startedAtMap[sym.id] || (enabledMap[sym.id] ? this.sessionStartedAt : null),
        timer: null,
        lastRunAt: null,
        nextRunAt: null,
        runsCount: 0,
        alertsSent: 0,
        tradesExecuted: 0,
        stats: baseStat,
        armedTrigger: null,
        lastResult: null,
        lastError: null
      })
    }
    if (!saved.sessionStartedAt) this._persist()
  }

  _persist() {
    const enabledSymbols = {}
    const autoTradeSymbols = {}
    const statsBySymbol = {}
    const startedAtBySymbol = {}
    for (const [id, st] of this.agents.entries()) {
      if (st.enabled) enabledSymbols[id] = true
      autoTradeSymbols[id] = Boolean(st.autoTrade)
      statsBySymbol[id] = st.stats
      if (st.startedAt) startedAtBySymbol[id] = st.startedAt
    }
    this.store?.setRuntime?.({
      momentumAgents: {
        enabledSymbols,
        autoTradeSymbols,
        statsBySymbol,
        startedAtBySymbol,
        sessionStartedAt: this.sessionStartedAt,
        intervalMs: this.defaultIntervalMs,
        minIgnitionScore: this.defaultMinIgnitionScore,
        tradeMinScore: this.tradeMinScore,
        quantFastTrackScore: this.quantFastTrackScore,
        aiFastWaitMs: this.aiFastWaitMs
      }
    })
  }

  onTradeClosed(trade, _position = null) {
    if (!trade?.symbol) return null
    const st = this.agents.get(trade.symbol)
    if (!st) return null
    const net = Number(trade.netPnl) || 0
    st.stats.totalTrades += 1
    if (net > 0) st.stats.totalWins += 1
    else if (net < 0) st.stats.totalLosses += 1
    st.stats.totalNetPnl = Math.round((st.stats.totalNetPnl + net) * 100) / 100

    const isInSession = !trade.entryAt || String(trade.exitAt || '') >= this.sessionStartedAt
    if (isInSession) {
      st.stats.sessionTrades += 1
      if (net > 0) st.stats.sessionWins += 1
      else if (net < 0) st.stats.sessionLosses += 1
      st.stats.sessionNetPnl = Math.round((st.stats.sessionNetPnl + net) * 100) / 100
    }
    this._persist()
    const status = this.getStatus()
    this.notify?.broadcastTick?.({ momentumAgents: status, serverTime: new Date().toISOString() })
    return {
      symbolStats: st.stats,
      totalSessionNetPnl: status.totalSessionNetPnl
    }
  }

  resetSessionPnl() {
    this.sessionStartedAt = new Date().toISOString()
    for (const st of this.agents.values()) {
      st.tradesExecuted = 0
      if (st.enabled) st.startedAt = this.sessionStartedAt
      st.stats.sessionTrades = 0
      st.stats.sessionWins = 0
      st.stats.sessionLosses = 0
      st.stats.sessionNetPnl = 0
    }
    this._persist()
    this.store?.setRuntime?.({ riskResetAt: this.sessionStartedAt })
    this.store?.log?.(`MOMO_AGENT SESSION_RESET: tracking agent P&L & daily guard from ${this.sessionStartedAt}`)
    this.notify?.broadcastTick?.({ momentumAgents: this.getStatus(), serverTime: new Date().toISOString() })
    return this.getStatus()
  }

  _clearTimer(st) {
    if (st?.timer) clearTimeout(st.timer)
    if (st) {
      st.timer = null
      st.nextRunAt = null
    }
  }

  _scheduleNext(id) {
    const st = this.agents.get(id)
    if (!st || !st.enabled) return
    this._clearTimer(st)
    const waitMs = Math.max(10_000, Number(st.intervalMs) || 60_000)
    st.nextRunAt = new Date(Date.now() + waitMs).toISOString()
    st.timer = setTimeout(async () => {
      await this.runSymbol(id, { manual: false })
      this._scheduleNext(id)
    }, waitMs)
  }

  restoreEnabled() {
    for (const [id, st] of this.agents.entries()) {
      if (st.enabled && !st.timer) {
        this._scheduleNext(id)
        this.runSymbol(id, { manual: false }).catch(() => {})
      }
    }
  }

  stopAllTimers() {
    for (const st of this.agents.values()) {
      this._clearTimer(st)
    }
  }

  setSettings({ minIgnitionScore, intervalMs, tradeMinScore, quantFastTrackScore, aiFastWaitMs, symbol, autoTrade } = {}) {
    if (symbol) {
      const st = this.agents.get(String(symbol).trim().toUpperCase())
      if (st && typeof autoTrade === 'boolean') st.autoTrade = autoTrade
    }
    if (Number(minIgnitionScore) >= 40 && Number(minIgnitionScore) <= 95) {
      this.defaultMinIgnitionScore = Number(minIgnitionScore)
      for (const st of this.agents.values()) st.minIgnitionScore = this.defaultMinIgnitionScore
    }
    if (Number(tradeMinScore) >= 55 && Number(tradeMinScore) <= 98) {
      this.tradeMinScore = Number(tradeMinScore)
    }
    if (Number(quantFastTrackScore) >= 65 && Number(quantFastTrackScore) <= 100) {
      this.quantFastTrackScore = Number(quantFastTrackScore)
    }
    if (Number(aiFastWaitMs) >= 20 && Number(aiFastWaitMs) <= 20_000) {
      this.aiFastWaitMs = Number(aiFastWaitMs)
    }
    if (Number(intervalMs) >= 15_000 && Number(intervalMs) <= 300_000) {
      this.defaultIntervalMs = Number(intervalMs)
      for (const st of this.agents.values()) st.intervalMs = this.defaultIntervalMs
    }
    this._persist()
    this.notify?.broadcastTick?.({ momentumAgents: this.getStatus(), serverTime: new Date().toISOString() })
    return this.getStatus()
  }

  async startSymbol(symbolId, { intervalMs, minIgnitionScore, autoTrade, runNow = true, force = false, now = new Date() } = {}) {
    const id = String(symbolId || '').trim().toUpperCase()
    const st = this.agents.get(id)
    if (!st) return { ok: false, error: `Unknown symbol ${id}` }
    const symCfg = (this.config?.symbols || []).find((s) => s.id === id)
    if (symCfg && !force && this.config?.monitoring?.skipOutsideHours) {
      const mkt = marketStatus(symCfg.hours, symCfg.holidays, id, now)
      if (mkt.status !== 'open') {
        const msg = `${id} is ${mkt.label || 'CLOSED'} (${mkt.nextOpenText || 'not in working hours'}) — cannot start during non-working hours or holidays.`
        this.store?.log?.(`MOMO_AGENT BLOCKED_START ${id}: ${msg}`)
        return {
          ok: false,
          blocked: true,
          symbol: id,
          marketStatus: mkt.status,
          marketLabel: mkt.label,
          marketReason: mkt.reason,
          nextOpenText: mkt.nextOpenText,
          error: msg
        }
      }
    }
    if (Number(intervalMs) >= 15_000) st.intervalMs = Number(intervalMs)
    if (Number(minIgnitionScore) >= 40) st.minIgnitionScore = Number(minIgnitionScore)
    if (typeof autoTrade === 'boolean') st.autoTrade = autoTrade
    st.enabled = true
    if (!st.startedAt) st.startedAt = now.toISOString()
    st.lastError = null
    this._persist()
    this.store?.log?.(`MOMO_AGENT START ${id}: 1m pre-momentum watcher armed (score >= ${st.minIgnitionScore})`)
    this._scheduleNext(id)
    if (runNow) await this.runSymbol(id, { manual: true })
    this.notify?.broadcastTick?.({ momentumAgents: this.getStatus(), serverTime: new Date().toISOString() })
    return { ok: true, agent: this._serialize(st) }
  }

  stopSymbol(symbolId) {
    const id = String(symbolId || '').trim().toUpperCase()
    const st = this.agents.get(id)
    if (!st) return { ok: false, error: `Unknown symbol ${id}` }
    st.enabled = false
    this._clearTimer(st)
    this._persist()
    this.store?.log?.(`MOMO_AGENT STOP ${id}: watcher stopped`)
    this.notify?.broadcastTick?.({ momentumAgents: this.getStatus(), serverTime: new Date().toISOString() })
    return { ok: true, agent: this._serialize(st) }
  }

  async startAllOpen(now = new Date()) {
    const started = []
    const skippedClosed = []
    for (const sym of (this.config?.symbols || [])) {
      const m = marketStatus(sym.hours, sym.holidays, sym.id, now)
      if (!this.config?.monitoring?.skipOutsideHours || m.status === 'open') {
        const res = await this.startSymbol(sym.id, { runNow: false, now })
        if (res.ok) started.push(sym.id)
      } else {
        skippedClosed.push({ symbol: sym.id, marketLabel: m.label, nextOpenText: m.nextOpenText })
      }
    }
    // Kick off non-blocking scans in parallel so HTTP returns immediately
    Promise.allSettled(started.map((id) => this.runSymbol(id, { manual: true, now }))).catch(() => {})
    return { ok: true, started, skippedClosed, status: this.getStatus() }
  }

  stopAll() {
    for (const st of this.agents.values()) {
      st.enabled = false
      this._clearTimer(st)
    }
    this._persist()
    this.store?.log?.('MOMO_AGENT STOP_ALL: all per-symbol 1m watchers stopped')
    this.notify?.broadcastTick?.({ momentumAgents: this.getStatus(), serverTime: new Date().toISOString() })
    return { ok: true, status: this.getStatus() }
  }

  async runSymbol(symbolId, { manual = false, now = new Date() } = {}) {
    const id = String(symbolId || '').trim().toUpperCase()
    const sym = (this.config?.symbols || []).find((s) => s.id === id)
    const st = this.agents.get(id)
    if (!sym || !st) return { ok: false, error: `Unknown symbol ${id}` }
    if (st.running) return { ok: true, skipped: 'in_flight', agent: this._serialize(st) }

    st.running = true
    try {
      const mkt = marketStatus(sym.hours, sym.holidays, id, now)
      if (!manual && this.config?.monitoring?.skipOutsideHours && mkt.status !== 'open') {
        st.lastRunAt = now.toISOString()
        st.lastResult = {
          ...(st.lastResult || {}),
          phase: mkt.label || 'CLOSED',
          marketStatus: mkt.status,
          marketLabel: mkt.label,
          nextOpenText: mkt.nextOpenText,
          summary: `${mkt.label || 'CLOSED'} · ${mkt.nextOpenText || 'Waiting for open'}`,
          checkedAt: now.toISOString()
        }
        return { ok: true, skipped: 'market_closed', agent: this._serialize(st) }
      }

      let bars = []
      if (typeof this.provider?.getResearchBars === 'function') {
        const res = await this.provider.getResearchBars(sym, '1m', '1d', 45_000)
        bars = res?.bars || []
      }
      if (!bars.length && typeof this.provider?.getBarsWithMeta === 'function') {
        bars = (await this.provider.getBarsWithMeta(sym))?.bars || []
      } else if (!bars.length && typeof this.provider?.getBars === 'function') {
        bars = (await this.provider.getBars(sym)) || []
      }
      if (!bars.length) bars = this.store?.getLastBars?.(id) || []
      const lastBar = bars.length ? bars[bars.length - 1] : null
      if (lastBar?.close) this.store?.setLivePrice?.(id, lastBar.close, lastBar.t || now.toISOString())

      const stratCfg = {
        fastEma: 20,
        slowEma: 50,
        rsiPeriod: 14,
        adxPeriod: 14,
        supertrendPeriod: 10,
        supertrendMult: 2.2
      }
      const tzOffset = parseOffsetMinutes(sym.hours?.tz || '+05:30')
      const histBars = this.store?.getLastBars?.(id) || []
      const keyLevels = sessionKeyLevels(histBars.length >= 20 ? histBars : bars, tzOffset)
      let htfBias = 'neutral'
      let htfAtr = 0
      if (histBars.length >= 40) {
        const resampled15 = resampleBars(histBars, 15)
        const htfRows = withIndicators(resampled15.length >= 25 ? resampled15 : histBars, stratCfg)
        const htfLast = htfRows[htfRows.length - 1]
        if (htfLast) {
          const ef = Number(htfLast.ema20), es = Number(htfLast.ema50), hc = Number(htfLast.close)
          if (Number.isFinite(ef) && Number.isFinite(es)) {
            htfBias = (ef > es && hc >= ef * 0.999) ? 'bullish' : (ef < es && hc <= ef * 1.001) ? 'bearish' : 'neutral'
          }
          htfAtr = Number(htfLast.atr) || 0
        }
      }
      const rows = bars.length ? withIndicators(bars, stratCfg) : []
      const det = detectPreMomentum(rows, { symbol: id, minIgnitionScore: st.minIgnitionScore, keyLevels, htfBias, htfAtr })

      // 0) Complete open positions immediately on 1m SL/TP cross (so trades finish even if Loop 1 is paused/slow)
      const curOpenPos = this.store?.getPosition?.(id) || null
      if (curOpenPos && (lastBar || Number.isFinite(det.price)) && typeof this.executeExit === 'function') {
        const spotNow = Number(lastBar?.close ?? det.price)
        const maxProfitCap = Number(this.config?.risk?.maxProfitPerTradeInr) || 0
        const liveMtmCap = maxProfitCap > 0 ? computePositionLiveMetrics(curOpenPos, spotNow, this.config, now)?.mtm : null
        const hit = checkStopTarget(curOpenPos, lastBar, spotNow, { maxProfitPerTradeInr: maxProfitCap, liveMtm: liveMtmCap })
        if (hit) {
          st.armedTrigger = null
          this.executeExit(sym, rows, curOpenPos, lastBar || { t: now.toISOString(), close: spotNow }, now, hit)
          this.store?.log?.(`MOMO_EXIT ${id}: ${hit.reason} @ ${fmtNum(hit.price)}`)
          st.runsCount++
          st.lastRunAt = now.toISOString()
          st.lastError = null
          st.lastResult = {
            ...det,
            marketStatus: mkt.status,
            marketLabel: mkt.label,
            nextOpenText: mkt.nextOpenText,
            tradeExecuted: false,
            tradeStatus: `EXIT_${hit.reason}`,
            notified: true,
            checkedAt: now.toISOString()
          }
          this.notify?.broadcastTick?.({ momentumAgents: this.getStatus(), serverTime: now.toISOString() })
          return { ok: true, agent: this._serialize(st) }
        }
      }

      let aiConfirm = null
      let delayedAiPromise = null
      const blockedByBarrier = det.signals.some((s) => s.startsWith('Blocked by '))
      const quantReady = Boolean(
        det.direction !== 'neutral' &&
        !blockedByBarrier &&
        det.rewardToRisk >= 1.35 &&
        det.ignitionScore >= this.tradeMinScore
      )
      const quantSure = Boolean(
        quantReady &&
        (det.ignitionScore >= this.quantFastTrackScore || (det.phase === 'IGNITION' && det.ignitionScore >= Math.max(this.tradeMinScore, 78)))
      )

      const shouldAskAi = Boolean(
        det.direction !== 'neutral' &&
        (det.shouldConsultAi || (manual && det.ignitionScore >= Math.max(50, st.minIgnitionScore - 15)))
      )

      const sdZones = det.supplyDemandZones || detectSupplyDemandZones(rows, 4)
      const optMeta = this.config?.wallet?.optionMode !== false ? getIndexOptionMeta(id, sym) : null
      let optionPlan = null
      if (optMeta && det.direction !== 'neutral') {
        const equity = this.store?.getEquity?.(this.config) || Number(this.config?.wallet?.startingEquity) || 20000
        const maxLev = Number(this.config?.wallet?.maxLeverage) || 1.5
        const openPosList = this.store?.getPositions?.() || []
        const utilized = openPosList.reduce((s, p) => s + (Number.isFinite(Number(p.capitalUsed)) ? Number(p.capitalUsed) : (Number(p.entryValue) || 0) / maxLev), 0)
        const freeCash = Math.max(0, equity - utilized)
        const tradeRiskBudget = (equity * (Number(this.config?.wallet?.riskPerTradePercent) || 1.5)) / 100
        optionPlan = computeOptionPlan({
          symbol: id,
          symCfg: sym,
          direction: det.direction,
          spotEntry: det.price,
          currentSpot: det.price,
          stopLoss: det.stopLoss,
          target1: det.target1,
          target2: det.target2,
          atr: det.atr,
          bars: rows,
          walletEquity: equity,
          utilizedCapital: utilized,
          remainingCash: freeCash,
          tradeRiskBudget,
          maxOptionRiskOverBudgetMult: Number(this.config?.risk?.maxOptionRiskOverBudgetMult) || 2.2,
          isFastMomentum: quantSure,
          now
        })
      }
      const supTxt = det.nearestSupport ? `${det.nearestSupport.source}@${fmtNum(det.nearestSupport.price)}` : 'none'
      const resTxt = det.nearestResistance ? `${det.nearestResistance.source}@${fmtNum(det.nearestResistance.price)}` : 'none'
      const syntheticDecision = {
        symbol: id,
        verdict: det.phase,
        directionBias: det.direction,
        score: det.ignitionScore,
        regime: det.regime,
        structure: det.structure,
        htf15mTrend: htfBias,
        htf1hTrend: htfBias,
        slReason: det.slReason,
        agentTag: 'MOMO_1M',
        summary: `1m ${det.phase} (${det.direction.toUpperCase()} · ${det.ignitionScore}/100): Sup ${supTxt} | Res ${resTxt} | SL ${det.slReason} | ${det.signals.slice(0, 3).join(', ')}`,
        tradePlan: {
          direction: det.direction,
          triggerPrice: det.triggerPrice,
          stopLoss: det.stopLoss,
          target1: det.target1,
          target2: det.target2,
          optionHint: det.optionHint
        },
        checks: [
          ...det.signals.map((s, k) => ({ id: `m_${k}`, label: s, passed: true, value: s })),
          { id: 'sr', label: `Sup ${supTxt} / Res ${resTxt} (POC ${fmtNum(det.volumeProfile?.poc)})`, passed: true, value: `${det.rewardToRisk}:1 R:R` }
        ]
      }

      const evalBarKey = `MOMO1M|${det.barTime || now.toISOString().slice(0, 16)}`
      if (shouldAskAi) {
        if (!this.ai || this.ai.mode === 'OFF') {
          aiConfirm = {
            status: 'OFF',
            verdict: 'APPROVE',
            thesis: 'AI gate OFF — relying 99% on Quant',
            model: 'quant',
            latencyMs: 0
          }
        } else {
          const packet = buildMarketPacket({
            symbol: id,
            currency: sym.currency || 'INR',
            rows,
            decision: syntheticDecision,
            keyLevels,
            supplyDemandZones: sdZones,
            journalHistory: this.store?.getJournal?.(30) || [],
            playbookRules: this.store?.getPlaybook?.() || []
          })
          const aiCall = this.ai.analyzeSetup(packet, { force: true, evalBarTime: evalBarKey })
          if (quantSure && st.autoTrade && typeof this.executeEntry === 'function') {
            // High-conviction Quant fast-track: wait briefly for AI, otherwise execute immediately and ship delayed AI verdict when ready
            const raced = await Promise.race([
              aiCall.then((r) => ({ settled: true, res: r })),
              waitMs(this.aiFastWaitMs).then(() => ({ settled: false }))
            ])
            if (raced.settled) {
              aiConfirm = raced.res
            } else {
              aiConfirm = {
                status: 'PENDING',
                verdict: 'PENDING',
                model: this.ai.model,
                mode: this.ai.mode,
                thesis: `Quant 100% fast-track (${det.ignitionScore}/100) — awaiting delayed AI answer`,
                latencyMs: this.aiFastWaitMs
              }
              delayedAiPromise = aiCall
            }
          } else {
            aiConfirm = await aiCall
          }
        }
      }

      const aiUnavailable = !aiConfirm || aiConfirm.status === 'UNAVAILABLE' || aiConfirm.status === 'OFF' || aiConfirm.status === 'PENDING'
      const aiExplicitVeto = aiConfirm?.status === 'OK' && aiConfirm.verdict === 'VETO'
      const vetoBlocks = aiExplicitVeto && (this.ai?.mode === 'VETO_ACTIVE' || !quantSure)

      // Determine auto-trade eligibility & execution (current setup OR previously armed trigger breakout)
      let tradeExecuted = false
      let tradeStatus = 'WATCHING'
      let sizeMult = 1
      if (aiConfirm?.status === 'OK' && aiConfirm.verdict === 'CAUTION' && this.ai?.mode === 'VETO_ACTIVE') {
        sizeMult = Number(this.config?.ai?.cautionSizeMultiplier) || 0.5
      }

      const existingPos = this.store?.getPosition?.(id) || null
      const spotPx = Number(lastBar?.close ?? det.price)

      // Check armedTrigger from prior PRE_MOMENTUM alert: invalidate if expired/breached, or execute if live price crossed triggerPrice!
      const aiExplicitApprove = Boolean(aiConfirm?.verdict === 'APPROVE' && aiConfirm?.status !== 'OFF' && aiConfirm?.status !== 'UNAVAILABLE' && aiConfirm?.status !== 'PENDING')
      const curTriggerCrossed = Boolean(det.triggerPrice > 0 && Number.isFinite(spotPx) && (det.direction === 'long' ? spotPx >= det.triggerPrice : spotPx <= det.triggerPrice))
      const approvedTriggerBreakout = Boolean(
        det.direction !== 'neutral' &&
        !blockedByBarrier &&
        det.rewardToRisk >= 1.35 &&
        det.ignitionScore >= st.minIgnitionScore &&
        curTriggerCrossed &&
        ((aiExplicitApprove && det.ignitionScore >= Math.max(st.minIgnitionScore, this.tradeMinScore - 6)) || det.ignitionScore >= this.tradeMinScore)
      )

      if (!existingPos && st.armedTrigger && Number.isFinite(spotPx)) {
        const ar = st.armedTrigger
        const arLong = ar.direction === 'long'
        const expired = now.getTime() > ar.expiresAtMs
        const slBreached = arLong ? spotPx <= ar.stopLoss : spotPx >= ar.stopLoss
        const tpGone = arLong ? spotPx >= ar.target2 : spotPx <= ar.target2
        if (expired || slBreached || tpGone) {
          this.store?.log?.(`MOMO_ARMED_CLEAR ${id}: ${expired ? 'expired' : slBreached ? `price ${fmtNum(spotPx)} passed SL ${fmtNum(ar.stopLoss)}` : `price ${fmtNum(spotPx)} already past T2 ${fmtNum(ar.target2)}`}`)
          st.armedTrigger = null
        } else {
          const crossed = arLong ? spotPx >= ar.triggerPrice : spotPx <= ar.triggerPrice
          const liveSlDist = Math.abs(spotPx - ar.stopLoss)
          const liveTpDist = arLong ? (ar.target2 - spotPx) : (spotPx - ar.target2)
          const liveRR = liveSlDist > 0 ? liveTpDist / liveSlDist : 0
          const arAiApprove = Boolean(ar.aiConfirm?.verdict === 'APPROVE' && ar.aiConfirm?.status !== 'OFF' && ar.aiConfirm?.status !== 'UNAVAILABLE')
          const arScoreOk = arAiApprove || Math.max(det.ignitionScore || 0, ar.score || 0) >= this.tradeMinScore
          if (crossed && liveRR >= 1.0 && !blockedByBarrier && arScoreOk && st.autoTrade && typeof this.executeEntry === 'function') {
            const guardBlock = this.checkEntryGuards?.(sym, now) || null
            if (guardBlock) {
              tradeStatus = `SKIPPED: ${guardBlock}`
              this.store?.log?.(`MOMO_SKIP ${id}: ${guardBlock}`)
            } else {
              const entryRow = {
                ...(rows[rows.length - 1] || lastBar),
                close: spotPx,
                direction: ar.direction,
                customStopLoss: ar.stopLoss,
                customTakeProfit: ar.target2,
                slReason: ar.slReason,
                pattern: 'ARMED_TRIGGER_BREAKOUT',
                patternLabel: `1m Trigger Breakout @ ${fmtNum(ar.triggerPrice)} (${ar.slReason})`,
                triggerKind: 'MOMO_ARMED_CROSS'
              }
              const execRes = await this.executeEntry(sym, rows, null, entryRow, now, {
                ...syntheticDecision,
                score: Math.max(det.ignitionScore || 0, ar.score || 75),
                ai: ar.aiConfirm || aiConfirm
              }, sizeMult)
              if (execRes?.ok && execRes?.position) {
                tradeExecuted = true
                st.tradesExecuted += 1
                tradeStatus = 'EXECUTED_TRIGGER_BREAKOUT'
                st.armedTrigger = null
              }
            }
          }
        }
      }

      if (existingPos) {
        tradeStatus = `HOLDING_${existingPos.status.toUpperCase()}`
      } else if (!tradeExecuted) {
        if (vetoBlocks) {
          tradeStatus = 'AI_VETO'
          st.armedTrigger = null
        } else if (st.autoTrade && (quantReady || approvedTriggerBreakout) && typeof this.executeEntry === 'function') {
          const guardBlock = this.checkEntryGuards?.(sym, now) || null
          if (guardBlock) {
            tradeStatus = `SKIPPED: ${guardBlock}`
            this.store?.log?.(`MOMO_SKIP ${id}: ${guardBlock}`)
          } else {
            const entryBar = rows[rows.length - 1]
            const entryRow = {
              ...entryBar,
              close: det.price,
              direction: det.direction,
              customStopLoss: det.stopLoss,
              customTakeProfit: det.target2,
              slReason: det.slReason,
              pattern: det.phase,
              patternLabel: `1m ${det.phase} (${det.slReason})`,
              triggerKind: quantSure ? 'MOMO_1M_FASTTRACK' : (approvedTriggerBreakout ? 'MOMO_1M_TRIGGER' : 'MOMO_1M')
            }
            const execRes = await this.executeEntry(sym, rows, null, entryRow, now, {
              ...syntheticDecision,
              score: det.ignitionScore,
              ai: aiConfirm
            }, sizeMult)
            if (execRes?.ok && execRes?.position) {
              tradeExecuted = true
              st.tradesExecuted += 1
              st.armedTrigger = null
              tradeStatus = quantSure && aiUnavailable
                ? 'EXECUTED_QUANT_FASTTRACK'
                : (aiUnavailable ? 'EXECUTED_QUANT_99' : `EXECUTED_AI_${aiConfirm.verdict}`)
            } else {
              tradeStatus = 'SKIPPED_RISK_OR_ROI'
            }
          }
        } else if (quantReady && !st.autoTrade) {
          tradeStatus = 'READY_AUTO_TRADE_OFF'
        } else if (det.direction !== 'neutral' && !blockedByBarrier && det.rewardToRisk >= 1.35 && det.ignitionScore >= st.minIgnitionScore && det.triggerPrice > 0) {
          // Arm trigger so the next tick crossing triggerPrice executes immediately instead of decaying away
          st.armedTrigger = {
            direction: det.direction,
            triggerPrice: det.triggerPrice,
            stopLoss: det.stopLoss,
            target1: det.target1,
            target2: det.target2,
            slReason: det.slReason,
            score: det.ignitionScore,
            aiConfirm: aiConfirm || null,
            createdAt: now.toISOString(),
            expiresAtMs: now.getTime() + 15 * 60_000
          }
          tradeStatus = `ARMED_WAIT_${det.direction === 'long' ? 'ABOVE' : 'BELOW'}_${fmtNum(det.triggerPrice)}`
        }
      }

      // If AI was delayed during Quant Fast-Track, resolve asynchronously and ship delayed AI answer when ready
      if (delayedAiPromise) {
        delayedAiPromise.then((delayedRes) => {
          if (!delayedRes) return
          if (st.lastResult && st.lastResult.barTime === det.barTime) {
            st.lastResult.aiConfirm = delayedRes
          }
          const openPos = this.store?.getPosition?.(id)
          if (openPos) {
            this.store.setPosition(id, { ...openPos, aiVerdict: delayedRes.verdict, aiThesis: delayedRes.thesis })
            if (openPos.signalId) {
              this.store.upsertJournalEntry?.({ id: openPos.signalId, aiVerdict: delayedRes.verdict, aiModel: delayedRes.model, aiThesis: delayedRes.thesis })
            }
          }
          this.store?.log?.(`MOMO_AI_DELAYED ${id}: ${delayedRes.verdict} (${delayedRes.latencyMs || 0}ms) — ${delayedRes.thesis || ''}`)
          if (this.notify && delayedRes.status === 'OK') {
            this.notify.emit({
              kind: 'AI_FOLLOWUP',
              symbol: id,
              direction: det.direction,
              dedupKey: `ai-delay|${det.barTime}|${delayedRes.verdict}`,
              headline: `${delayedRes.verdict === 'VETO' ? '⚠️ DELAYED AI WARNING' : '🤖 DELAYED AI CONFIRM'} · ${id} · ${delayedRes.verdict}`,
              summary: `${delayedRes.thesis || ''} (Model: ${delayedRes.model || this.ai?.model} · ${delayedRes.latencyMs || 0}ms)`,
              aiVerdict: delayedRes.verdict,
              aiThesis: delayedRes.thesis,
              agentSessionPnl: this.getStatus().totalSessionNetPnl
            })
          }
          this.notify?.broadcastTick?.({ momentumAgents: this.getStatus(), serverTime: new Date().toISOString() })
        }).catch(() => {})
      }

      const confirmed = Boolean(det.shouldConsultAi && !vetoBlocks)
      let notified = false

      if (det.shouldConsultAi && vetoBlocks) {
        this.store?.log?.(`MOMO_VETO ${id} [${det.phase} ${det.ignitionScore}/100 ${det.direction.toUpperCase()}]: ${aiConfirm.thesis || 'LLM rejected momentum coil'}`)
      } else if (confirmed && !tradeExecuted && this.notify) {
        const bucket10m = Math.floor(now.getTime() / (10 * 60_000))
        const aiTag = aiConfirm?.verdict ? ` · AI ${aiConfirm.verdict}` : ''
        const supTxtShort = det.nearestSupport ? `Sup ${det.nearestSupport.source} ${fmtNum(det.nearestSupport.price)}` : ''
        const resTxtShort = det.nearestResistance ? `Res ${det.nearestResistance.source} ${fmtNum(det.nearestResistance.price)}` : ''
        const stInfo = this._serialize(st)
        const alertRec = this.notify.emit({
          kind: 'PRE_MOMENTUM',
          symbol: id,
          direction: det.direction,
          dedupKey: `${det.direction}|${bucket10m}`,
          headline: `⚡ PRE-MOMENTUM ${id} ${det.direction.toUpperCase()} (${det.phase} · ${det.ignitionScore}/100${aiTag})`,
          summary: `${det.signals.slice(0, 3).join(' · ')} | SL: ${det.slReason} (${det.rewardToRisk}:1 R:R)`,
          entryZone: det.supplyDemandZones?.length ? det.supplyDemandZones.slice(0, 2).map((z) => `${z.type} ${fmtNum(z.low)}–${fmtNum(z.high)}`).join(' | ') : undefined,
          supportText: supTxtShort || undefined,
          resistText: resTxtShort || undefined,
          slReason: det.slReason,
          rewardToRisk: det.rewardToRisk,
          triggerPrice: det.triggerPrice,
          stopLoss: det.stopLoss,
          target1: det.target1,
          target2: det.target2,
          optionHint: optionPlan?.selected?.strikeName || det.optionHint,
          optionSymbol: optionPlan?.selected?.optionSymbol || null,
          optionEntryPrem: optionPlan?.selected?.estPremium ?? null,
          optionSlPrem: optionPlan?.selected?.optionSlPrem ?? null,
          optionTpPrem: optionPlan?.selected?.optionTpPrem ?? null,
          optionLotSize: optionPlan?.lotSize ?? null,
          aiVerdict: aiConfirm?.verdict || null,
          aiThesis: aiConfirm?.thesis || null,
          agentSessionPnl: stInfo.sessionEffectivePnl
        })
        if (alertRec) {
          notified = true
          st.alertsSent++
        }
      }

      st.runsCount++
      st.lastRunAt = now.toISOString()
      st.lastError = null
      st.lastResult = {
        ...det,
        optionPlan,
        marketStatus: mkt.status,
        marketLabel: mkt.label,
        nextOpenText: mkt.nextOpenText,
        aiConfirm,
        confirmed,
        tradeExecuted,
        tradeStatus,
        notified,
        checkedAt: now.toISOString()
      }
      this.notify?.broadcastTick?.({ momentumAgents: this.getStatus(), serverTime: now.toISOString() })
      return { ok: true, agent: this._serialize(st) }
    } catch (err) {
      st.runsCount++
      st.lastRunAt = now.toISOString()
      st.lastError = err.message
      this.store?.log?.(`MOMO_AGENT_ERR ${id}: ${err.message}`)
      return { ok: false, error: err.message, agent: this._serialize(st) }
    } finally {
      st.running = false
    }
  }

  _openPositionMtm(symbolId, st) {
    const pos = this.store?.getPosition?.(symbolId)
    if (!pos) return { hasOpen: false, mtm: 0, side: null }
    const lastPrice = Number(this.store?.getLatestSpotPrice?.(symbolId)) || Number(st.lastResult?.price) || Number(this.store?.getLastBars?.(symbolId)?.slice(-1)?.[0]?.close)
    const fx = Number(pos.fxRate) > 0 ? Number(pos.fxRate) : 1
    const metrics = computePositionLiveMetrics(pos, lastPrice, this.config, new Date(), fx) || {}
    return {
      hasOpen: true,
      symbol: pos.symbol || symbolId,
      side: pos.status,
      entryPrice: pos.entryPrice,
      stopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      optionSymbol: pos.optionSymbol || null,
      optionStrike: pos.optionStrike || null,
      optionLots: pos.optionLots ?? null,
      optionLotSize: pos.optionLotSize ?? null,
      optionEntryPrem: pos.optionEntryPrem ?? null,
      optionSlPrem: pos.optionSlPrem ?? null,
      optionTpPrem: pos.optionTpPrem ?? null,
      ...metrics,
      mtm: Number.isFinite(metrics.mtm) ? metrics.mtm : 0
    }
  }

  _serialize(st) {
    const symCfg = (this.config?.symbols || []).find((s) => s.id === st.symbol)
    const mkt = symCfg ? marketStatus(symCfg.hours, symCfg.holidays, st.symbol, new Date()) : { status: 'open', label: 'OPEN', nextOpenText: '' }
    const open = this._openPositionMtm(st.symbol, st)
    const livePrice = this.store?.getLatestSpotPrice?.(st.symbol) ?? st.lastResult?.price ?? null
    const sessionRealized = Math.round((Number(st.stats?.sessionNetPnl) || 0) * 100) / 100
    const totalRealized = Math.round((Number(st.stats?.totalNetPnl) || 0) * 100) / 100
    const sessionEff = Math.round((sessionRealized + open.mtm) * 100) / 100
    const totalEff = Math.round((totalRealized + open.mtm) * 100) / 100
    const equity = Number(this.store?.getEquity?.(this.config)) || Number(this.config?.wallet?.startingEquity) || 0
    return {
      symbol: st.symbol,
      type: st.type,
      currency: st.currency,
      unit: symCfg?.unit || '',
      marketStatus: mkt.status,
      marketLabel: mkt.label,
      marketReason: mkt.reason || null,
      nextOpenText: mkt.nextOpenText,
      livePrice,
      enabled: st.enabled,
      startedAt: st.startedAt || this.sessionStartedAt,
      autoTrade: st.autoTrade,
      running: st.running,
      intervalMs: st.intervalMs,
      minIgnitionScore: st.minIgnitionScore,
      lastRunAt: st.lastRunAt,
      nextRunAt: st.nextRunAt,
      runsCount: st.runsCount,
      alertsSent: st.alertsSent,
      tradesExecuted: st.tradesExecuted,
      openPosition: open.hasOpen ? open : null,
      sessionTrades: st.stats?.sessionTrades || 0,
      sessionWins: st.stats?.sessionWins || 0,
      sessionLosses: st.stats?.sessionLosses || 0,
      sessionNetPnl: sessionRealized,
      sessionEffectivePnl: sessionEff,
      sessionReturnPct: equity > 0 ? Math.round((sessionEff / equity) * 10000) / 100 : 0,
      totalTrades: st.stats?.totalTrades || 0,
      totalWins: st.stats?.totalWins || 0,
      totalLosses: st.stats?.totalLosses || 0,
      totalNetPnl: totalRealized,
      totalEffectivePnl: totalEff,
      totalReturnPct: equity > 0 ? Math.round((totalEff / equity) * 10000) / 100 : 0,
      lastError: st.lastError,
      lastResult: st.lastResult
    }
  }

  getStatus() {
    const items = [...this.agents.values()].map((st) => this._serialize(st))
    const totalSessionRealizedPnl = Math.round(items.reduce((s, i) => s + i.sessionNetPnl, 0) * 100) / 100
    const totalOpenMtm = Math.round(items.reduce((s, i) => s + (i.openPosition?.mtm || 0), 0) * 100) / 100
    const totalAllTimeRealized = Math.round(items.reduce((s, i) => s + i.totalNetPnl, 0) * 100) / 100
    return {
      activeCount: items.filter((i) => i.enabled).length,
      totalRuns: items.reduce((s, i) => s + i.runsCount, 0),
      totalAlerts: items.reduce((s, i) => s + i.alertsSent, 0),
      totalTradesExecuted: items.reduce((s, i) => s + i.tradesExecuted, 0),
      sessionStartedAt: this.sessionStartedAt,
      totalSessionTrades: items.reduce((s, i) => s + i.sessionTrades, 0),
      totalSessionWins: items.reduce((s, i) => s + i.sessionWins, 0),
      totalSessionLosses: items.reduce((s, i) => s + i.sessionLosses, 0),
      totalSessionRealizedPnl,
      totalOpenMtm,
      totalSessionNetPnl: Math.round((totalSessionRealizedPnl + totalOpenMtm) * 100) / 100,
      totalAllTimeNetPnl: Math.round((totalAllTimeRealized + totalOpenMtm) * 100) / 100,
      intervalMs: this.defaultIntervalMs,
      minIgnitionScore: this.defaultMinIgnitionScore,
      tradeMinScore: this.tradeMinScore,
      quantFastTrackScore: this.quantFastTrackScore,
      items
    }
  }
}
