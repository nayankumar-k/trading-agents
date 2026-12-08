// Loop 2 Background Walk-Forward Optimizer & Post-Trade Research Coach.
// Zero external dependencies; runs strictly at low priority during idle gaps,
// yields on every candidate, and preempts immediately if Loop 1 wakes.
import { withIndicators } from './strategy.js'
import { runSingleBacktest } from './backtest.js'
import { hexId } from './orchestrator.js'

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve))
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function cooperativeYield(orchestrator) {
  await yieldEventLoop()
  while (orchestrator?.isLoop1Busy?.()) {
    await sleepMs(60)
  }
}

export function buildCandidateGrid(baseConfig = {}) {
  const curScore = Number(baseConfig.strategy?.minScore) || 76
  const curAdx = Number(baseConfig.strategy?.minAdx) || 20
  const curSl = Number(baseConfig.risk?.stopAtrMult) || 2.5
  const curTp = Number(baseConfig.risk?.takeProfitRMult) || 2.5

  const scores = [...new Set([72, curScore, 76, 80])]
  const adxs = [...new Set([18, curAdx, 20, 24])]
  const sls = [...new Set([2.0, curSl, 2.5, 3.0])]
  const tps = [...new Set([2.0, curTp, 2.5, 3.0])]

  const seen = new Set()
  const grid = []
  const push = (minScore, minAdx, stopAtrMult, takeProfitRMult) => {
    const k = `${minScore}|${minAdx}|${stopAtrMult}|${takeProfitRMult}`
    if (seen.has(k)) return
    seen.add(k)
    grid.push({ strategy: { minScore, minAdx }, risk: { stopAtrMult, takeProfitRMult } })
  }

  // Axis + diagonal sweep capped cleanly to ~22 combos to stay well inside 512m / low CPU budget
  for (const s of scores) {
    for (const a of adxs) {
      push(s, a, curSl, curTp)
    }
  }
  for (const sl of sls) {
    for (const tp of tps) {
      push(curScore, curAdx, sl, tp)
    }
  }
  return grid.slice(0, 24)
}

export function splitTrainOos(rowsInd, { trainRatio = 0.7, warmup = 55 } = {}) {
  if (!Array.isArray(rowsInd) || rowsInd.length < warmup * 3 + 40) {
    return null
  }
  const splitIdx = Math.floor(rowsInd.length * Math.max(0.5, Math.min(0.85, trainRatio)))
  const trainRows = rowsInd.slice(0, splitIdx)
  // Include exact prior `warmup` bars immediately before splitIdx so OOS trading starts right at splitIdx without lookahead
  const oosRows = rowsInd.slice(Math.max(0, splitIdx - warmup))
  if (trainRows.length <= warmup + 20 || oosRows.length <= warmup + 20) return null
  return { trainRows, oosRows, splitIdx, splitAt: rowsInd[splitIdx]?.t || null }
}

export function passesWalkForwardGate({ baselineTrain, baselineOos, candTrain, candOos, gate = {} }) {
  const minOosTrades = Number(gate.minOosTrades) || 8
  const minProfitFactor = Number(gate.minProfitFactor) || 1.25
  const minImprovementMult = Number(gate.minImprovementMult) || 1.15
  const maxDdSlackPct = Number(gate.maxDdSlackPct) || 1.5
  const minExpectancyRetention = Number(gate.minExpectancyRetention) || 0.50

  if (!candOos || (candOos.tradesCount || 0) < minOosTrades) {
    return { ok: false, reason: `Insufficient OOS trades (${candOos?.tradesCount || 0} < ${minOosTrades})` }
  }
  if ((candOos.netPnl || 0) <= 0) {
    return { ok: false, reason: `Negative or flat OOS net P&L (₹${candOos.netPnl || 0})` }
  }
  const pf = Number(candOos.profitFactor) || 0
  if (pf < minProfitFactor) {
    return { ok: false, reason: `OOS Profit Factor ${pf} < ${minProfitFactor}` }
  }
  const baseNet = Number(baselineOos?.netPnl) || 0
  const requiredNet = baseNet > 0 ? baseNet * minImprovementMult : Math.max(300, baseNet + 500)
  if (candOos.netPnl <= requiredNet) {
    return { ok: false, reason: `OOS gain too small (₹${candOos.netPnl.toFixed(0)} <= required ₹${requiredNet.toFixed(0)})` }
  }
  const baseDd = Number(baselineOos?.maxDrawdownPct) || 10
  if ((candOos.maxDrawdownPct || 0) > baseDd + maxDdSlackPct) {
    return { ok: false, reason: `OOS drawdown ${candOos.maxDrawdownPct}% exceeds limit (${(baseDd + maxDdSlackPct).toFixed(1)}%)` }
  }
  const trainExp = Number(candTrain?.expectancy) || 0
  const oosExp = Number(candOos?.expectancy) || 0
  const retention = trainExp > 0 ? oosExp / trainExp : (oosExp > 0 ? 1 : 0)
  if (trainExp > 0 && retention < minExpectancyRetention) {
    return { ok: false, reason: `OOS/Train expectancy retention ${(retention * 100).toFixed(0)}% < ${(minExpectancyRetention * 100).toFixed(0)}% (overfit risk)` }
  }
  return {
    ok: true,
    retention: Math.round(retention * 100) / 100,
    improvementPct: baseNet > 0 ? Math.round(((candOos.netPnl - baseNet) / baseNet) * 1000) / 10 : null
  }
}

export class Researcher {
  constructor({ config, store, provider, ai = null, tracer = null, orchestrator = null } = {}) {
    this.config = config
    this.store = store
    this.provider = provider
    this.ai = ai
    this.tracer = tracer
    this.orchestrator = orchestrator
    this._running = false
    this._aborted = false
    this._abortReason = null
    this.lastRunAt = store?.getResearchState?.()?.lastRunAt || null
    this.lastRunSummary = store?.getResearchState?.()?.lastRunSummary || null

    if (this.orchestrator?.registerLoop2Preemptor) {
      this.orchestrator.registerLoop2Preemptor((reason) => this.abort(reason))
    }
  }

  abort(reason = 'preempted_by_loop1') {
    if (!this._running) return false
    this._aborted = true
    this._abortReason = reason
    return true
  }

  isRunning() {
    return this._running
  }

  canRunIdle(now = new Date()) {
    const rCfg = this.config.research || {}
    if (rCfg.enabled === false) return { ok: false, reason: 'disabled' }
    if (this._running) return { ok: false, reason: 'already_running' }
    if (this.orchestrator?.isLoop1Busy?.()) return { ok: false, reason: 'loop1_busy' }
    if ((this.store?.getPositions?.() || []).length > 0) return { ok: false, reason: 'position_open' }

    const decisions = Object.values(this.store?.data?.decisions || {})
    if (decisions.some((d) => d?.armedSetup?.armed || d?.detectedPattern)) {
      return { ok: false, reason: 'pattern_active' }
    }

    const intervalMs = (Number(rCfg.intervalHours) || 12) * 60 * 60 * 1000
    const lastMs = this.lastRunAt ? Date.parse(this.lastRunAt) : 0
    if (lastMs && (now.getTime() - lastMs) < intervalMs) {
      return { ok: false, reason: 'cooldown' }
    }
    return { ok: true }
  }

  async runWalkForwardCycle({ symbols = null, manual = false } = {}) {
    if (this._running) return { ok: false, error: 'Research loop already running' }
    if (this.orchestrator?.isLoop1Busy?.()) {
      return { ok: false, conflict: true, error: 'Loop 1 execution cycle is active — try again in a few seconds' }
    }

    this._running = true
    this._aborted = false
    this._abortReason = null
    this.orchestrator?.setLoop2Running?.(true)

    const traceId = hexId(16)
    const rootSpanId = hexId(8)
    const startedMs = Date.now()
    const targetSyms = (symbols?.length
      ? this.config.symbols.filter((s) => symbols.includes(s.id))
      : (this.config.symbols || []).slice(0, Number(this.config.research?.maxSymbolsPerRun) || 4))

    const proposalsCreated = []
    const symbolReports = []

    try {
      for (const sym of targetSyms) {
        if (this._aborted) break

        let fetched = null
        try {
          if (typeof this.provider?.getResearchBars === 'function') {
            fetched = await this.provider.getResearchBars(sym, '5m', '60d')
          } else {
            fetched = { bars: this.store?.getLastBars?.(sym.id) || [], quality: { usable: true } }
          }
        } catch (err) {
          symbolReports.push({ symbol: sym.id, status: 'FETCH_ERROR', reason: err.message })
          continue
        }

        const bars = fetched?.bars || []
        const warmup = (Number(this.config.strategy?.slowEma) || 50) + 5
        if (bars.length < warmup * 3 + 50) {
          symbolReports.push({ symbol: sym.id, status: 'INSUFFICIENT_HISTORY', bars: bars.length })
          continue
        }

        const fxRate = this.config.symbols?.find((s) => s.id === sym.id)?.currency === 'INR'
          ? 1
          : (this.store?.getFxRate?.('USDINR')?.rate || 84.5)

        const rowsInd = withIndicators(bars, { ...this.config.strategy, symbol: sym.id })
        const split = splitTrainOos(rowsInd, {
          trainRatio: Number(this.config.research?.trainRatio) || 0.7,
          warmup
        })
        if (!split) {
          symbolReports.push({ symbol: sym.id, status: 'SPLIT_TOO_SMALL', bars: bars.length })
          continue
        }

        const lookback = 200
        const baselineTrain = runSingleBacktest(split.trainRows, this.config, 'multifactor', fxRate, { lookback })
        const baselineOos = runSingleBacktest(split.oosRows, this.config, 'multifactor', fxRate, { lookback })

        const grid = buildCandidateGrid(this.config)
        const trainRanked = []
        for (const cand of grid) {
          if (this._aborted) break
          const candCfg = {
            ...this.config,
            strategy: { ...this.config.strategy, ...cand.strategy, symbol: sym.id },
            risk: { ...this.config.risk, ...cand.risk }
          }
          const tr = runSingleBacktest(split.trainRows, candCfg, 'multifactor', fxRate, { lookback })
          if ((tr.tradesCount || 0) >= (Number(this.config.research?.minTrainTrades) || 10)) {
            trainRanked.push({ cand, candCfg, train: tr })
          }
          await cooperativeYield(this.orchestrator)
        }

        if (this._aborted) break

        // Sort top 3 train candidates by netPnl balanced with profitFactor
        trainRanked.sort((a, b) => {
          const sa = (a.train.netPnl || 0) * Math.min(2.5, Number(a.train.profitFactor) || 1)
          const sb = (b.train.netPnl || 0) * Math.min(2.5, Number(b.train.profitFactor) || 1)
          return sb - sa
        })

        let winner = null
        let bestRejectReason = trainRanked.length ? 'No candidate passed OOS anti-overfit gate' : 'No candidate met minTrainTrades'
        for (const item of trainRanked.slice(0, 3)) {
          if (this._aborted) break
          const oos = runSingleBacktest(split.oosRows, item.candCfg, 'multifactor', fxRate, { lookback })
          const gate = passesWalkForwardGate({
            baselineTrain,
            baselineOos,
            candTrain: item.train,
            candOos: oos,
            gate: this.config.research?.gate || {}
          })
          await cooperativeYield(this.orchestrator)
          if (gate.ok) {
            if (!winner || oos.netPnl > winner.oos.netPnl) {
              winner = { ...item, oos, gate }
            }
          } else {
            bestRejectReason = gate.reason
          }
        }

        if (winner && !this._aborted) {
          const hasDiff = (
            winner.cand.strategy.minScore !== this.config.strategy?.minScore ||
            winner.cand.strategy.minAdx !== this.config.strategy?.minAdx ||
            winner.cand.risk.stopAtrMult !== this.config.risk?.stopAtrMult ||
            winner.cand.risk.takeProfitRMult !== this.config.risk?.takeProfitRMult
          )
          if (hasDiff) {
            let coachNote = null
            if (!this.orchestrator?.isLoop1Busy?.() && this.ai && this.ai.mode !== 'OFF') {
              const journal = (this.store?.getJournal?.(100) || []).filter((j) => j.symbol === sym.id && j.status === 'closed')
              const recentLosses = journal.filter((j) => Number(j.netPnl) <= 0).slice(-3).map((j) => j.mistakeCategory).join(',') || 'none'
              const prompt =
                `${sym.id} OOS(${split.splitAt?.slice(0, 10) || 'split'}): base net=₹${baselineOos.netPnl} PF=${baselineOos.profitFactor} DD=${baselineOos.maxDrawdownPct}% -> ` +
                `cand(score=${winner.cand.strategy.minScore},adx=${winner.cand.strategy.minAdx},sl=${winner.cand.risk.stopAtrMult},tp=${winner.cand.risk.takeProfitRMult}) ` +
                `net=₹${winner.oos.netPnl} PF=${winner.oos.profitFactor} DD=${winner.oos.maxDrawdownPct}% ret=${winner.gate.retention}. RecentMistakes:${recentLosses}`
              coachNote = await this.ai.reviewResearchCandidate({
                symbol: sym.id,
                summaryPrompt: prompt,
                traceId,
                parentSpanId: rootSpanId
              })
            }

            const proposal = {
              id: `PROP-${sym.id}-${Date.now()}`,
              symbol: sym.id,
              status: 'PENDING',
              createdAt: new Date().toISOString(),
              splitAt: split.splitAt,
              barsTested: rowsInd.length,
              diff: winner.cand,
              baselineOos: {
                tradesCount: baselineOos.tradesCount,
                winRate: baselineOos.winRate,
                profitFactor: baselineOos.profitFactor,
                netPnl: baselineOos.netPnl,
                maxDrawdownPct: baselineOos.maxDrawdownPct,
                sharpe: baselineOos.sharpe ?? null,
                sortino: baselineOos.sortino ?? null,
                calmar: baselineOos.calmar ?? null,
                var95Pct: baselineOos.var95Pct ?? null,
                expectancy: baselineOos.expectancy
              },
              candidateOos: {
                tradesCount: winner.oos.tradesCount,
                winRate: winner.oos.winRate,
                profitFactor: winner.oos.profitFactor,
                netPnl: winner.oos.netPnl,
                maxDrawdownPct: winner.oos.maxDrawdownPct,
                sharpe: winner.oos.sharpe ?? null,
                sortino: winner.oos.sortino ?? null,
                calmar: winner.oos.calmar ?? null,
                var95Pct: winner.oos.var95Pct ?? null,
                expectancy: winner.oos.expectancy
              },
              candidateTrain: {
                tradesCount: winner.train.tradesCount,
                winRate: winner.train.winRate,
                profitFactor: winner.train.profitFactor,
                netPnl: winner.train.netPnl,
                expectancy: winner.train.expectancy
              },
              gate: winner.gate,
              coachNote: coachNote?.note || null,
              coachModel: coachNote?.model || null
            }
            this.store?.addResearchProposal?.(proposal)
            proposalsCreated.push(proposal)
            symbolReports.push({ symbol: sym.id, status: 'PROPOSAL_STAGED', proposalId: proposal.id, improvementPct: winner.gate.improvementPct })
          } else {
            symbolReports.push({ symbol: sym.id, status: 'BASELINE_OPTIMAL' })
          }
        } else if (!this._aborted) {
          symbolReports.push({ symbol: sym.id, status: 'NO_UPGRADE', reason: bestRejectReason, baselineOosNet: baselineOos.netPnl })
        }

        this.tracer?.appendEvent?.({
          taskType: 'researchOpt',
          symbol: sym.id,
          traceId,
          spanId: hexId(8),
          parentSpanId: rootSpanId,
          status: this._aborted ? 'ERROR' : 'OK',
          latencyMs: Date.now() - startedMs,
          message: `Walk-forward ${sym.id}: ${symbolReports[symbolReports.length - 1]?.status || (this._aborted ? 'PREEMPTED' : 'DONE')}`,
          detail: symbolReports[symbolReports.length - 1]?.reason || `OOS base ₹${baselineOos.netPnl}`,
          meta: symbolReports[symbolReports.length - 1] || null
        })
      }

      const latencyMs = Math.max(1, Date.now() - startedMs)
      const finishedAt = new Date().toISOString()
      this.lastRunAt = finishedAt
      this.lastRunSummary = {
        manual: Boolean(manual),
        aborted: this._aborted,
        abortReason: this._abortReason,
        latencyMs,
        finishedAt,
        proposalsCount: proposalsCreated.length,
        reports: symbolReports
      }
      this.store?.setResearchState?.({ lastRunAt: this.lastRunAt, lastRunSummary: this.lastRunSummary })

      this.tracer?.appendEvent?.({
        taskType: 'researchCycle',
        traceId,
        spanId: rootSpanId,
        status: this._aborted ? 'ERROR' : 'OK',
        latencyMs,
        message: `Loop 2 Research ${this._aborted ? 'PREEMPTED' : 'COMPLETE'} (${targetSyms.length} symbols, ${proposalsCreated.length} proposals)`,
        detail: this._aborted ? `Preempted: ${this._abortReason}` : symbolReports.map((r) => `${r.symbol}:${r.status}`).join(' · '),
        meta: this.lastRunSummary
      })

      this.store?.log?.(`RESEARCH: ${this._aborted ? `preempted (${this._abortReason})` : `completed in ${latencyMs}ms · ${proposalsCreated.length} proposal(s) staged`}`)
      return { ok: !this._aborted, ...this.lastRunSummary, proposals: proposalsCreated }
    } finally {
      this._running = false
      this.orchestrator?.setLoop2Running?.(false)
    }
  }
}
