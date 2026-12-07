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
