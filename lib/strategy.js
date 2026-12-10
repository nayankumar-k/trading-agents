// Multi-factor intraday strategy engine (`Sniper-Pattern-v3`) + legacy crossover mode.
// Core signals: EMA 20/50, Supertrend(10,3), ADX(+DI/-DI), RSI(14), ATR(14),
// internal BB squeeze width, 15m/1h HTF alignment, and Pivot/PDH/PDL clearance.

import {
  ema, rsi, atr, atrPercentile, adx, bollinger, supertrend,
  sessionKeyLevels, resampleBars, toFiniteArray
} from './ta.js'
import { detectPatternAt, buildTradePlan, detectArmedSetup, detectEarlyTrigger, detectMarketStructure } from './patterns.js'

export function withIndicators(bars, params = {}) {
  const list = bars || []
  const fastPeriod = Number(params.fastEma) || 20
  const slowPeriod = Number(params.slowEma) || 50
  const rsiPeriod = Number(params.rsiPeriod) || 14
  const adxPeriod = Number(params.adxPeriod) || 14
  const stPeriod = Number(params.supertrendPeriod) || 10
  const stMult = Number(params.supertrendMult) || 2.2

  const closes = toFiniteArray(list.map((b) => (Number(b.close) > 0 ? b.close : NaN)))
  const emaF = ema(closes, fastPeriod)
  const emaS = ema(closes, slowPeriod)
  const r = rsi(closes, rsiPeriod)
  const a = atr(list, 14)
  const atrPct = atrPercentile(a, 100)
  const st = supertrend(list, stPeriod, stMult)
  const dx = adx(list, adxPeriod)
  const bb = bollinger(closes, 20, 2)

  return list.map((b, i) => {
    const close = Number(b.close)
    const e20 = emaF[i]
    const e50 = emaS[i]
    const a14 = a[i]
    const bbW = Number.isFinite(bb.upper[i]) && Number.isFinite(bb.lower[i]) && bb.middle[i] > 0
      ? ((bb.upper[i] - bb.lower[i]) / bb.middle[i]) * 100
      : NaN
    const prevE20 = i >= 3 ? emaF[i - 3] : NaN
    const ema20Slope = Number.isFinite(e20) && Number.isFinite(prevE20) && prevE20 > 0
      ? ((e20 - prevE20) / prevE20) * 100
      : NaN
    const emaSpreadAtr = Number.isFinite(e20) && Number.isFinite(e50) && Number.isFinite(a14) && a14 > 0
      ? (e20 - e50) / a14
      : NaN
    const distFromEma20Atr = Number.isFinite(e20) && Number.isFinite(a14) && a14 > 0
      ? (close - e20) / a14
      : NaN

    return {
      t: b.t,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
      isClosed: b.isClosed !== false,
      ema20: e20,
      ema50: e50,
      supertrend: st.line[i],
      supertrendDir: st.dir[i],
      rsi: r[i],
      atr: a14,
      atrPctRank: atrPct[i],
      adx: dx.adx[i],
      plusDi: dx.plusDi[i],
      minusDi: dx.minusDi[i],
      bbWidth: bbW,
      ema20Slope,
      emaSpreadAtr,
      distFromEma20Atr
    }
  })
}

function htfTrend(bars, minutes, params) {
  const resampled = resampleBars(bars, minutes)
  if (resampled.length < 25) return { trend: 'neutral', bars: resampled.length, ema20: NaN, ema50: NaN }
  const closes = toFiniteArray(resampled.map((b) => b.close))
  const fast = Math.min(Number(params.fastEma) || 20, Math.max(5, Math.floor(resampled.length * 0.4)))
  const slow = Math.min(Number(params.slowEma) || 50, Math.max(10, Math.floor(resampled.length * 0.75)))
  const ef = ema(closes, fast)
  const es = ema(closes, slow)
  let idx = resampled.length - 1
  if (resampled.length >= 2 && resampled[idx].isClosed === false) idx--
  const c = closes[idx]
  const f = ef[idx]
  const s = es[idx]
  let trend = 'neutral'
  if (Number.isFinite(f) && Number.isFinite(s)) {
    if (f > s && c >= f * 0.999) trend = 'bullish'
    else if (f < s && c <= f * 1.001) trend = 'bearish'
  }
  return { trend, bars: resampled.length, ema20: f, ema50: s }
}

export function classifyRegime(row, params = {}) {
  if (!row) return 'UNKNOWN'
  const minAdx = Number(params.minAdx) || 18
  const maxExt = Number(params.maxExtensionAtr) || 1.8
  const adxVal = Number(row.adx)
  const ext = Math.abs(Number(row.distFromEma20Atr))
  const rsiVal = Number(row.rsi)
  if (Number.isFinite(ext) && ext > maxExt) return 'OVEREXTENDED'
  if (Number.isFinite(row.atrPctRank) && row.atrPctRank >= 92 && Number.isFinite(row.bbWidth) && row.bbWidth >= 1.8) return 'HIGH_VOLATILITY'
  if (Number.isFinite(rsiVal) && (rsiVal >= 72 || rsiVal <= 28)) return 'OVEREXTENDED'
  if (Number.isFinite(row.bbWidth) && row.bbWidth < 0.35 && (!Number.isFinite(adxVal) || adxVal < minAdx)) return 'LOW_VOL_SQUEEZE'
  if (Number.isFinite(adxVal) && adxVal < minAdx) return 'RANGING_CHOP'
  if (Number.isFinite(row.ema20) && Number.isFinite(row.ema50)) {
    if (row.ema20 > row.ema50) return 'TRENDING_UP'
    if (row.ema20 < row.ema50) return 'TRENDING_DOWN'
  }
  return 'NEUTRAL'
}

function nearestBarrierInfo(dir, close, atrVal, keyLevels) {
  if (!keyLevels || !(atrVal > 0)) return { ok: true, label: 'No barrier', distAtr: null }
  const isLong = dir === 'long'
  const barriers = isLong
    ? [
        { name: 'PDH', price: keyLevels.pdh },
        { name: 'R1', price: keyLevels.r1 },
        { name: 'R2', price: keyLevels.r2 }
      ]
    : [
        { name: 'PDL', price: keyLevels.pdl },
        { name: 'S1', price: keyLevels.s1 },
        { name: 'S2', price: keyLevels.s2 }
      ]
  let closest = null
  for (const b of barriers) {
    if (!Number.isFinite(b.price)) continue
    const gap = isLong ? b.price - close : close - b.price
    if (gap > 0 && (!closest || gap < closest.gap)) {
      closest = { ...b, gap, distAtr: gap / atrVal }
    }
  }
  if (!closest) return { ok: true, hardBlocked: false, label: 'Clear sky', distAtr: null }
  // Require >= 0.5 ATR ideal room; hard-block if < 0.35 ATR directly into daily S1/R1/PDL/PDH
  return {
    ok: closest.distAtr >= 0.5,
    hardBlocked: closest.distAtr < 0.35,
    label: `${closest.distAtr.toFixed(2)} ATR to ${closest.name}`,
    barrier: closest.name,
    distAtr: closest.distAtr
  }
}

function scoreDirection(dir, row, prevRow, htf15, htf60, params, quality, riskCfg, chargesCfg, keyLevels, detectedPattern) {
  const isLong = dir === 'long'
  const checks = []
  let score = 0
  let hardBlocked = false

  const close = Number(row.close)
  const open = Number(row.open)
  const high = Number(row.high)
  const low = Number(row.low)
  const ema20 = Number(row.ema20)
  const ema50 = Number(row.ema50)
  const stDir = Number(row.supertrendDir)
  const rsiVal = Number(row.rsi)
  const adxVal = Number(row.adx)
  const atrVal = Number(row.atr)
  const distAtr = Number(row.distFromEma20Atr)

  // 1) Trend alignment (20 pts) — Hard Gate (bypassed for confirmed FAST_REVERSAL when price & Supertrend & DI flipped)
  const isFastRev = detectedPattern?.pattern === (isLong ? 'FAST_REVERSAL_LONG' : 'FAST_REVERSAL_SHORT')
  const trendOk = isLong ? (ema20 > ema50 && close > ema20) : (ema20 < ema50 && close < ema20)
  const fastRevTrendOk = isFastRev && (isLong ? (close > ema20 && stDir === 1) : (close < ema20 && stDir === -1))
  const slopeOk = Number.isFinite(row.ema20Slope) ? (isLong ? row.ema20Slope > 0 : row.ema20Slope < 0) : true
  checks.push({
    id: 'trend',
    label: isLong ? 'EMA20 > EMA50 & price above' : 'EMA20 < EMA50 & price below',
    passed: trendOk || fastRevTrendOk,
    hard: !fastRevTrendOk,
    value: Number.isFinite(ema20) && Number.isFinite(ema50) ? `${ema20.toFixed(2)} / ${ema50.toFixed(2)}${fastRevTrendOk && !trendOk ? ' (Fast Rev)' : ''}` : '—',
    threshold: isLong ? 'Bull stack' : 'Bear stack'
  })
  if (!trendOk && !fastRevTrendOk) hardBlocked = true
  else score += trendOk ? (slopeOk ? 20 : 14) : 14

  // 2) Higher Timeframe 15m/1h alignment + DI Dominance
  const useHtf = params.htfFilter !== false && htf15.bars >= 25 && (params.requireHtfAlignment ? true : htf15.trend !== 'neutral')
  const htfMatch = isLong ? htf15.trend === 'bullish' : htf15.trend === 'bearish'
  const htf60Match = htf60.trend === 'neutral' || (isLong ? htf60.trend === 'bullish' : htf60.trend === 'bearish')
  const htfPass = !useHtf || htfMatch
  const diDiff = Number.isFinite(row.plusDi) && Number.isFinite(row.minusDi)
    ? (isLong ? row.plusDi - row.minusDi : row.minusDi - row.plusDi)
    : 5
  const diStrong = diDiff >= 3

  // 2b) Supertrend Alignment (14 pts) — bypassed if EMA stack + 15m/1h HTF + DI strongly confirm morning reversal
  const stKnown = stDir === 1 || stDir === -1
  const stOk = !stKnown || (isLong ? stDir === 1 : stDir === -1)
  const stBypass = trendOk && htfMatch && htf60Match && diStrong
  checks.push({
    id: 'supertrend',
    label: 'Supertrend direction',
    passed: stOk || stBypass,
    hard: stKnown && !stBypass,
    value: stKnown ? `${stDir === 1 ? 'BULL' : 'BEAR'} @ ${Number(row.supertrend).toFixed(2)}${!stOk && stBypass ? ' (HTF override)' : ''}` : 'warming up',
    threshold: isLong ? 'BULL (+1)' : 'BEAR (-1)'
  })
  if (stKnown && !stOk && !stBypass) hardBlocked = true
  else if (stOk) score += 14
  else if (stBypass) score += 8

  // 3) Higher Timeframe 15m/1h alignment (15 pts) — Hard Gate unless Fast Reversal override
  const htfOverride = isFastRev && fastRevTrendOk && diStrong
  checks.push({
    id: 'htf',
    label: '15m / 1h HTF alignment',
    passed: (htfPass && htf60Match) || htfOverride,
    hard: useHtf && !htfOverride,
    value: `HTF:${htf15.trend} · 1h:${htf60.trend}${htfOverride && !htfPass ? ' (Rev override)' : ''}`,
    threshold: isLong ? 'bullish' : 'bearish'
  })
  if (!htfPass && !htfOverride) hardBlocked = true
  else if (htfMatch) score += htf60Match ? 15 : 10
  else score += 6

  // 4) ADX Trend Strength / Anti-Chop Gate (14 pts)
  const minAdx = Number(params.minAdx) || 18
  const adxFinite = Number.isFinite(adxVal)
  const diMatch = !Number.isFinite(row.plusDi) || !Number.isFinite(row.minusDi)
    ? true
    : (isLong ? row.plusDi > row.minusDi : row.minusDi > row.plusDi)
  const adxOk = !adxFinite || (adxVal >= minAdx && (adxVal >= 22 || diStrong))
  checks.push({
    id: 'adx',
    label: 'Trend strength (ADX & DI)',
    passed: adxOk && diMatch,
    hard: adxFinite,
    value: adxFinite ? `ADX ${adxVal.toFixed(1)} (+DI ${Number(row.plusDi).toFixed(0)} / -DI ${Number(row.minusDi).toFixed(0)})` : 'warming up',
    threshold: `ADX >= ${minAdx}`
  })
  if (adxFinite && !adxOk) hardBlocked = true
  if (adxOk && diMatch) score += adxFinite && adxVal >= 24 ? 14 : 11

  // 5) RSI(14) Sweet Spot (14 pts)
  const minR = isLong ? (Number(params.minRsiLong) || 45) : (Number(params.minRsiShort) || 32)
  const maxR = isLong ? (Number(params.maxRsiLong) || 68) : (Number(params.maxRsiShort) || 55)
  const rsiFinite = Number.isFinite(rsiVal)
  const rsiOk = !rsiFinite || (rsiVal >= minR && rsiVal <= maxR)
  checks.push({
    id: 'rsi',
    label: 'RSI (14) momentum zone',
    passed: rsiOk,
    hard: rsiFinite,
    value: rsiFinite ? `RSI ${rsiVal.toFixed(1)}` : '—',
    threshold: `${minR}–${maxR}`
  })
  if (rsiFinite && !rsiOk) hardBlocked = true
  else if (rsiFinite) {
    const mid = (minR + maxR) / 2
    const distMid = Math.abs(rsiVal - mid) / ((maxR - minR) / 2)
    score += Math.round(14 * Math.max(0.45, 1 - distMid * 0.5))
  }

  // 6) Anti-Chase Mean Extension Gate (10 pts)
  const baseExt = Number(params.maxExtensionAtr) || 1.8
  const maxExt = isFastRev ? baseExt + 0.6 : baseExt
  const signedExt = isLong ? distAtr : -distAtr
  const extFinite = Number.isFinite(signedExt)
  const extOk = !extFinite || (signedExt >= 0 && signedExt <= maxExt)
  checks.push({
    id: 'extension',
    label: 'Distance from EMA20 (anti-chase)',
    passed: extOk,
    hard: extFinite,
    value: extFinite ? `${signedExt.toFixed(2)} ATR` : '—',
    threshold: `0.0–${maxExt} ATR`
  })
  if (extFinite && !extOk) hardBlocked = true
  else if (extFinite) score += signedExt <= 0.9 ? 10 : 6

  // 7) Key Level Clearance (PDH / PDL / R1 / S1) + Candle Quality (7 pts)
  const barrier = nearestBarrierInfo(dir, close, atrVal, keyLevels)
  const range = high - low
  const closePos = range > 0 ? (close - low) / range : 0.5
  const candleOk = range > 0 && (isLong ? (close >= open && closePos >= 0.52) : (close <= open && closePos <= 0.48))
  checks.push({
    id: 'levels',
    label: 'Pivot / PDH-PDL room & candle',
    passed: !barrier.hardBlocked && barrier.ok && candleOk,
    hard: barrier.hardBlocked,
    value: `${barrier.label} · pos ${(closePos * 100).toFixed(0)}%`,
    threshold: '>= 0.35 ATR room'
  })
  if (barrier.hardBlocked) hardBlocked = true
  else if (barrier.ok) score += candleOk ? 7 : 4

  // 9) Cost-to-Target Viability Check (Hard Gate — protects against brokerage/tax drag)
  const stopMult = Number(riskCfg?.stopAtrMult) || 2.0
  const minStopPct = Number(riskCfg?.minStopPct) || 0.45
  const tpMult = Number(riskCfg?.takeProfitRMult) || 2.5
  const minFeeMult = Number(params.minRewardToFeeMult) || 4.5
  const slDist = Number.isFinite(atrVal) && atrVal > 0 ? Math.max(atrVal * stopMult, (close * minStopPct) / 100) : (close * 0.01)
  const tpPct = ((slDist * tpMult) / close) * 100
  const exPct = Number(chargesCfg?.exchangePct) || 0.05
  const sttPct = Number(chargesCfg?.sttPct) || 0.025
  const gstPct = Number(chargesCfg?.gstPct) || 18
  const estChargePct = (exPct * 2 + sttPct) * (1 + gstPct / 100)
  const netRewardRatio = estChargePct > 0 ? tpPct / estChargePct : 99
  const costOk = netRewardRatio >= minFeeMult
  checks.push({
    id: 'cost',
    label: 'Target vs brokerage/tax drag',
    passed: costOk,
    hard: true,
    value: `TP +${tpPct.toFixed(2)}% (${netRewardRatio.toFixed(1)}x fee)`,
    threshold: `>= ${minFeeMult}x fees`
  })
  if (!costOk) hardBlocked = true

  // 10) Sniper Chart Pattern Gate (Hard Gate when requirePattern=true)
  const reqPat = params.requirePattern !== false
  const patMatch = detectedPattern && detectedPattern.direction === dir
  checks.push({
    id: 'pattern',
    label: 'Chart pattern confirmation',
    passed: Boolean(patMatch),
    hard: reqPat,
    value: patMatch ? detectedPattern.label : 'No pattern visible',
    threshold: reqPat ? 'Pattern required' : 'Optional'
  })
  if (reqPat && !patMatch) hardBlocked = true
  else if (patMatch) score = Math.min(100, score + (reqPat ? 6 : 10))

  // 11) Data quality gate
  const qScore = quality?.qualityScore ?? 100
  const dataOk = !quality?.isStale && !quality?.frozen && qScore >= 50
  checks.push({
    id: 'data',
    label: 'Data integrity & feed freshness',
    passed: dataOk,
    hard: true,
    value: quality ? `Quality ${qScore}/100${quality.isStale ? ' (stale)' : ''}` : 'OK',
    threshold: 'Fresh >= 50'
  })
  if (!dataOk) hardBlocked = true

  return {
    direction: dir,
    score: Math.max(0, Math.min(100, score)),
    hardBlocked,
    passedAll: !hardBlocked && score >= (Number(params.minScore) || 74),
    nearestLevel: barrier.label,
    checks
  }
}

export function evaluateSetup(bars, params = {}, position = null, context = {}) {
  const rows = Array.isArray(bars) && bars[0] && 'ema20' in bars[0] ? bars : withIndicators(bars, params)
  if (!rows.length) {
    return {
      entry: null, exit: null, verdict: 'NO_DATA', directionBias: 'neutral',
      score: 0, longScore: 0, shortScore: 0, regime: 'UNKNOWN',
      htf15mTrend: 'neutral', htf1hTrend: 'neutral', keyLevels: null,
      checks: [], summary: 'Waiting for bars'
    }
  }

  const requireClosed = params.requireClosedBar !== false
  let evalIdx = rows.length - 1
  let usedClosedBar = rows[evalIdx].isClosed !== false
  if (requireClosed && rows.length >= 3 && rows[evalIdx].isClosed === false) {
    evalIdx = rows.length - 2
    usedClosedBar = rows[evalIdx].isClosed !== false
  }
  const row = rows[evalIdx]
  const prevRow = evalIdx > 0 ? rows[evalIdx - 1] : null
  const keyLevels = context.keyLevels || sessionKeyLevels(rows.slice(0, evalIdx + 1))

  const usable = [row.ema20, row.ema50, row.close].every((v) => Number.isFinite(v))
  if (!usable) {
    return {
      entry: null, exit: null, verdict: 'WARMING_UP', directionBias: 'neutral',
      score: 0, longScore: 0, shortScore: 0, regime: 'WARMING_UP',
      htf15mTrend: 'neutral', htf1hTrend: 'neutral', keyLevels,
      evalBarTime: row.t, usedClosedBar, checks: [], summary: 'Warming up indicators'
    }
  }

  const regime = classifyRegime(row, params)
  const structure = detectMarketStructure(rows.slice(0, evalIdx + 1))
  const htf15 = htfTrend(rows.slice(0, evalIdx + 1), Number(params.htfIntervalMin) || 60, params)
  const htf60 = htfTrend(rows.slice(0, evalIdx + 1), 60, params)
  const detectedPattern = detectPatternAt(rows, evalIdx, params)
  const tradePlan = buildTradePlan(rows, evalIdx, detectedPattern, params, context.risk, context.charges)

  const status = position ? position.status : null
  if (status === 'long' || status === 'short') {
    const confirmN = Math.max(1, Number(params.exitConfirmBars) || 99)
    const recentClosed = rows.slice(Math.max(0, evalIdx - confirmN + 1), evalIdx + 1)
    const stKnown = Number.isFinite(row.supertrendDir) && row.supertrendDir !== 0
    const stAgainst = stKnown && (status === 'long' ? row.supertrendDir === -1 : row.supertrendDir === 1)
    const freshCross = prevRow && Number.isFinite(prevRow.ema20) && Number.isFinite(prevRow.ema50)
      ? (status === 'long' ? (prevRow.ema20 >= prevRow.ema50 && row.ema20 < row.ema50) : (prevRow.ema20 <= prevRow.ema50 && row.ema20 > row.ema50))
      : false
    const stackAgainst = status === 'long' ? row.ema20 < row.ema50 : row.ema20 > row.ema50
    const allowEarlyTrendExit = params.allowEmaCrossExit !== false
    // Require Supertrend confirmation (when available) so brief EMA20/50 touch pullbacks do not force EARLY_EXIT
    const crossAgainst = allowEarlyTrendExit && ((freshCross && (!stKnown || stAgainst)) || (stackAgainst && (!stKnown || stAgainst)))
    const allBeyondFast = allowEarlyTrendExit && confirmN < 50 && recentClosed.length >= confirmN && recentClosed.every((r) =>
      status === 'long' ? Number(r.close) < Number(r.ema20) : Number(r.close) > Number(r.ema20)
    )
    const notSameEntryBar = !position.entryAt || (Date.parse(row.t) > Date.parse(position.entryAt))
    const exitTriggered = notSameEntryBar && (crossAgainst || (allBeyondFast && stAgainst))

    const sideEval = scoreDirection(
      status, row, prevRow, htf15, htf60, params,
      context.quality, context.risk, context.charges, keyLevels, detectedPattern
    )

    if (exitTriggered) {
      const reason = crossAgainst ? 'EMA_CROSS_EXIT' : 'TREND_BREAK_EXIT'
      return {
        entry: null,
        exit: { ...row, reason },
        verdict: 'EXIT',
        directionBias: status,
        score: sideEval.score,
        longScore: status === 'long' ? sideEval.score : 0,
        shortScore: status === 'short' ? sideEval.score : 0,
        regime,
        htf15mTrend: htf15.trend,
        htf1hTrend: htf60.trend,
        keyLevels,
        evalBarTime: row.t,
        usedClosedBar,
        checks: sideEval.checks,
        summary: `Exit ${status.toUpperCase()}: EMA20 crossed EMA50 against position`
      }
    }

    return {
      entry: null,
      exit: null,
      verdict: 'HOLD_POSITION',
      directionBias: status,
      score: sideEval.score,
      longScore: status === 'long' ? sideEval.score : 0,
      shortScore: status === 'short' ? sideEval.score : 0,
      regime,
      htf15mTrend: htf15.trend,
      htf1hTrend: htf60.trend,
      keyLevels,
      evalBarTime: row.t,
      usedClosedBar,
      checks: sideEval.checks,
      summary: `Holding ${status.toUpperCase()} · trend intact (${regime})`
    }
  }

  const longEval = scoreDirection('long', row, prevRow, htf15, htf60, params, context.quality, context.risk, context.charges, keyLevels, detectedPattern)
  const shortEval = params.allowShorts
    ? scoreDirection('short', row, prevRow, htf15, htf60, params, context.quality, context.risk, context.charges, keyLevels, detectedPattern)
    : { direction: 'short', score: 0, hardBlocked: true, passedAll: false, checks: [] }

  const primary = !params.allowShorts || longEval.score >= shortEval.score ? longEval : shortEval
  const minScore = Number(params.minScore) || 74

  if (longEval.passedAll && (!params.allowShorts || longEval.score >= shortEval.score)) {
    return {
      entry: { ...row, direction: 'long', score: longEval.score, regime, nearestLevel: longEval.nearestLevel, pattern: detectedPattern?.pattern, patternLabel: detectedPattern?.label },
      exit: null,
      verdict: 'ENTER_LONG',
      directionBias: 'long',
      score: longEval.score,
      longScore: longEval.score,
      shortScore: shortEval.score,
      regime,
      structure,
      htf15mTrend: htf15.trend,
      htf1hTrend: htf60.trend,
      keyLevels,
      detectedPattern,
      tradePlan,
      evalBarTime: row.t,
      usedClosedBar,
      checks: longEval.checks,
      summary: `${detectedPattern?.label || 'LONG'} (${longEval.score}/100) · Entry ${tradePlan?.entryZoneLow?.toFixed(2)}–${tradePlan?.entryZoneHigh?.toFixed(2)}`
    }
  }

  if (params.allowShorts && shortEval.passedAll) {
    return {
      entry: { ...row, direction: 'short', score: shortEval.score, regime, nearestLevel: shortEval.nearestLevel, pattern: detectedPattern?.pattern, patternLabel: detectedPattern?.label },
      exit: null,
      verdict: 'ENTER_SHORT',
      directionBias: 'short',
      score: shortEval.score,
      longScore: longEval.score,
      shortScore: shortEval.score,
      regime,
      structure,
      htf15mTrend: htf15.trend,
      htf1hTrend: htf60.trend,
      keyLevels,
      detectedPattern,
      tradePlan,
      evalBarTime: row.t,
      usedClosedBar,
      checks: shortEval.checks,
      summary: `${detectedPattern?.label || 'SHORT'} (${shortEval.score}/100) · Entry ${tradePlan?.entryZoneLow?.toFixed(2)}–${tradePlan?.entryZoneHigh?.toFixed(2)}`
    }
  }

  const failedHard = primary.checks.filter((c) => !c.passed && c.hard).map((c) => c.label)
  const failedHardNonPattern = primary.checks.filter((c) => !c.passed && c.hard && c.id !== 'pattern')

  // Stage 1 & 2 Early Momentum Capture: if macro/fee/data gates pass and setup is ARMED,
  // fire early on 5m reversal inside 15m zone or live breakout past triggerPrice + buffer!
  let armedSetup = null
  if (failedHardNonPattern.length === 0) {
    armedSetup = detectArmedSetup(rows, evalIdx, params, context.risk, context.charges, context.liveBar)
    if (armedSetup) {
      const early = detectEarlyTrigger(context.rows5m, armedSetup, context.liveBar, context.earlyTrigger)
      if (early?.triggered) {
        const triggerBar = early.bar || row
        const mergedPlan = {
          ...(tradePlan || {}),
          hasPattern: true,
          pattern: early.pattern,
          patternLabel: early.label,
          direction: armedSetup.direction,
          triggerPrice: armedSetup.triggerPrice,
          triggerKind: early.triggerKind,
          entryZoneLow: armedSetup.entryZoneLow,
          entryZoneHigh: armedSetup.entryZoneHigh,
          stopLoss: armedSetup.stopLoss,
          target1: armedSetup.target1,
          target2: armedSetup.target2,
          rewardToFee: armedSetup.rewardToFee,
          zoneStatus: 'IN_ENTRY_ZONE'
        }
        return {
          entry: {
            ...row,
            t: triggerBar.t || row.t,
            close: Number(early.price || triggerBar.close || row.close),
            direction: armedSetup.direction,
            score: Math.max(primary.score, Number(params.minScore) || 74),
            regime,
            nearestLevel: primary.nearestLevel,
            pattern: early.pattern,
            patternLabel: early.label,
            triggerKind: early.triggerKind
          },
          exit: null,
          verdict: `ENTER_${armedSetup.direction.toUpperCase()}`,
          directionBias: armedSetup.direction,
          score: Math.max(primary.score, Number(params.minScore) || 74),
          longScore: armedSetup.direction === 'long' ? Math.max(longEval.score, 75) : longEval.score,
          shortScore: armedSetup.direction === 'short' ? Math.max(shortEval.score, 75) : shortEval.score,
          regime,
          structure,
          htf15mTrend: htf15.trend,
          htf1hTrend: htf60.trend,
          keyLevels,
          detectedPattern: { pattern: early.pattern, label: early.label, direction: armedSetup.direction },
          armedSetup,
          tradePlan: mergedPlan,
          evalBarTime: row.t,
          usedClosedBar,
          checks: primary.checks,
          summary: `${early.label} (${early.triggerKind}) @ ${Number(early.price).toFixed(2)}`
        }
      }

      // Setup is ARMED — waiting for triggerPrice or 5m reversal
      const armedPlan = {
        ...(tradePlan || {}),
        direction: armedSetup.direction,
        triggerPrice: armedSetup.triggerPrice,
        triggerReason: armedSetup.triggerReason,
        entryZoneLow: armedSetup.entryZoneLow,
        entryZoneHigh: armedSetup.entryZoneHigh,
        stopLoss: armedSetup.stopLoss,
        target1: armedSetup.target1,
        target2: armedSetup.target2,
        rewardToFee: armedSetup.rewardToFee,
        zoneStatus: 'ARMED_WATCH'
      }
      return {
        entry: null,
        exit: null,
        verdict: 'ARMED',
        directionBias: armedSetup.direction,
        score: primary.score,
        longScore: longEval.score,
        shortScore: shortEval.score,
        regime,
        structure,
        htf15mTrend: htf15.trend,
        htf1hTrend: htf60.trend,
        keyLevels,
        detectedPattern: null,
        armedSetup,
        tradePlan: armedPlan,
        evalBarTime: row.t,
        usedClosedBar,
        checks: primary.checks,
        summary: `ARMED ${armedSetup.direction.toUpperCase()} (${armedSetup.label}): ${armedSetup.triggerReason}`
      }
    }
  }

  const verdict = failedHard.length ? 'BLOCKED' : 'WAIT'
  const summary = failedHard.length
    ? `${verdict} (${primary.score}/100 ${primary.direction.toUpperCase()}): ${failedHard[0]}`
    : `WAIT (${primary.score}/${minScore} needed) · ${regime}`

  return {
    entry: null,
    exit: null,
    verdict,
    directionBias: primary.direction,
    score: primary.score,
    longScore: longEval.score,
    shortScore: shortEval.score,
    regime,
    structure,
    htf15mTrend: htf15.trend,
    htf1hTrend: htf60.trend,
    keyLevels,
    detectedPattern,
    armedSetup: null,
    tradePlan,
    evalBarTime: row.t,
    usedClosedBar,
    checks: primary.checks,
    summary
  }
}

// Backwards-compatible wrapper used by existing unit tests and callers.
export function analyze(rows, params = {}, position = null, context = {}) {
  if (params.mode === 'multifactor') {
    return evaluateSetup(rows, params, position, context)
  }
  const entry = null
  const exit = null
  const last = rows[rows.length - 1]
  if (!last) return { entry, exit }
  const { ema20, ema50, close } = last
  const usable = [ema20, ema50, close].every((v) => Number.isFinite(v))
  if (!usable) return { entry, exit }
  const status = position ? position.status : null
  const up = ema20 > ema50
  const aboveFast = close > ema20
  const down = ema20 < ema50
  const belowFast = close < ema20
  if (params.allowShorts) {
    if (status === 'long') {
      if (down || belowFast) return { entry: null, exit: last }
    } else if (status === 'short') {
      if (up || aboveFast) return { entry: null, exit: last }
    }
    if (status === null) {
      if (up && aboveFast) return { entry: { ...last, direction: 'long' }, exit: null }
      if (down && belowFast) return { entry: { ...last, direction: 'short' }, exit: null }
    }
    return { entry: null, exit: null }
  }
  if (up && aboveFast) return { entry: { ...last, direction: 'long' }, exit: null }
  if (position && (down || belowFast)) return { entry: null, exit: last }
  return { entry: null, exit: null }
}
