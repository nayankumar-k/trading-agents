// Position sizing + P&L with charges and optional FX conversion.
// Wallet and all money figures (equity, riskAmount, entryValue, P&L) are in the wallet currency (INR).
// When an instrument is quoted in another currency (e.g. USD for GC=F, SI=F, CL=F),
// fxRate converts 1 unit of quote currency -> wallet currency (e.g. USDINR = 84.5).

export function sizePosition({ entryPrice, stopLoss, equity, riskPct, direction = 'long', fxRate = 1 }) {
  const fx = Number(fxRate) > 0 ? Number(fxRate) : 1
  const slDistance = direction === 'short' ? stopLoss - entryPrice : entryPrice - stopLoss
  if (!(slDistance > 0)) {
    return { error: direction === 'short' ? 'stopLoss must be above entryPrice for a short' : 'stopLoss must be below entryPrice for a long' }
  }
  const riskAmount = (equity * riskPct) / 100
  const slDistanceWallet = slDistance * fx
  const qty = riskAmount / slDistanceWallet
  const entryValue = qty * entryPrice * fx
  return {
    qty,
    riskAmount,
    slDistance,
    slDistanceWallet,
    entryValue,
    fxRate: fx,
    slPercent: (slDistance / entryPrice) * 100,
    direction
  }
}

// Charges for a round trip. Input values are INR-denominated values (entryValue -> exitValue).
// Percentage fields are expressed in percent (0.05 = 0.05%), so divide by 100.
export function roundTripCharges(entryValue, exitValue, cfg) {
  const c = {
    brokerFlatFee: Number(cfg.charges?.brokerFlatFee) || 0,
    exchangePct: Number(cfg.charges?.exchangePct) || 0.05,
    sttPct: Number(cfg.charges?.sttPct) || 0.025,
    gstPct: Number(cfg.charges?.gstPct) || 18
  }
  const turnover = entryValue + exitValue
  const sebiTurnoverTax = (c.exchangePct / 100) * turnover
  const stt = (c.sttPct / 100) * exitValue // STT on the sell/exit side
  const brokerFlat = c.brokerFlatFee
  const gst = (c.gstPct / 100) * (sebiTurnoverTax + stt + brokerFlat)
  const chargesTotal = sebiTurnoverTax + stt + gst + brokerFlat
  return { sebiTurnoverTax, stt, gst, brokerFlatFee: brokerFlat, chargesTotal, cfg: c }
}

export function grossPnl({ entryValue, exitValue, direction }) {
  return direction === 'long' ? exitValue - entryValue : entryValue - exitValue
}

export function netPnlAfterCharges(entryValue, exitValue, cfg, direction) {
  const gross = grossPnl({ entryValue, exitValue, direction })
  const charges = roundTripCharges(entryValue, exitValue, cfg)
  return { ...charges, grossPnl: gross, netPnl: gross - charges.chargesTotal }
}

export function mtm(qty, lastPrice, entryPrice, direction = 'long', fxRate = 1) {
  const fx = Number(fxRate) > 0 ? Number(fxRate) : 1
  const sign = direction === 'short' ? -1 : 1
  return qty * (lastPrice - entryPrice) * sign * fx
}

/**
 * Check whether the latest bar or live spot price hit stopLoss, takeProfit,
 * or an explicit per-trade max profit rupee cap.
 * Shared across Loop 1 Agent and 1m Momentum Agents so exits never diverge.
 */
export function checkStopTarget(position, bar = null, liveSpot = null, opts = null) {
  if (!position || (!bar && !Number.isFinite(Number(liveSpot)))) return null
  const live = Number(liveSpot)
  const hasLive = Number.isFinite(live) && live > 0
  const maxProfitCap = Number(opts?.maxProfitPerTradeInr) || 0
  if (maxProfitCap > 0 && Number.isFinite(Number(opts?.liveMtm)) && Number(opts.liveMtm) >= maxProfitCap) {
    const fill = hasLive ? live : Number(bar?.close ?? position.entryPrice)
    if (Number.isFinite(fill) && fill > 0) return { price: fill, reason: 'MAX_PROFIT_CAP' }
  }
  const sl = Number(position.stopLoss)
  const tp = Number(position.takeProfit)
  const entry = Number(position.entryPrice)
  const slInProfit = Number.isFinite(entry) && (position.status === 'long' ? sl > entry : sl < entry)
  const slReason = slInProfit || position.trailStage === 'trailing' ? 'TRAILING_STOP' : 'STOP_LOSS'

  const open = Number(bar?.open)
  const rawHigh = Number(bar?.high)
  const rawLow = Number(bar?.low)
  const high = Number.isFinite(rawHigh) ? (hasLive ? Math.max(rawHigh, live) : rawHigh) : (hasLive ? live : NaN)
  const low = Number.isFinite(rawLow) ? (hasLive ? Math.min(rawLow, live) : rawLow) : (hasLive ? live : NaN)
  if (![high, low].every(Number.isFinite)) return null

  if (position.status === 'long') {
    if (Number.isFinite(sl) && low <= sl) {
      const fill = Number.isFinite(open) && open < sl
        ? open
        : (hasLive && live < sl && !(Number.isFinite(rawLow) && rawLow <= sl) ? live : sl)
      return { price: fill, reason: slReason }
    }
    if (Number.isFinite(tp) && high >= tp) {
      const fill = Number.isFinite(open) && open > tp
        ? open
        : (hasLive && live > tp && !(Number.isFinite(rawHigh) && rawHigh >= tp) ? live : tp)
      return { price: fill, reason: 'TAKE_PROFIT' }
    }
  } else if (position.status === 'short') {
    if (Number.isFinite(sl) && high >= sl) {
      const fill = Number.isFinite(open) && open > sl
        ? open
        : (hasLive && live > sl && !(Number.isFinite(rawHigh) && rawHigh >= sl) ? live : sl)
      return { price: fill, reason: slReason }
    }
    if (Number.isFinite(tp) && low <= tp) {
      const fill = Number.isFinite(open) && open < tp
        ? open
        : (hasLive && live < tp && !(Number.isFinite(rawLow) && rawLow <= tp) ? live : tp)
      return { price: fill, reason: 'TAKE_PROFIT' }
    }
  }
  return null
}
