import { withIndicators, analyze, evaluateSetup } from './strategy.js'
import { resampleBars, sessionKeyLevels } from './ta.js'
import { marketStatus, parseOffsetMinutes } from './hours.js'
import { sizePosition, netPnlAfterCharges, checkStopTarget } from './sizing.js'
import { computeOptionPlan, detectSupplyDemandZones, getIndexOptionMeta } from './patterns.js'
import { selectOptimalOptionStrike, repriceOptionPosition, computePositionLiveMetrics } from './options.js'
import { intervalToMinutes, computeBarQuality } from './provider.js'
import { buildMarketPacket } from './ai.js'
import { Orchestrator } from './orchestrator.js'
import { Researcher } from './researcher.js'
import { MomentumAgentManager } from './momentum-agents.js'
import {
  classifyMistake,
  computeAdaptiveEdge,
  evaluatePlaybookGuards,
  evaluateShadowOutcome,
  extractPatternCode,
  parseNearestBarrierAtr
} from './learner.js'

function fmt(v) {
  return Number.isFinite(v) ? Number(v).toFixed(4) : String(v)
}

export { checkStopTarget }

// Move stop loss to breakeven at +1R and trail by ATR after +1.4R (never loosens stop).
// Also tracks MFE (maxFavorableR) and MAE (maxAdverseR) for the Trade Journal.
export function updateTrailingStop(position, bar, atrVal, riskCfg = {}) {
  if (!position || !bar) return { position, updated: false }
  const slDist = Number(position.slDistance)
  if (!(slDist > 0)) return { position, updated: false }
  const entry = Number(position.entryPrice)
  const close = Number(bar.close)
  const high = Number(bar.high)
  const low = Number(bar.low)
  const isLong = position.status === 'long'
  const favPrice = isLong ? Math.max(close, Number.isFinite(high) ? high : close) : Math.min(close, Number.isFinite(low) ? low : close)
  const advPrice = isLong ? Math.min(close, Number.isFinite(low) ? low : close) : Math.max(close, Number.isFinite(high) ? high : close)
  const favR = isLong ? (favPrice - entry) / slDist : (entry - favPrice) / slDist
  const advR = isLong ? (entry - advPrice) / slDist : (advPrice - entry) / slDist
  const maxFavorableR = Math.max(Number(position.maxFavorableR) || 0, favR)
  const maxAdverseR = Math.max(Number(position.maxAdverseR) || 0, advR)

  let newSl = Number(position.stopLoss)
  let stage = position.trailStage || 'initial'

  const beEnabled = riskCfg.breakevenEnabled !== false
  const trailEnabled = riskCfg.trailEnabled !== false
  const beAt = Number(riskCfg.breakevenAtR) > 0 ? Number(riskCfg.breakevenAtR) : 1.0
  const trailStart = Number(riskCfg.trailStartR) > 0 ? Number(riskCfg.trailStartR) : 1.4
  const trailMult = Number(riskCfg.trailAtrMult) > 0 ? Number(riskCfg.trailAtrMult) : 1.3
  const beOffsetPct = riskCfg.beOffsetPct !== '' && riskCfg.beOffsetPct != null && Number(riskCfg.beOffsetPct) >= 0
    ? Number(riskCfg.beOffsetPct)
    : 0.35

  if (beEnabled && favR >= beAt) {
    const beLevel = isLong ? entry * (1 + beOffsetPct / 100) : entry * (1 - beOffsetPct / 100)
    if (isLong ? beLevel > newSl : beLevel < newSl) {
      newSl = beLevel
      stage = 'breakeven'
    }
  }

  if (trailEnabled && favR >= trailStart && Number.isFinite(atrVal) && atrVal > 0) {
    const trailLevel = isLong ? close - atrVal * trailMult : close + atrVal * trailMult
    if (isLong ? trailLevel > newSl : trailLevel < newSl) {
      newSl = trailLevel
      stage = 'trailing'
    }
  }

  const changed = newSl !== Number(position.stopLoss) || stage !== (position.trailStage || 'initial')
  return {
    position: { ...position, stopLoss: newSl, trailStage: stage, maxFavorableR, maxAdverseR },
    updated: changed
  }
}

export class Agent {
  constructor({ config, store, provider, telegram, ai = null, notify = null, orchestrator = null, researcher = null, momentumAgents = null }) {
    this.config = config
    this.store = store
    this.provider = provider
    this.telegram = telegram
    this.ai = ai
    this.notify = notify
    this.timer = null
    this.running = false
    const rt = store?.getRuntime?.() || {}
    if (rt.riskOverrides && typeof rt.riskOverrides === 'object') {
      this.config.risk = { ...(this.config.risk || {}), ...rt.riskOverrides }
    }
    this.paused = Boolean(rt.paused)
    this.dryRun = rt.dryRun !== undefined ? Boolean(rt.dryRun) : config?.risk?.autoExecute === false
    this.focusSymbol = rt.focusSymbol || null
    this.nextPollAt = null
    this.currentPollMs = config?.monitoring?.pollMs || 60000
    this.errorState = {} // symbolId -> { msg, cycles }
    this._traceDedup = new Set()
    this.orchestrator = orchestrator || new Orchestrator({ tracer: ai?.tracer || null, store, config })
    this.researcher = researcher || new Researcher({ config, store, provider, ai, tracer: ai?.tracer || null, orchestrator: this.orchestrator })
    this.momentumAgents = momentumAgents || new MomentumAgentManager({
      config, store, provider, ai, notify,
      checkEntryGuards: (sym, now) => this.checkEntryGuards(sym, now),
      executeEntry: (sym, rows, pos, row, now, dec, sizeMult) => this.emitEntry(sym, rows, pos, row, now, dec, sizeMult),
      executeExit: (sym, rows, pos, bar, now, exitInfo) => this.emitExit(sym, rows, pos, bar, now, exitInfo),
      resolveFxRate: (sym) => this.resolveFxRate(sym)
    })
  }

  _traceEvent(evt, dedupKey = null) {
    if (dedupKey) {
      if (this._traceDedup.has(dedupKey)) return
      this._traceDedup.add(dedupKey)
      if (this._traceDedup.size > 400) this._traceDedup.clear()
    }
    this.ai?.tracer?.appendEvent?.(evt)
  }

  handleSymbolError(id, err) {
    const msg = err.message
    const st = (this.errorState[id] = this.errorState[id] || { msg: null, cycles: 0 })
    if (st.msg !== msg) {
      this.store.log(`PROVIDER_ERR ${id}: ${msg}`)
      this._traceEvent({ taskType: 'providerError', symbol: id, status: 'ERROR', message: `Provider fetch error on ${id}`, detail: msg, error: msg })
      st.msg = msg
      st.cycles = 1
    } else {
      st.cycles++
      if (st.cycles > 0 && st.cycles % 6 === 0) {
        this.store.log(`PROVIDER_ERR ${id}: ${msg} (still failing, cycle ${st.cycles})`)
        this._traceEvent({ taskType: 'providerError', symbol: id, status: 'ERROR', message: `Repeated provider failure (cycle ${st.cycles})`, detail: msg, error: msg })
      }
    }
  }

  start() {
    this.running = true
    this.store.log('AGENT: monitoring started')
    this.momentumAgents?.restoreEnabled?.()
    this._loop()
    return this
  }

  async _loop() {
    if (!this.running) return
    const started = Date.now()
    await this.runCycle()
    if (!this.running) return
    const delayMs = this.computeNextPollMs()
    const elapsed = Date.now() - started
    const waitMs = Math.max(5000, delayMs - elapsed)
    this.currentPollMs = delayMs
    this.nextPollAt = new Date(Date.now() + waitMs).toISOString()
    this.timer = setTimeout(() => this._loop(), waitMs)
  }

  computeNextPollMs() {
    const normal = Number(this.config.monitoring?.pollMs) || 60000
    const fast = Number(this.config.monitoring?.fastPollMs) || 15000
    const hasOpen = this.store.getPositions().length > 0
    const decisions = Object.values(this.store.data.decisions || {})
    const vetoActive = this.ai?.mode === 'VETO_ACTIVE'
    const hasArmed = decisions.some((d) => {
      if (!(d?.verdict === 'ARMED' || d?.armedSetup?.armed)) return false
      if (vetoActive && d?.ai?.verdict === 'VETO') return false
      return true
    })
    const isFocusedOpen = Boolean(this.focusSymbol && (() => {
      const fs = (this.config.symbols || []).find((s) => s.id === this.focusSymbol)
      return fs && marketStatus(fs.hours, fs.holidays, fs.id, new Date()).status === 'open'
    })())
    const hasActiveMomo = Boolean(this.momentumAgents?.getStatus?.()?.items?.some((m) => m.enabled && m.marketStatus === 'open'))
    return (hasOpen || hasArmed || isFocusedOpen || hasActiveMomo) ? Math.min(normal, fast) : normal
  }

  setFocus(symbolId = null) {
    const clean = symbolId ? String(symbolId).trim().toUpperCase() : null
    if (clean && !(this.config.symbols || []).some((s) => s.id === clean)) {
      return { ok: false, error: `Unknown symbol ${clean}`, focusSymbol: this.focusSymbol }
    }
    this.focusSymbol = clean || null
    this.store?.setRuntime?.({ focusSymbol: this.focusSymbol })
    this.store.log(this.focusSymbol ? `AGENT: dedicated focus LOCKED on ${this.focusSymbol}` : 'AGENT: dedicated focus cleared (multi-symbol mode)')
    this.notify?.broadcastTick?.({ focusSymbol: this.focusSymbol, serverTime: new Date().toISOString() })
    return { ok: true, focusSymbol: this.focusSymbol }
  }

  stop() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.running = false
    this.researcher?.abort?.('agent_stopped')
    this.momentumAgents?.stopAllTimers?.()
    this.store.log('AGENT: monitoring stopped')
  }

  setPaused(flag) {
    this.paused = Boolean(flag)
    this.store?.setRuntime?.({ paused: this.paused })
    this.store.log(`AGENT: ${this.paused ? 'paused' : 'resumed'}`)
    return this.paused
  }

  setDryRun(flag) {
    this.dryRun = Boolean(flag)
    this.store?.setRuntime?.({ dryRun: this.dryRun })
    this.store.log(`AGENT: mode set to ${this.dryRun ? 'DRY-RUN (signals only)' : 'AUTO-EXECUTE (paper)'}`)
    return this.dryRun
  }

  async runCycle() {
    if (this.paused) {
      this.nextPollAt = new Date(Date.now() + this.config.monitoring.pollMs).toISOString()
      return
    }
    const started = Date.now()
    if (!this._bootReconciled) {
      this._bootReconciled = true
      try { await this.reconcileOutageOnBoot(new Date()) } catch (err) { this.store.log(`BOOT_RECONCILE_ERR: ${err.message}`) }
    }
    // One-time migration to the wallet-per-trade policy: keep the best trade only.
    if (!this._policyTrimChecked) {
      this._policyTrimChecked = true
      if (this.config.rotation?.trimToMaxOnStart !== false) {
        try { this.trimExcessPositions(new Date()) } catch (err) { this.store.log(`POLICY_ERR: ${err.message}`) }
      }
    }
    // Refresh USD/INR FX rate once per cycle if any symbol uses USD
    if (this.config.symbols.some((s) => String(s.currency || 'INR').toUpperCase() === 'USD') && typeof this.provider.getUsdInr === 'function') {
      try {
        const fx = await this.provider.getUsdInr()
        this.store.setFxRate('USDINR', fx)
      } catch {
        /* cached rate remains */
      }
    }
    // Parallel multi-index / multi-symbol evaluation pass (or dedicated single-symbol focus)
    const activeSymbols = this.focusSymbol
      ? this.config.symbols.filter((sym) => sym.id === this.focusSymbol || Boolean(this.store.getPosition(sym.id)))
      : this.config.symbols
    const candidates = []
    await Promise.allSettled(
      activeSymbols.map(async (sym) => {
        try {
          const manageOpenOnly = Boolean(this.focusSymbol && sym.id !== this.focusSymbol)
          const cand = await this.processSymbol(sym, new Date(), { deferEntry: true, manageOpenOnly })
          if (cand) candidates.push(cand)
        } catch (err) {
          this.store.log(`ERROR ${sym.id}: ${err.message}`)
        }
      })
    )
    if (candidates.length > 0) {
      candidates.sort((a, b) => (b.rankScore || 0) - (a.rankScore || 0))
      for (const c of candidates) {
        try {
          await this.emitEntry(c.sym, c.rows, this.store.getPosition(c.sym.id), c.entryRow, c.now, c.decision, c.sizeMult, c.idempotencyKey)
        } catch (err) {
          this.store.log(`ENTRY_ERR ${c.sym.id}: ${err.message}`)
        }
      }
    }
    const delayMs = this.computeNextPollMs()
    this.currentPollMs = delayMs
    this.nextPollAt = new Date(Date.now() + delayMs).toISOString()
    const livePositions = this.store.getPositions().map((p) => {
      const sym = (this.config.symbols || []).find((s) => s.id === p.symbol)
      const fxRate = Number(p.fxRate) > 0 ? Number(p.fxRate) : 1
      const bars = this.store.getLastBars?.(p.symbol) || []
      const spotNow = this.store.getLatestSpotPrice?.(p.symbol) ?? bars[bars.length - 1]?.close
      const metrics = computePositionLiveMetrics(p, spotNow, this.config, new Date(), fxRate) || {}
      return {
        ...p,
        currency: p.currency || sym?.currency || 'INR',
        fxRate,
        ...metrics
      }
    })
    const livePrices = Object.fromEntries(
      (this.config.symbols || [])
        .map((s) => [s.id, this.store.getLatestSpotPrice?.(s.id) ?? null])
        .filter(([, px]) => px != null)
    )
    this.notify?.broadcastTick?.({
      serverTime: new Date().toISOString(),
      pollMs: delayMs,
      nextPollAt: this.nextPollAt,
      positionsCount: livePositions.length,
      livePositions,
      livePrices,
      momentumAgents: this.momentumAgents?.getStatus?.() || undefined
    })
    this.store.touchHeartbeat?.()
    this.store.log(`AGENT: cycle complete (${Date.now() - started}ms · next ${Math.round(delayMs / 1000)}s)`)

    // Loop 2: Trigger low-priority walk-forward research only during verified idle windows
    if (this.running && this.researcher?.canRunIdle?.(new Date())?.ok) {
      this.researcher.runWalkForwardCycle({ manual: false }).catch((err) => {
        this.store.log(`RESEARCH_ERR: ${err.message}`)
      })
    }
  }

  _diagnoseShutdownCause(bh = {}) {
    if (bh.recoveredFromBackup) return 'Primary state.json was corrupt after sudden power loss — restored from .bak'
    if (bh.lastError) return bh.lastError
    const logs = this.store.data?.logs || []
    for (let i = logs.length - 1; i >= Math.max(0, logs.length - 40); i--) {
      if (/UNCAUGHT_ERR|UNHANDLED_REJECTION|STORE_ERR|PROVIDER_ERR/.test(logs[i])) {
        return logs[i].replace(/^\S+\s*\|\s*/, '').slice(0, 180)
      }
    }
    if (bh.cleanShutdown === false) return 'Unexpected machine shutdown, power loss, or forced container kill'
    return 'Machine downtime / restart gap'
  }

  async reconcileOutageOnBoot(now = new Date()) {
    const bh = this.store.bootHealth || {}
    const prevMs = bh.lastHeartbeatAt ? Date.parse(bh.lastHeartbeatAt) : 0
    const downtimeMs = prevMs ? Math.max(0, now.getTime() - prevMs) : 0
    const downtimeMin = Math.round(downtimeMs / 60000)
    const thresholdMs = Number(this.config.monitoring?.outageThresholdMs) || 90_000
    const unplanned = bh.cleanShutdown === false || bh.recoveredFromBackup === true
    const hasGap = Boolean(prevMs && downtimeMs > thresholdMs)
    const openPositions = this.store.getPositions()

    const walletAudit = this.store.auditWalletEquity?.(this.config) || { repaired: false }
    if (!unplanned && !hasGap && openPositions.length === 0 && !walletAudit.repaired) {
      return null
    }

    const settledPositions = []
    const barsBySymbol = new Map()
    const fetchSymBars = async (sym) => {
      if (barsBySymbol.has(sym.id)) return barsBySymbol.get(sym.id)
      let bars = []
      try {
        if (typeof this.provider?.getBarsWithMeta === 'function') {
          bars = (await this.provider.getBarsWithMeta(sym))?.bars || []
        } else if (typeof this.provider?.getBars === 'function') {
          bars = (await this.provider.getBars(sym)) || []
        }
      } catch { /* fall back to stored bars */ }
      if (!bars.length) bars = this.store.getLastBars?.(sym.id) || []
      if (bars.length) this.store.setLastBars?.(sym.id, bars)
      barsBySymbol.set(sym.id, bars)
      return bars
    }

    // 1. Reconcile any open positions held while the machine was off
    for (const pos of openPositions) {
      const sym = (this.config.symbols || []).find((s) => s.id === pos.symbol)
      if (!sym) {
        const res = this.emitExit({ id: pos.symbol, type: 'unknown', currency: pos.currency || 'INR' }, [], pos, { t: now.toISOString(), close: pos.entryPrice }, now, { price: Number(pos.entryPrice), reason: 'OUTAGE_RECOVERY' })
        settledPositions.push({ symbol: pos.symbol, action: 'CLOSED', reason: 'OUTAGE_RECOVERY', ...res })
        continue
      }
      const bars = await fetchSymBars(sym)
      const rows = bars.length ? withIndicators(bars, this.config.strategy) : []
      const lastRow = rows[rows.length - 1] || bars[bars.length - 1] || { t: now.toISOString(), close: pos.entryPrice }
      const entryMs = Date.parse(pos.entryAt || 0)

      if (this._shouldEodSquareOff(sym, pos, now)) {
        const res = this.emitExit(sym, rows, pos, lastRow, now, { price: Number(lastRow.close), reason: 'OUTAGE_EOD_SQUAREOFF' })
        settledPositions.push({ symbol: sym.id, action: 'CLOSED', reason: 'OUTAGE_EOD_SQUAREOFF', ...res })
        continue
      }

      const missedBars = bars.filter((b) => Date.parse(b.t) > entryMs)
      let exitHit = null
      for (const b of missedBars) {
        const gapStop = pos.status === 'long' ? Number(b.open) <= Number(pos.stopLoss) : Number(b.open) >= Number(pos.stopLoss)
        if (gapStop) {
          exitHit = { bar: b, price: Number(b.open), reason: 'OUTAGE_SL' }
          break
        }
        const hit = checkStopTarget(pos, b)
        if (hit) {
          exitHit = { bar: b, price: hit.price, reason: hit.reason === 'STOP_LOSS' ? 'OUTAGE_SL' : 'OUTAGE_TP' }
          break
        }
      }

      if (exitHit) {
        const res = this.emitExit(sym, rows, pos, exitHit.bar, now, { price: exitHit.price, reason: exitHit.reason })
        settledPositions.push({ symbol: sym.id, action: 'CLOSED', reason: exitHit.reason, ...res })
      } else if (!bars.length || (unplanned && this.config.risk?.closeOnUnplannedRestart)) {
        const res = this.emitExit(sym, rows, pos, lastRow, now, { price: Number(lastRow.close) || Number(pos.entryPrice), reason: 'OUTAGE_RECOVERY' })
        settledPositions.push({ symbol: sym.id, action: 'CLOSED', reason: 'OUTAGE_RECOVERY', ...res })
      } else {
        // Still valid & unhit — advance trailing stop across missed bars if any
        let updated = pos
        for (const b of missedBars) {
          const { position: nextPos } = updateTrailingStop(updated, b, Number(b.atr) || Number(pos.atr), this.config.risk)
          updated = nextPos
        }
        if (updated !== pos) this.store.setPosition(sym.id, updated)
        settledPositions.push({ symbol: sym.id, action: 'KEPT_PROTECTED', reason: 'SL/TP not hit during outage', capitalReturned: 0, netPnl: 0 })
      }
    }

    // 2. Identify setups skipped while the machine was shutdown/offline -> record OUTAGE_SKIP shadows
    let missedSkips = 0
    if ((unplanned || hasGap) && prevMs > 0) {
      const minScore = Number(this.config.strategy?.minScore) || 60
      for (const sym of (this.config.symbols || [])) {
        const bars = await fetchSymBars(sym)
        if (bars.length < (this.config.strategy?.slowEma || 50) + 5) continue
        const sigTf = Number(this.config.strategy?.signalTimeframeMin) || 5
        const evalInput = sigTf > 5 ? resampleBars(bars, sigTf) : bars
        const rows = evalInput.length >= (this.config.strategy?.slowEma || 50) + 2 ? withIndicators(evalInput, this.config.strategy) : []
        if (!rows.length) continue
        const missedIdxs = []
        for (let i = (this.config.strategy?.slowEma || 50) + 2; i < rows.length; i++) {
          const tMs = Date.parse(rows[i].t)
          if (tMs > prevMs && tMs <= now.getTime() && rows[i].isClosed !== false) missedIdxs.push(i)
        }
        for (const idx of missedIdxs.slice(-24)) {
          const b = rows[idx]
          if (marketStatus(sym.hours, sym.holidays, sym.id, new Date(b.t)).status !== 'open') continue
          const dec = evaluateSetup(rows.slice(0, idx + 1), this.config.strategy, null, { risk: this.config.risk, charges: this.config.charges })
          if (dec?.entry && (dec.score || 0) >= minScore) {
            this.recordShadowIfBlocked({
              sym,
              row: dec.entry,
              blockedReason: 'OUTAGE_SKIP: Machine shutdown/offline',
              aiInsight: null,
              ruleId: null,
              tradePlan: dec.tradePlan,
              barTime: b.t,
              now: new Date(b.t)
            })
            missedSkips++
          }
          this.updateOpenShadows(sym.id, b)
        }
      }
    }

    if (!unplanned && !hasGap && settledPositions.length === 0 && missedSkips === 0 && !walletAudit.repaired) {
      return null
    }

    const cause = this._diagnoseShutdownCause(bh)
    const freeCash = Math.round((this.store.getEquity(this.config) - this.store.getPositions().reduce((s, p) => s + (Number(p.capitalUsed) || 0), 0)) * 100) / 100
    const settledSummary = settledPositions.map((p) =>
      p.action === 'CLOSED'
        ? `${p.symbol} closed (${p.reason}, P&L ${p.netPnl >= 0 ? '+' : ''}₹${Number(p.netPnl || 0).toFixed(2)}, freed ₹${Number(p.capitalReturned || 0).toFixed(0)})`
        : `${p.symbol} still protected`
    )
    const parts = [
      `Cause: ${cause}`,
      downtimeMin > 0 ? `Offline: ${downtimeMin}m` : null,
      settledSummary.length ? settledSummary.join('; ') : null,
      walletAudit.repaired ? `Wallet repaired ₹${walletAudit.before.toFixed(0)} → ₹${walletAudit.after.toFixed(0)}` : null,
      missedSkips > 0 ? `${missedSkips} missed setup(s) logged for AI learning` : null,
      `Free wallet: ₹${freeCash.toFixed(2)}`
    ].filter(Boolean)

    const incident = {
      detectedAt: now.toISOString(),
      unplanned,
      downtimeMin,
      cause,
      settledPositions,
      walletAudit,
      missedSkips,
      freeCash,
      summary: parts.join(' · ')
    }
    this.store.setLastIncident?.(incident)
    this.store.log(`RECOVERY: ${incident.summary}`)
    this._traceEvent({
      taskType: 'systemRecovery',
      symbol: 'SYSTEM',
      status: unplanned ? 'ERROR' : 'OK',
      message: unplanned ? `Unplanned shutdown (${downtimeMin}m offline)` : `Restart reconciled (${downtimeMin}m gap)`,
      detail: incident.summary,
      error: unplanned ? cause : null,
      meta: { downtimeMin, unplanned, settledCount: settledPositions.length, missedSkips, freeCash }
    })
    this.notify?.emit({
      kind: 'SYSTEM_RECOVERY',
      symbol: 'SYSTEM',
      headline: unplanned ? `⚠️ Unplanned Shutdown Recovered (${downtimeMin}m offline)` : `🔄 Restart Reconciled (${downtimeMin}m gap)`,
      summary: incident.summary,
      dedupKey: `boot-${bh.lastHeartbeatAt || bh.lastStartAt || now.toISOString()}`
    })
    return incident
  }

  resetDailyRiskGuard(now = new Date()) {
    const iso = now.toISOString()
    this.store?.setRuntime?.({ riskResetAt: iso })
    this.store?.log?.(`RISK: daily loss guard baseline reset at ${iso}`)
    return iso
  }

  _todayTradesAfterReset(now = new Date()) {
    const todayPrefix = now.toISOString().slice(0, 10)
    const resetAt = this.store.getRuntime?.()?.riskResetAt || ''
    return (this.store.getLedger(500) || []).filter((r) =>
      r.status === 'closed' &&
      String(r.exitAt || '').startsWith(todayPrefix) &&
      (!resetAt || String(r.exitAt || '') >= resetAt)
    )
  }

  todayRealizedPnl(now = new Date()) {
    return this._todayTradesAfterReset(now).reduce((s, r) => s + (Number(r.netPnl) || 0), 0)
  }

  todayClosedLosses(now = new Date()) {
    return this._todayTradesAfterReset(now).filter((r) => (Number(r.netPnl) || 0) <= 0).length
  }

  checkEntryGuards(sym, now = new Date()) {
    const id = sym?.id || sym
    const cdUntil = this.store.getCooldown(id)
    if (cdUntil && Date.parse(cdUntil) > now.getTime()) {
      return `Cooldown active until ${cdUntil.slice(11, 16)} UTC after recent SL`
    }
    const eod = this.config.risk?.eodSquareOff
    if (sym?.type === 'index' && eod) {
      const [eh, em] = eod.split(':').map(Number)
      const cutoffMin = (eh * 60 + em) - 10
      const { hm } = this._localClock(sym, now)
      const [ch, cm] = hm.split(':').map(Number)
      if ((ch * 60 + cm) >= cutoffMin) {
        return `Near EOD square-off (${eod})`
      }
    }
    const dailyMaxInr = Number(this.config.risk?.dailyMaxLossInr) || 0
    if (dailyMaxInr > 0) {
      const todayPnl = this.todayRealizedPnl(now)
      if (todayPnl <= -dailyMaxInr) {
        return `Day hard stop hit (today ₹${todayPnl.toFixed(0)} <= -₹${dailyMaxInr})`
      }
    }
    const dailyMaxPct = Number(this.config.risk?.dailyMaxLossPct) || 0
    if (dailyMaxPct > 0) {
      const todayPnl = this.todayRealizedPnl(now)
      const curEq = this.store.getEquity(this.config)
      const basisEq = Math.max(Number(this.config.wallet?.startingEquity) || 20000, curEq + Math.abs(Math.min(0, todayPnl)))
      if (todayPnl <= -(basisEq * dailyMaxPct) / 100) {
        return `Daily loss limit hit (today ₹${todayPnl.toFixed(0)} <= -${dailyMaxPct}%)`
      }
    }
    const maxDailyLosses = Number(this.config.risk?.maxDailyLosses) || 0
    if (maxDailyLosses > 0) {
      const lossesToday = this.todayClosedLosses(now)
      if (lossesToday >= maxDailyLosses) {
        return `Daily max loss cap hit (${lossesToday}/${maxDailyLosses} losses today — pausing new entries)`
      }
    }
    if (this.dryRun) {
      return 'Dry-run mode enabled (autoExecute=false)'
    }
    return null
  }

  /**
   * Return local { date, hm } in the symbol's configured timezone.
   */
  _localClock(sym, now = new Date()) {
    const offsetMin = parseOffsetMinutes(sym?.hours?.tz || '+05:30')
    const local = new Date(now.getTime() + offsetMin * 60000)
    return { date: local.toISOString().slice(0, 10), hm: local.toISOString().slice(11, 16) }
  }

  /**
   * True when an intraday index symbol has reached EOD square-off time or carried from a prior day.
   */
  _shouldEodSquareOff(sym, position, now = new Date()) {
    if (!position || sym?.type !== 'index') return false
    const eod = this.config.risk?.eodSquareOff
    if (!eod) return false
    const cur = this._localClock(sym, now)
    const entryDay = position.entryAt ? this._localClock(sym, new Date(position.entryAt)).date : cur.date
    return entryDay < cur.date || cur.hm >= eod
  }

  async processSymbol(sym, now = new Date(), opts = {}) {
    const id = sym.id
    const focusSnapshot = this.focusSymbol || null
    const orch = this.orchestrator || new Orchestrator({ tracer: this.ai?.tracer || null, store: this.store, config: this.config })

    const nodes = {
      market_node: {
        taskType: 'nodeMarket',
        timeoutMs: 18000,
        run: async () => {
          let marketClosedSeedOnly = false
          if (this.config.monitoring.skipOutsideHours) {
            const m = marketStatus(sym.hours, sym.holidays, id, now)
            if (m.status !== 'open') {
              const openPos = this.store.getPosition(id)
              const storedBars = this.store.getLastBars?.(id) || []
              if (openPos && sym.type === 'index' && this.config.risk?.eodSquareOff) {
                const rows = storedBars.length ? withIndicators(storedBars, this.config.strategy) : []
                const lastRow = rows[rows.length - 1] || { t: now.toISOString(), close: openPos.entryPrice }
                this.emitExit(sym, rows, openPos, lastRow, now, { price: Number(lastRow.close), reason: 'EOD_SQUAREOFF' })
              }
              this.store.setAiInsight?.(id, null)
              this.store.setDecision(id, {
                symbol: id,
                verdict: m.label || 'CLOSED',
                directionBias: 'neutral',
                score: 0,
                effectiveScore: 0,
                regime: m.label || 'CLOSED',
                htf15mTrend: 'neutral',
                htf1hTrend: 'neutral',
                armedSetup: null,
                tradePlan: null,
                summary: `${m.label || 'CLOSED'} — ${m.nextOpenText || `Opens ${m.openAt}`} (${m.openAt}–${m.closeAt} ${m.tz})`
              })
              if (storedBars.length > 0) {
                this.store.log(`SKIP ${id}: ${m.reason} (${m.nextOpenText || `open ${m.openAt}–${m.closeAt}`} ${m.tz})`)
                return { _next: 'END', _summary: `Market ${m.label || 'CLOSED'}` }
              }
              marketClosedSeedOnly = true
            }
          }

          let bars
          let quality = null
          try {
            if (typeof this.provider.getBarsWithMeta === 'function') {
              const res = await this.provider.getBarsWithMeta(sym)
              bars = res.bars
              quality = res.quality
            } else {
              bars = await this.provider.getBars(sym)
              quality = computeBarQuality(bars, {}, 'provider', intervalToMinutes(this.config.interval), now.getTime())
            }
          } catch (err) {
            this.handleSymbolError(id, err)
            return { _next: 'END', _spanStatus: 'ERROR', _summary: err.message }
          }
          if (!Array.isArray(bars) || bars.length === 0) {
            this.store.log(`NO_DATA ${id}`)
            return { _next: 'END', _summary: 'NO_DATA' }
          }
          this.errorState[id] = { msg: null, cycles: 0 }
          this.store.setLastBars(id, bars)
          if (quality) this.store.setBarQuality(id, quality)
          if (marketClosedSeedOnly) {
            this.store.log(`SEED ${id}: loaded ${bars.length} historical bars while market closed`)
            return { _next: 'END', _summary: `Seeded ${bars.length} closed bars` }
          }

          const need = (this.config.strategy.slowEma || 50) + 2
          if (bars.length < need) {
            this.store.log(`INSUFFICIENT_DATA ${id}: ${bars.length} bars (need >= ${need})`)
            return { _next: 'END', _summary: `Insufficient bars (${bars.length}/${need})` }
          }

          const rows = withIndicators(bars, this.config.strategy)
          const lastRow = rows[rows.length - 1]
          this.updateOpenShadows(id, bars[bars.length - 1])
          const position = this.store.getPosition(id)

          return {
            _next: position ? 'manage_open_node' : 'pattern_node',
            _summary: `${bars.length} bars @ ${fmt(Number(lastRow.close))}`,
            bars,
            quality,
            need,
            rows,
            lastRow,
            position,
            fetchedWallMs: Date.now()
          }
        }
      },

      manage_open_node: {
        taskType: 'nodeManageOpen',
        checkpoint: true,
        run: (s) => {
          const { bars, rows, lastRow } = s
          let position = s.position
          if (!position) return { _next: opts.manageOpenOnly ? 'END' : 'pattern_node' }

          if (this._shouldEodSquareOff(sym, position, now)) {
            return {
              _next: 'execute_node',
              _summary: 'EOD square-off triggered',
              pendingExit: { price: Number(lastRow.close), reason: 'EOD_SQUAREOFF' }
            }
          }
          const liveSpotPx = this.store.getLatestSpotPrice?.(id) ?? bars[bars.length - 1]?.close
          const maxProfitCap = Number(this.config.risk?.maxProfitPerTradeInr) || 0
          const liveMtmCap = maxProfitCap > 0 ? computePositionLiveMetrics(position, liveSpotPx, this.config, now)?.mtm : null
          const hit = checkStopTarget(position, bars[bars.length - 1], liveSpotPx, { maxProfitPerTradeInr: maxProfitCap, liveMtm: liveMtmCap })
          if (hit) {
            return {
              _next: 'execute_node',
              _summary: `${hit.reason} hit @ ${fmt(hit.price)}`,
              pendingExit: hit
            }
          }

          const { position: trailed, updated } = updateTrailingStop(position, lastRow, Number(lastRow.atr), this.config.risk)
          if (updated) {
            this.store.log(`TRAIL ${id} [${trailed.trailStage}]: SL moved to ${fmt(trailed.stopLoss)} (maxR=${(trailed.maxFavorableR || 0).toFixed(2)}R)`)
            this._traceEvent({
              taskType: 'tradeTrail',
              symbol: id,
              traceId: s.traceId,
              parentSpanId: s.rootSpanId,
              status: 'OK',
              message: `${id} ${trailed.status.toUpperCase()} SL moved to ${trailed.trailStage.toUpperCase()}`,
              detail: `New SL=${fmt(trailed.stopLoss)} (maxR=${(trailed.maxFavorableR || 0).toFixed(2)}R)`,
              meta: { trailStage: trailed.trailStage, stopLoss: trailed.stopLoss, maxFavorableR: trailed.maxFavorableR }
            })
            this.notify?.emit({
              kind: 'TRAIL',
              symbol: id,
              direction: trailed.status,
              headline: `🛡️ ${id} SL moved to ${trailed.trailStage.toUpperCase()}`,
              summary: `Stop loss tightened to ${fmt(trailed.stopLoss)} (${(trailed.maxFavorableR || 0).toFixed(2)}R MFE)`,
              stopLoss: trailed.stopLoss,
              dedupKey: `${trailed.trailStage}-${trailed.stopLoss.toFixed(2)}`
            })
          }

          const latestPx = Number(bars[bars.length - 1]?.close ?? lastRow.close)
          const slDist = Number(trailed.slDistance) || Math.abs(trailed.entryPrice - trailed.stopLoss)
          const tpDist = Math.abs(Number(trailed.takeProfit) - Number(trailed.entryPrice))
          const isLong = trailed.status === 'long'
          const signedMove = isLong ? (latestPx - trailed.entryPrice) : (trailed.entryPrice - latestPx)
          const curR = slDist > 0 ? signedMove / slDist : 0
          const tpPctProg = tpDist > 0 ? (Math.max(0, signedMove) / tpDist) * 100 : 0
          const fx = Number(trailed.fxRate) > 0 ? Number(trailed.fxRate) : 1
          const estGross = (Number(trailed.qty) || 0) * signedMove * fx
          const mtmStr = `${estGross >= 0 ? '+' : ''}₹${Math.round(estGross)}`
          const sent = Array.isArray(trailed.sentMilestones) ? [...trailed.sentMilestones] : []
          const fireMilestone = (key, alertObj) => {
            if (sent.includes(key)) return
            sent.push(key)
            this.notify?.emit({ ...alertObj, symbol: id, direction: trailed.status, dedupKey: `${trailed.signalId || trailed.entryAt}-${key}` })
          }
          if (curR >= 0.45) {
            fireMilestone('PROFIT_045R', {
              kind: 'MILESTONE',
              headline: `📈 ${id} +${curR.toFixed(2)}R (${mtmStr})`,
              summary: `Price ${fmt(latestPx)} advancing toward Breakeven/T1 · SL ${fmt(trailed.stopLoss)} · TP ${fmt(trailed.takeProfit)}`
            })
          }
          if (tpPctProg >= 75) {
            fireMilestone('NEAR_TP_75', {
              kind: 'NEAR_TP',
              headline: `🚀 NEAR TARGET (${Math.round(tpPctProg)}%) — ${id}`,
              summary: `${fmt(latestPx)} approaching TP ${fmt(trailed.takeProfit)} (${mtmStr} / +${curR.toFixed(2)}R)`
            })
          }
          if (curR <= -0.65 && (trailed.trailStage || 'initial') === 'initial') {
            fireMilestone('SL_WARN_65', {
              kind: 'SL_WARN',
              headline: `⚠️ RISK WATCH (${curR.toFixed(2)}R) — ${id}`,
              summary: `${fmt(latestPx)} approaching SL ${fmt(trailed.stopLoss)} (${mtmStr})`
            })
          }
          position = { ...trailed, sentMilestones: sent }
          this.store.setPosition(id, position)

          return {
            _next: opts.manageOpenOnly ? 'END' : 'pattern_node',
            _summary: `Open ${position.status} (${curR.toFixed(2)}R)`,
            position
          }
        }
      },

      pattern_node: {
        taskType: 'nodePattern',
        run: (s) => {
          const { bars, quality, need, rows, lastRow, position } = s
          const sigTf = Number(this.config.strategy?.signalTimeframeMin) || 5
          const baseMin = intervalToMinutes(this.config.interval)
          let evalRows = rows
          if (this.config.strategy?.mode === 'multifactor' && sigTf > baseMin) {
            const resampled = resampleBars(bars, sigTf)
            if (resampled.length >= need) evalRows = withIndicators(resampled, this.config.strategy)
          }
          const tzOffset = parseOffsetMinutes(sym.hours?.tz || '+05:30')
          const keyLevels = sessionKeyLevels(bars, tzOffset)
          const decision = analyze(evalRows, { ...this.config.strategy, symbol: id }, position, {
            quality,
            risk: this.config.risk,
            charges: this.config.charges,
            keyLevels,
            rows5m: rows,
            liveBar: bars[bars.length - 1],
            earlyTrigger: this.config.earlyTrigger
          })

          const supplyDemandZones = detectSupplyDemandZones(evalRows, 3)
          const entryDir = decision.entry?.direction || decision.directionBias || 'neutral'
          const entryPattern = decision.entry?.pattern || decision.detectedPattern?.pattern || decision.armedSetup?.pattern || extractPatternCode({ entryThesis: decision.summary })
          const lvlText = decision.entry?.nearestLevel || decision.checks?.find((c) => c.id === 'levels')?.value || ''
          const lvlInfo = parseNearestBarrierAtr(lvlText)
          const adaptive = (decision.entry || decision.armedSetup || decision.detectedPattern) && !position
            ? computeAdaptiveEdge({
                symbol: id,
                direction: entryDir,
                pattern: entryPattern,
                journalHistory: this.store.getJournal?.(200) || []
              })
            : { scoreAdj: 0, sizeMultiplier: 1, tag: 'NEUTRAL', trades: 0, winRate: null, avgR: null, reason: '' }

          const maxOpen = Number(this.config.risk?.maxOpenPositions) > 0 ? Number(this.config.risk.maxOpenPositions) : 1
          const openCount = this.store.getPositions().length
          const hasSlot = openCount < maxOpen
          const canRotate = this.config.rotation?.enabled !== false && openCount > 0 && Boolean(decision.entry)
          const isArmed = decision.verdict === 'ARMED'
          const hasPatternSignal = Boolean(decision.entry || decision.armedSetup || decision.detectedPattern)
          const shouldConsultAi = Boolean(this.ai && this.ai.mode !== 'OFF' && !position && (hasSlot || canRotate) && hasPatternSignal)

          let aiInsight = null
          if (!hasPatternSignal) {
            aiInsight = {
              status: 'STANDBY',
              model: this.ai?.model || 'quant',
              mode: this.ai?.mode || 'OFF',
              verdict: 'WAIT_PATTERN',
              confidenceAdj: 0,
              thesis: 'Waiting for chart pattern formation — conserving AI (0 LLM calls).',
              riskFlags: [],
              suggestedAction: 'WAIT',
              latencyMs: 0,
              updatedAt: now.toISOString()
            }
            this.store.setAiInsight?.(id, aiInsight)
          } else if (!shouldConsultAi) {
            aiInsight = this.store.getAiInsight?.(id) || null
          }

          return {
            _next: shouldConsultAi ? 'ai_vet_node' : 'risk_node',
            _summary: hasPatternSignal ? `Pattern ${entryPattern || decision.verdict} (score ${decision.score ?? 0})` : `No pattern (${decision.verdict})`,
            evalBarTime: decision.evalBarTime || lastRow.t,
            evalRows,
            keyLevels,
            decision,
            supplyDemandZones,
            entryDir,
            entryPattern,
            lvlText,
            lvlInfo,
            adaptive,
            hasSlot,
            isArmed,
            hasPatternSignal,
            shouldConsultAi,
            ai: aiInsight ? { ...aiInsight, invoked: false } : { status: 'NONE', invoked: false },
            aiInsight
          }
        }
      },

      ai_vet_node: {
        taskType: 'nodeAiVet',
        timeoutMs: Number(this.config.ai?.timeoutMs) || 45000,
        checkpoint: true,
        onError: 'risk_node',
        run: async (s, ctx) => {
          const { evalRows, decision, position, keyLevels, supplyDemandZones, adaptive, lastRow } = s
          const packet = buildMarketPacket({
            symbol: id,
            currency: sym.currency || 'INR',
            rows: evalRows,
            decision,
            position,
            keyLevels,
            supplyDemandZones,
            adaptive,
            journalHistory: this.store.getJournal?.(50) || [],
            playbookRules: this.store.getPlaybook?.() || []
          })
          const aiInsight = await this.ai.analyzeSetup(packet, {
            evalBarTime: decision.evalBarTime || lastRow.t,
            traceId: ctx.traceId,
            parentSpanId: ctx.rootSpanId
          })
          this.store.setAiInsight?.(id, aiInsight)
          if (decision.entry && !aiInsight.cached && aiInsight.status === 'OK') {
            this.store.log(`AI ${id} [${aiInsight.verdict} ${aiInsight.latencyMs}ms]: ${aiInsight.thesis}`)
          }
          return {
            _next: 'risk_node',
            _summary: `${aiInsight?.verdict || aiInsight?.status || 'NONE'} (${aiInsight?.latencyMs ?? 0}ms)`,
            aiInsight,
            ai: { ...aiInsight, invoked: !aiInsight?.cached && aiInsight?.status !== 'STANDBY' }
          }
        }
      },

      risk_node: {
        taskType: 'nodeRisk',
        checkpoint: true,
        run: async (s) => {
          const {
            bars, lastRow, position, decision, supplyDemandZones,
            entryDir, entryPattern, lvlText, lvlInfo, adaptive,
            hasSlot, isArmed, hasPatternSignal, aiInsight
          } = s

          let sizeMultiplier = 1
          const pbGuards = decision.entry && !position
            ? evaluatePlaybookGuards(this.store.getPlaybook?.() || [], {
                symbol: id,
                direction: entryDir,
                pattern: entryPattern,
                regime: decision.regime || '*',
                nearestBarrierDistAtr: lvlInfo.distAtr
              })
            : { enforcement: 'NONE', sizeMultiplier: 1, blockReason: null, matchingRules: [] }

          const baseScore = decision.score ?? (decision.entry ? 100 : 0)
          const aiAdj = Number(aiInsight?.confidenceAdj) || 0
          const effectiveScore = Math.max(0, Math.min(100, baseScore + aiAdj + (adaptive.scoreAdj || 0)))

          let blockedReason = null
          let customAction = null
          if (decision.entry && !position) {
            const tradesCount = (this.store.getTrades?.(1000) || []).length
            const evalBarKey = `${id}:${decision.entry.direction || entryDir}:${decision.evalBarTime || lastRow.t}:t${tradesCount}`
            if (orch.hasExecutedKey(evalBarKey)) {
              blockedReason = `Duplicate bar signal already executed (${evalBarKey})`
              customAction = 'IDEMPOTENCY_SKIP'
            }
            if (!blockedReason && focusSnapshot !== (this.focusSymbol || null) && this.focusSymbol && this.focusSymbol !== id) {
              blockedReason = `Focus switched mid-cycle to ${this.focusSymbol}`
            }
            if (!blockedReason && aiInsight && !aiInsight.cached && Number(aiInsight.latencyMs) > 1000) {
              const maxLagMs = Number(this.config.orchestrator?.maxNodeLagMs) || 45000
              const lagMs = Date.now() - (s.fetchedWallMs || Date.now())
              if (lagMs > maxLagMs) {
                blockedReason = `Stale setup after ${Math.round(lagMs / 1000)}s AI latency (> ${Math.round(maxLagMs / 1000)}s limit)`
                customAction = 'STALE_ABORT'
              }
            }
            if (!blockedReason) {
              blockedReason = this.checkEntryGuards(sym, now)
            }
            if (!blockedReason && pbGuards.blockReason) {
              blockedReason = pbGuards.blockReason
            }
            if (!blockedReason && pbGuards.sizeMultiplier < 1) {
              sizeMultiplier *= pbGuards.sizeMultiplier
            }
            if (!blockedReason && adaptive.sizeMultiplier < 1) {
              sizeMultiplier *= adaptive.sizeMultiplier
              this.store.log(`LEARN [ADAPT] ${id}: ${adaptive.reason}`)
            }
            const minEff = Number(this.config.strategy?.minScore) || 60
            if (!blockedReason && adaptive.tag === 'ADAPT_DEFENSE' && effectiveScore < minEff) {
              blockedReason = `Adaptive Filter: ${adaptive.reason} (eff=${effectiveScore} < ${minEff})`
            }
            if (!blockedReason && aiInsight && this.ai?.mode === 'VETO_ACTIVE') {
              if (aiInsight.verdict === 'VETO') {
                blockedReason = `AI VETO (${aiInsight.model}): ${aiInsight.thesis}`
              } else if (aiInsight.verdict === 'CAUTION') {
                sizeMultiplier *= (Number(this.config.ai?.cautionSizeMultiplier) || 0.5)
              }
            }
          }

          const focusStage = position
            ? 'IN_TRADE'
            : (decision.entry && !blockedReason) ? 'CONFIRMED'
            : decision.armedSetup ? 'ARMED'
            : decision.detectedPattern ? 'PATTERN_FORMING'
            : 'SCANNING'
          const focusChecks = (decision.checks || []).map((c) => ({ id: c.id, label: c.label, passed: Boolean(c.passed), value: c.value || '', hard: Boolean(c.hard) }))
          const pxNow = Number(lastRow.close)
          const nearestSd = supplyDemandZones?.[0] ? `${supplyDemandZones[0].type} ${fmt(supplyDemandZones[0].low)}–${fmt(supplyDemandZones[0].high)}` : null
          const focusDossier = {
            focused: this.focusSymbol === id,
            stage: focusStage,
            patternLabel: decision.detectedPattern?.label || decision.armedSetup?.label || null,
            nearestBarrier: lvlText || null,
            nearestSdZone: nearestSd,
            vwapRel: Number.isFinite(lastRow.vwap) && Number.isFinite(pxNow) ? (pxNow >= lastRow.vwap ? 'above' : 'below') : null,
            structure: decision.structure || null,
            atrPctRank: Number.isFinite(Number(lastRow.atrPctRank)) ? Number(lastRow.atrPctRank) : null,
            checks: focusChecks,
            missingChecks: focusChecks.filter((c) => !c.passed).map((c) => c.label),
            updatedAt: now.toISOString()
          }
          if (this.focusSymbol === id && hasPatternSignal) {
            this._traceEvent({
              taskType: 'focusBrief',
              symbol: id,
              traceId: s.traceId,
              parentSpanId: s.rootSpanId,
              status: 'OK',
              evalBarTime: decision.evalBarTime || lastRow.t,
              message: `Focus ${id} [${focusStage}] ${focusDossier.patternLabel || ''}`,
              detail: `${aiInsight?.verdict || 'WAIT'}: ${aiInsight?.thesis || decision.summary || ''}`,
              meta: { stage: focusStage, score: decision.score, effectiveScore, missing: focusDossier.missingChecks }
            }, `focus:${id}:${focusStage}:${decision.evalBarTime || lastRow.t}`)
          }

          const storedDecision = {
            symbol: id,
            verdict: blockedReason ? 'BLOCKED' : (decision.verdict || (decision.entry ? `ENTER_${decision.entry.direction.toUpperCase()}` : decision.exit ? 'EXIT' : 'WAIT')),
            directionBias: decision.directionBias || (decision.entry?.direction || 'neutral'),
            score: decision.score ?? (decision.entry ? 100 : 0),
            effectiveScore,
            adaptive,
            focusDossier,
            longScore: decision.longScore ?? 0,
            shortScore: decision.shortScore ?? 0,
            regime: decision.regime || 'UNKNOWN',
            htf15mTrend: decision.htf15mTrend || 'neutral',
            htf1hTrend: decision.htf1hTrend || 'neutral',
            evalBarTime: decision.evalBarTime || lastRow.t,
            usedClosedBar: decision.usedClosedBar ?? true,
            checks: decision.checks || [],
            detectedPattern: decision.detectedPattern || null,
            armedSetup: decision.armedSetup || null,
            tradePlan: decision.tradePlan || null,
            ai: aiInsight,
            sizeMultiplier,
            summary: blockedReason || decision.summary || '',
            _orchestratorTrace: { traceId: s.traceId, parentSpanId: s.rootSpanId }
          }
          this.store.setDecision(id, storedDecision)

          const armedVetoed = this.ai?.mode === 'VETO_ACTIVE' && aiInsight?.verdict === 'VETO'
          if (isArmed && decision.armedSetup && hasSlot && !armedVetoed) {
            const a = decision.armedSetup
            const cur = sym.currency || 'INR'
            const curPx = Number(bars[bars.length - 1]?.close)
            const preProj = await this._estimateArmedProfit({ sym, armed: a, currentSpot: curPx, atr: Number(lastRow.atr), sizeMultiplier })
            const expStr = preProj?.expectedProfitInr != null ? ` · Exp. Profit +₹${preProj.expectedProfitInr}` : ''
            this.notify?.emit({
              kind: 'PRE_ENTRY',
              symbol: id,
              direction: a.direction,
              currency: cur,
              pattern: a.pattern,
              qty: preProj?.qty ?? null,
              riskInr: preProj?.riskInr ?? null,
              expectedProfitInr: preProj?.expectedProfitInr ?? null,
              expectedLossInr: preProj?.expectedLossInr ?? null,
              headline: `🔔 ARMED ${id} ${a.direction.toUpperCase()} — ${a.label}${expStr}`,
              summary: `Price ${fmt(curPx)} ${cur} inside setup · ${a.triggerReason} (${a.rewardToFee}x fee R:R)`,
              entryZone: `${fmt(a.entryZoneLow)} – ${fmt(a.entryZoneHigh)} ${cur}`,
              triggerPrice: a.triggerPrice,
              stopLoss: a.stopLoss,
              target1: a.target1,
              target2: a.target2,
              optionHint: a.optionHint || decision?.tradePlan?.optionHint || null,
              aiVerdict: aiInsight?.verdict || null,
              aiThesis: aiInsight?.thesis || null,
              dedupKey: `${a.barTime}|${a.pattern}|${a.direction}`
            })
          }

          if (decision.entry) {
            if (blockedReason) {
              if (!customAction) {
                this.recordShadowIfBlocked({
                  sym, row: decision.entry, blockedReason, aiInsight,
                  ruleId: pbGuards.matchingRules?.[0]?.id || null,
                  barTime: decision.evalBarTime || lastRow.t, now
                })
                this.store.log(`ENTRY_SKIP ${id}: ${blockedReason}`)
                this._traceEvent({
                  taskType: 'entrySkip',
                  symbol: id,
                  traceId: s.traceId,
                  parentSpanId: s.rootSpanId,
                  status: 'OK',
                  evalBarTime: decision.evalBarTime || lastRow.t,
                  message: `Skipped ${id} ${(decision.entry?.direction || '').toUpperCase()} (Quant ${decision.score ?? 0}, Eff ${storedDecision.effectiveScore ?? 0})`,
                  detail: blockedReason,
                  meta: { score: decision.score, effectiveScore: storedDecision.effectiveScore, aiVerdict: aiInsight?.verdict }
                }, `skip:${id}:${decision.evalBarTime || lastRow.t}:${blockedReason}`)
              } else {
                this.store.log(`ENTRY_SKIP ${id} [${customAction}]: ${blockedReason}`)
              }
              return {
                _next: 'END',
                _summary: blockedReason,
                execution: { action: customAction || 'BLOCKED', reason: blockedReason }
              }
            }

            const tradesCount = (this.store.getTrades?.(1000) || []).length
            const idempotencyKey = `${id}:${decision.entry.direction || entryDir}:${decision.evalBarTime || lastRow.t}:t${tradesCount}`
            return {
              _next: 'execute_node',
              _summary: `Risk approved ${entryDir.toUpperCase()} (mult=${sizeMultiplier})`,
              storedDecision,
              sizeMultiplier,
              idempotencyKey
            }
          }

          const failedLevels = (decision.checks || []).find((c) => c.id === 'levels' && c.hard && !c.passed)
          if (!position && failedLevels && decision.tradePlan?.stopLoss && (decision.score || 0) >= 55) {
            this.recordShadowIfBlocked({
              sym,
              row: { ...lastRow, direction: decision.directionBias, score: decision.score },
              blockedReason: `QUANT_LEVELS: ${failedLevels.value}`,
              aiInsight,
              ruleId: null,
              tradePlan: decision.tradePlan,
              barTime: decision.evalBarTime || lastRow.t,
              now
            })
          }
          if (decision.exit && position) {
            return {
              _next: 'execute_node',
              _summary: `Signal exit (${decision.exit.reason || 'SIGNAL_EXIT'})`,
              pendingExit: { price: Number(lastRow.close), reason: decision.exit.reason || 'SIGNAL_EXIT' },
              exitRow: decision.exit
            }
          }
          return { _next: 'END', _summary: focusStage }
        }
      },

      execute_node: {
        taskType: 'nodeExecute',
        checkpoint: true,
        run: async (s) => {
          if (s.pendingExit && s.position) {
            this.emitExit(sym, s.rows, s.position, s.exitRow || s.lastRow, now, s.pendingExit)
            return {
              _next: 'END',
              _summary: `Exited ${s.pendingExit.reason}`,
              execution: { action: 'EXIT', reason: s.pendingExit.reason }
            }
          }
          if (s.decision?.entry) {
            const rankScore = (s.storedDecision?.effectiveScore ?? s.storedDecision?.score ?? 0) + (getIndexOptionMeta(id, sym) ? 5 : 0)
            if (opts.deferEntry) {
              return {
                _next: 'END',
                _summary: `Queued candidate (rank=${rankScore})`,
                deferredCandidate: {
                  sym,
                  rows: s.rows,
                  entryRow: s.decision.entry,
                  now,
                  decision: s.storedDecision,
                  sizeMult: s.sizeMultiplier,
                  rankScore,
                  idempotencyKey: s.idempotencyKey
                },
                execution: { action: 'ENTER_QUEUED', idempotencyKey: s.idempotencyKey }
              }
            }
            const entered = await this.emitEntry(sym, s.rows, s.position, s.decision.entry, now, s.storedDecision, s.sizeMultiplier, s.idempotencyKey)
            return {
              _next: 'END',
              _summary: entered ? `Entered ${s.decision.entry.direction}` : 'Skipped inside sizing/capacity',
              execution: { action: entered ? 'ENTER' : 'BLOCKED', idempotencyKey: s.idempotencyKey }
            }
          }
          return { _next: 'END', execution: { action: 'NONE' } }
        }
      }
    }

    const { state } = await orch.runGraph({
      graphName: 'loop1_cycle',
      entryNode: 'market_node',
      nodes,
      initialState: {
        symbol: id,
        focused: this.focusSymbol === id,
        execution: { action: 'NONE' },
        ai: { status: 'NONE', invoked: false }
      }
    })
    return state?.deferredCandidate
  }

  updateOpenShadows(symbolId, latestBar) {
    if (!this.store.getShadows || !latestBar) return
    const open = this.store.getShadows(200).filter((s) => s.status === 'OPEN' && s.symbol === symbolId)
    for (const sh of open) {
      const outcome = evaluateShadowOutcome(sh, latestBar)
      if (outcome) {
        this.store.updateShadow(sh.id, outcome)
        this._traceEvent({
          taskType: 'shadowOutcome',
          symbol: symbolId,
          status: 'OK',
          message: `Shadow ${sh.blockSource} ${sh.direction.toUpperCase()} -> ${outcome.outcome}`,
          detail: `Est P&L ${outcome.pnlInr >= 0 ? '+' : ''}₹${outcome.pnlInr || 0} (blocked by ${sh.blockedBy})`,
          meta: { blockSource: sh.blockSource, outcome: outcome.outcome, pnlInr: outcome.pnlInr }
        })
      }
    }
  }

  recordShadowIfBlocked({ sym, row, blockedReason, aiInsight = null, ruleId = null, tradePlan = null, barTime = '', now = new Date() }) {
    if (!this.store.addShadow || !row) return
    const dir = row.direction
    if (dir !== 'long' && dir !== 'short') return
    const price = Number(row.close)
    const atrVal = Number(row.atr)
    const risk = this.config.risk || {}
    const slDist = Number.isFinite(atrVal) && atrVal > 0
      ? Math.max(price * ((Number(risk.minStopPct) || 0.3) / 100), atrVal * (Number(risk.stopAtrMult) || 2))
      : price * ((Number(risk.stopLossPct) || 1) / 100)
    const stopLoss = tradePlan?.stopLoss ?? (dir === 'long' ? price - slDist : price + slDist)
    const target1 = tradePlan?.target1 ?? (dir === 'long' ? price + slDist * 1.3 : price - slDist * 1.3)
    const blockSource = blockedReason.startsWith('AI VETO') ? 'AI_VETO'
      : blockedReason.startsWith('Playbook') ? 'PLAYBOOK_BLOCK'
      : blockedReason.startsWith('QUANT_') ? 'QUANT_BLOCK'
      : 'RISK_BLOCK'
    if (blockSource === 'RISK_BLOCK') return
    const estRiskInr = Math.round(((this.store.getEquity(this.config) || 20000) * (Number(this.config.wallet?.riskPerTradePercent) || 0.75)) / 100)
    this.store.addShadow({
      id: `${sym.id}|${barTime || now.toISOString()}|${blockSource}`,
      symbol: sym.id,
      direction: dir,
      status: 'OPEN',
      entryPrice: price,
      stopLoss,
      target1,
      slDistance: Math.abs(price - stopLoss),
      estRiskInr,
      blockedBy: blockedReason,
      blockSource,
      ruleId,
      aiVerdict: aiInsight?.verdict || null,
      barTime: barTime || now.toISOString(),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 4 * 60 * 60 * 1000).toISOString(),
      compactLine: `${sym.id} ${dir.toUpperCase()} s=${row.score ?? '-'} lvl=${row.nearestLevel || blockedReason.slice(0, 35)}`
    })
  }

  _expectedMinRoiPct(sym) {
    const risk = this.config.risk || {}
    if (sym?.type === 'commodity' && risk.minCommodityExpectedRoiPct !== undefined) {
      return Number(risk.minCommodityExpectedRoiPct) || 0
    }
    return Number(risk.minExpectedRoiPct) || 0
  }

  async _estimateArmedProfit({ sym, armed, currentSpot, atr, sizeMultiplier = 1 }) {
    try {
      const id = sym.id
      const wallet = this.config.wallet || {}
      const equity = this.store.getEquity(this.config)
      const maxLev = Number(wallet.maxLeverage) > 0 ? Number(wallet.maxLeverage) : 3
      const fxRate = await this.resolveFxRate(sym)
      const triggerPx = Number(armed.triggerPrice || currentSpot)
      const sl = Number(armed.stopLoss)
      const tp = Number(armed.target2 || armed.target1)
      if (![triggerPx, sl, tp].every(Number.isFinite) || equity < 100) return null

      const positions = this.store.getPositions()
      const utilized = positions.reduce((s, p) => s + (Number.isFinite(Number(p.capitalUsed)) ? Number(p.capitalUsed) : (Number(p.entryValue) || 0) / maxLev), 0)
      const remainingCash = Math.max(100, equity - utilized)

      const optMeta = wallet.optionMode !== false ? getIndexOptionMeta(id, sym) : null
      if (optMeta) {
        const op = computeOptionPlan({
          symbol: id, symCfg: sym, direction: armed.direction,
          spotEntry: triggerPx, currentSpot, stopLoss: sl, target1: armed.target1, target2: tp, atr,
          walletEquity: equity, utilizedCapital: utilized, remainingCash
        })
        const chosen = op?.strikes?.find((s) => s.canAffordLot)
        if (!chosen) return null
        const tradeRiskBudget = (equity * (Number(wallet.riskPerTradePercent) || 2) * (Number(sizeMultiplier) > 0 ? Number(sizeMultiplier) : 1)) / 100
        const slDist = Math.abs(triggerPx - sl)
        const riskPerLot = chosen.lotSize * slDist * (Number(chosen.delta) || 0.5)
        const maxRiskLots = riskPerLot > 0 ? Math.max(1, Math.floor(tradeRiskBudget / riskPerLot)) : 1
        const lots = Math.max(1, Math.min(chosen.maxLots, equity < 30000 ? 1 : chosen.maxLots, maxRiskLots, Math.floor(remainingCash / chosen.lotCost)))
        const t2Lvl = op.levels?.find((l) => String(l.name).startsWith('T2'))
        const slLvl = op.levels?.find((l) => l.name === 'SL')
        return {
          qty: lots * chosen.lotSize,
          riskInr: slLvl ? Math.round(Math.abs(slLvl.pnlInr) * lots) : null,
          expectedProfitInr: t2Lvl ? Math.round(t2Lvl.pnlInr * lots) : null,
          expectedLossInr: slLvl ? Math.round(slLvl.pnlInr * lots) : null
        }
      }

      const sizing = sizePosition({
        entryPrice: triggerPx, stopLoss: sl, equity,
        riskPct: (Number(wallet.riskPerTradePercent) || 2) * (Number(sizeMultiplier) > 0 ? Number(sizeMultiplier) : 1),
        direction: armed.direction, fxRate
      })
      if (sizing.error) return null
      const qty = Math.floor(Math.min(sizing.qty, (remainingCash * maxLev) / (triggerPx * fxRate)) * 100) / 100
      if (!(qty > 0)) return null
      const entryVal = qty * triggerPx * fxRate
      const tpDist = Math.abs(tp - triggerPx)
      const slDist = Math.abs(triggerPx - sl)
      const tpExit = armed.direction === 'short' ? Math.max(0, entryVal - qty * tpDist * fxRate) : entryVal + qty * tpDist * fxRate
      const slExit = armed.direction === 'short' ? entryVal + qty * slDist * fxRate : Math.max(0, entryVal - qty * slDist * fxRate)
      return {
        qty,
        riskInr: Math.round(qty * slDist * fxRate),
        expectedProfitInr: Math.round(netPnlAfterCharges(entryVal, tpExit, this.config, armed.direction).netPnl),
        expectedLossInr: Math.round(netPnlAfterCharges(entryVal, slExit, this.config, armed.direction).netPnl)
      }
    } catch {
      return null
    }
  }

  async resolveFxRate(sym) {
    const currency = String(sym?.currency || 'INR').toUpperCase()
    if (currency === 'INR') return 1
    if (typeof this.provider?.getFxRate === 'function') {
      const fx = await this.provider.getFxRate(currency)
      if (Number.isFinite(fx?.rate) && fx.rate > 0) return fx.rate
    }
    return this.store.getFxRate(`${currency}INR`)?.rate || 84.5
  }

  async emitEntry(sym, rows, position, row, now, decision = null, sizeMultiplier = 1, idempotencyKey = null) {
    const id = sym.id
    if (position) {
      this.store.log(`ENTRY_SKIP ${id}: position already ${position.status}`)
      return
    }
    const price = Number(row.close)
    if (!Number.isFinite(price) || price <= 0) {
      this.store.log(`ENTRY_ERR ${id}: invalid price ${fmt(price)}`)
      return
    }
    const risk = this.config.risk || {}
    const wallet = this.config.wallet || {}
    const direction = row.direction || 'long'
    const fxRate = await this.resolveFxRate(sym)
    const currency = String(sym.currency || 'INR').toUpperCase()

    const atrVal = Number(row.atr)
    const stopMult = Number(risk.stopAtrMult) > 0 ? Number(risk.stopAtrMult) : 1.5
    const minStopPct = Number(risk.minStopPct) > 0 ? Number(risk.minStopPct) : 0.15
    const customSl = Number(row.customStopLoss)
    const customTp = Number(row.customTakeProfit)
    const hasExplicitSl = Number.isFinite(customSl) && customSl > 0
    const hasExplicitTp = Number.isFinite(customTp) && customTp > 0
    const hasCustomSl = hasExplicitSl && (direction === 'short' ? customSl > price : customSl < price)
    const hasCustomTp = hasExplicitTp && (direction === 'short' ? customTp < price : customTp > price)
    if (hasExplicitSl && !hasCustomSl) {
      this.store.log(`ENTRY_SKIP ${id}: live price ${fmt(price)} already past SL ${fmt(customSl)}`)
      return
    }
    if (hasExplicitTp && !hasCustomTp) {
      this.store.log(`ENTRY_SKIP ${id}: live price ${fmt(price)} already reached TP ${fmt(customTp)}`)
      return
    }
    let slDistance = hasCustomSl
      ? Math.abs(customSl - price)
      : (Number.isFinite(atrVal) && atrVal > 0 ? atrVal * stopMult : (price * (Number(risk.stopLossPct) || 2)) / 100)
    slDistance = Math.max(slDistance, (price * minStopPct) / 100)
    const tpMult = Number(risk.takeProfitRMult) > 0 ? Number(risk.takeProfitRMult) : 2.2
    const tpDistance = hasCustomTp ? Math.abs(customTp - price) : slDistance * tpMult

    const stopLoss = direction === 'short' ? price + slDistance : price - slDistance
    const takeProfit = direction === 'short' ? price - tpDistance : price + tpDistance

    let equity = this.store.getEquity(this.config)
    if (equity < 100) {
      this.store.log(`ENTRY_SKIP ${id}: wallet too small (equity=${fmt(equity)})`)
      return
    }

    // One position at a time by default: every entry is funded from the free wallet
    // capital. If capital is tied up, decide whether the new setup is worth rotating into.
    const maxOpen = Number(risk.maxOpenPositions) > 0 ? Number(risk.maxOpenPositions) : 1
    const maxLeverage = Number(wallet.maxLeverage) > 0 ? Number(wallet.maxLeverage) : 3
    const maxPortfolioRiskPct = Number(risk.maxPortfolioRiskPercent) > 0 ? Number(risk.maxPortfolioRiskPercent) : 6
    const capacity = () => {
      const positions = this.store.getPositions()
      const utilized = positions.reduce((s, p) => {
        const cap = Number.isFinite(Number(p.capitalUsed))
          ? Number(p.capitalUsed)
          : (Number(p.entryValue) || 0) / maxLeverage
        return s + cap
      }, 0)
      const remainingCash = Math.max(0, equity - utilized)
      const openRisk = positions.reduce((s, p) => s + (Number(p.riskAmount) || 0), 0)
      const maxPortfolioRisk = (equity * maxPortfolioRiskPct) / 100
      return {
        positions,
        utilized,
        remainingCash,
        openRisk,
        maxPortfolioRisk,
        allowedRisk: Math.max(0, maxPortfolioRisk - openRisk)
      }
    }
    const capacityIssue = (c) => {
      if (c.positions.length >= maxOpen) return `${c.positions.length}/${maxOpen} positions already open`
      if (c.remainingCash < 100) return `wallet capital utilized (used ₹${fmt(c.utilized)} of ₹${fmt(equity)}, remaining ₹${fmt(c.remainingCash)})`
      if (c.allowedRisk < 1) return `portfolio risk budget used (open ₹${fmt(c.openRisk)} of ₹${fmt(c.maxPortfolioRisk)})`
      return null
    }

    // Pre-validate candidate ROI & minimum ₹ target before considering rotation so we never exit a held trade
    // for a candidate that would immediately fail minExpectedRoiPct or minExpectedProfitInr.
    const minExpectedRoiPct = this._expectedMinRoiPct(sym)
    const minExpectedProfitInr = Number(risk.minExpectedProfitInr) || 0
    const optMeta = wallet.optionMode !== false ? getIndexOptionMeta(id, sym) : null
    if ((minExpectedRoiPct > 0 || minExpectedProfitInr > 0) && !optMeta) {
      const preSizing = sizePosition({
        entryPrice: price, stopLoss, equity,
        riskPct: (Number(wallet.riskPerTradePercent) || 2) * (Number(sizeMultiplier) > 0 ? Number(sizeMultiplier) : 1),
        direction, fxRate
      })
      if (!preSizing.error) {
        const preQty = Math.floor(Math.min(preSizing.qty, (equity * maxLeverage) / (price * fxRate)) * 100) / 100
        if (preQty > 0) {
          const preEntryVal = preQty * price * fxRate
          const preCap = preEntryVal / maxLeverage
          const preExitVal = direction === 'short'
            ? Math.max(0, preEntryVal - preQty * tpDistance * fxRate)
            : preEntryVal + preQty * tpDistance * fxRate
          const preNet = netPnlAfterCharges(preEntryVal, preExitVal, this.config, direction).netPnl
          const preRoi = preCap > 0 ? (preNet / preCap) * 100 : 0
          if (minExpectedRoiPct > 0 && preRoi < minExpectedRoiPct) {
            this.store.log(`ENTRY_SKIP ${id}: projected net ROI ${preRoi.toFixed(1)}% < ${minExpectedRoiPct}% min target (broker/tax drag too high)`)
            return
          }
          if (minExpectedProfitInr > 0 && preNet < minExpectedProfitInr) {
            this.store.log(`ENTRY_SKIP ${id}: projected net profit ₹${Math.round(preNet)} < ₹${minExpectedProfitInr} min target`)
            return
          }
        }
      }
    }

    let cap = capacity()
    let issue = capacityIssue(cap)
    if (issue) {
      // Wallet is committed — weigh this setup against what is already open.
      const rot = this.tryRotation(sym, row, decision, now)
      if (!rot.rotated) {
        this.store.log(`ENTRY_SKIP ${id}: ${issue}${rot.reason ? ` · rotation skipped: ${rot.reason}` : ''}`)
        return
      }
      equity = this.store.getEquity(this.config)
      cap = capacity()
      issue = capacityIssue(cap)
      if (issue) {
        this.store.log(`ENTRY_SKIP ${id}: ${issue} after rotation`)
        return
      }
    }

    const sizing = sizePosition({
      entryPrice: price,
      stopLoss,
      equity,
      riskPct: (Number(wallet.riskPerTradePercent) || 2) * (Number(sizeMultiplier) > 0 ? Number(sizeMultiplier) : 1),
      direction,
      fxRate
    })
    if (sizing.error) {
      this.store.log(`ENTRY_ERR ${id}: ${sizing.error} (entry=${fmt(price)} sl=${fmt(stopLoss)} equity=${fmt(equity)})`)
      return
    }

    // Deploy the free wallet capital for this trade. For index symbols in optionMode,
    // size directly in whole option lots (lots * lotSize * estPremium, 1x cash) so
    // remaining cash and ₹ target profit match real option buying.
    const capPct = Number(wallet.capitalPerTradePercent) > 0 ? Math.min(100, Number(wallet.capitalPerTradePercent)) : 100
    const cashForTrade = Math.min(cap.remainingCash, (equity * capPct) / 100)
    let optionInfo = null
    let qty, entryValue, capitalUsed, capped = false

    if (optMeta && Number(sizing.qty) > 0) {
      const target1 = decision?.tradePlan?.target1 ?? (direction === 'long' ? price + slDistance * 1.2 : price - slDistance * 1.2)
      const tradeRiskBudget = (equity * (Number(wallet.riskPerTradePercent) || 2) * (Number(sizeMultiplier) > 0 ? Number(sizeMultiplier) : 1)) / 100
      const maxOverMult = Number(risk.maxOptionRiskOverBudgetMult) || 0
      const isFastMom = Boolean((decision?.score ?? row.score ?? 0) >= 82 || String(row.triggerKind || '').includes('FASTTRACK') || decision?.verdict === 'IGNITION')
      const op = computeOptionPlan({
        symbol: id,
        symCfg: sym,
        direction,
        spotEntry: price,
        currentSpot: price,
        stopLoss,
        target1,
        target2: takeProfit,
        atr: row.atr,
        bars: rows,
        walletEquity: equity,
        utilizedCapital: cap.utilized,
        remainingCash: cashForTrade,
        tradeRiskBudget,
        maxOptionRiskOverBudgetMult: maxOverMult,
        isFastMomentum: isFastMom,
        now
      })
      const chosen = op?.selected || selectOptimalOptionStrike(op?.strikes || [], {
        tradeRiskBudget,
        maxOptionRiskOverBudgetMult: maxOverMult,
        isFastMomentum: isFastMom
      })
      if (!chosen || !chosen.canAffordLot) {
        const cheapest = op?.strikes?.[op.strikes.length - 1]
        const need = cheapest ? cheapest.shortfallInr : 0
        const t2Lvl = op?.levels?.find((l) => String(l.name).startsWith('T2'))
        const estProfit = t2Lvl ? Math.round(t2Lvl.pnlInr) : null
        this.store.log(`ENTRY_SKIP ${id}: option lot unaffordable with ₹${fmt(cashForTrade)} free (need +₹${need} for 1 lot)`)
        this.notify?.emit({
          kind: 'FUNDING_NEEDED',
          symbol: id,
          direction,
          headline: `💰 ADD FUNDS FOR ${id} ${cheapest?.strikeName || ''}`,
          summary: `Free ₹${Math.round(cashForTrade)} < Lot Cost ₹${cheapest?.lotCost || '—'} (Need +₹${need})${estProfit ? ` · Est. Profit +₹${estProfit}` : ''}`,
          dedupKey: `FUND_${id}_${row.t || now.toISOString().slice(0, 15)}`
        })
        return
      }
      const optionDelta = Number(chosen.delta) || 0.5
      const riskPerLot = chosen.lotSize * slDistance * optionDelta
      if (maxOverMult > 0 && equity >= 30000 && riskPerLot > tradeRiskBudget * maxOverMult) {
        const msg = `1-lot option risk ₹${Math.round(riskPerLot)} > ${maxOverMult}x trade risk budget ₹${Math.round(tradeRiskBudget)}`
        this.store.log(`ENTRY_SKIP ${id}: ${msg}`)
        this._traceEvent({ taskType: 'entrySkip', symbol: id, status: 'OK', evalBarTime: row.t, message: `Skipped ${id} ${direction.toUpperCase()}`, detail: msg }, `optrisk:${id}:${row.t}`)
        return
      }
      const riskCap = Math.min(cap.allowedRisk, tradeRiskBudget)
      const maxRiskLots = riskPerLot > 0 ? Math.max(1, Math.floor(riskCap / riskPerLot)) : 1
      const equityLotCap = equity < 30000 ? 1 : chosen.maxLots
      const lots = Math.max(1, Math.min(chosen.maxLots, equityLotCap, maxRiskLots, Math.floor(cashForTrade / chosen.lotCost)))
      capitalUsed = Math.round(lots * chosen.lotCost * 100) / 100
      const optionQty = lots * chosen.lotSize
      qty = optionQty
      entryValue = capitalUsed
      const t2Lvl = op.levels?.find((l) => String(l.name).startsWith('T2'))
      const slLvl = op.levels?.find((l) => String(l.name).includes('Stop'))
      optionInfo = {
        optionSymbol: chosen.optionSymbol,
        optionStrike: chosen.strikeName,
        optionType: chosen.optType,
        optionStrikeNum: chosen.strike,
        optionTag: chosen.tag,
        optionLots: lots,
        optionLotSize: chosen.lotSize,
        optionQty,
        optionDelta,
        optionGamma: chosen.gamma,
        optionThetaPerDay: chosen.thetaPerDay,
        optionIvPct: op.ivPct,
        optionEntryPrem: chosen.estPremium,
        optionSlPrem: chosen.optionSlPrem,
        optionTpPrem: chosen.optionTpPrem,
        optionTargetProfitInr: t2Lvl ? Math.round(t2Lvl.pnlInr * lots) : null,
        optionStopLossInr: slLvl ? Math.round(slLvl.pnlInr * lots) : null
      }
    } else {
      const maxNotionalQty = (cashForTrade * maxLeverage) / (price * fxRate)
      const maxRiskQty = cap.allowedRisk / (slDistance * fxRate)
      qty = Math.floor(Math.min(sizing.qty, maxNotionalQty, maxRiskQty) * 100) / 100
      capped = qty < Math.floor(sizing.qty * 100) / 100
      if (!(qty > 0)) {
        this.store.log(`ENTRY_ERR ${id}: computed qty=${fmt(qty)} (remainingCash=₹${fmt(cap.remainingCash)} slDist=${fmt(slDistance)})`)
        return
      }
      entryValue = qty * price * fxRate
      capitalUsed = Math.round((entryValue / maxLeverage) * 100) / 100
    }

    // Compute expected net profit (at TP) and expected net loss (at SL) after broker + govt fees
    const projExitVal = optionInfo
      ? optionInfo.optionQty * Math.max(1, optionInfo.optionTpPrem ?? (optionInfo.optionEntryPrem + tpDistance * optionInfo.optionDelta))
      : (direction === 'short' ? Math.max(0, entryValue - qty * tpDistance * fxRate) : entryValue + qty * tpDistance * fxRate)
    const projSlExitVal = optionInfo
      ? optionInfo.optionQty * Math.max(1, optionInfo.optionSlPrem ?? (optionInfo.optionEntryPrem - slDistance * optionInfo.optionDelta))
      : (direction === 'short' ? entryValue + qty * slDistance * fxRate : Math.max(0, entryValue - qty * slDistance * fxRate))
    const projNet = netPnlAfterCharges(entryValue, projExitVal, this.config, optionInfo ? 'long' : direction).netPnl
    const projSlNet = netPnlAfterCharges(entryValue, projSlExitVal, this.config, optionInfo ? 'long' : direction).netPnl
    const expectedProfitInr = Math.round(projNet)
    const expectedLossInr = Math.round(projSlNet)

    // Enforce minimum expected net ROI & minimum net ₹ profit on deployed capital after all broker + govt fees
    if ((minExpectedRoiPct > 0 || minExpectedProfitInr > 0) && capitalUsed > 0) {
      const projRoiPct = (projNet / capitalUsed) * 100
      if (minExpectedRoiPct > 0 && projRoiPct < minExpectedRoiPct) {
        const msg = `projected net ROI ${projRoiPct.toFixed(1)}% < ${minExpectedRoiPct}% min target (broker/tax drag too high)`
        this.store.log(`ENTRY_SKIP ${id}: ${msg}`)
        this._traceEvent({ taskType: 'entrySkip', symbol: id, status: 'OK', evalBarTime: row.t, message: `Skipped ${id} ${direction.toUpperCase()}`, detail: msg }, `roi:${id}:${row.t}`)
        return
      }
      if (minExpectedProfitInr > 0 && projNet < minExpectedProfitInr) {
        const msg = `projected net profit ₹${expectedProfitInr} < ₹${minExpectedProfitInr} min target`
        this.store.log(`ENTRY_SKIP ${id}: ${msg}`)
        this._traceEvent({ taskType: 'entrySkip', symbol: id, status: 'OK', evalBarTime: row.t, message: `Skipped ${id} ${direction.toUpperCase()}`, detail: msg }, `minp:${id}:${row.t}`)
        return
      }
    }

    const remainingAfter = Math.max(0, Math.round((cap.remainingCash - capitalUsed) * 100) / 100)
    const riskAmount = optionInfo
      ? Math.min(capitalUsed, Math.round(optionInfo.optionQty * slDistance * optionInfo.optionDelta * 100) / 100)
      : qty * slDistance * fxRate
    const score = decision?.score ?? row.score ?? null
    const regime = decision?.regime ?? row.regime ?? null

    const signal = {
      symbol: id,
      type: 'entry',
      direction,
      price,
      currency,
      fxRate,
      qty,
      riskAmount,
      entryValue,
      stopLoss,
      takeProfit,
      score,
      regime,
      reason: decision?.summary || '',
      barTime: row.t,
      rsi: row.rsi,
      atr: row.atr,
      adx: row.adx,
      ema20: row.ema20,
      ema50: row.ema50,
      createdAt: now.toISOString()
    }
    this.store.pushSignal(signal)
    this.store.setPosition(id, {
      symbol: id,
      status: direction,
      currency,
      fxRate,
      entryPrice: price,
      entryValue,
      capitalUsed,
      remainingAfter,
      qty,
      riskAmount,
      slDistance,
      tpDistance,
      atr: row.atr,
      entryAt: signal.createdAt,
      stopLoss,
      initialStopLoss: stopLoss,
      takeProfit,
      trailStage: 'initial',
      maxFavorableR: 0,
      maxAdverseR: 0,
      score,
      regime,
      signalId: signal.createdAt,
      agentTag: decision?.agentTag || row.triggerKind || 'TREND_30M',
      slReason: row.slReason || decision?.slReason || null,
      expectedProfitInr,
      expectedLossInr,
      ...(optionInfo || {})
    })
    if (idempotencyKey) this.orchestrator?.markExecutedKey?.(idempotencyKey)
    this.store.upsertJournalEntry?.({
      id: signal.createdAt,
      symbol: id,
      direction,
      status: 'open',
      entryAt: signal.createdAt,
      entryPrice: price,
      currency,
      fxRate,
      qty,
      entryValue,
      stopLoss,
      takeProfit,
      riskAmount,
      score,
      regime,
      htf15mTrend: decision?.htf15mTrend || null,
      htf1hTrend: decision?.htf1hTrend || null,
      supertrendDir: row.supertrendDir || null,
      adx: row.adx ?? null,
      rsi: row.rsi ?? null,
      ema20: row.ema20 ?? null,
      ema50: row.ema50 ?? null,
      nearestLevel: row.nearestLevel || null,
      pattern: row.pattern || decision?.detectedPattern?.pattern || extractPatternCode({ entryThesis: decision?.summary }),
      triggerKind: row.triggerKind || '15M_PATTERN',
      aiVerdict: decision?.ai?.verdict || null,
      aiModel: decision?.ai?.model || null,
      aiThesis: decision?.ai?.thesis || null,
      sizeMultiplier,
      entryThesis: decision?.summary || `${direction.toUpperCase()} entry @ ${fmt(price)}`,
      tags: ['MultiFactor-v2', direction.toUpperCase(), regime || 'TREND', decision?.ai?.verdict ? `AI-${decision.ai.verdict}` : ''].filter(Boolean),
      notes: '',
      lesson: '',
      rating: null
    })
    this.store.upsertLedger({
      id: signal.createdAt,
      symbol: id,
      direction,
      status: 'open',
      qty,
      entryPrice: price,
      entryAt: signal.createdAt,
      entryValue,
      optionSymbol: optionInfo?.optionSymbol || null,
      optionEntryPrem: optionInfo?.optionEntryPrem ?? null,
      exitPrice: null,
      exitAt: null,
      exitValue: null,
      exitReason: null,
      stopLoss,
      takeProfit,
      riskAmount,
      grossPnl: null,
      chargesTotal: null,
      netPnl: null,
      pnlPct: null,
      ema20: row.ema20,
      ema50: row.ema50,
      rsi: row.rsi,
      atr: row.atr,
      notes: [
        score !== null ? `score ${score}/100` : '',
        regime || '',
        fxRate !== 1 ? `fx=${fxRate.toFixed(2)}` : '',
        capped ? `notional/risk capped (${maxLeverage}x)` : ''
      ].filter(Boolean).join(' · ')
    })
    this.store.log(
      `ENTRY ${id} [${direction}${score !== null ? ` ${score}/100` : ''}]: close=${fmt(price)} ${currency} qty=${qty.toFixed(2)} value=₹${fmt(entryValue)} used=₹${fmt(capitalUsed)} free=₹${fmt(remainingAfter)} risk=₹${fmt(riskAmount)} ` +
        `SL=${fmt(stopLoss)} TP=${fmt(takeProfit)}${capped ? ' [capped]' : ''}`
    )
    this._traceEvent({
      taskType: 'tradeEntry',
      symbol: id,
      status: 'OK',
      evalBarTime: row.t,
      message: `ENTRY ${direction.toUpperCase()} ${id} @ ${fmt(price)} ${currency} (qty=${qty.toFixed(2)}, used ₹${Math.round(capitalUsed)})`,
      detail: `Expected Profit +₹${expectedProfitInr} | Max Loss (SL) ₹${expectedLossInr} | SL=${fmt(stopLoss)} TP=${fmt(takeProfit)}`,
      meta: { direction, price, qty, capitalUsed, riskAmount, expectedProfitInr, expectedLossInr, score, effectiveScore: decision?.effectiveScore }
    })
    const optText = optionInfo
      ? ` · ${optionInfo.optionLots}L ${optionInfo.optionStrike} @ ₹${optionInfo.optionEntryPrem}`
      : ''
    this.notify?.emit({
      kind: 'ENTRY',
      symbol: id,
      direction,
      currency,
      price,
      qty,
      riskInr: riskAmount,
      expectedProfitInr,
      expectedLossInr,
      stopLoss,
      slReason: row.slReason || decision?.slReason || null,
      target1: decision?.tradePlan?.target1 ?? (direction === 'long' ? price + slDistance * 1.2 : price - slDistance * 1.2),
      target2: takeProfit,
      optionHint: optionInfo?.optionStrike || decision?.tradePlan?.optionHint || null,
      optionSymbol: optionInfo?.optionSymbol || null,
      optionEntryPrem: optionInfo?.optionEntryPrem ?? null,
      optionSlPrem: optionInfo?.optionSlPrem ?? null,
      optionTpPrem: optionInfo?.optionTpPrem ?? null,
      optionLots: optionInfo?.optionLots ?? null,
      optionLotSize: optionInfo?.optionLotSize ?? null,
      optionInfo,
      triggerKind: row.triggerKind || '15M_PATTERN',
      headline: `⚡ ENTRY ${id} ${direction.toUpperCase()} @ ${fmt(price)} ${currency} · Exp. Profit +₹${expectedProfitInr}`,
      summary: `${row.patternLabel || 'Pattern'} (${row.triggerKind || '15m'}) · Used ₹${Math.round(capitalUsed)} · Expected Profit +₹${expectedProfitInr} · Max Loss (SL) ₹${expectedLossInr}${optText}`,
      aiVerdict: decision?.ai?.verdict || null,
      aiThesis: decision?.ai?.thesis || null,
      dedupKey: signal.createdAt
    })
    if (!this.notify) this.telegram?.sendSignal(signal, this.store.getPosition(id))
    return { ok: true, position: this.store.getPosition(id) }
  }

  // Keep only the highest-scoring position(s) allowed by risk.maxOpenPositions.
  // Used once when switching to wallet-per-trade mode with an older multi-position book.
  trimExcessPositions(now = new Date()) {
    const maxOpen = Number(this.config.risk?.maxOpenPositions) > 0 ? Number(this.config.risk.maxOpenPositions) : 1
    const positions = this.store.getPositions()
    if (positions.length <= maxOpen) return []
    const ranked = positions
      .map((p) => ({ p, score: Number(this.store.getDecision(p.symbol)?.score ?? p.score ?? 0) }))
      .sort((a, b) => b.score - a.score)
    const excess = ranked.slice(maxOpen).map((x) => x.p)
    let closed = 0
    for (const pos of excess) {
      const sym = this.config.symbols.find((s) => s.id === pos.symbol) || { id: pos.symbol, currency: pos.currency || 'INR' }
      const bars = this.store.getLastBars(pos.symbol)
      const rows = bars.length ? withIndicators(bars, this.config.strategy) : []
      const row = rows[rows.length - 1] || { t: now.toISOString(), close: pos.entryPrice }
      const px = Number(row.close)
      if (!Number.isFinite(px) || px <= 0) continue
      this.emitExit(sym, rows, pos, row, now, { price: px, reason: 'ROTATION' })
      closed++
    }
    if (closed) {
      this.store.log(
        `POLICY: wallet-per-trade mode — kept best-scoring position, closed ${closed} (${excess.map((p) => p.symbol).join(', ')})`
      )
      this.notify?.emit({
        kind: 'ROTATION',
        symbol: excess[0]?.symbol || 'SYSTEM',
        direction: excess[0]?.status || 'long',
        headline: `🧹 Wallet policy: ${closed} position(s) closed`,
        summary: `Kept the highest-scoring trade so the wallet funds one entry at a time. Closed: ${excess.map((p) => p.symbol).join(', ')}`,
        dedupKey: `POLICY_TRIM_${now.toISOString().slice(0, 16)}`
      })
    }
    return excess.map((p) => p.symbol)
  }

  // Opportunity-cost rotation: when the wallet is fully committed, a new setup can
  // only be taken by exiting the weakest open position. In "aggressive" mode the
  // swap happens whenever the candidate scores higher than the held trade.
  tryRotation(candidateSym, candidateRow, decision, now = new Date()) {
    const cfg = this.config.rotation || {}
    if (cfg.enabled !== true) return { rotated: false, reason: 'rotation disabled' }

    const candidateScore = Number(decision?.score ?? candidateRow?.score ?? 0)
    const minCandidate = Number(cfg.minCandidateScore) || 0
    if (candidateScore < minCandidate) {
      return { rotated: false, reason: `candidate score ${candidateScore} below ${minCandidate}` }
    }

    const open = this.store.getPositions().filter((p) => p.symbol !== candidateSym.id)
    if (!open.length) return { rotated: false, reason: 'no comparable open position' }

    const enriched = open.map((p) => {
      const bars = this.store.getLastBars(p.symbol)
      const last = bars[bars.length - 1] || null
      const px = Number(last?.close ?? p.entryPrice)
      const isLong = p.status === 'long'
      const move = isLong ? px - Number(p.entryPrice) : Number(p.entryPrice) - px
      const slDist = Number(p.slDistance) || Math.abs(Number(p.entryPrice) - Number(p.stopLoss)) || 0
      const tpDist = Math.abs(Number(p.takeProfit) - Number(p.entryPrice))
      const entryMs = Date.parse(p.entryAt)
      return {
        position: p,
        bars,
        px,
        score: Number(this.store.getDecision(p.symbol)?.score ?? p.score ?? 0),
        rNow: slDist > 0 ? move / slDist : 0,
        tpProgressPct: tpDist > 0 ? (Math.max(0, move) / tpDist) * 100 : 0,
        heldMin: Number.isFinite(entryMs) ? Math.max(0, (now.getTime() - entryMs) / 60000) : 0
      }
    })
    enriched.sort((a, b) => a.score - b.score || a.rNow - b.rNow)
    const weakest = enriched[0]
    const advantage = candidateScore - weakest.score
    const minAdvantage = Number(cfg.minScoreAdvantage) > 0 ? Number(cfg.minScoreAdvantage) : 1
    if (advantage < minAdvantage) {
      return {
        rotated: false,
        reason: `${weakest.position.symbol} score ${weakest.score} vs candidate ${candidateScore} (Δ${Math.round(advantage)} < ${minAdvantage})`
      }
    }
    const minHold = Number(cfg.minHoldMinutes) || 0
    if (weakest.heldMin < minHold) {
      return { rotated: false, reason: `${weakest.position.symbol} held ${Math.round(weakest.heldMin)}m < ${minHold}m` }
    }
    const skipTp = Number(cfg.skipNearTargetPct) > 0 ? Number(cfg.skipNearTargetPct) : 100
    if (weakest.tpProgressPct >= skipTp) {
      return { rotated: false, reason: `${weakest.position.symbol} ${Math.round(weakest.tpProgressPct)}% to target` }
    }
    const skipR = Number(cfg.skipAboveR)
    if (Number.isFinite(skipR) && weakest.rNow >= skipR) {
      return { rotated: false, reason: `${weakest.position.symbol} already +${weakest.rNow.toFixed(2)}R` }
    }
    const blockEodMin = Number(cfg.blockBeforeEodMinutes) || 0
    const eod = this.config.risk?.eodSquareOff
    if (blockEodMin > 0 && candidateSym?.type === 'index' && eod) {
      const [eh, em] = eod.split(':').map(Number)
      const { hm } = this._localClock(candidateSym, now)
      const [ch, cm] = hm.split(':').map(Number)
      if ((ch * 60 + cm) >= (eh * 60 + em) - blockEodMin) {
        return { rotated: false, reason: `too close to EOD (${eod}) to switch` }
      }
    }

    const weakSym = this.config.symbols.find((s) => s.id === weakest.position.symbol) ||
      { id: weakest.position.symbol, currency: weakest.position.currency || 'INR' }
    const rowsWeak = weakest.bars.length ? withIndicators(weakest.bars, this.config.strategy) : []
    const rowWeak = rowsWeak[rowsWeak.length - 1] || { t: now.toISOString(), close: weakest.px }

    this.store.log(
      `ROTATION ${weakest.position.symbol} -> ${candidateSym.id}: score ${weakest.score} -> ${candidateScore} ` +
        `(Δ${Math.round(advantage)}) · exit ${fmt(weakest.px)} @ ${weakest.rNow.toFixed(2)}R · candidate ${String(candidateRow?.direction || 'long').toUpperCase()}`
    )
    this._traceEvent({
      taskType: 'rotation',
      symbol: candidateSym.id,
      status: 'OK',
      message: `ROTATION ${weakest.position.symbol} -> ${candidateSym.id}`,
      detail: `Score ${weakest.score} -> ${candidateScore} (Δ${Math.round(advantage)}) · exit @ ${weakest.rNow.toFixed(2)}R`,
      meta: { from: weakest.position.symbol, to: candidateSym.id, fromScore: weakest.score, toScore: candidateScore }
    })
    this.emitExit(weakSym, rowsWeak, weakest.position, rowWeak, now, { price: weakest.px, reason: 'ROTATION' })
    this.notify?.emit({
      kind: 'ROTATION',
      symbol: candidateSym.id,
      direction: candidateRow?.direction || 'long',
      currency: candidateSym.currency || 'INR',
      headline: `🔄 ROTATION ${weakest.position.symbol} → ${candidateSym.id}`,
      summary: `Exit ${weakest.position.symbol} (score ${weakest.score}, ${weakest.rNow.toFixed(2)}R) to fund ${candidateSym.id} (score ${candidateScore}, Δ${Math.round(advantage)})`,
      exitSymbol: weakest.position.symbol,
      dedupKey: `${weakest.position.symbol}-${candidateSym.id}-${candidateScore}`
    })
    return { rotated: true, from: weakest.position.symbol, fromScore: weakest.score, to: candidateSym.id, toScore: candidateScore }
  }

  closePositionManual(symbolId) {
    const pos = this.store.getPosition(symbolId)
    if (!pos) return { error: `No open position for ${symbolId}` }
    const sym = this.config.symbols.find((s) => s.id === symbolId) || { id: symbolId, currency: pos.currency || 'INR' }
    const bars = this.store.getLastBars(symbolId)
    const rows = bars.length ? withIndicators(bars, this.config.strategy) : []
    const lastRow = rows[rows.length - 1] || { t: new Date().toISOString(), close: pos.entryPrice }
    this.emitExit(sym, rows, pos, lastRow, new Date(), { price: Number(lastRow.close), reason: 'MANUAL_CLOSE' })
    return { ok: true, symbol: symbolId }
  }

  emitExit(sym, rows, position, row, now, override = null) {
    const id = sym.id
    const price = Number(override?.price ?? row.close)
    const reason = override?.reason || 'SIGNAL_EXIT'
    const direction = position.status
    const fxRate = Number(position.fxRate) > 0 ? Number(position.fxRate) : 1

    const signal = {
      symbol: id,
      type: 'exit',
      direction,
      price,
      currency: position.currency || sym.currency || 'INR',
      fxRate,
      reason,
      barTime: row.t,
      rsi: row.rsi,
      atr: row.atr,
      ema20: row.ema20,
      ema50: row.ema50,
      createdAt: now.toISOString()
    }
    const pnlPct =
      direction === 'long'
        ? ((price - position.entryPrice) / position.entryPrice) * 100
        : ((position.entryPrice - price) / position.entryPrice) * 100
    const isOpt = Boolean(position.optionDelta && position.optionQty && position.optionEntryPrem)
    const entryValue = position.entryValue ?? position.qty * position.entryPrice * fxRate
    let exitValue
    let optionExitPrem = null
    if (isOpt) {
      const rep = repriceOptionPosition(position, price, now)
      if (rep) {
        optionExitPrem = rep.livePrem
        exitValue = rep.currentVal
      } else {
        const spotMove = direction === 'long' ? (price - position.entryPrice) : (position.entryPrice - price)
        optionExitPrem = Math.max(1, position.optionEntryPrem + spotMove * position.optionDelta)
        exitValue = position.optionQty * optionExitPrem
      }
    } else {
      exitValue = position.qty ? position.qty * price * fxRate : entryValue
    }
    const pnl = netPnlAfterCharges(entryValue, exitValue, this.config, isOpt ? 'long' : direction)
    const trade = {
      id: position.signalId || position.entryAt,
      symbol: id,
      status: 'closed',
      type: direction,
      entryPrice: position.entryPrice,
      exitPrice: price,
      optionSymbol: position.optionSymbol || null,
      optionStrike: position.optionStrike || null,
      optionEntryPrem: position.optionEntryPrem ?? null,
      optionExitPrem,
      optionLots: position.optionLots ?? null,
      qty: position.qty,
      entryValue,
      exitValue,
      stopLoss: position.stopLoss,
      takeProfit: position.takeProfit,
      riskAmount: position.riskAmount,
      entryAt: position.entryAt,
      exitAt: now.toISOString(),
      exitReason: reason,
      pnlPct: Math.round(pnlPct * 100) / 100,
      grossPnl: pnl.grossPnl,
      chargesTotal: pnl.chargesTotal,
      netPnl: pnl.netPnl,
      ema20: row.ema20,
      ema50: row.ema50,
      rsi: row.rsi,
      atr: row.atr
    }
    this.store.pushSignal(signal)
    this.store.addTrade(trade)
    this.store.upsertLedger({ ...trade, direction, notes: reason })
    const entryMs = Date.parse(position.entryAt)
    const durationMin = Number.isFinite(entryMs) ? Math.max(0, Math.round((now.getTime() - entryMs) / 60000)) : null
    const rMultipleRealized = Number(position.riskAmount) > 0
      ? Math.round((pnl.netPnl / Number(position.riskAmount)) * 100) / 100
      : null
    const mfeR = Math.round((Number(position.maxFavorableR) || 0) * 100) / 100
    const maeR = Math.round((Number(position.maxAdverseR) || 0) * 100) / 100
    let autoLesson = ''
    if (reason === 'TAKE_PROFIT') autoLesson = `Target hit cleanly (+${rMultipleRealized ?? ''}R).`
    else if (reason === 'TRAILING_STOP') autoLesson = `Trailing stop locked profit (+${rMultipleRealized ?? 0}R, MFE +${mfeR}R).`
    else if (reason === 'STOP_LOSS' && position.trailStage === 'trailing') autoLesson = `Trailing stop locked gains after reaching +${mfeR}R MFE.`
    else if (reason === 'STOP_LOSS' && position.trailStage === 'breakeven') autoLesson = `Breakeven stop protected capital after +${mfeR}R MFE.`
    else if (reason === 'STOP_LOSS' && mfeR >= 0.8) autoLesson = `Reversed after +${mfeR}R MFE — consider partial take-profit or earlier breakeven.`
    else if (reason === 'STOP_LOSS') autoLesson = `Stopped out (${maeR}R MAE) — review HTF momentum & key levels.`
    else if (reason === 'EMA_CROSS_EXIT') autoLesson = `Trend reversal exit (${rMultipleRealized ?? 0}R).`
    else if (reason === 'MANUAL_CLOSE') autoLesson = `Manual discretionary close (${rMultipleRealized ?? 0}R).`

    const baseClosedPayload = {
      id: trade.id,
      status: 'closed',
      exitAt: trade.exitAt,
      exitPrice: price,
      exitReason: reason,
      durationMin,
      grossPnl: pnl.grossPnl,
      chargesTotal: pnl.chargesTotal,
      netPnl: pnl.netPnl,
      pnlPct: trade.pnlPct,
      rMultipleRealized,
      maxFavorableR: mfeR,
      maxAdverseR: maeR,
      trailStage: position.trailStage || 'initial',
      lesson: autoLesson
    }
    const existingOpen = this.store.getJournal?.(500).find((j) => j.id === trade.id) || {}
    const mistake = classifyMistake({ ...existingOpen, ...baseClosedPayload })
    const closedJournal = this.store.upsertJournalEntry?.({
      ...baseClosedPayload,
      mistakeCategory: mistake.category,
      mistakeLabel: mistake.label,
      avoidanceRule: mistake.avoidanceRule
    })
    if (closedJournal) {
      this.store.learnFromClosedTrade?.(closedJournal)
    }
    this.ai?.tracer?.append?.({
      taskType: 'tradeOutcome',
      symbol: id,
      provider: 'agent',
      model: position.signalId || '',
      status: pnl.netPnl >= 0 ? 'OK' : 'ERROR',
      user: `ENTRY ${direction.toUpperCase()} @ ${fmt(position.entryPrice)} | SL=${fmt(position.stopLoss)} TP=${fmt(position.takeProfit)}`,
      rawResponse: `EXIT [${reason}] @ ${fmt(price)} | Net=₹${pnl.netPnl.toFixed(2)} (${rMultipleRealized ?? 0}R)`,
      meta: { tradeId: trade.id, exitReason: reason, netPnl: pnl.netPnl, rMultiple: rMultipleRealized, expectedProfitInr: position.expectedProfitInr ?? null }
    })
    if (closedJournal && this.ai && this.ai.mode !== 'OFF' && typeof this.ai.reviewClosedTrade === 'function') {
      this.ai.reviewClosedTrade(closedJournal).then((rev) => {
        if (rev?.aiReview) {
          const enriched = this.store.upsertJournalEntry?.({
            id: trade.id,
            aiReview: rev.aiReview,
            avoidanceRule: rev.avoidanceRule || closedJournal.avoidanceRule,
            tags: [...new Set([...(closedJournal.tags || []), rev.mistakeOrEdgeTag].filter(Boolean))]
          })
          this.store.learnFromClosedTrade?.(enriched || closedJournal, rev)
          this.ai.cache?.clear?.()
        }
      }).catch(() => {})
    }
    this.store.setPosition(id, null)

    if (reason === 'STOP_LOSS' || reason === 'OUTAGE_SL' || reason === 'EMA_CROSS_EXIT' || reason === 'TREND_BREAK_EXIT') {
      const cdBars = (reason === 'STOP_LOSS' || reason === 'OUTAGE_SL') ? (Number(this.config.risk?.cooldownBarsAfterSl) || 3) : 1
      const intervalMin = Math.max(
        intervalToMinutes(this.config.interval),
        Number(this.config.strategy?.signalTimeframeMin) || 15
      )
      const until = new Date(now.getTime() + cdBars * intervalMin * 60 * 1000).toISOString()
      this.store.setCooldown(id, until)
    }

    const equity = this.store.getEquity(this.config)
    const newEquity = Math.max(0, equity + pnl.netPnl)
    this.store.setEquity(newEquity)
    const momoStats = this.momentumAgents?.onTradeClosed?.(trade, position) || null

    this.store.log(
      `EXIT ${id} [${reason}]: close=${fmt(price)} qty=${qty2(position.qty)} pnl=${trade.pnlPct.toFixed(2)}% ` +
        `gross=₹${fmt(pnl.grossPnl)} charges=₹${fmt(pnl.chargesTotal)} net=₹${fmt(pnl.netPnl)} equity=₹${fmt(newEquity)}`
    )
    const bookedLabel = pnl.netPnl >= 0 ? 'Profit Booked' : 'Loss Booked'
    const bookedValStr = `${pnl.netPnl >= 0 ? '+' : '-'}₹${Math.abs(pnl.netPnl).toFixed(2)}`
    const expStr = position.expectedProfitInr != null ? ` (Target was +₹${position.expectedProfitInr})` : ''
    this.notify?.emit({
      kind: 'EXIT',
      symbol: id,
      direction,
      reason,
      entryPrice: position.entryPrice,
      exitPrice: price,
      optionHint: position.optionStrike || null,
      optionSymbol: position.optionSymbol || null,
      optionEntryPrem: position.optionEntryPrem ?? null,
      optionExitPrem,
      optionLots: position.optionLots ?? null,
      netPnl: pnl.netPnl,
      chargesInr: pnl.chargesTotal,
      walletEquity: newEquity,
      bookedPnlInr: Math.round(pnl.netPnl * 100) / 100,
      expectedProfitInr: position.expectedProfitInr ?? null,
      rMultiple: rMultipleRealized,
      agentSessionPnl: momoStats?.totalSessionNetPnl ?? null,
      headline: `${pnl.netPnl >= 0 ? '✅' : '❌'} EXIT ${id} [${reason}] · ${bookedLabel} ${bookedValStr}`,
      summary: `Closed @ ${fmt(price)} · ${bookedLabel} ${bookedValStr}${expStr} · Gross ₹${pnl.grossPnl.toFixed(2)} − Fees ₹${pnl.chargesTotal.toFixed(2)} (${rMultipleRealized ?? 0}R) · Wallet ₹${newEquity.toFixed(2)}`,
      dedupKey: `${trade.id}-exit`
    })
    if (!this.notify) this.telegram?.sendSignal(signal, trade)
    return {
      netPnl: pnl.netPnl,
      capitalReturned: Number(position.capitalUsed) || 0,
      newEquity
    }
  }
}

function qty2(v) {
  return Number.isFinite(v) ? Number(v).toFixed(2) : String(v)
}
