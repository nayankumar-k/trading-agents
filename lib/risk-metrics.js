// Portfolio & Backtest Risk-Return Analytics (inspired by TauricResearch/TradingAgents compute/risk.ts).
// Zero external dependencies; computes Sharpe, Sortino, Calmar, 95% VaR, Expected Shortfall,
// and drawdown recovery cleanly with outlier split/rollover filtering.

function round(v, decimals = 2) {
  if (!Number.isFinite(v)) return null
  const f = 10 ** decimals
  return Math.round(v * f) / f
}

export function computeRiskMetrics({ equityCurve = [], trades = [], startingEquity = 20000 } = {}) {
  const startEq = Number(startingEquity) > 0 ? Number(startingEquity) : 20000

  // Prefer realized per-trade equity returns when >= 4 trades exist; fall back to equity curve steps.
  const rawReturns = []
  const hasExplicitBasis = Array.isArray(trades) && trades.some((t) => Number(t?.equityBefore) > 0)
  if (Array.isArray(trades) && trades.length >= 4) {
    let eq = startEq
    for (const t of trades) {
      const np = Number(t?.netPnl)
      const basisEq = Number(t?.equityBefore) > 0 ? Number(t.equityBefore) : eq
      if (!Number.isFinite(np) || basisEq <= 0) continue
      const r = np / basisEq
      rawReturns.push(r)
      eq = Math.max(1e-6, basisEq + np)
    }
  } else if (Array.isArray(equityCurve) && equityCurve.length >= 5) {
    for (let i = 1; i < equityCurve.length; i++) {
      const prev = Number(equityCurve[i - 1]?.equity)
      const cur = Number(equityCurve[i]?.equity)
      if (!(prev > 0) || !Number.isFinite(cur)) continue
      const r = (cur - prev) / prev
      if (r !== 0) rawReturns.push(r)
    }
  }

  let splitFilteredCount = 0
  const returns = rawReturns.filter((r) => {
    if (!Number.isFinite(r)) return false
    if (r <= -0.45) { splitFilteredCount++; return false }
    return true
  })

  // Drawdown depth and recovery tracking: use deposit-neutral indexed curve when explicit per-trade basis is supplied
  const curve = hasExplicitBasis
    ? (() => {
        const arr = [100]
        let idx = 100
        for (const r of returns) {
          idx = Math.max(0, idx * (1 + r))
          arr.push(idx)
        }
        return arr
      })()
    : Array.isArray(equityCurve) && equityCurve.length >= 2
      ? equityCurve.map((p) => Number(p?.equity)).filter(Number.isFinite)
      : (() => {
          const arr = [startEq]
          let eq = startEq
          for (const t of (trades || [])) {
            eq = Math.max(0, eq + (Number(t?.netPnl) || 0))
            arr.push(eq)
          }
          return arr
        })()

  const baseForReturn = curve[0] ?? startEq
  let peak = baseForReturn
  let maxDd = 0
  let peakIdx = 0
  let troughIdx = 0
  let maxPeakBeforeTrough = peak
  for (let i = 0; i < curve.length; i++) {
    const v = curve[i]
    if (v > peak) {
      peak = v
      peakIdx = i
    }
    const dd = peak > 0 ? ((peak - v) / peak) * 100 : 0
    if (dd > maxDd) {
      maxDd = dd
      troughIdx = i
      maxPeakBeforeTrough = peak
    }
  }
  const lastEq = curve.length ? curve[curve.length - 1] : baseForReturn
  const totalReturnPct = baseForReturn > 0 ? ((lastEq - baseForReturn) / baseForReturn) * 100 : 0
  let maxDrawdownRecovered = maxDd === 0
  if (maxDd > 0 && troughIdx < curve.length - 1) {
    maxDrawdownRecovered = curve.slice(troughIdx + 1).some((v) => v >= maxPeakBeforeTrough)
  }

  if (returns.length < 4) {
    return {
      samplesCount: returns.length,
      splitFilteredCount,
      totalReturnPct: round(totalReturnPct, 2),
      maxDrawdownPct: round(maxDd, 2),
      maxDrawdownRecovered,
      sharpe: null,
      sortino: null,
      calmar: maxDd > 0 && returns.length > 0 ? round(totalReturnPct / maxDd, 2) : null,
      var95Pct: null,
      expectedShortfallPct: null
    }
  }

  const n = returns.length
  const mean = returns.reduce((s, r) => s + r, 0) / n
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, n - 1)
  const std = Math.sqrt(variance)

  const downSq = returns.reduce((s, r) => s + (r < 0 ? r * r : 0), 0) / n
  const downsideDev = Math.sqrt(downSq)

  // Scale conservatively using annualized trade cadence factor clamped cleanly for intraday
  const scale = Math.sqrt(Math.min(252, Math.max(12, n * 4)))
  const sharpe = std > 1e-9 ? round((mean / std) * scale, 2) : null
  const sortino = downsideDev > 1e-9 ? round((mean / downsideDev) * scale, 2) : (mean > 0 ? 99 : null)
  const calmar = maxDd > 0.01 ? round(totalReturnPct / maxDd, 2) : null

  const sortedAsc = [...returns].sort((a, b) => a - b)
  const tailCount = Math.max(1, Math.floor(n * 0.05))
  const varIdx = Math.min(n - 1, Math.max(0, tailCount - 1))
  const var95Pct = sortedAsc[varIdx] < 0 ? round(Math.abs(sortedAsc[varIdx]) * 100, 2) : 0
  const tailSlice = sortedAsc.slice(0, tailCount)
  const tailMean = tailSlice.reduce((s, r) => s + r, 0) / tailSlice.length
  const expectedShortfallPct = tailMean < 0 ? round(Math.abs(tailMean) * 100, 2) : 0

  return {
    samplesCount: n,
    splitFilteredCount,
    totalReturnPct: round(totalReturnPct, 2),
    maxDrawdownPct: round(maxDd, 2),
    maxDrawdownRecovered,
    sharpe,
    sortino,
    calmar,
    var95Pct,
    expectedShortfallPct
  }
}
