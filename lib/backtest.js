// Walk-forward bar-by-bar backtester comparing Legacy Simple EMA vs Multi-Factor v2.
// Replays stored or freshly fetched bars with realistic charges, ATR stops, breakeven/trailing, and cooldowns.

import { withIndicators, analyze } from './strategy.js'
import { resampleBars } from './ta.js'
import { sizePosition, netPnlAfterCharges } from './sizing.js'
import { checkStopTarget, updateTrailingStop } from './agent.js'
import { computeRiskMetrics } from './risk-metrics.js'

export function runSingleBacktest(rows, config, mode = 'multifactor', fxRate = 1, opts = {}) {
  const wallet = config.wallet || {}
  const risk = config.risk || {}
  const strategyCfg = mode === 'legacy'
    ? { ...config.strategy, mode: 'simple', allowShorts: config.strategy?.allowShorts ?? false }
    : { ...config.strategy, mode: 'multifactor', requireClosedBar: false }

  const startEquity = Number(wallet.startingEquity) || 20000
  let equity = startEquity
  let peakEquity = startEquity
  let maxDrawdownPct = 0
  let position = null
  let cooldownLeft = 0
  const trades = []
  const equityCurve = []

  const lookback = Number(opts.lookback) > 0 ? Number(opts.lookback) : 0
  const warmup = (Number(strategyCfg.slowEma) || 50) + 5
  for (let i = warmup; i < rows.length; i++) {
    const bar = rows[i]
    const slice = lookback > 0 ? rows.slice(Math.max(0, i - lookback), i + 1) : rows.slice(0, i + 1)

    if (cooldownLeft > 0) cooldownLeft--

    // 1) Check SL/TP first
    if (position) {
      const hit = checkStopTarget(position, bar)
      if (hit) {
        const entryValue = position.entryValue
        const exitValue = position.qty * hit.price * fxRate
        const pnl = netPnlAfterCharges(entryValue, exitValue, config, position.status)
        equity = Math.max(0, equity + pnl.netPnl)
        peakEquity = Math.max(peakEquity, equity)
        const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0
        if (dd > maxDrawdownPct) maxDrawdownPct = dd
        trades.push({
          direction: position.status,
          entryAt: position.entryAt,
          exitAt: bar.t,
          entryPrice: position.entryPrice,
          exitPrice: hit.price,
          reason: hit.reason,
          netPnl: pnl.netPnl,
          charges: pnl.chargesTotal
        })
        if (mode === 'multifactor' && hit.reason === 'STOP_LOSS') {
          cooldownLeft = Number(risk.cooldownBarsAfterSl) || 3
        }
        position = null
        equityCurve.push({ t: bar.t, equity })
        continue
      }
      if (mode === 'multifactor') {
        position = updateTrailingStop(position, bar, Number(bar.atr), risk).position
      }
    }

    // 2) Strategy signals
    const res = analyze(slice, strategyCfg, position, { risk, charges: config.charges })
    if (res.entry && !position && (mode === 'legacy' || cooldownLeft === 0)) {
      const price = Number(bar.close)
      const dir = res.entry.direction || 'long'
      const atrVal = Number(bar.atr)
      const stopMult = Number(risk.stopAtrMult) || 1.5
      const minStopPct = Number(risk.minStopPct) || 0.15
      let slDist = Number.isFinite(atrVal) && atrVal > 0 ? atrVal * stopMult : (price * (Number(risk.stopLossPct) || 2)) / 100
      slDist = Math.max(slDist, (price * minStopPct) / 100)
      const tpMult = mode === 'legacy' ? 2.0 : (Number(risk.takeProfitRMult) || 2.2)
      const sl = dir === 'short' ? price + slDist : price - slDist
      const tp = dir === 'short' ? price - slDist * tpMult : price + slDist * tpMult

      const sizing = sizePosition({
        entryPrice: price,
        stopLoss: sl,
        equity,
        riskPct: Number(wallet.riskPerTradePercent) || 2,
        direction: dir,
        fxRate
      })
      if (!sizing.error) {
        const maxLev = Number(wallet.maxLeverage) || 3
        const maxQty = (equity * maxLev) / (price * fxRate)
        const qty = Math.floor(Math.min(sizing.qty, maxQty) * 100) / 100
        if (qty > 0) {
          position = {
            status: dir,
            entryPrice: price,
            entryAt: bar.t,
            qty,
            entryValue: qty * price * fxRate,
            stopLoss: sl,
            takeProfit: tp,
            slDistance: slDist
          }
        }
      }
    } else if (res.exit && position) {
      const exitPrice = Number(bar.close)
      const entryValue = position.entryValue
      const exitValue = position.qty * exitPrice * fxRate
      const pnl = netPnlAfterCharges(entryValue, exitValue, config, position.status)
      equity = Math.max(0, equity + pnl.netPnl)
      peakEquity = Math.max(peakEquity, equity)
      const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0
      if (dd > maxDrawdownPct) maxDrawdownPct = dd
      trades.push({
        direction: position.status,
        entryAt: position.entryAt,
        exitAt: bar.t,
        entryPrice: position.entryPrice,
        exitPrice,
        reason: res.exit.reason || 'SIGNAL_EXIT',
        netPnl: pnl.netPnl,
        charges: pnl.chargesTotal
      })
      position = null
    }
    equityCurve.push({ t: bar.t, equity })
  }

  const wins = trades.filter((t) => t.netPnl > 0)
  const losses = trades.filter((t) => t.netPnl <= 0)
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0)
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0))
  const totalCharges = trades.reduce((s, t) => s + t.charges, 0)
  const netPnl = equity - startEquity
  const riskMetrics = computeRiskMetrics({ equityCurve, trades, startingEquity: startEquity })

  return {
    mode,
    barsTested: Math.max(0, rows.length - warmup),
    tradesCount: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? Math.round((wins.length / trades.length) * 1000) / 10 : null,
    profitFactor: grossLoss > 0 ? Math.round((grossWin / grossLoss) * 100) / 100 : (grossWin > 0 ? 99 : null),
    netPnl: Math.round(netPnl * 100) / 100,
    returnPct: Math.round((netPnl / startEquity) * 10000) / 100,
    totalCharges: Math.round(totalCharges * 100) / 100,
    maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
    sharpe: riskMetrics.sharpe,
    sortino: riskMetrics.sortino,
    calmar: riskMetrics.calmar,
    var95Pct: riskMetrics.var95Pct,
    expectedShortfallPct: riskMetrics.expectedShortfallPct,
    maxDrawdownRecovered: riskMetrics.maxDrawdownRecovered,
    expectancy: trades.length ? Math.round((netPnl / trades.length) * 100) / 100 : 0,
    recentTrades: trades.slice(-10).reverse(),
    equityCurve: equityCurve.slice(-120)
  }
}

export function compareBacktests(bars, config, fxRate = 1) {
  const rows5m = withIndicators(bars || [], config.strategy || {})
  const sigTf = Number(config.strategy?.signalTimeframeMin) || 15
  const barsV2 = sigTf > 5 ? resampleBars(bars || [], sigTf) : (bars || [])
  const rowsV2 = barsV2.length >= ((config.strategy?.slowEma || 50) + 10)
    ? withIndicators(barsV2, config.strategy || {})
    : rows5m
  return {
    barsTotal: rows5m.length,
    barsV2Total: rowsV2.length,
    v2Timeframe: rowsV2 === rows5m ? '5m' : `${sigTf}m`,
    from: rows5m[0]?.t || null,
    to: rows5m[rows5m.length - 1]?.t || null,
    legacy: runSingleBacktest(rows5m, config, 'legacy', fxRate),
    multifactor: runSingleBacktest(rowsV2, config, 'multifactor', fxRate)
  }
}
