// Index Options Pricing (Black-Scholes IV-Calibrated), Multi-Strike Call/Put Chain,
// Smart Strike Selection, and Entry/Live/Exit Option Price Tracking.

import { roundTripCharges } from './sizing.js'

export const INDEX_OPTION_META = {
  NIFTY50: { step: 50, lotSize: 65, exchange: 'NSE', expiryWeekday: 4 },
  BANKNIFTY: { step: 100, lotSize: 30, exchange: 'NSE', expiryWeekday: 3 },
  FINNIFTY: { step: 50, lotSize: 60, exchange: 'NSE', expiryWeekday: 2 },
  MIDCPNIFTY: { step: 25, lotSize: 120, exchange: 'NSE', expiryWeekday: 1 },
  NIFTY_IT: { step: 100, lotSize: 25, exchange: 'NSE', expiryWeekday: 4 },
  SENSEX: { step: 100, lotSize: 20, exchange: 'BSE', expiryWeekday: 5 },
  BANKEX: { step: 100, lotSize: 30, exchange: 'BSE', expiryWeekday: 1 }
}

export function getIndexOptionMeta(symbol, symCfg = null) {
  const key = String(symbol || '').toUpperCase()
  const base = INDEX_OPTION_META[key] || null
  if (symCfg?.optionLotSize && symCfg?.optionStep) {
    return {
      step: Number(symCfg.optionStep),
      lotSize: Number(symCfg.optionLotSize),
      exchange: symCfg.exchange || base?.exchange || 'NSE',
      expiryWeekday: Number(symCfg.expiryWeekday ?? base?.expiryWeekday ?? 4)
    }
  }
  return base
}

// Standard Normal PDF & CDF (Abramowitz & Stegun rational approximation)
function normPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI)
}

export function normCdf(x) {
  const sign = x < 0 ? -1 : 1
  const ax = Math.abs(x)
  const t = 1 / (1 + 0.2316419 * ax)
  const poly = ((((1.330274429 * t - 1.821255978) * t + 1.781477937) * t - 0.356563782) * t + 0.31938153) * t
  const p = 1 - normPdf(ax) * poly
  return sign === 1 ? p : 1 - p
}

export function estimateDaysToExpiry(expiryWeekday = 4, now = new Date()) {
  const istMs = now.getTime() + 330 * 60_000
  const ist = new Date(istMs)
  const dow = ist.getUTCDay() // 0 Sun .. 6 Sat
  let diff = (expiryWeekday - dow + 7) % 7
  if (diff === 0) {
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes()
    // Same-day expiry afternoon still holds ~0.45–0.85 effective trading day time-value
    return mins >= 15 * 60 + 25 ? 7 : Math.max(0.45, ((15 * 60 + 30) - mins) / (6.25 * 60))
  }
  return Math.max(0.8, diff)
}

/**
 * Estimate annualized implied volatility proxy from intraday bars and/or ATR.
 */
export function computeRealizedVolatility(bars = [], atr = null, spot = null, intervalMin = 5) {
  const list = Array.isArray(bars) ? bars : []
  const rets = []
  const recent = list.slice(-60)
  for (let i = 1; i < recent.length; i++) {
    const p0 = Number(recent[i - 1]?.close)
    const p1 = Number(recent[i]?.close)
    if (Number.isFinite(p0) && p0 > 0 && Number.isFinite(p1) && p1 > 0) {
      rets.push(Math.log(p1 / p0))
    }
  }
  if (rets.length >= 12) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length
    const varSum = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1)
    const barsPerDay = Math.max(12, Math.round(375 / (Number(intervalMin) || 5)))
    const annVol = Math.sqrt(varSum * barsPerDay * 252)
    if (Number.isFinite(annVol) && annVol > 0.04) {
      return Math.max(0.11, Math.min(0.48, annVol))
    }
  }
  if (Number.isFinite(Number(atr)) && Number(atr) > 0 && Number.isFinite(Number(spot)) && Number(spot) > 0) {
    const atrRatio = Number(atr) / Number(spot)
    const est = atrRatio * Math.sqrt(252 * 25)
    return Math.max(0.12, Math.min(0.45, est))
  }
  return 0.16
}

/**
 * Black-Scholes European Option Pricing for CE (Call) & PE (Put).
 */
export function priceOptionBS({
  spot,
  strike,
  dteDays = 3,
  vol = 0.16,
  riskFreeRate = 0.068,
  type = 'CE'
} = {}) {
  const S = Number(spot)
  const K = Number(strike)
  if (!(S > 0) || !(K > 0)) return null
  const T = Math.max(Number(dteDays) || 1, 0.35) / 365
  const v = Math.max(Number(vol) || 0.15, 0.06)
  const r = Number.isFinite(Number(riskFreeRate)) ? Number(riskFreeRate) : 0.068
  const sqrtT = Math.sqrt(T)
  const d1 = (Math.log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrtT)
  const d2 = d1 - v * sqrtT
  const discK = K * Math.exp(-r * T)
  const isCall = String(type || 'CE').toUpperCase() === 'CE'

  const nd1 = normCdf(d1)
  const nd2 = normCdf(d2)
  const pdf1 = normPdf(d1)

  let premium, delta, thetaAnnual
  if (isCall) {
    premium = S * nd1 - discK * nd2
    delta = nd1
    thetaAnnual = -(S * pdf1 * v) / (2 * sqrtT) - r * discK * nd2
  } else {
    premium = discK * normCdf(-d2) - S * normCdf(-d1)
    delta = nd1 - 1
    thetaAnnual = -(S * pdf1 * v) / (2 * sqrtT) + r * discK * normCdf(-d2)
  }
  const gamma = pdf1 / (S * v * sqrtT)
  const intrinsic = isCall ? Math.max(0, S - K) : Math.max(0, K - S)
  const safePrem = Math.max(0.5, Math.round(premium * 100) / 100)
  return {
    type: isCall ? 'CE' : 'PE',
    strike: K,
    premium: safePrem,
    delta: Math.round(Math.abs(delta) * 1000) / 1000,
    signedDelta: Math.round(delta * 1000) / 1000,
    gamma: Math.round(gamma * 1_000_000) / 1_000_000,
    thetaPerDay: Math.round((thetaAnnual / 365) * 100) / 100,
    intrinsic: Math.round(intrinsic * 100) / 100,
    timeValue: Math.round(Math.max(0, safePrem - intrinsic) * 100) / 100,
    breakEvenSpot: isCall ? Math.round((K + safePrem) * 100) / 100 : Math.round((K - safePrem) * 100) / 100
  }
}

const STRIKE_OFFSETS = [
  { offsetSteps: -2, label: 'ITM -2' },
  { offsetSteps: -1, label: 'ITM -1' },
  { offsetSteps: 0, label: 'ATM' },
  { offsetSteps: 1, label: '+1 OTM' },
  { offsetSteps: 2, label: '+2 OTM' },
  { offsetSteps: 3, label: '+3 OTM' }
]

/**
 * Build full Call (CE) & Put (PE) multi-strike option chain with Entry, SL & Target exit pricing.
 */
export function buildOptionChain({
  symbol,
  symCfg = null,
  direction = 'long',
  spotEntry,
  stopLoss = null,
  target1 = null,
  target2 = null,
  atr = null,
  bars = null,
  remainingCash = 20000,
  tradeRiskBudget = null,
  maxOptionRiskOverBudgetMult = 2.2,
  isFastMomentum = false,
  now = new Date(),
  liveQuotes = null
} = {}) {
  const meta = getIndexOptionMeta(symbol, symCfg)
  const spot = Number(spotEntry)
  if (!meta || !Number.isFinite(spot) || spot <= 0) return null

  const { step, lotSize, expiryWeekday } = meta
  const atmStrike = Math.round(spot / step) * step
  const dteDays = estimateDaysToExpiry(expiryWeekday, now)
  const vol = computeRealizedVolatility(bars, atr, spot)
  const slSpot = Number(stopLoss)
  const tpSpot = Number(target2 ?? target1)
  const spotSlDist = Number.isFinite(slSpot) ? Math.abs(spot - slSpot) : spot * 0.005

  const buildSide = (optType) => {
    const sideBull = optType === 'CE'
    return STRIKE_OFFSETS.map((sc) => {
      const strike = sideBull
        ? atmStrike + sc.offsetSteps * step
        : atmStrike - sc.offsetSteps * step
      const key = `${strike}_${optType}`
      const bs = priceOptionBS({ spot, strike, dteDays, vol, type: optType })
      const liveOverride = Number(liveQuotes?.[key]?.ltp ?? liveQuotes?.[key])
      const estPremium = Number.isFinite(liveOverride) && liveOverride > 0
        ? Math.round(liveOverride * 100) / 100
        : Math.max(5, Math.round(bs.premium * 20) / 20)
      const lotCost = Math.round(estPremium * lotSize * 100) / 100
      const maxLots = lotCost > 0 ? Math.floor(Math.max(0, remainingCash) / lotCost) : 0
      const canAffordLot = maxLots >= 1
      const utilizedIf1Lot = canAffordLot ? lotCost : Math.min(Math.max(0, remainingCash), lotCost)
      const shortfall = canAffordLot ? 0 : Math.max(0, lotCost - Math.max(0, remainingCash))
      const riskPerLot = Math.round(lotSize * spotSlDist * bs.delta)

      // Exact BS pricing at projected spot SL & spot TP for that strike
      const bsSl = Number.isFinite(slSpot) && slSpot > 0
        ? priceOptionBS({ spot: slSpot, strike, dteDays: Math.max(0.35, dteDays - 0.04), vol, type: optType })
        : null
      const bsTp = Number.isFinite(tpSpot) && tpSpot > 0
        ? priceOptionBS({ spot: tpSpot, strike, dteDays: Math.max(0.35, dteDays - 0.04), vol, type: optType })
        : null
      const optionSlPrem = bsSl
        ? Math.max(1, Math.round((estPremium + (bsSl.premium - bs.premium)) * 20) / 20)
        : Math.max(1, Math.round(estPremium * 0.72 * 20) / 20)
      const optionTpPrem = bsTp
        ? Math.max(estPremium + 1, Math.round((estPremium + (bsTp.premium - bs.premium)) * 20) / 20)
        : Math.round(estPremium * 1.45 * 20) / 20

      return {
        strike,
        optType,
        strikeName: `${strike.toLocaleString('en-IN')} ${optType} (${sc.label})`,
        optionSymbol: `${String(symbol || '').toUpperCase()} ${strike.toLocaleString('en-IN')} ${optType}`,
        tag: sc.label,
        offsetSteps: sc.offsetSteps,
        delta: bs.delta,
        gamma: bs.gamma,
        thetaPerDay: bs.thetaPerDay,
        intrinsic: bs.intrinsic,
        timeValue: bs.timeValue,
        breakEvenSpot: bs.breakEvenSpot,
        lotSize,
        estPremium,
        optionSlPrem,
        optionTpPrem,
        lotCost,
        riskPerLot,
        maxLots,
        canAffordLot,
        utilizedInr: Math.round(canAffordLot ? maxLots * lotCost : utilizedIf1Lot),
        oneLotUsedInr: Math.round(lotCost),
        shortfallInr: Math.round(shortfall),
        remainingAfterInr: Math.round(Math.max(0, remainingCash - lotCost)),
        pricingSource: Number.isFinite(liveOverride) && liveOverride > 0 ? 'LIVE' : 'BS_IV'
      }
    })
  }

  const calls = buildSide('CE')
  const puts = buildSide('PE')
  const activeType = direction === 'short' ? 'PE' : 'CE'
  const activeList = activeType === 'PE' ? puts : calls
  const selected = selectOptimalOptionStrike(activeList, {
    tradeRiskBudget,
    maxOptionRiskOverBudgetMult,
    isFastMomentum
  })

  return {
    symbol: String(symbol || '').toUpperCase(),
    spot,
    atmStrike,
    step,
    lotSize,
    ivPct: Math.round(vol * 1000) / 10,
    dteDays: Math.round(dteDays * 100) / 100,
    activeType,
    calls,
    puts,
    selected
  }
}

/**
 * Pick the optimal Call or Put strike balancing delta responsiveness, affordability, and risk cap.
 */
export function selectOptimalOptionStrike(strikes = [], {
  tradeRiskBudget = null,
  maxOptionRiskOverBudgetMult = 2.2,
  isFastMomentum = false
} = {}) {
  if (!Array.isArray(strikes) || !strikes.length) return null
  const withinBudget = (s) => {
    if (!s.canAffordLot) return false
    if (Number(tradeRiskBudget) > 0 && Number(maxOptionRiskOverBudgetMult) > 0) {
      if (s.riskPerLot > tradeRiskBudget * maxOptionRiskOverBudgetMult) return false
    }
    return true
  }

  const prefOrder = isFastMomentum
    ? ['ATM', 'ITM -1', '+1 OTM', '+2 OTM', 'ITM -2', '+3 OTM']
    : ['ATM', '+1 OTM', 'ITM -1', '+2 OTM', 'ITM -2', '+3 OTM']

  for (const tag of prefOrder) {
    const match = strikes.find((s) => s.tag === tag && withinBudget(s) && s.delta >= 0.22)
    if (match) return match
  }
  for (const tag of ['ATM', '+1 OTM', '+2 OTM', 'ITM -1']) {
    const match = strikes.find((s) => s.tag === tag && s.canAffordLot)
    if (match) return match
  }
  return strikes.find((s) => s.tag === 'ATM') || strikes[0]
}

/**
 * Reprice an active option position at a live spot price using Delta + Gamma curvature + Theta decay.
 */
export function repriceOptionPosition(position, spotNow, now = new Date()) {
  if (!position?.optionEntryPrem) return null
  const S0 = Number(position.entryPrice)
  const S1 = Number(spotNow)
  const P0 = Number(position.optionEntryPrem)
  const qty = Number(position.optionQty || position.qty || 1)
  if (!(S0 > 0) || !(S1 > 0) || !(P0 > 0)) return null

  const isShortSpot = position.status === 'short'
  const signedSpotMove = isShortSpot ? (S0 - S1) : (S1 - S0)
  const delta = Math.max(0.05, Number(position.optionDelta) || 0.5)
  const gamma = Number(position.optionGamma) || 0
  const thetaPerDay = Number(position.optionThetaPerDay) || 0

  const entryMs = position.entryAt ? Date.parse(position.entryAt) : NaN
  const elapsedDays = Number.isFinite(entryMs) ? Math.max(0, (now.getTime() - entryMs) / 86_400_000) : 0
  const thetaLoss = thetaPerDay * elapsedDays // negative for long options

  const deltaMove = signedSpotMove * delta
  const gammaGain = 0.5 * gamma * (signedSpotMove ** 2)
  const livePrem = Math.max(0.5, Math.round((P0 + deltaMove + gammaGain + thetaLoss) * 20) / 20)
  const entryVal = Number(position.entryValue) || (qty * P0)
  const currentVal = qty * livePrem

  return {
    livePrem,
    currentVal: Math.round(currentVal * 100) / 100,
    grossPnl: Math.round((currentVal - entryVal) * 100) / 100,
    deltaMove: Math.round(deltaMove * 100) / 100,
    gammaGain: Math.round(gammaGain * 100) / 100,
    thetaDecay: Math.round(thetaLoss * 100) / 100
  }
}

function roundN(v, d = 2) {
  const f = 10 ** d
  return Math.round(Number(v) * f) / f
}

/**
 * Compute live MTM, net MTM after charges, and SL/TP target proximity metrics
 * for an open spot or option position. Shared across portfolio API, agent ticks,
 * and 1m momentum agent cards.
 */
export function computePositionLiveMetrics(position, spotPrice, config = {}, now = new Date(), fxRate = null) {
  if (!position) return null
  const entry = Number(position.entryPrice)
  const sl = Number(position.stopLoss)
  const tp = Number(position.takeProfit)
  const isShort = position.status === 'short'
  const effFx = Number(fxRate) > 0 ? Number(fxRate) : (Number(position.fxRate) > 0 ? Number(position.fxRate) : 1)
  const qty = Number(position.qty) || 1
  const entryValue = Number(position.entryValue) || (qty * entry * effFx)
  const rawSpot = Number(spotPrice)
  const hasLivePrice = Number.isFinite(rawSpot) && rawSpot > 0
  const px = hasLivePrice ? rawSpot : (Number.isFinite(entry) ? entry : 0)

  const isOpt = Boolean(position.optionDelta && position.optionQty && position.optionEntryPrem)
  let mtm = null
  let estExitValue = entryValue
  let optionLivePrem = isOpt ? Number(position.optionEntryPrem) : null

  if (hasLivePrice) {
    if (isOpt) {
      const rep = repriceOptionPosition(position, px, now)
      if (rep) {
        optionLivePrem = rep.livePrem
        estExitValue = rep.currentVal
        mtm = rep.grossPnl
      } else {
        const spotMove = isShort ? (entry - px) : (px - entry)
        optionLivePrem = Math.max(0.5, roundN(Number(position.optionEntryPrem) + spotMove * Number(position.optionDelta), 2))
        estExitValue = Number(position.optionQty) * optionLivePrem
        mtm = estExitValue - entryValue
      }
    } else if (qty && entry > 0) {
      mtm = qty * (px - entry) * (isShort ? -1 : 1) * effFx
      estExitValue = qty * px * effFx
    }
  }

  const estChargesObj = roundTripCharges(entryValue, estExitValue, config)
  const estCharges = estChargesObj.chargesTotal
  const netMtm = Number.isFinite(mtm) ? roundN(mtm - estCharges, 2) : null
  const mtmPct = Number.isFinite(mtm) && entryValue > 0 ? roundN((mtm / entryValue) * 100, 2) : null
  const roundedMtm = Number.isFinite(mtm) ? roundN(mtm, 2) : null

  const slDist = Number(position.slDistance) > 0
    ? Number(position.slDistance)
    : (Number.isFinite(entry) && Number.isFinite(sl) ? Math.abs(entry - sl) : 0)
  const tpDist = Number.isFinite(entry) && Number.isFinite(tp) ? Math.abs(tp - entry) : 0
  const favMove = Number.isFinite(entry) ? ((px - entry) * (isShort ? -1 : 1)) : 0
  const currentR = hasLivePrice && slDist > 0 ? roundN(favMove / slDist, 2) : null

  const distToTp = Number.isFinite(tp) ? roundN(isShort ? (px - tp) : (tp - px), 2) : null
  const distToSl = Number.isFinite(sl) ? roundN(isShort ? (sl - px) : (px - sl), 2) : null
  const distToTpPct = px > 0 && distToTp != null ? roundN((distToTp / px) * 100, 2) : null
  const distToSlPct = px > 0 && distToSl != null ? roundN((distToSl / px) * 100, 2) : null
  const moveFromEntry = Number.isFinite(entry) ? roundN(favMove, 2) : 0
  const moveFromEntryPct = entry > 0 ? roundN((favMove / entry) * 100, 2) : 0

  let entryAnchorPct = 50
  let barFillPct = 50
  if (hasLivePrice) {
    if (favMove >= 0) {
      const ratioTp = tpDist > 0 ? Math.min(1, favMove / tpDist) : 0
      barFillPct = roundN(50 + ratioTp * 50, 1)
    } else {
      const ratioSl = slDist > 0 ? Math.min(1, Math.abs(favMove) / slDist) : 0
      barFillPct = roundN(50 - ratioSl * 50, 1)
    }
  }
  barFillPct = Math.max(0, Math.min(100, barFillPct))

  let tpProgressPct = 0
  if (favMove >= 0 && tpDist > 0) {
    tpProgressPct = roundN((favMove / tpDist) * 100, 1)
  } else if (favMove < 0 && slDist > 0) {
    tpProgressPct = roundN((favMove / slDist) * 100, 1)
  }

  let proximityTag = '⏳ WAIT TICK'
  let proximityTone = 'muted'
  if (hasLivePrice) {
    if (tpProgressPct >= 95) {
      proximityTag = '🎯 AT TARGET'
      proximityTone = 'green'
    } else if (tpProgressPct >= 70) {
      proximityTag = '🔥 NEAR TP'
      proximityTone = 'green'
    } else if (tpProgressPct >= 10) {
      proximityTag = '📈 IN PROFIT'
      proximityTone = 'green'
    } else if (tpProgressPct <= -70) {
      proximityTag = '🚨 NEAR SL'
      proximityTone = 'red'
    } else if (tpProgressPct <= -15) {
      proximityTag = '⚠️ UNDER WATER'
      proximityTone = 'amber'
    } else {
      proximityTag = '⚡ AT ENTRY'
      proximityTone = 'blue'
    }
  }

  const optEntry = Number(position.optionEntryPrem)
  const optSl = Number(position.optionSlPrem)
  const optTp = Number(position.optionTpPrem)
  const optionDistToTpPrem = isOpt && Number.isFinite(optTp) && Number.isFinite(optionLivePrem)
    ? roundN(optTp - optionLivePrem, 2)
    : null
  const optionDistToSlPrem = isOpt && Number.isFinite(optSl) && Number.isFinite(optionLivePrem)
    ? roundN(optionLivePrem - optSl, 2)
    : null
  const optionPremMovePct = isOpt && optEntry > 0 && Number.isFinite(optionLivePrem)
    ? roundN(((optionLivePrem - optEntry) / optEntry) * 100, 2)
    : null

  // Rupee (₹) amounts toward Stop Loss and Target
  const optQty = Number(position.optionQty) || qty
  const maxLossInr = isOpt
    ? roundN(Math.abs(Number(position.optionStopLossInr) || ((optEntry > 0 && Number.isFinite(optSl)) ? Math.max(0, optEntry - optSl) * optQty : (Number(position.riskAmount) || 0))), 2)
    : roundN(Math.abs(Number(position.riskAmount) || (qty * slDist * effFx)), 2)
  const targetProfitInr = isOpt
    ? roundN(Math.max(0, Number(position.optionTargetProfitInr) || ((optEntry > 0 && Number.isFinite(optTp)) ? Math.max(0, optTp - optEntry) * optQty : 0)), 2)
    : roundN(Math.max(0, qty * tpDist * effFx), 2)
  const curMtmForDist = Number.isFinite(mtm) ? mtm : 0
  const inrToTarget = targetProfitInr > 0 ? roundN(Math.max(0, targetProfitInr - curMtmForDist), 2) : null
  const inrCushionToSl = maxLossInr > 0 ? roundN(Math.max(0, curMtmForDist + maxLossInr), 2) : null
  const entryMs = position.entryAt ? Date.parse(position.entryAt) : NaN
  const heldMinutes = Number.isFinite(entryMs) ? Math.max(0, Math.round((now.getTime() - entryMs) / 60_000)) : null

  return {
    currentPrice: hasLivePrice ? roundN(px, 2) : null,
    lastClose: hasLivePrice ? roundN(px, 2) : null,
    hasLivePrice,
    moveFromEntry,
    moveFromEntryPct,
    mtm: roundedMtm,
    estCharges,
    estChargesBreakdown: estChargesObj,
    netMtm,
    mtmPct,
    currentR,
    distToTp,
    distToTpPct,
    distToSl,
    distToSlPct,
    entryAnchorPct,
    barFillPct,
    tpProgressPct,
    maxLossInr,
    targetProfitInr,
    inrToTarget,
    inrCushionToSl,
    heldMinutes,
    proximityTag,
    proximityTone,
    optionLivePrem,
    optionDistToTpPrem,
    optionDistToSlPrem,
    optionPremMovePct
  }
}
