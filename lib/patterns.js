// Chart pattern recognition + Sniper Entry Range / Zone Planner.
// Recognizes high-edge intraday price-action patterns on OHLCV + indicator rows
// and builds color-coded Entry Zone, Stop Loss, Target 1 (BE), and Target 2 levels.

function candleStats(b) {
  const o = Number(b.open), h = Number(b.high), l = Number(b.low), c = Number(b.close)
  const rng = Math.max(h - l, 1e-9)
  const body = Math.abs(c - o)
  return {
    o, h, l, c, rng, body,
    bodyPct: body / rng,
    lwPct: (Math.min(o, c) - l) / rng,
    uwPct: (h - Math.max(o, c)) / rng,
    isBull: c >= o,
    isBear: c < o
  }
}

export const INDEX_OPTION_META = {
  NIFTY50: { step: 50, lotSize: 75 },
  BANKNIFTY: { step: 100, lotSize: 30 },
  NIFTY_IT: { step: 100, lotSize: 25 },
  FINNIFTY: { step: 50, lotSize: 65 }
}

/**
 * Return option strike step & lot size for an index symbol (with optional config override).
 */
export function getIndexOptionMeta(symbol, symCfg = null) {
  if (symCfg?.optionLotSize && symCfg?.optionStep) {
    return { step: Number(symCfg.optionStep), lotSize: Number(symCfg.optionLotSize) }
  }
  return INDEX_OPTION_META[String(symbol || '').toUpperCase()] || null
}

export function formatOptionHint(symbol, direction, spotPrice, symCfg = null) {
  const px = Number(spotPrice)
  if (!Number.isFinite(px) || px <= 0) return null
  const meta = getIndexOptionMeta(symbol, symCfg)
  if (!meta) return null
  const isLong = direction !== 'short'
  const atm = Math.round(px / meta.step) * meta.step
  return `${atm.toLocaleString('en-IN')} ${isLong ? 'CE' : 'PE'} (ATM)`
}

// Estimate ATM/OTM index option premiums, lot affordability from remaining wallet cash,
// and multi-level Option P&L + Wallet projections across SL, Entry, Live, T1 (BE), and T2.
export function computeOptionPlan({
  symbol,
  symCfg = null,
  direction = 'long',
  spotEntry,
  currentSpot = null,
  stopLoss,
  target1,
  target2,
  atr,
  walletEquity = 20000,
  utilizedCapital = 0,
  remainingCash = 20000,
  capitalUsedActual = null,
  qtyActual = null
} = {}) {
  const meta = getIndexOptionMeta(symbol, symCfg)
  if (!meta) return null

  const spot = Number(spotEntry)
  if (!Number.isFinite(spot) || spot <= 0) return null

  const { step, lotSize } = meta
  const isLong = direction !== 'short'
  const optType = isLong ? 'CE' : 'PE'
  const atmStrike = Math.round(spot / step) * step
  const atrVal = Number.isFinite(Number(atr)) && Number(atr) > 0 ? Number(atr) : spot * 0.003
  const baseAtmPrem = Math.max(spot * 0.0045, atrVal * 2.1)

  const strikeConfigs = [
    { offsetSteps: 0, label: 'ATM', mult: 1.0, delta: 0.50 },
    { offsetSteps: 1, label: '+1 OTM', mult: 0.72, delta: 0.37 },
    { offsetSteps: 2, label: '+2 OTM', mult: 0.48, delta: 0.25 },
    { offsetSteps: 3, label: '+3 OTM', mult: 0.32, delta: 0.17 }
  ]

  const strikes = strikeConfigs.map((sc) => {
    const strike = isLong ? atmStrike + sc.offsetSteps * step : atmStrike - sc.offsetSteps * step
    const estPremium = Math.max(15, Math.round(baseAtmPrem * sc.mult))
    const lotCost = estPremium * lotSize
    const maxLots = Math.floor(Math.max(0, remainingCash) / lotCost)
    const canAffordLot = maxLots >= 1
    const utilizedIf1Lot = canAffordLot ? lotCost : Math.min(Math.max(0, remainingCash), lotCost)
    const shortfall = canAffordLot ? 0 : Math.max(0, lotCost - Math.max(0, remainingCash))
    return {
      strike,
      strikeName: `${strike.toLocaleString('en-IN')} ${optType} (${sc.label})`,
      tag: sc.label,
      delta: sc.delta,
      lotSize,
      estPremium,
      lotCost,
      maxLots,
      canAffordLot,
      utilizedInr: Math.round(canAffordLot ? maxLots * lotCost : utilizedIf1Lot),
      oneLotUsedInr: Math.round(lotCost),
      shortfallInr: Math.round(shortfall),
      remainingAfterInr: Math.round(Math.max(0, remainingCash - lotCost))
    }
  })

  // Primary strike used for multi-level table: first affordable whole lot, else ATM scaled to capitalUsedActual / remainingCash
  const bestAffordable = strikes.find((st) => st.canAffordLot) || strikes[0]
  const capitalUsed = Number.isFinite(Number(capitalUsedActual)) && Number(capitalUsedActual) > 0
    ? Number(capitalUsedActual)
    : bestAffordable.oneLotUsedInr
  const estUnits = capitalUsed > 0 && bestAffordable.estPremium > 0
    ? capitalUsed / bestAffordable.estPremium
    : (Number(qtyActual) || 1)
  const remainingAfter = Number.isFinite(Number(capitalUsedActual))
    ? Math.max(0, remainingCash)
    : Math.max(0, remainingCash - capitalUsed)

  const projectAtSpot = (name, levelSpot) => {
    const px = Number(levelSpot)
    if (!Number.isFinite(px)) return null
    const spotMove = isLong ? (px - spot) : (spot - px)
    const premChange = spotMove * bestAffordable.delta
    const estPrem = Math.max(2, Math.round((bestAffordable.estPremium + premChange) * 10) / 10)
    const valueInr = Math.round(estPrem * estUnits)
    const pnlInr = Math.round(valueInr - capitalUsed)
    const pnlPct = capitalUsed > 0 ? Math.round((pnlInr / capitalUsed) * 1000) / 10 : 0
    return {
      name,
      spotPrice: px,
      estPremium: estPrem,
      positionValueInr: valueInr,
      pnlInr,
      pnlPct,
      walletAtLevel: Math.round(walletEquity + pnlInr)
    }
  }

  const levels = [
    projectAtSpot('Stop Loss (SL)', stopLoss),
    projectAtSpot('Entry', spot),
    currentSpot ? projectAtSpot('Live Spot', currentSpot) : null,
    projectAtSpot('T1 (Breakeven)', target1),
    projectAtSpot('T2 (Target)', target2)
  ].filter(Boolean)

  return {
    symbol: String(symbol || '').toUpperCase(),
    direction,
    optType,
    lotSize,
    recommendedStrike: bestAffordable.strikeName,
    estEntryPremium: bestAffordable.estPremium,
    capitalUsed: Math.round(capitalUsed),
    utilizedCapital: Math.round(utilizedCapital),
    freeCashBeforeTrade: Math.round(remainingCash),
    remainingCash: Math.round(remainingAfter),
    walletEquity: Math.round(walletEquity),
    utilizationPct: walletEquity > 0 ? Math.round((utilizedCapital / walletEquity) * 1000) / 10 : 0,
    strikes,
    levels
  }
}

export const PATTERN_META = {
  BULL_ENGULF_PULLBACK: { label: 'Bull Engulfing @ EMA20', shortTag: 'ENGULF', dir: 'long', desc: 'Bullish engulfing candle reversing off EMA20 pullback in uptrend.' },
  BEAR_ENGULF_PULLBACK: { label: 'Bear Engulfing @ EMA20', shortTag: 'ENGULF', dir: 'short', desc: 'Bearish engulfing candle rejecting EMA20 rally in downtrend.' },
  HAMMER_PULLBACK: { label: 'Hammer Bounce @ EMA20', shortTag: 'HAMMER', dir: 'long', desc: 'Long lower rejection wick bouncing off EMA20 dynamic support.' },
  SHOOTING_STAR_PULLBACK: { label: 'Shooting Star @ EMA20', shortTag: 'SHOOT★', dir: 'short', desc: 'Long upper rejection wick failing at EMA20 dynamic resistance.' },
  EMA20_RECLAIM: { label: 'EMA20 Pullback Reclaim', shortTag: 'RECLAIM', dir: 'long', desc: 'Strong bullish candle reclaiming prior bar high after EMA20 touch.' },
  EMA20_REJECT: { label: 'EMA20 Pullback Reject', shortTag: 'REJECT', dir: 'short', desc: 'Strong bearish candle breaking prior bar low after EMA20 touch.' },
  BB_SQUEEZE_BREAKOUT: { label: 'Bollinger Squeeze Breakout', shortTag: 'SQZ BO', dir: 'both', desc: 'Volatility compression squeeze expanding cleanly with trend & ADX momentum.' },
  SWING_BREAKOUT_LONG: { label: 'Momentum Swing Breakout (Bull)', shortTag: 'BRK UP', dir: 'long', desc: 'Strong bullish expansion candle closing cleanly above recent swing resistance.' },
  SWING_BREAKOUT_SHORT: { label: 'Momentum Swing Breakdown (Bear)', shortTag: 'BRK DN', dir: 'short', desc: 'Strong bearish expansion candle closing cleanly below recent swing support.' },
  FAST_REVERSAL_LONG: { label: 'Intraday Fast Reversal (Bull)', shortTag: 'REV UP', dir: 'long', desc: 'Supertrend + DI bull flip breaking 5-bar swing high ahead of lagging EMA cross.' },
  FAST_REVERSAL_SHORT: { label: 'Intraday Fast Reversal (Bear)', shortTag: 'REV DN', dir: 'short', desc: 'Supertrend + DI bear flip breaking 5-bar swing low ahead of lagging EMA cross.' },
  DOUBLE_BOTTOM: { label: 'Double Bottom Reversal', shortTag: 'DBL BTM', dir: 'long', desc: 'Twin swing lows with momentum shift breaking above local neckline.' },
  DOUBLE_TOP: { label: 'Double Top Reversal', shortTag: 'DBL TOP', dir: 'short', desc: 'Twin swing highs with rejection breaking below local neckline.' }
}

// Detect a sniper chart pattern at bar index `i` on indicator-enriched `rows`.
export function detectPatternAt(rows, i, opts = {}) {
  if (!rows || i < 20 || i >= rows.length) return null
  const b = rows[i]
  const p = rows[i - 1]
  const cur = candleStats(b)
  const prev = candleStats(p)
  const e20 = Number(b.ema20)
  const e50 = Number(b.ema50)
  const atrV = Number(b.atr)
  const adxV = Number(b.adx)
  const rsiV = Number(b.rsi)
  if (![e20, e50, atrV].every(Number.isFinite) || atrV <= 0) return null

  const minAdx = Number(opts.minAdx) || 18
  const maxExt = Number(opts.maxExtensionAtr) || 1.8
  const allowShorts = opts.allowShorts !== false
  const adxOk = !Number.isFinite(adxV) || adxV >= minAdx
  const stBull = b.supertrendDir === 0 || b.supertrendDir === 1
  const stBear = b.supertrendDir === 0 || b.supertrendDir === -1

  // 1) Bullish Pullback-to-EMA20 patterns
  if (e20 > e50 && stBull && adxOk && cur.c > e20 && (cur.c - e20) <= maxExt * atrV) {
    const touchedEma = cur.l <= e20 * 1.0025 || prev.l <= Number(p.ema20) * 1.0025
    const bullEngulf = prev.isBear && cur.isBull && cur.c >= prev.o && cur.o <= prev.c && cur.bodyPct >= 0.42
    const hammer = cur.lwPct >= 0.48 && cur.isBull && cur.bodyPct >= 0.18
    const reclaim = cur.isBull && cur.bodyPct >= 0.55 && cur.c > prev.h
    if (touchedEma && (!Number.isFinite(rsiV) || (rsiV >= 44 && rsiV <= 67))) {
      const key = bullEngulf ? 'BULL_ENGULF_PULLBACK' : hammer ? 'HAMMER_PULLBACK' : reclaim ? 'EMA20_RECLAIM' : null
      if (key) return { pattern: key, direction: 'long', ...PATTERN_META[key], triggerPrice: cur.c, swingRef: Math.min(cur.l, prev.l) }
    }
  }

  // 2) Bearish Pullback-to-EMA20 patterns
  if (allowShorts && e20 < e50 && stBear && adxOk && cur.c < e20 && (e20 - cur.c) <= maxExt * atrV) {
    const touchedEma = cur.h >= e20 * 0.9975 || prev.h >= Number(p.ema20) * 0.9975
    const bearEngulf = prev.isBull && cur.isBear && cur.c <= prev.o && cur.o >= prev.c && cur.bodyPct >= 0.42
    const shootStar = cur.uwPct >= 0.48 && cur.isBear && cur.bodyPct >= 0.18
    const reject = cur.isBear && cur.bodyPct >= 0.55 && cur.c < prev.l
    if (touchedEma && (!Number.isFinite(rsiV) || (rsiV >= 33 && rsiV <= 56))) {
      const key = bearEngulf ? 'BEAR_ENGULF_PULLBACK' : shootStar ? 'SHOOTING_STAR_PULLBACK' : reject ? 'EMA20_REJECT' : null
      if (key) return { pattern: key, direction: 'short', ...PATTERN_META[key], triggerPrice: cur.c, swingRef: Math.max(cur.h, prev.h) }
    }
  }

  // 3) Bollinger Squeeze Breakout (volatility compression -> strong expansion candle)
  if (i >= 40 && Number.isFinite(p.bbWidth) && Number.isFinite(b.bbWidth)) {
    const recentW = rows.slice(i - 35, i).map((r) => Number(r.bbWidth)).filter(Number.isFinite)
    if (recentW.length >= 20) {
      const sortedW = [...recentW].sort((a, z) => a - z)
      const q25 = sortedW[Math.floor(sortedW.length * 0.3)]
      const wasSqueezed = recentW.slice(-4).some((w) => w <= q25)
      if (wasSqueezed && cur.bodyPct >= 0.55) {
        const prevHigh6 = Math.max(...rows.slice(i - 6, i).map((r) => Number(r.high)))
        const prevLow6 = Math.min(...rows.slice(i - 6, i).map((r) => Number(r.low)))
        if (cur.isBull && cur.c > prevHigh6 && e20 > e50 && stBull && (!Number.isFinite(rsiV) || rsiV <= 68)) {
          return {
            pattern: 'BB_SQUEEZE_BREAKOUT',
            direction: 'long',
            label: 'Bollinger Squeeze Breakout (Bull)',
            shortTag: 'SQZ BO',
            desc: PATTERN_META.BB_SQUEEZE_BREAKOUT.desc,
            triggerPrice: prevHigh6,
            swingRef: prevLow6
          }
        }
        if (allowShorts && cur.isBear && cur.c < prevLow6 && e20 < e50 && stBear && (!Number.isFinite(rsiV) || rsiV >= 32)) {
          return {
            pattern: 'BB_SQUEEZE_BREAKOUT',
            direction: 'short',
            label: 'Bollinger Squeeze Breakout (Bear)',
            shortTag: 'SQZ BO',
            desc: PATTERN_META.BB_SQUEEZE_BREAKOUT.desc,
            triggerPrice: prevLow6,
            swingRef: prevHigh6
          }
        }
      }
    }
  }

  // 4) Double Bottom / Double Top neckline break (over 5-18 bar span with genuine bounce/drop)
  if (i >= 22) {
    const win = rows.slice(i - 18, i)
    if (cur.isBull && cur.bodyPct >= 0.45 && e20 >= e50 * 0.998 && stBull) {
      let idx1 = -1, min1 = Infinity
      for (let k = 1; k < win.length - 5; k++) {
        if (Number(win[k].low) < min1) { min1 = Number(win[k].low); idx1 = k }
      }
      if (idx1 >= 1) {
        const after = win.slice(idx1 + 3)
        let idx2Rel = -1, min2 = Infinity
        for (let k = 0; k < after.length; k++) {
          if (Number(after[k].low) < min2) { min2 = Number(after[k].low); idx2Rel = k }
        }
        const idx2 = idx1 + 3 + idx2Rel
        const between = win.slice(idx1, idx2 + 1)
        const neckline = between.length >= 3 ? Math.max(...between.map((r) => Number(r.high))) : -Infinity
        const hasBounce = (neckline - Math.max(min1, min2)) >= 0.4 * atrV
        if (idx2Rel >= 0 && hasBounce && Math.abs(min1 - min2) <= 0.45 * atrV && cur.c > neckline && prev.c <= neckline) {
          return {
            pattern: 'DOUBLE_BOTTOM',
            direction: 'long',
            ...PATTERN_META.DOUBLE_BOTTOM,
            triggerPrice: neckline,
            swingRef: Math.min(min1, min2)
          }
        }
      }
    }
    if (allowShorts && cur.isBear && cur.bodyPct >= 0.45 && e20 <= e50 * 1.002 && stBear) {
      let idx1 = -1, max1 = -Infinity
      for (let k = 1; k < win.length - 5; k++) {
        if (Number(win[k].high) > max1) { max1 = Number(win[k].high); idx1 = k }
      }
      if (idx1 >= 1) {
        const after = win.slice(idx1 + 3)
        let idx2Rel = -1, max2 = -Infinity
        for (let k = 0; k < after.length; k++) {
          if (Number(after[k].high) > max2) { max2 = Number(after[k].high); idx2Rel = k }
        }
        const idx2 = idx1 + 3 + idx2Rel
        const between = win.slice(idx1, idx2 + 1)
        const neckline = between.length >= 3 ? Math.min(...between.map((r) => Number(r.low))) : Infinity
        const hasDrop = (Math.min(max1, max2) - neckline) >= 0.4 * atrV
        if (idx2Rel >= 0 && hasDrop && Math.abs(max1 - max2) <= 0.45 * atrV && cur.c < neckline && prev.c >= neckline) {
          return {
            pattern: 'DOUBLE_TOP',
            direction: 'short',
            ...PATTERN_META.DOUBLE_TOP,
            triggerPrice: neckline,
            swingRef: Math.max(max1, max2)
          }
        }
      }
    }
  }

  // 5) Momentum Swing Breakout (clean breakout past last 5-bar high/low without chasing > maxExt ATR)
  if (i >= 8 && adxOk && cur.bodyPct >= 0.52) {
    const prevHigh5 = Math.max(...rows.slice(i - 5, i).map((r) => Number(r.high)))
    const prevLow5 = Math.min(...rows.slice(i - 5, i).map((r) => Number(r.low)))
    if (cur.isBull && e20 > e50 && stBull && cur.c > prevHigh5 && prev.c <= prevHigh5 && (cur.c - e20) <= maxExt * atrV && (!Number.isFinite(rsiV) || (rsiV >= 45 && rsiV <= 68))) {
      return { pattern: 'SWING_BREAKOUT_LONG', direction: 'long', ...PATTERN_META.SWING_BREAKOUT_LONG, triggerPrice: prevHigh5, swingRef: Math.min(cur.l, prev.l) }
    }
    if (allowShorts && cur.isBear && e20 < e50 && stBear && cur.c < prevLow5 && prev.c >= prevLow5 && (e20 - cur.c) <= maxExt * atrV && (!Number.isFinite(rsiV) || (rsiV >= 32 && rsiV <= 55))) {
      return { pattern: 'SWING_BREAKOUT_SHORT', direction: 'short', ...PATTERN_META.SWING_BREAKOUT_SHORT, triggerPrice: prevLow5, swingRef: Math.max(cur.h, prev.h) }
    }
  }

  // 6) Fast Intraday Reversal (Supertrend + DI flip breaking 5-bar swing before lagging EMA20/50 cross)
  if (i >= 8 && adxOk && cur.bodyPct >= 0.42) {
    const prevHigh5 = Math.max(...rows.slice(i - 5, i).map((r) => Number(r.high)))
    const prevLow5 = Math.min(...rows.slice(i - 5, i).map((r) => Number(r.low)))
    const plusDi = Number(b.plusDi), minusDi = Number(b.minusDi)
    const bullDi = !Number.isFinite(plusDi) || !Number.isFinite(minusDi) || (plusDi - minusDi) >= 5
    const bearDi = !Number.isFinite(plusDi) || !Number.isFinite(minusDi) || (minusDi - plusDi) >= 5
    if (cur.isBull && b.supertrendDir === 1 && bullDi && cur.c > e20 && cur.c > prevHigh5 && (cur.c - e20) <= (maxExt + 0.6) * atrV && (!Number.isFinite(rsiV) || (rsiV >= 48 && rsiV <= 68))) {
      return { pattern: 'FAST_REVERSAL_LONG', direction: 'long', ...PATTERN_META.FAST_REVERSAL_LONG, triggerPrice: prevHigh5, swingRef: Math.min(cur.l, prev.l) }
    }
    if (allowShorts && cur.isBear && b.supertrendDir === -1 && bearDi && cur.c < e20 && cur.c < prevLow5 && (e20 - cur.c) <= (maxExt + 0.6) * atrV && (!Number.isFinite(rsiV) || (rsiV >= 32 && rsiV <= 52))) {
      return { pattern: 'FAST_REVERSAL_SHORT', direction: 'short', ...PATTERN_META.FAST_REVERSAL_SHORT, triggerPrice: prevLow5, swingRef: Math.max(cur.h, prev.h) }
    }
  }

  return null
}

// Scan visible rows to return recent chart pattern markers for the TradingView chart.
export function scanRecentPatterns(rows, opts = {}, maxMarkers = 14) {
  const out = []
  let lastIdx = -99
  for (let i = 20; i < (rows || []).length; i++) {
    if (i - lastIdx < 3) continue // avoid cluttering adjacent candles
    const pat = detectPatternAt(rows, i, opts)
    if (pat) {
      out.push({
        t: rows[i].t,
        direction: pat.direction,
        pattern: pat.pattern,
        label: pat.label,
        shortTag: pat.shortTag,
        price: Number(rows[i].close)
      })
      lastIdx = i
    }
  }
  return out.slice(-maxMarkers)
}

// Build a clear Entry Range, Stop Zone, Target 1 (BE), Target 2, and fee-edge summary
// for the current chart so the trader sees exactly where to enter or why to stay out.
export function buildTradePlan(rows, evalIdx, detectedPattern, params = {}, riskCfg = {}, chargesCfg = {}) {
  if (!rows?.length || evalIdx < 0) return null
  const row = rows[evalIdx]
  const close = Number(row.close)
  const e20 = Number(row.ema20)
  const e50 = Number(row.ema50)
  const atrVal = Number(row.atr)
  if (![close, e20, e50, atrVal].every(Number.isFinite) || atrVal <= 0) return null

  const dir = detectedPattern?.direction || (e20 >= e50 ? 'long' : 'short')
  const isLong = dir === 'long'
  const stopMult = Number(riskCfg.stopAtrMult) || 2.0
  const minStopPct = Number(riskCfg.minStopPct) || 0.45
  const tpMult = Number(riskCfg.takeProfitRMult) || 2.5
  const beMult = Number(riskCfg.breakevenAtR) || 1.2

  // Entry Zone: tight band around EMA20 value area (for pullback) or trigger level
  const zoneLow = isLong ? Math.min(e20, close) : Math.min(e20, close) - 0.15 * atrVal
  const zoneHigh = isLong ? e20 + 0.6 * atrVal : Math.max(e20, close)
  const inZone = close >= zoneLow && close <= zoneHigh

  const slDist = Math.max(atrVal * stopMult, (close * minStopPct) / 100)
  const stopLoss = isLong ? close - slDist : close + slDist
  const target1 = isLong ? close + slDist * beMult : close - slDist * beMult
  const target2 = isLong ? close + slDist * tpMult : close - slDist * tpMult

  const tpPct = ((slDist * tpMult) / close) * 100
  const exPct = Number(chargesCfg.exchangePct) || 0.05
  const sttPct = Number(chargesCfg.sttPct) || 0.025
  const gstPct = Number(chargesCfg.gstPct) || 18
  const estFeePct = (exPct * 2 + sttPct) * (1 + gstPct / 100)
  const rewardToFee = estFeePct > 0 ? tpPct / estFeePct : 99

  let zoneStatus = 'NO_PATTERN'
  if (detectedPattern) {
    zoneStatus = inZone ? 'IN_ENTRY_ZONE' : (isLong && close > zoneHigh ? 'EXTENDED_NO_CHASE' : !isLong && close < zoneLow ? 'EXTENDED_NO_CHASE' : 'WAIT_PULLBACK')
  } else {
    zoneStatus = inZone ? 'WATCH_IN_ZONE' : 'WAIT_PULLBACK_TO_ZONE'
  }

  return {
    hasPattern: Boolean(detectedPattern),
    pattern: detectedPattern?.pattern || null,
    patternLabel: detectedPattern?.label || 'No Confirmed Chart Pattern — Stay Out',
    patternDesc: detectedPattern?.desc || `Waiting for a Pullback Engulfing, Hammer, Squeeze Breakout, or Double Top/Bottom near EMA20 (${e20.toFixed(2)}).`,
    direction: dir,
    entryZoneLow: Math.min(zoneLow, zoneHigh),
    entryZoneHigh: Math.max(zoneLow, zoneHigh),
    stopLoss,
    target1,
    target2,
    slPct: (slDist / close) * 100,
    tpPct,
    estFeePct,
    rewardToFee: Math.round(rewardToFee * 10) / 10,
    optionHint: formatOptionHint(params.symbol, dir, close),
    zoneStatus
  }
}

// Stage 1 Radar: Detect a setup that is COILING or sitting inside the Entry Zone
// BEFORE the 15m candle finishes — enabling pre-entry alerts & early triggers.
export function detectArmedSetup(rows, evalIdx, params = {}, riskCfg = {}, chargesCfg = {}, liveBar = null) {
  if (!rows || evalIdx < 22 || evalIdx >= rows.length) return null
  const b = rows[evalIdx]
  const p = rows[evalIdx - 1]
  const refClose = Number(liveBar?.close ?? b.close)
  const e20 = Number(b.ema20)
  const e50 = Number(b.ema50)
  const atrV = Number(b.atr)
  const adxV = Number(b.adx)
  const rsiV = Number(b.rsi)
  if (![refClose, e20, e50, atrV].every(Number.isFinite) || atrV <= 0) return null

  const minAdx = Number(params.minAdx) || 18
  const allowShorts = params.allowShorts !== false
  if (Number.isFinite(adxV) && adxV < minAdx) return null

  const stBull = b.supertrendDir === 0 || b.supertrendDir === 1
  const stBear = b.supertrendDir === 0 || b.supertrendDir === -1
  let dir = null
  if (e20 > e50 && stBull && (!Number.isFinite(rsiV) || (rsiV >= 44 && rsiV <= 67))) dir = 'long'
  else if (allowShorts && e20 < e50 && stBear && (!Number.isFinite(rsiV) || (rsiV >= 33 && rsiV <= 56))) dir = 'short'
  if (!dir) return null

  const isLong = dir === 'long'
  const stopMult = Number(riskCfg.stopAtrMult) || 2.0
  const minStopPct = Number(riskCfg.minStopPct) || 0.45
  const tpMult = Number(riskCfg.takeProfitRMult) || 2.5
  const beMult = Number(riskCfg.breakevenAtR) || 1.2

  const zoneLow = isLong ? e20 - 0.35 * atrV : e20 - 0.85 * atrV
  const zoneHigh = isLong ? e20 + 0.85 * atrV : e20 + 0.35 * atrV
  const inZone = refClose >= zoneLow && refClose <= zoneHigh

  // Check Squeeze Coiling
  let pattern = null
  let label = null
  let triggerPrice = null
  let triggerReason = null

  if (evalIdx >= 40 && Number.isFinite(b.bbWidth)) {
    const recentW = rows.slice(evalIdx - 35, evalIdx + 1).map((r) => Number(r.bbWidth)).filter(Number.isFinite)
    if (recentW.length >= 20) {
      const sorted = [...recentW].sort((a, z) => a - z)
      const q30 = sorted[Math.floor(sorted.length * 0.3)]
      if (Number(b.bbWidth) <= q30) {
        const candTrig = isLong
          ? Math.max(...rows.slice(evalIdx - 5, evalIdx + 1).map((r) => Number(r.high)))
          : Math.min(...rows.slice(evalIdx - 5, evalIdx + 1).map((r) => Number(r.low)))
        const reachable = isLong ? candTrig <= e20 + 1.8 * atrV : candTrig >= e20 - 1.8 * atrV
        if (reachable) {
          pattern = 'SQUEEZE_COIL_ARMED'
          label = `BB Squeeze Coiling (${isLong ? 'Bull' : 'Bear'})`
          triggerPrice = candTrig
          triggerReason = `Break ${isLong ? 'above' : 'below'} ${triggerPrice.toFixed(2)} or 5m expansion`
        }
      }
    }
  }

  // Check Neckline Coiling (Double Bottom / Double Top approaching neckline)
  if (!pattern && evalIdx >= 22) {
    const win = rows.slice(evalIdx - 18, evalIdx + 1)
    if (isLong) {
      let idx1 = -1, min1 = Infinity
      for (let k = 0; k < win.length - 4; k++) {
        if (Number(win[k].low) < min1) { min1 = Number(win[k].low); idx1 = k }
      }
      if (idx1 >= 0) {
        const after = win.slice(idx1 + 3)
        const min2 = after.length ? Math.min(...after.map((r) => Number(r.low))) : Infinity
        const neckline = Math.max(...win.slice(idx1, idx1 + after.length + 1).map((r) => Number(r.high)))
        if (Math.abs(min1 - min2) <= 0.45 * atrV && refClose <= neckline && (neckline - refClose) <= 0.55 * atrV) {
          pattern = 'NECKLINE_ARMED'
          label = 'Double Bottom Neckline Ready (Long)'
          triggerPrice = neckline
          triggerReason = `Break above neckline ${neckline.toFixed(2)}`
        }
      }
    } else {
      let idx1 = -1, max1 = -Infinity
      for (let k = 0; k < win.length - 4; k++) {
        if (Number(win[k].high) > max1) { max1 = Number(win[k].high); idx1 = k }
      }
      if (idx1 >= 0) {
        const after = win.slice(idx1 + 3)
        const max2 = after.length ? Math.max(...after.map((r) => Number(r.high))) : -Infinity
        const neckline = Math.min(...win.slice(idx1, idx1 + after.length + 1).map((r) => Number(r.low)))
        if (Math.abs(max1 - max2) <= 0.45 * atrV && refClose >= neckline && (refClose - neckline) <= 0.55 * atrV) {
          pattern = 'NECKLINE_ARMED'
          label = 'Double Top Neckline Ready (Short)'
          triggerPrice = neckline
          triggerReason = `Break below neckline ${neckline.toFixed(2)}`
        }
      }
    }
  }

  // Check EMA20 Value Pullback Coiling
  if (!pattern && inZone) {
    pattern = 'EMA20_PULLBACK_ARMED'
    label = `EMA20 Pullback Ready (${isLong ? 'Long' : 'Short'})`
    triggerPrice = isLong
      ? Math.max(Number(b.high), Number(p.high))
      : Math.min(Number(b.low), Number(p.low))
    triggerReason = `5m reversal in zone (${zoneLow.toFixed(2)}–${zoneHigh.toFixed(2)}) or break ${triggerPrice.toFixed(2)}`
  }

  if (!pattern) return null

  const slDist = Math.max(atrV * stopMult, (refClose * minStopPct) / 100)
  const stopLoss = isLong ? refClose - slDist : refClose + slDist
  const target1 = isLong ? refClose + slDist * beMult : refClose - slDist * beMult
  const target2 = isLong ? refClose + slDist * tpMult : refClose - slDist * tpMult
  const tpPct = ((slDist * tpMult) / refClose) * 100
  const exPct = Number(chargesCfg.exchangePct) || 0.05
  const sttPct = Number(chargesCfg.sttPct) || 0.025
  const gstPct = Number(chargesCfg.gstPct) || 18
  const estFeePct = (exPct * 2 + sttPct) * (1 + gstPct / 100)
  const rewardToFee = estFeePct > 0 ? Math.round((tpPct / estFeePct) * 10) / 10 : 99

  return {
    armed: true,
    direction: dir,
    pattern,
    label,
    triggerPrice,
    triggerReason,
    entryZoneLow: zoneLow,
    entryZoneHigh: zoneHigh,
    ema20: e20,
    atr: atrV,
    stopLoss,
    target1,
    target2,
    rewardToFee,
    optionHint: formatOptionHint(params.symbol, dir, refClose),
    barTime: b.t
  }
}

// Stage 2 Trigger: Fires early on 5m reversal inside the 15m Entry Zone OR live breakout past triggerPrice + buffer.
export function detectEarlyTrigger(rows5m, armedSetup, liveBar = null, earlyCfg = {}) {
  if (!armedSetup || earlyCfg.enabled === false) return null
  const isLong = armedSetup.direction === 'long'
  const atrV = Number(armedSetup.atr)
  if (!(atrV > 0)) return null

  // 1) Live forming-bar breakout past triggerPrice + buffer
  const liveClose = Number(liveBar?.close)
  if (earlyCfg.liveBreakoutTrigger !== false && Number.isFinite(liveClose) && Number.isFinite(armedSetup.triggerPrice)) {
    const buf = (Number(earlyCfg.breakoutBufferAtr) || 0.12) * atrV
    const maxLong = Math.max(armedSetup.ema20 + 1.5 * atrV, armedSetup.triggerPrice + 0.55 * atrV)
    const minShort = Math.min(armedSetup.ema20 - 1.5 * atrV, armedSetup.triggerPrice - 0.55 * atrV)
    const maxChase = isLong ? liveClose <= maxLong : liveClose >= minShort
    const broke = isLong
      ? liveClose >= armedSetup.triggerPrice + buf
      : liveClose <= armedSetup.triggerPrice - buf
    if (broke && maxChase) {
      return {
        triggered: true,
        triggerKind: 'LIVE_BREAKOUT',
        direction: armedSetup.direction,
        pattern: armedSetup.pattern,
        label: `Early Breakout (${armedSetup.label})`,
        price: liveClose,
        bar: liveBar
      }
    }
  }

  // 2) 5m closed candle reversal inside the 15m Entry Zone
  if (earlyCfg.use5mReversalIn15mZone !== false && Array.isArray(rows5m) && rows5m.length >= 2) {
    let idx = rows5m.length - 1
    if (rows5m[idx].isClosed === false) idx = rows5m.length - 2
    if (idx >= 1) {
      const b5 = rows5m[idx]
      const p5 = rows5m[idx - 1]
      const cur = candleStats(b5)
      const prev = candleStats(p5)
      const inZone = cur.c >= armedSetup.entryZoneLow && cur.c <= armedSetup.entryZoneHigh
      if (inZone) {
        if (isLong) {
          const bullEng = prev.isBear && cur.isBull && cur.c >= prev.o && cur.o <= prev.c && cur.bodyPct >= 0.42
          const hammer = cur.lwPct >= 0.48 && cur.isBull && cur.bodyPct >= 0.18
          const reclaim = cur.isBull && cur.bodyPct >= 0.55 && cur.c > prev.h
          if (bullEng || hammer || reclaim) {
            return {
              triggered: true,
              triggerKind: '5M_EARLY_REVERSAL',
              direction: 'long',
              pattern: bullEng ? '5M_BULL_ENGULF' : hammer ? '5M_HAMMER' : '5M_RECLAIM',
              label: `5m Early Reversal in 15m Zone`,
              price: cur.c,
              bar: b5
            }
          }
        } else {
          const bearEng = prev.isBull && cur.isBear && cur.c <= prev.o && cur.o >= prev.c && cur.bodyPct >= 0.42
          const shoot = cur.uwPct >= 0.48 && cur.isBear && cur.bodyPct >= 0.18
          const reject = cur.isBear && cur.bodyPct >= 0.55 && cur.c < prev.l
          if (bearEng || shoot || reject) {
            return {
              triggered: true,
              triggerKind: '5M_EARLY_REVERSAL',
              direction: 'short',
              pattern: bearEng ? '5M_BEAR_ENGULF' : shoot ? '5M_SHOOTING_STAR' : '5M_REJECT',
              label: `5m Early Rejection in 15m Zone`,
              price: cur.c,
              bar: b5
            }
          }
        }
      }
    }
  }

  return null
}

// Detect fresh unmitigated Supply (resistance base) & Demand (support base) zones
// formed by high-momentum displacement swings so traders can visualize strong reaction areas.
export function detectSupplyDemandZones(rows, maxZones = 4) {
  if (!Array.isArray(rows) || rows.length < 18) return []
  const lastIdx = rows.length - 1
  const lastClose = Number(rows[lastIdx].close)
  const lastAtr = Number(rows[lastIdx].atr) || Math.abs(lastClose * 0.005)
  if (!Number.isFinite(lastClose) || lastAtr <= 0) return []

  const raw = []
  const volsAll = rows.slice(Math.max(0, lastIdx - 140), lastIdx + 1).map((r) => Number(r.volume) || 0)
  const avgVolAll = volsAll.length ? volsAll.reduce((a, b) => a + b, 0) / volsAll.length : 0
  const start = Math.max(2, lastIdx - 140)
  for (let i = start; i <= lastIdx - 3; i++) {
    const b = rows[i]
    const n1 = rows[i + 1]
    const n2 = rows[i + 2]
    const atrV = Number(b.atr) || lastAtr
    if (!(atrV > 0)) continue

    const dispVol = Math.max(Number(n1.volume) || 0, Number(n2.volume) || 0)
    const volRatio = avgVolAll > 0 ? Math.round((dispVol / avgVolAll) * 100) / 100 : null

    const bOpen = Number(b.open), bClose = Number(b.close), bHigh = Number(b.high), bLow = Number(b.low)
    const dispUp = Math.max(Number(n1.close), Number(n2.close)) - bLow
    const dispDown = bHigh - Math.min(Number(n1.close), Number(n2.close))

    // Bullish displacement away from swing base -> Demand Zone
    if (dispUp >= 1.35 * atrV && bLow <= Number(rows[i - 1].low) && bLow <= Number(n1.low)) {
      const zLow = bLow
      const zHigh = Math.min(zLow + 1.05 * atrV, Math.max(bOpen, bClose, Number(n1.open)))
      if (zHigh > zLow && lastClose > zLow - 0.1 * atrV) {
        let broken = false
        let touches = 0
        for (let k = i + 2; k <= lastIdx; k++) {
          const rk = rows[k]
          if (Number(rk.close) < zLow - 0.15 * atrV) { broken = true; break }
          if (k > i + 2 && Number(rk.low) <= zHigh && Number(rk.close) >= zLow) touches++
        }
        if (!broken) {
          raw.push({
            type: 'DEMAND',
            low: zLow,
            high: zHigh,
            mid: (zLow + zHigh) / 2,
            startTime: b.t,
            touches,
            volRatio,
            strength: Math.round(((dispUp / atrV) + (volRatio && volRatio >= 1.5 ? 0.5 : 0)) * 10) / 10
          })
        }
      }
    }

    // Bearish displacement away from swing peak -> Supply Zone
    if (dispDown >= 1.35 * atrV && bHigh >= Number(rows[i - 1].high) && bHigh >= Number(n1.high)) {
      const zHigh = bHigh
      const zLow = Math.max(zHigh - 1.05 * atrV, Math.min(bOpen, bClose, Number(n1.open)))
      if (zHigh > zLow && lastClose < zHigh + 0.1 * atrV) {
        let broken = false
        let touches = 0
        for (let k = i + 2; k <= lastIdx; k++) {
          const rk = rows[k]
          if (Number(rk.close) > zHigh + 0.15 * atrV) { broken = true; break }
          if (k > i + 2 && Number(rk.high) >= zLow && Number(rk.close) <= zHigh) touches++
        }
        if (!broken) {
          raw.push({
            type: 'SUPPLY',
            low: zLow,
            high: zHigh,
            mid: (zLow + zHigh) / 2,
            startTime: b.t,
            touches,
            volRatio,
            strength: Math.round(((dispDown / atrV) + (volRatio && volRatio >= 1.5 ? 0.5 : 0)) * 10) / 10
          })
        }
      }
    }
  }

  // Keep nearest distinct Supply above price & Demand below price (most recent first)
  const dedup = (arr) => {
    const picked = []
    for (let i = arr.length - 1; i >= 0; i--) {
      const z = arr[i]
      if (!picked.some((p) => Math.abs(p.mid - z.mid) < 0.85 * lastAtr)) picked.push(z)
    }
    return picked
  }
  const half = Math.max(1, Math.floor(maxZones / 2))
  const demands = dedup(raw.filter((z) => z.type === 'DEMAND' && z.low <= lastClose)).slice(0, half)
  const supplies = dedup(raw.filter((z) => z.type === 'SUPPLY' && z.high >= lastClose)).slice(0, half)
  return [...demands, ...supplies]
}

// Normalized candle body/wick/range anatomy (inspired by AI Agent Lens closed-bar breakdown).
export function candleAnatomy(bar, atrVal = NaN) {
  if (!bar) return null
  const o = Number(bar.open), h = Number(bar.high), l = Number(bar.low), c = Number(bar.close)
  if (![o, h, l, c].every(Number.isFinite)) return null
  const range = h - l
  const dir = c > o ? 'G' : c < o ? 'R' : '-'
  const body = Math.abs(c - o)
  const upperWick = h - Math.max(o, c)
  const lowerWick = Math.min(o, c) - l
  const atr = Number(atrVal)
  return {
    dir,
    bodyPct: range > 0 ? Math.round((body / range) * 100) : 0,
    upperWickPct: range > 0 ? Math.round((upperWick / range) * 100) : 0,
    lowerWickPct: range > 0 ? Math.round((lowerWick / range) * 100) : 0,
    closePosPct: range > 0 ? Math.round(((c - l) / range) * 100) : 50,
    rangeAtr: Number.isFinite(atr) && atr > 0 ? Math.round((range / atr) * 100) / 100 : null
  }
}

// Non-repainting confirmed pivot swing structure (HH/HL -> BULLISH, LH/LL -> BEARISH + breakouts).
export function detectMarketStructure(rows, left = 4, right = 4) {
  if (!Array.isArray(rows) || rows.length < left + right + 5) {
    return { bias: 'MIXED', event: 'NONE', lastSwingHigh: null, prevSwingHigh: null, lastSwingLow: null, prevSwingLow: null }
  }
  const lastIdx = rows.length - 1
  const pivotHighs = []
  const pivotLows = []
  const start = Math.max(left, lastIdx - 120)
  for (let i = start; i <= lastIdx - right; i++) {
    const hi = Number(rows[i].high)
    const lo = Number(rows[i].low)
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) continue
    let isHi = true
    let isLo = true
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue
      if (Number(rows[j].high) >= hi) isHi = false
      if (Number(rows[j].low) <= lo) isLo = false
      if (!isHi && !isLo) break
    }
    if (isHi) pivotHighs.push({ idx: i, price: hi })
    if (isLo) pivotLows.push({ idx: i, price: lo })
  }

  const lastSwingHigh = pivotHighs.length ? pivotHighs[pivotHighs.length - 1].price : null
  const prevSwingHigh = pivotHighs.length >= 2 ? pivotHighs[pivotHighs.length - 2].price : null
  const lastSwingLow = pivotLows.length ? pivotLows[pivotLows.length - 1].price : null
  const prevSwingLow = pivotLows.length >= 2 ? pivotLows[pivotLows.length - 2].price : null

  let bias = 'MIXED'
  if (lastSwingHigh != null && prevSwingHigh != null && lastSwingLow != null && prevSwingLow != null) {
    if (lastSwingHigh > prevSwingHigh && lastSwingLow > prevSwingLow) bias = 'BULLISH'
    else if (lastSwingHigh < prevSwingHigh && lastSwingLow < prevSwingLow) bias = 'BEARISH'
  }

  const curClose = Number(rows[lastIdx].close)
  const prevClose = Number(rows[lastIdx - 1]?.close)
  let event = 'NONE'
  if (Number.isFinite(curClose) && Number.isFinite(prevClose)) {
    if (lastSwingHigh != null && curClose > lastSwingHigh && prevClose <= lastSwingHigh) event = 'BREAK_UP'
    else if (lastSwingLow != null && curClose < lastSwingLow && prevClose >= lastSwingLow) event = 'BREAK_DOWN'
  }

  return { bias, event, lastSwingHigh, prevSwingHigh, lastSwingLow, prevSwingLow }
}

/**
 * Compute Volume-Profile High-Volume Nodes (HVN / POC) + Supply/Demand + VWAP/Pivot
 * Support & Resistance levels so agents can place structure/volume-backed stop losses
 * and avoid breaking directly into nearby resistance/supply walls.
 */
export function computeVolumeSupportResistance(rows, keyLevels = null, sdZones = null, opts = {}) {
  if (!Array.isArray(rows) || rows.length < 18) {
    return { poc: null, hasVolume: false, supports: [], resistances: [], nearestSupport: null, nearestResistance: null }
  }
  const lb = Math.max(30, Number(opts.lookback) || 180)
  const slice = rows.slice(-lb)
  const last = slice[slice.length - 1]
  const lastClose = Number(last.close)
  const atr = Number(last.atr) || Math.abs(lastClose * 0.004)
  if (!Number.isFinite(lastClose) || !(atr > 0)) {
    return { poc: null, hasVolume: false, supports: [], resistances: [], nearestSupport: null, nearestResistance: null }
  }

  let minLow = Infinity
  let maxHigh = -Infinity
  let totalRawVol = 0
  for (const r of slice) {
    const lo = Number(r.low), hi = Number(r.high)
    if (Number.isFinite(lo) && lo < minLow) minLow = lo
    if (Number.isFinite(hi) && hi > maxHigh) maxHigh = hi
    if (Number(r.volume) > 0) totalRawVol += Number(r.volume)
  }
  const hasVolume = totalRawVol > 0
  const span = maxHigh - minLow
  if (!(span > 0)) {
    return { poc: lastClose, hasVolume, supports: [], resistances: [], nearestSupport: null, nearestResistance: null }
  }

  // 24-bin Volume / Time-At-Price profile
  const numBins = 24
  const step = span / numBins
  const bins = new Array(numBins).fill(0)
  for (const r of slice) {
    const lo = Number(r.low), hi = Number(r.high)
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue
    const w = hasVolume ? (Number(r.volume) > 0 ? Number(r.volume) : 0) : 1
    if (w <= 0) continue
    const b0 = Math.max(0, Math.min(numBins - 1, Math.floor((lo - minLow) / step)))
    const b1 = Math.max(0, Math.min(numBins - 1, Math.floor((hi - minLow) / step)))
    const perBin = w / (b1 - b0 + 1)
    for (let b = b0; b <= b1; b++) bins[b] += perBin
  }

  const totalWeight = bins.reduce((a, b) => a + b, 0) || 1
  let pocIdx = 0
  for (let b = 1; b < numBins; b++) {
    if (bins[b] > bins[pocIdx]) pocIdx = b
  }
  const poc = minLow + (pocIdx + 0.5) * step
  const sortedWeights = [...bins].sort((a, b) => a - b)
  const medWeight = sortedWeights[Math.floor(numBins * 0.5)] || 0

  const candidates = []
  const pushLevel = (price, source, weight = 1, extra = {}) => {
    const p = Number(price)
    if (!Number.isFinite(p) || p <= 0) return
    candidates.push({
      price: p,
      source,
      strength: Math.round(weight * 10) / 10,
      distAtr: Math.round(((p - lastClose) / atr) * 100) / 100,
      ...extra
    })
  }

  // Add High-Volume Nodes (local peaks above 1.2x median volume/dwell)
  for (let b = 0; b < numBins; b++) {
    const w = bins[b]
    const prevW = b > 0 ? bins[b - 1] : 0
    const nextW = b < numBins - 1 ? bins[b + 1] : 0
    if (w >= prevW && w >= nextW && w >= medWeight * 1.2) {
      const center = minLow + (b + 0.5) * step
      const volPct = Math.round((w / totalWeight) * 1000) / 10
      pushLevel(center, b === pocIdx ? (hasVolume ? 'VOL_POC' : 'TPO_POC') : (hasVolume ? 'HVN_VOL' : 'HVN_TPO'), (w / (medWeight || 1)), { volPct })
    }
  }

  // Add Supply & Demand Zones
  const zones = Array.isArray(sdZones) ? sdZones : detectSupplyDemandZones(rows, 4)
  for (const z of zones) {
    if (z.type === 'DEMAND') {
      pushLevel(z.high, 'DEMAND_ZONE', 2.2 + (z.strength || 0) * 0.3, { zoneLow: z.low, zoneHigh: z.high, touches: z.touches })
    } else if (z.type === 'SUPPLY') {
      pushLevel(z.low, 'SUPPLY_ZONE', 2.2 + (z.strength || 0) * 0.3, { zoneLow: z.low, zoneHigh: z.high, touches: z.touches })
    }
  }

  // Add VWAP + Session PDH/PDL/S1/R1
  if (Number.isFinite(Number(last.vwap)) && Number(last.vwap) > 0) {
    pushLevel(Number(last.vwap), 'VWAP', 1.6)
  }
  if (keyLevels) {
    if (Number.isFinite(keyLevels.pdh)) pushLevel(keyLevels.pdh, 'PDH', 1.9)
    if (Number.isFinite(keyLevels.pdl)) pushLevel(keyLevels.pdl, 'PDL', 1.9)
    if (Number.isFinite(keyLevels.r1)) pushLevel(keyLevels.r1, 'PIVOT_R1', 1.5)
    if (Number.isFinite(keyLevels.s1)) pushLevel(keyLevels.s1, 'PIVOT_S1', 1.5)
  }

  const dedupLevels = (list, sortAsc = true) => {
    const sorted = [...list].sort((a, b) => sortAsc ? a.price - b.price : b.price - a.price)
    const out = []
    for (const lv of sorted) {
      const clash = out.find((x) => Math.abs(x.price - lv.price) < 0.4 * atr)
      if (!clash) {
        out.push(lv)
      } else if (lv.strength > clash.strength) {
        Object.assign(clash, lv)
      }
    }
    return out.slice(0, Number(opts.maxLevels) || 4)
  }

  const supports = dedupLevels(candidates.filter((c) => c.price <= lastClose + 0.05 * atr), false)
  const resistances = dedupLevels(candidates.filter((c) => c.price >= lastClose - 0.05 * atr), true)

  return {
    poc: Math.round(poc * 100) / 100,
    hasVolume,
    supports,
    resistances,
    nearestSupport: supports[0] || null,
    nearestResistance: resistances[0] || null
  }
}


