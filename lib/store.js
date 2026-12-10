import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { updatePlaybookFromTrade, updatePlaybookFromUserNote, updatePlaybookFromShadow } from './learner.js'

const now = () => new Date().toISOString()

function atomicWrite(file, content) {
  const dir = path.dirname(file)
  if (dir) mkdirSync(dir, { recursive: true })
  if (existsSync(file)) {
    try { copyFileSync(file, `${file}.bak`) } catch {}
  }
  const tmp = `${file}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, file)
}

function readJsonSafe(file) {
  for (const candidate of [file, `${file}.bak`]) {
    if (!existsSync(candidate)) continue
    try {
      return { data: JSON.parse(readFileSync(candidate, 'utf8')), fromBackup: candidate !== file }
    } catch { /* try backup */ }
  }
  return { data: null, fromBackup: false }
}

// CSV columns for the durable trade ledger (one row per position, open -> closed).
export const LEDGER_COLUMNS = [
  'id', 'symbol', 'direction', 'status',
  'qty', 'entryPrice', 'entryAt', 'entryValue',
  'exitPrice', 'exitAt', 'exitValue', 'exitReason',
  'stopLoss', 'takeProfit', 'riskAmount',
  'optionSymbol', 'optionEntryPrem', 'optionExitPrem',
  'grossPnl', 'chargesTotal', 'netPnl', 'pnlPct',
  'ema20', 'ema50', 'rsi', 'atr', 'notes'
]

const NUMERIC_COLUMNS = new Set([
  'qty', 'entryPrice', 'entryValue', 'exitPrice', 'exitValue',
  'stopLoss', 'takeProfit', 'riskAmount', 'optionEntryPrem', 'optionExitPrem',
  'grossPnl', 'chargesTotal', 'netPnl', 'pnlPct', 'ema20', 'ema50', 'rsi', 'atr'
])

function csvEscape(value) {
  if (value === null || value === undefined) return ''
  const s = String(value)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function csvParseLine(line) {
  const out = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ }
      else if (ch === '"') quoted = false
      else cur += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { out.push(cur); cur = '' }
    else cur += ch
  }
  out.push(cur)
  return out
}

export class Store {
  constructor(file) {
    this.file = file
    this.ledgerFile = path.join(path.dirname(file), 'ledger.csv')
    this.journalFile = path.join(path.dirname(file), 'journal.json')
    this.playbookFile = path.join(path.dirname(file), 'playbook.json')
    this.checkpointFile = path.join(path.dirname(file), 'orchestrator-checkpoint.json')
    this.proposalsFile = path.join(path.dirname(file), 'proposals.json')
    this.livePrices = {}
    this.data = {
      signals: [],
      positions: {},
      trades: [],
      logs: [],
      lastBars: {},
      lastFetchAt: {},
      barQuality: {},
      decisions: {},
      aiInsights: {},
      alerts: [],
      shadows: [],
      runtime: {},
      fxRates: { USDINR: { rate: 84.5, live: false, updatedAt: null } },
      cooldowns: {},
      startedAt: now(),
      equity: null,
      health: { lastHeartbeatAt: null, lastStartAt: null, cleanShutdown: true, lastError: null },
      lastIncident: null
    }
    const { data: loaded, fromBackup } = readJsonSafe(file)
    this.recoveredFromBackup = fromBackup
    if (loaded) {
      this.data = {
        ...this.data,
        ...loaded,
        positions: { ...this.data.positions, ...(loaded.positions || {}) },
        barQuality: { ...this.data.barQuality, ...(loaded.barQuality || {}) },
        decisions: { ...this.data.decisions, ...(loaded.decisions || {}) },
        aiInsights: { ...this.data.aiInsights, ...(loaded.aiInsights || {}) },
        alerts: Array.isArray(loaded.alerts) ? loaded.alerts : [],
        shadows: Array.isArray(loaded.shadows)
          ? Object.values(Object.fromEntries(loaded.shadows.filter((s) => s?.id).map((s) => [s.id, s])))
          : [],
        runtime: { ...this.data.runtime, ...(loaded.runtime || {}) },
        fxRates: { ...this.data.fxRates, ...(loaded.fxRates || {}) },
        cooldowns: { ...this.data.cooldowns, ...(loaded.cooldowns || {}) },
        health: { ...this.data.health, ...(loaded.health || {}) },
        lastIncident: loaded.lastIncident || null
      }
    }
    this.bootHealth = { ...this.data.health, recoveredFromBackup: fromBackup }
    this.data.health = {
      ...this.data.health,
      cleanShutdown: false,
      lastStartAt: now(),
      lastHeartbeatAt: now()
    }
    delete this.data.ledger
    let legacyReset = false
    if (Object.values(this.data.positions || {}).some((p) => !p || !Number.isFinite(Number(p.qty)))) {
      this.data.positions = {}
      legacyReset = true
    }
    this.ledger = this.loadLedger()
    this.journal = this.loadJournal()
    this.save()
    if (fromBackup) this.log('RECOVERY: restored state.json from backup (.bak) after primary file corruption')
    if (legacyReset) this.log('MIGRATION: cleared unsized legacy positions; will re-enter with sized ATR stops')
  }

  // ---------------- ledger (data/ledger.csv) ----------------

  loadLedger() {
    if (existsSync(this.ledgerFile)) {
      try {
        const text = readFileSync(this.ledgerFile, 'utf8').trim()
        if (!text) return []
        const lines = text.split(/\r?\n/)
        const header = csvParseLine(lines[0])
        const rows = []
        for (const line of lines.slice(1)) {
          if (!line.trim()) continue
          const cells = csvParseLine(line)
          const row = {}
          header.forEach((key, i) => {
            const raw = cells[i] ?? ''
            if (raw === '') row[key] = null
            else if (NUMERIC_COLUMNS.has(key)) {
              const n = Number(raw)
              row[key] = Number.isFinite(n) ? n : null
            } else row[key] = raw
          })
          if (row.symbol) rows.push(row)
        }
        return rows
      } catch (e) {
        console.error(`LEDGER_READ_ERR: ${e.message}`)
        return []
      }
    }
    const trades = this.data.trades || []
    if (!trades.length) return []
    const rows = trades.map((t) => ({
      id: t.id || t.entryAt || t.exitAt || now(),
      symbol: t.symbol, direction: t.type || t.direction || 'long', status: 'closed',
      qty: t.qty ?? null, entryPrice: t.entryPrice ?? null, entryAt: t.entryAt ?? null, entryValue: t.entryValue ?? null,
      exitPrice: t.exitPrice ?? null, exitAt: t.exitAt ?? null, exitValue: t.exitValue ?? null, exitReason: t.exitReason || 'SIGNAL',
      stopLoss: t.stopLoss ?? null, takeProfit: t.takeProfit ?? null, riskAmount: t.riskAmount ?? null,
      grossPnl: t.grossPnl ?? null, chargesTotal: t.chargesTotal ?? null, netPnl: t.netPnl ?? null, pnlPct: t.pnlPct ?? null,
      ema20: t.ema20 ?? null, ema50: t.ema50 ?? null, rsi: t.rsi ?? null, atr: t.atr ?? null, notes: t.notes ?? null
    }))
    this.saveLedger(rows)
    return rows
  }

  saveLedger(rows = this.ledger) {
    try {
      const dir = path.dirname(this.ledgerFile)
      if (dir) mkdirSync(dir, { recursive: true })
      const lines = [LEDGER_COLUMNS.join(',')]
      for (const row of rows || []) {
        lines.push(LEDGER_COLUMNS.map((k) => csvEscape(row[k])).join(','))
      }
      atomicWrite(this.ledgerFile, lines.join('\n') + '\n')
    } catch (e) {
      console.error(`LEDGER_WRITE_ERR: ${e.message}`)
    }
  }

  upsertLedger(row) {
    if (!row || !row.id) return null
    const i = this.ledger.findIndex((r) => r.id === row.id)
    if (i >= 0) this.ledger[i] = { ...this.ledger[i], ...row }
    else this.ledger.push({ ...row })
    this.saveLedger()
    return i >= 0 ? this.ledger[i] : this.ledger[this.ledger.length - 1]
  }

  getLedger(limit = 500) {
    return (this.ledger || []).slice(-limit)
  }

  getLedgerRow(id) {
    return this.ledger.find((r) => r.id === id) || null
  }

  // ---------------- wallet ----------------

  getEquity(config) {
    if (typeof this.data.equity === 'number' && this.data.equity >= 0) return this.data.equity
    return config?.wallet?.startingEquity ?? 0
  }

  setEquity(equity) {
    if (typeof equity === 'number' && equity >= 0) {
      this.data.equity = equity
      this.save()
    }
  }

  getWalletEvents() {
    return Array.isArray(this.data.walletEvents) ? this.data.walletEvents : []
  }

  /**
   * Adjust wallet cash (deposit, withdraw, or set exact balance) and record an audit event.
   */
  adjustWallet({ action = 'set', amount, note = '', config = null } = {}) {
    const val = Number(amount)
    if (!Number.isFinite(val) || val < 0) return { ok: false, error: 'amount must be >= 0' }
    const current = this.getEquity(config)
    let next = current
    const act = String(action || 'set').toLowerCase()
    if (act === 'deposit') next = current + val
    else if (act === 'withdraw') next = Math.max(0, current - val)
    else if (act === 'set') next = val
    else return { ok: false, error: `unknown action ${action}` }

    next = Math.round(next * 100) / 100
    const delta = Math.round((next - current) * 100) / 100
    this.data.equity = next
    if (!Array.isArray(this.data.walletEvents)) this.data.walletEvents = []
    const ev = {
      id: `${Date.now()}-${act}`,
      t: now(),
      kind: act.toUpperCase(),
      amount: Math.abs(delta),
      delta,
      balanceAfter: next,
      note: String(note || '').trim() || (act === 'deposit' ? 'Added capital' : act === 'withdraw' ? 'Withdrew capital' : 'Set wallet capital')
    }
    this.data.walletEvents.push(ev)
    if (this.data.walletEvents.length > 200) this.data.walletEvents = this.data.walletEvents.slice(-200)
    this.log(`WALLET [${ev.kind}]: ${delta >= 0 ? '+' : ''}₹${delta.toFixed(2)} -> ₹${next.toFixed(2)}`)
    this.save()
    return { ok: true, equity: next, event: ev }
  }

  resetPaperWallet(startingEquity) {
    this.data.positions = {}
    this.data.signals = []
    this.data.trades = []
    this.data.cooldowns = {}
    this.data.shadows = []
    this.data.walletEvents = []
    this.data.equity = Number(startingEquity) || 20000
    this.ledger = []
    this.journal = []
    this.saveLedger([])
    this.saveJournal([])
    this.save()
    this.log(`WALLET: paper wallet reset to ₹${this.data.equity.toFixed(2)}`)
  }

  // ---------------- trade journal (data/journal.json) ----------------

  loadJournal() {
    const { data } = readJsonSafe(this.journalFile)
    return Array.isArray(data) ? data : []
  }

  saveJournal(rows = this.journal) {
    try {
      atomicWrite(this.journalFile, JSON.stringify(rows || [], null, 2))
    } catch (e) {
      console.error(`JOURNAL_WRITE_ERR: ${e.message}`)
    }
  }

  upsertJournalEntry(entry) {
    if (!entry || !entry.id) return null
    const i = this.journal.findIndex((r) => r.id === entry.id)
    if (i >= 0) this.journal[i] = { ...this.journal[i], ...entry }
    else this.journal.push({ ...entry })
    if (this.journal.length > 1000) this.journal.splice(0, this.journal.length - 1000)
    this.saveJournal()
    return i >= 0 ? this.journal[i] : this.journal[this.journal.length - 1]
  }

  updateJournalNote(id, patch = {}) {
    const row = this.journal.find((r) => r.id === id)
    if (!row) return null
    if (typeof patch.notes === 'string') row.notes = patch.notes.slice(0, 2000)
    if (Array.isArray(patch.tags)) row.tags = patch.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12)
    if (patch.rating !== undefined) {
      const r = Number(patch.rating)
      row.rating = Number.isFinite(r) && r >= 1 && r <= 5 ? Math.round(r) : null
    }
    if (typeof patch.lesson === 'string') row.lesson = patch.lesson.slice(0, 500)
    row.updatedAt = now()
    this.saveJournal()
    this.playbook = updatePlaybookFromUserNote(this.getPlaybook(), row)
    this.savePlaybook()
    return row
  }

  getJournal(limit = 300) {
    return (this.journal || []).slice(-limit)
  }

  getJournalAnalytics() {
    const closed = (this.journal || []).filter((r) => r.status === 'closed')
    const groupStats = (keyFn) => {
      const map = {}
      for (const r of closed) {
        const k = keyFn(r) || 'UNKNOWN'
        const g = (map[k] = map[k] || { key: k, trades: 0, wins: 0, netPnl: 0, sumR: 0 })
        g.trades++
        if (Number(r.netPnl) > 0) g.wins++
        g.netPnl += Number(r.netPnl) || 0
        g.sumR += Number(r.rMultipleRealized) || 0
      }
      return Object.values(map).map((g) => ({
        ...g,
        winRate: g.trades ? Math.round((g.wins / g.trades) * 1000) / 10 : 0,
        avgR: g.trades ? Math.round((g.sumR / g.trades) * 100) / 100 : 0,
        netPnl: Math.round(g.netPnl * 100) / 100
      }))
    }

    const mfes = closed.map((r) => Number(r.maxFavorableR)).filter(Number.isFinite)
    const maes = closed.map((r) => Number(r.maxAdverseR)).filter(Number.isFinite)
    const rs = closed.map((r) => Number(r.rMultipleRealized)).filter(Number.isFinite)
    const durs = closed.map((r) => Number(r.durationMin)).filter(Number.isFinite)
    const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null)
    const sortedPnl = [...closed].sort((a, b) => (Number(b.netPnl) || 0) - (Number(a.netPnl) || 0))

    return {
      totalEntries: (this.journal || []).length,
      closedCount: closed.length,
      avgR: avg(rs),
      avgMfeR: avg(mfes),
      avgMaeR: avg(maes),
      avgDurationMin: avg(durs),
      bestTrade: sortedPnl[0] ? { symbol: sortedPnl[0].symbol, netPnl: sortedPnl[0].netPnl, r: sortedPnl[0].rMultipleRealized } : null,
      worstTrade: sortedPnl[sortedPnl.length - 1] ? { symbol: sortedPnl[sortedPnl.length - 1].symbol, netPnl: sortedPnl[sortedPnl.length - 1].netPnl, r: sortedPnl[sortedPnl.length - 1].rMultipleRealized } : null,
      byDirection: groupStats((r) => String(r.direction || '').toUpperCase()),
      byRegime: groupStats((r) => r.regime || 'UNKNOWN'),
      bySymbol: groupStats((r) => r.symbol)
    }
  }

  // ---------------- state ----------------

  save() {
    try {
      const { ledger, ...rest } = this.data
      atomicWrite(this.file, JSON.stringify(rest, null, 2))
    } catch (e) {
      console.error(`STORE_ERR: ${e.message}`)
    }
  }

  touchHeartbeat() {
    this.data.health = { ...(this.data.health || {}), lastHeartbeatAt: now(), cleanShutdown: false }
    this.save()
  }

  recordError(errLine) {
    this.data.health = { ...(this.data.health || {}), lastError: String(errLine || '').slice(0, 300), lastHeartbeatAt: now() }
    this.save()
  }

  markCleanShutdown() {
    this.data.health = { ...(this.data.health || {}), cleanShutdown: true, lastHeartbeatAt: now() }
    this.save()
  }

  setLastIncident(incident) {
    this.data.lastIncident = incident || null
    this.save()
  }

  getLastIncident() {
    return this.data.lastIncident || null
  }

  auditWalletEquity(config) {
    const startEq = Number(config?.wallet?.startingEquity) || 10000
    const events = [
      ...(this.getWalletEvents() || []).map((ev) => ({
        ts: Date.parse(ev.t || 0) || 0,
        kind: String(ev.kind || '').toUpperCase(),
        delta: Number(ev.delta) || 0,
        after: Number(ev.after)
      })),
      ...(this.ledger || [])
        .filter((r) => r.status === 'closed')
        .map((r) => ({
          ts: Date.parse(r.exitAt || r.entryAt || 0) || 0,
          kind: 'TRADE',
          delta: Number(r.netPnl) || 0,
          after: NaN
        }))
    ].sort((a, b) => a.ts - b.ts)

    let expected = startEq
    for (const ev of events) {
      if (ev.kind === 'SET' && Number.isFinite(ev.after)) expected = ev.after
      else expected += ev.delta
    }
    expected = Math.round(expected * 100) / 100
    const current = this.getEquity(config)
    const diff = Math.round((expected - current) * 100) / 100
    if (Math.abs(diff) > 1) {
      this.data.equity = expected
      this.save()
      this.log(`WALLET_RECONCILE: repaired equity ₹${current.toFixed(2)} -> ₹${expected.toFixed(2)}`)
      return { repaired: true, before: current, after: expected, diff }
    }
    return { repaired: false, before: current, after: current, diff: 0 }
  }

  log(line) {
    const entry = `${now()} | ${line}`
    this.data.logs.push(entry)
    if (this.data.logs.length > 1000) this.data.logs.shift()
    this.save()
    if (!process.env.TRADING_AGENT_QUIET) console.log(entry)
  }

  pushSignal(s) {
    s.createdAt = s.createdAt || now()
    this.data.signals.push(s)
    if (this.data.signals.length > 500) this.data.signals.splice(0, this.data.signals.length - 500)
    this.save()
    return s
  }

  getSignals(symbol, limit = 50) {
    return this.data.signals.filter((s) => (!symbol || s.symbol === symbol)).slice(-limit)
  }

  getPosition(symbol) {
    return this.data.positions[symbol] || null
  }

  setPosition(symbol, pos) {
    if (pos) this.data.positions[symbol] = pos
    else delete this.data.positions[symbol]
    this.save()
  }

  getPositions() {
    return Object.values(this.data.positions)
  }

  addTrade(t) {
    this.data.trades.push(t)
    if (this.data.trades.length > 500) this.data.trades.splice(0, this.data.trades.length - 500)
    this.save()
  }

  getTrades(limit = 50) {
    return this.data.trades.slice(-limit)
  }

  setLastBars(symbol, bars) {
    this.data.lastBars[symbol] = (bars || [])
      .filter((b) => [b.open, b.high, b.low, b.close].every((v) => Number(v) > 0))
      .slice(-1200)
    const lastBar = this.data.lastBars[symbol]?.slice(-1)?.[0]
    if (lastBar?.close) this.setLivePrice(symbol, lastBar.close, lastBar.t || now())
    this.data.lastFetchAt[symbol] = now()
    this.save()
  }

  setLivePrice(symbol, price, at = now()) {
    const px = Number(price)
    if (!symbol || !Number.isFinite(px) || px <= 0) return
    this.livePrices[symbol] = { price: px, at: at || now() }
  }

  getLatestSpotPrice(symbol) {
    const lp = this.livePrices?.[symbol]
    const barLast = (this.data.lastBars?.[symbol] || []).slice(-1)[0]
    const barPx = Number(barLast?.close)
    const lpPx = Number(lp?.price)
    if (Number.isFinite(lpPx) && lpPx > 0) {
      if (Number.isFinite(barPx) && barPx > 0 && barLast?.t && lp?.at) {
        const barMs = Date.parse(barLast.t)
        const lpMs = Date.parse(lp.at)
        if (Number.isFinite(barMs) && Number.isFinite(lpMs) && barMs > lpMs) return barPx
      }
      return lpPx
    }
    return Number.isFinite(barPx) && barPx > 0 ? barPx : null
  }

  getLastBars(symbol) {
    return this.data.lastBars[symbol] || []
  }

  getLastFetchAt(symbol) {
    return this.data.lastFetchAt[symbol] || null
  }

  setBarQuality(symbol, quality) {
    this.data.barQuality[symbol] = quality
    this.save()
  }

  getBarQuality(symbol) {
    return this.data.barQuality[symbol] || null
  }

  setDecision(symbol, decision) {
    this.data.decisions[symbol] = { ...decision, updatedAt: now() }
    this.save()
  }

  getDecision(symbol) {
    return this.data.decisions[symbol] || null
  }

  setAiInsight(symbol, insight) {
    this.data.aiInsights[symbol] = insight
    this.save()
  }

  getAiInsight(symbol) {
    return this.data.aiInsights[symbol] || null
  }

  setFxRate(pair, info) {
    this.data.fxRates[pair] = info
    this.save()
  }

  getFxRate(pair = 'USDINR') {
    return this.data.fxRates[pair] || { rate: 84.5, live: false, updatedAt: null }
  }

  setCooldown(symbol, untilIso) {
    if (untilIso) this.data.cooldowns[symbol] = untilIso
    else delete this.data.cooldowns[symbol]
    this.save()
  }

  getCooldown(symbol) {
    return this.data.cooldowns[symbol] || null
  }

  pushAlert(alert) {
    this.data.alerts = this.data.alerts || []
    this.data.alerts.push(alert)
    if (this.data.alerts.length > 100) this.data.alerts.splice(0, this.data.alerts.length - 100)
    this.save()
  }

  getAlerts(limit = 60) {
    return (this.data.alerts || []).slice(-limit).reverse()
  }

  setRuntime(patch = {}) {
    this.data.runtime = { ...(this.data.runtime || {}), ...patch }
    this.save()
  }

  getRuntime() {
    return this.data.runtime || {}
  }

  // ---------------- playbook & shadow learning ----------------

  loadPlaybook() {
    const { data } = readJsonSafe(this.playbookFile)
    if (Array.isArray(data) && data.length) return data
    // Bootstrap from any pre-existing closed losing trades in data/journal.json
    let seeded = []
    for (const entry of (this.journal || [])) {
      if (entry?.status === 'closed' && (Number(entry.netPnl) || 0) <= 0) {
        const res = updatePlaybookFromTrade(seeded, entry, entry.aiReview ? { avoidanceRule: entry.aiReview } : null)
        seeded = res.rules
      }
    }
    if (seeded.length) this.savePlaybook(seeded)
    return seeded
  }

  savePlaybook(rows = this.playbook) {
    try {
      atomicWrite(this.playbookFile, JSON.stringify(rows || [], null, 2))
    } catch (e) {
      console.error(`PLAYBOOK_WRITE_ERR: ${e.message}`)
    }
  }

  getPlaybook() {
    if (!this.playbook) this.playbook = this.loadPlaybook()
    return this.playbook
  }

  learnFromClosedTrade(entry, aiPostMortem = null) {
    const cur = this.getPlaybook()
    const res = updatePlaybookFromTrade(cur, entry, aiPostMortem)
    this.playbook = res.rules
    this.savePlaybook()
    return res
  }

  upsertPlaybookRule(ruleInput = {}) {
    const cur = this.getPlaybook().map((r) => ({ ...r }))
    const id = ruleInput.id || `MANUAL|${ruleInput.symbol || '*'}|${Date.now()}`
    const idx = cur.findIndex((r) => r.id === id)
    const nowIso = now()
    const merged = {
      id,
      symbol: ruleInput.symbol || '*',
      direction: ruleInput.direction || '*',
      pattern: ruleInput.pattern || '*',
      regime: ruleInput.regime || '*',
      mistakeCategory: ruleInput.mistakeCategory || 'MANUAL_RULE',
      ruleText: String(ruleInput.ruleText || '').trim().slice(0, 95),
      lossesCount: 0,
      winsCount: 0,
      consecutiveLosses: 0,
      netPnl: 0,
      avgR: 0,
      shadowSavedCount: 0,
      shadowSavedInr: 0,
      shadowFalseBlocks: 0,
      consecutiveShadowMisses: 0,
      enforcement: ruleInput.enforcement || 'SOFT_CAUTION',
      pinnedByUser: Boolean(ruleInput.pinnedByUser),
      active: ruleInput.active !== false,
      createdAt: nowIso,
      updatedAt: nowIso
    }
    if (idx >= 0) cur[idx] = { ...cur[idx], ...ruleInput, updatedAt: nowIso }
    else if (merged.ruleText) cur.push(merged)
    this.playbook = cur
    this.savePlaybook()
    return idx >= 0 ? cur[idx] : merged
  }

  deletePlaybookRule(id) {
    const cur = this.getPlaybook()
    const next = cur.filter((r) => r.id !== id)
    if (next.length === cur.length) return false
    this.playbook = next
    this.savePlaybook()
    return true
  }

  addShadow(shadow) {
    this.data.shadows = this.data.shadows || []
    // Dedup by unique shadow id (symbol|barTime|blockSource) so tick updates never duplicate rows
    const dup = this.data.shadows.find((s) => s.id === shadow.id)
    if (dup) return dup
    this.data.shadows.push(shadow)
    if (this.data.shadows.length > 200) this.data.shadows.splice(0, this.data.shadows.length - 200)
    this.save()
    return shadow
  }

  getShadows(limit = 100) {
    return (this.data.shadows || []).slice(-limit)
  }

  updateShadow(id, patch = {}) {
    this.data.shadows = this.data.shadows || []
    const idx = this.data.shadows.findIndex((s) => s.id === id)
    if (idx < 0) return null
    const updated = { ...this.data.shadows[idx], ...patch }
    this.data.shadows[idx] = updated
    if (patch.status === 'CLOSED' && updated.ruleId) {
      this.playbook = updatePlaybookFromShadow(this.getPlaybook(), updated)
      this.savePlaybook()
    }
    this.save()
    return updated
  }

  // ---------------- orchestrator checkpoints & research proposals ----------------

  getOrchestratorCheckpoint() {
    const { data } = readJsonSafe(this.checkpointFile)
    return data && typeof data === 'object' ? data : null
  }

  saveOrchestratorCheckpoint(cp) {
    try {
      atomicWrite(this.checkpointFile, JSON.stringify(cp || {}, null, 2))
    } catch (e) {
      console.error(`CHECKPOINT_WRITE_ERR: ${e.message}`)
    }
  }

  _loadProposals() {
    const { data } = readJsonSafe(this.proposalsFile)
    return Array.isArray(data) ? data : []
  }

  _saveProposals(rows) {
    try {
      atomicWrite(this.proposalsFile, JSON.stringify((rows || []).slice(-60), null, 2))
    } catch (e) {
      console.error(`PROPOSALS_WRITE_ERR: ${e.message}`)
    }
  }

  getResearchProposals(limit = 50) {
    if (!this.proposals) this.proposals = this._loadProposals()
    return this.proposals.slice(-limit).reverse()
  }

  addResearchProposal(proposal) {
    if (!proposal?.id) return null
    if (!this.proposals) this.proposals = this._loadProposals()
    // Keep at most one active PENDING proposal per symbol (replace older pending one for cleaner UX)
    this.proposals = this.proposals.filter((p) => !(p.symbol === proposal.symbol && p.status === 'PENDING'))
    this.proposals.push(proposal)
    if (this.proposals.length > 60) this.proposals.splice(0, this.proposals.length - 60)
    this._saveProposals(this.proposals)
    return proposal
  }

  updateResearchProposal(id, patch = {}) {
    if (!this.proposals) this.proposals = this._loadProposals()
    const idx = this.proposals.findIndex((p) => p.id === id)
    if (idx < 0) return null
    const updated = { ...this.proposals[idx], ...patch, updatedAt: now() }
    this.proposals[idx] = updated
    this._saveProposals(this.proposals)
    return updated
  }

  getResearchState() {
    return this.data.researchState || {}
  }

  setResearchState(patch = {}) {
    this.data.researchState = { ...(this.data.researchState || {}), ...patch }
    this.save()
    return this.data.researchState
  }
}
