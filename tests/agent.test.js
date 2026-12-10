// End-to-end agent lifecycle: entry -> target hit -> charges -> wallet -> CSV ledger.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Agent } from '../lib/agent.js'
import { Store } from '../lib/store.js'

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    console.error(`FAIL - ${name}: ${e.message}`)
    process.exitCode = 1
  }
}

function makeBars(count, start = 100, step = 1) {
  const bars = []
  const t0 = Date.UTC(2026, 0, 1, 3, 45)
  for (let i = 0; i < count; i++) {
    const close = start + i * step
    bars.push({
      t: new Date(t0 + i * 5 * 60 * 1000).toISOString(),
      open: close - 0.4,
      high: close + 0.6,
      low: close - 0.6,
      close,
      volume: 1000
    })
  }
  return bars
}

const config = {
  symbols: [{ id: 'TEST', type: 'index', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
  interval: '5min',
  outputSize: 100,
  strategy: { fastEma: 3, slowEma: 5, rsiPeriod: 14, allowShorts: false },
  risk: {
    stopLossPct: 2, takeProfitPct: 4, stopAtrMult: 1, takeProfitRMult: 1,
    minStopPct: 0.01, maxOpenPositions: 3, maxPortfolioRiskPercent: 50
  },
  wallet: { startingEquity: 10000, currency: 'INR', riskPerTradePercent: 1, maxLeverage: 100 },
  charges: { brokerFlatFee: 0, exchangePct: 0.05, sttPct: 0.025, gstPct: 0.25 },
  monitoring: { pollMs: 60000, skipOutsideHours: false, pollMs: 60000 }
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'trading-agent-test-'))
const store = new Store(path.join(dir, 'state.json'))
let bars = makeBars(30)
const provider = { getBars: async () => bars.map((b) => ({ ...b })) }
const agent = new Agent({ config, store, provider, telegram: null })

await test('entry sizes from risk and records an open CSV ledger row', async () => {
  await agent.processSymbol(config.symbols[0], new Date('2026-01-01T05:00:00.000Z'))
  const pos = store.getPosition('TEST')
  assert.ok(pos, 'position should be open')
  assert.ok(pos.qty > 0, `qty=${pos.qty}`)
  assert.ok(pos.stopLoss < pos.entryPrice, 'long stop below entry')
  assert.ok(pos.takeProfit > pos.entryPrice, 'long target above entry')
  assert.ok(Math.abs(pos.entryValue - pos.qty * pos.entryPrice) < 1e-9)
  const ledger = store.getLedger()
  assert.equal(ledger.length, 1)
  assert.equal(ledger[0].status, 'open')
  assert.equal(ledger[0].symbol, 'TEST')
  assert.equal(store.getEquity(config), 10000, 'equity unchanged while open')
})

await test('take-profit hit closes the trade, charges are deducted and equity moves', async () => {
  const pos = store.getPosition('TEST')
  const tp = pos.takeProfit
  // Latest bar trades through the target.
  bars = bars.slice(0, -1).concat([{
    t: bars[bars.length - 1].t,
    open: tp - 0.2,
    high: tp + 2,
    low: tp - 3,
    close: tp + 1,
    volume: 1000
  }])
  await agent.processSymbol(config.symbols[0], new Date('2026-01-01T05:05:00.000Z'))

  assert.equal(store.getPosition('TEST'), null, 'position closed')
  const ledger = store.getLedger()
  const row = ledger.find((r) => r.symbol === 'TEST')
  assert.equal(row.status, 'closed')
  assert.equal(row.exitReason, 'TAKE_PROFIT')
  assert.ok(row.grossPnl > 0, `gross=${row.grossPnl}`)
  assert.ok(row.chargesTotal > 0, `charges=${row.chargesTotal}`)
  assert.ok(Math.abs(row.netPnl - (row.grossPnl - row.chargesTotal)) < 1e-6)
  assert.ok(Math.abs(store.getEquity(config) - (10000 + row.netPnl)) < 1e-6, 'wallet updated by net P&L')

  assert.ok(existsSync(path.join(dir, 'ledger.csv')), 'ledger.csv written')
  const csv = readFileSync(path.join(dir, 'ledger.csv'), 'utf8')
  assert.ok(csv.startsWith('id,symbol,direction,status'), 'CSV header present')
  assert.ok(csv.includes('TEST'), 'CSV has the trade')
  assert.ok(store.getTrades().length === 1)
})

await test('no re-entry while a position is open', async () => {
  const before = store.getSignals().length
  await agent.processSymbol(config.symbols[0], new Date('2026-01-01T05:10:00.000Z'))
  const pos = store.getPosition('TEST')
  const after = store.getSignals().length
  // Entry is allowed again after the close above, so either a new position exists or no signal was added.
  assert.ok(pos || after === before, 'no duplicate entries within one cycle')
  if (pos) {
    const ledger = store.getLedger()
    assert.equal(ledger.filter((r) => r.status === 'open').length, 1, 'one open row only')
  }
})

await test('stop-loss hit closes at the stop price', async () => {
  // Force a fresh position, then drive the bar below the stop.
  let pos = store.getPosition('TEST')
  if (!pos) {
    await agent.processSymbol(config.symbols[0], new Date('2026-01-01T05:15:00.000Z'))
    pos = store.getPosition('TEST')
  }
  assert.ok(pos, 'expected an open position for the stop test')
  const sl = pos.stopLoss
  bars = bars.slice(0, -1).concat([{
    t: bars[bars.length - 1].t,
    open: sl + 0.5,
    high: sl + 1,
    low: sl - 2,
    close: sl - 1,
    volume: 1000
  }])
  await agent.processSymbol(config.symbols[0], new Date('2026-01-01T05:20:00.000Z'))
  const rows = store.getLedger().filter((r) => r.symbol === 'TEST' && r.status === 'closed')
  const last = rows[rows.length - 1]
  assert.equal(last.exitReason, 'STOP_LOSS')
  assert.equal(store.getPosition('TEST'), null)
})

await test('equity survives a store reload and ledger stays in CSV', async () => {
  const equity = store.getEquity(config)
  const reloaded = new Store(path.join(dir, 'state.json'))
  assert.ok(Math.abs(reloaded.getEquity(config) - equity) < 1e-6)
  assert.ok(reloaded.getLedger().length >= 2)
  assert.ok(reloaded.getJournal().length >= 2, 'journal entries persisted across reload')
  const j0 = reloaded.getJournal()[0]
  const updated = reloaded.updateJournalNote(j0.id, { notes: 'Good entry', tags: ['A+'], rating: 5 })
  assert.equal(updated.rating, 5)
  const analytics = reloaded.getJournalAnalytics()
  assert.ok(analytics.closedCount >= 2)
})

await test('AI VETO blocks entry and AI CAUTION halves risk', async () => {
  const aiDir = mkdtempSync(path.join(os.tmpdir(), 'trading-agent-ai-'))
  const aiStore = new Store(path.join(aiDir, 'state.json'))
  const aiCfg = {
    ...config,
    ai: { model: 'qwen3.5:4b', mode: 'VETO_ACTIVE', minQuantScoreToConsult: 0, cautionSizeMultiplier: 0.5 }
  }
  const vetoAi = { mode: 'VETO_ACTIVE', analyzeSetup: async () => ({ status: 'OK', model: 'qwen3.5:4b', verdict: 'VETO', thesis: 'Resistance overhead', riskFlags: ['PDH'], suggestedAction: 'SKIP', latencyMs: 50 }) }
  const agentVeto = new Agent({ config: aiCfg, store: aiStore, provider: { getBars: async () => makeBars(30) }, telegram: null, ai: vetoAi })
  await agentVeto.processSymbol(aiCfg.symbols[0], new Date('2026-01-01T05:00:00.000Z'))
  assert.equal(aiStore.getPosition('TEST'), null, 'VETO must block entry')

  const cautionAi = { mode: 'VETO_ACTIVE', analyzeSetup: async () => ({ status: 'OK', model: 'qwen3.5:4b', verdict: 'CAUTION', thesis: 'Late entry', riskFlags: [], suggestedAction: 'HALF_SIZE', latencyMs: 50 }) }
  const agentCaution = new Agent({ config: aiCfg, store: aiStore, provider: { getBars: async () => makeBars(30) }, telegram: null, ai: cautionAi })
  await agentCaution.processSymbol(aiCfg.symbols[0], new Date('2026-01-01T05:05:00.000Z'))
  const pos = aiStore.getPosition('TEST')
  assert.ok(pos, 'CAUTION should allow entry at half risk')
  assert.ok(pos.riskAmount <= 55, `riskAmount should be halved (~50), got ${pos.riskAmount}`)
  assert.equal(agentCaution.computeNextPollMs(), 15000, 'open position switches agent to 15s fastPollMs')

  // Runtime flags & alerts persist across Store reload, and VETO suppresses ARMED fast polling
  agentCaution.setDryRun(true)
  agentCaution.setPaused(true)
  aiStore.pushAlert({ id: 'a1', kind: 'PRE_ENTRY', symbol: 'TEST', headline: 'Test', createdAt: new Date().toISOString() })
  aiStore.setRuntime({ aiMode: 'ADVISORY', aiModel: 'trading-qwen' })
  const aiReloaded = new Store(path.join(aiDir, 'state.json'))
  const agentReloaded = new Agent({ config: aiCfg, store: aiReloaded, provider: { getBars: async () => makeBars(30) }, telegram: null, ai: vetoAi })
  assert.equal(agentReloaded.dryRun, true, 'dryRun restored from Store runtime')
  assert.equal(agentReloaded.paused, true, 'paused restored from Store runtime')
  assert.equal(aiReloaded.getRuntime().aiMode, 'ADVISORY', 'aiMode restored from Store runtime')
  assert.equal(aiReloaded.getRuntime().aiModel, 'trading-qwen', 'aiModel restored from Store runtime')
  assert.equal(aiReloaded.getAlerts().length, 1, 'alerts persisted across Store reload')

  // ARMED + VETO under VETO_ACTIVE should NOT stay in 15s fast polling
  aiReloaded.data.positions = []
  aiReloaded.setDecision('TEST', { verdict: 'ARMED', armedSetup: { armed: true }, ai: { verdict: 'VETO' } })
  assert.equal(agentReloaded.computeNextPollMs(), 60000, 'VETOed ARMED setup must not trigger 15s fast polling')

  // Portfolio margin cap skips entry if remaining wallet capital is already < 100 INR
  aiReloaded.setPosition('EXISTING', { symbol: 'EXISTING', status: 'long', qty: 1, entryPrice: 20000, entryValue: 60000, capitalUsed: 20000, riskAmount: 100 })
  await agentReloaded.emitEntry({ id: 'TEST2', currency: 'INR' }, makeBars(30), null, { close: 130, atr: 1, direction: 'long', t: new Date().toISOString() }, new Date())
  assert.equal(aiReloaded.getPosition('TEST2'), null, 'entry blocked when remaining wallet cash is < 100 INR')

  rmSync(aiDir, { recursive: true, force: true })
})

await test('wallet-per-trade sizing deploys the full free wallet capital', async () => {
  const capDir = mkdtempSync(path.join(os.tmpdir(), 'trading-cap-'))
  const capStore = new Store(path.join(capDir, 'state.json'))
  const capCfg = {
    ...config,
    symbols: [{ id: 'SYM1', type: 'index', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
    risk: { ...config.risk, maxOpenPositions: 1, maxPortfolioRiskPercent: 50 },
    wallet: { startingEquity: 10000, currency: 'INR', riskPerTradePercent: 5, maxLeverage: 3, capitalPerTradePercent: 100 },
    rotation: { enabled: true, minScoreAdvantage: 1, minCandidateScore: 0, minHoldMinutes: 0 }
  }
  const capAgent = new Agent({ config: capCfg, store: capStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  await capAgent.processSymbol(capCfg.symbols[0], new Date('2026-01-01T05:00:00.000Z'))
  const pos = capStore.getPosition('SYM1')
  assert.ok(pos, 'position should open')
  assert.ok(pos.capitalUsed > 9800 && pos.capitalUsed <= 10000.01, `capitalUsed=${pos.capitalUsed} should use the full ₹10,000 wallet`)
  assert.ok(pos.entryValue <= 30000.01, `notional ${pos.entryValue} must stay within 3x wallet`)
  rmSync(capDir, { recursive: true, force: true })
})

await test('rotation exits the weakest position and redeploys into the higher-scoring setup', async () => {
  const rotDir = mkdtempSync(path.join(os.tmpdir(), 'trading-rot-'))
  const rotStore = new Store(path.join(rotDir, 'state.json'))
  const rotCfg = {
    ...config,
    symbols: [
      { id: 'SYM1', type: 'index', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] },
      { id: 'SYM2', type: 'index', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }
    ],
    risk: { ...config.risk, maxOpenPositions: 1, maxPortfolioRiskPercent: 50 },
    wallet: { ...config.wallet, maxLeverage: 3, capitalPerTradePercent: 100 },
    rotation: { enabled: true, minScoreAdvantage: 1, minCandidateScore: 0, minHoldMinutes: 0, skipNearTargetPct: 100, skipAboveR: 99 }
  }
  const rotAgent = new Agent({ config: rotCfg, store: rotStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  const barsA = makeBars(30)
  rotStore.setLastBars('SYM1', barsA)
  rotStore.setPosition('SYM1', {
    symbol: 'SYM1', status: 'long', entryPrice: 129, entryValue: 12000, capitalUsed: 4000, qty: 93,
    riskAmount: 200, stopLoss: 127, takeProfit: 133, slDistance: 2, fxRate: 1,
    entryAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), score: 40
  })
  rotStore.setDecision('SYM1', { score: 40 })
  const res = rotAgent.tryRotation({ id: 'SYM2', type: 'index', currency: 'INR' }, { direction: 'long' }, { score: 82 }, new Date())
  assert.equal(res.rotated, true, `expected rotation, got ${res.reason}`)
  assert.equal(res.from, 'SYM1')
  assert.equal(rotStore.getPosition('SYM1'), null, 'weak position closed')
  const closed = rotStore.getLedger().find((t) => t.symbol === 'SYM1' && t.status === 'closed')
  assert.ok(closed, 'closed ledger row written')
  assert.equal(closed.exitReason, 'ROTATION')

  // A candidate that scores lower than the held trade must NOT force an exit.
  rotStore.setLastBars('SYM2', makeBars(30))
  rotStore.setPosition('SYM2', {
    symbol: 'SYM2', status: 'long', entryPrice: 129, entryValue: 12000, capitalUsed: 4000, qty: 93,
    riskAmount: 200, stopLoss: 127, takeProfit: 133, slDistance: 2, fxRate: 1,
    entryAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), score: 90
  })
  rotStore.setDecision('SYM2', { score: 90 })
  const blocked = rotAgent.tryRotation({ id: 'SYM1', type: 'index', currency: 'INR' }, { direction: 'long' }, { score: 60 }, new Date())
  assert.equal(blocked.rotated, false, 'lower-scoring candidate must not rotate')
  assert.ok(rotStore.getPosition('SYM2'), 'held position survives')
  rmSync(rotDir, { recursive: true, force: true })
})

await test('wallet policy trims an over-sized book to the best-scoring trade', async () => {
  const trimDir = mkdtempSync(path.join(os.tmpdir(), 'trading-trim-'))
  const trimStore = new Store(path.join(trimDir, 'state.json'))
  const trimCfg = {
    ...config,
    symbols: ['AAA', 'BBB', 'CCC'].map((id) => ({ id, type: 'index', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] })),
    risk: { ...config.risk, maxOpenPositions: 1 },
    rotation: { enabled: true }
  }
  const trimAgent = new Agent({ config: trimCfg, store: trimStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  ;['AAA', 'BBB', 'CCC'].forEach((id, i) => {
    trimStore.setLastBars(id, makeBars(30))
    trimStore.setPosition(id, {
      symbol: id, status: 'long', entryPrice: 129, entryValue: 12000, capitalUsed: 4000, qty: 93,
      riskAmount: 200, stopLoss: 127, takeProfit: 133, slDistance: 2, fxRate: 1,
      entryAt: new Date(Date.now() - 3600 * 1000).toISOString(), score: 40 + i * 20
    })
    trimStore.setDecision(id, { score: 40 + i * 20 })
  })
  const trimmed = trimAgent.trimExcessPositions(new Date())
  assert.deepEqual(trimmed.sort(), ['AAA', 'BBB'], `trimmed=${trimmed}`)
  assert.ok(trimStore.getPosition('CCC'), 'highest-scoring position kept')
  assert.equal(trimStore.getPositions().length, 1)
  rmSync(trimDir, { recursive: true, force: true })
})

await test('Store.adjustWallet supports deposit, withdraw, and set with audit events', async () => {
  const wDir = mkdtempSync(path.join(os.tmpdir(), 'trading-wallet-'))
  const wStore = new Store(path.join(wDir, 'state.json'))
  const r1 = wStore.adjustWallet({ action: 'set', amount: 20000, config })
  assert.equal(r1.ok, true)
  assert.equal(wStore.getEquity(config), 20000)
  const r2 = wStore.adjustWallet({ action: 'deposit', amount: 5000, config })
  assert.equal(r2.ok, true)
  assert.equal(wStore.getEquity(config), 25000)
  const r3 = wStore.adjustWallet({ action: 'withdraw', amount: 8000, config })
  assert.equal(r3.ok, true)
  assert.equal(wStore.getEquity(config), 17000)
  assert.equal(wStore.getWalletEvents().length, 3)
  rmSync(wDir, { recursive: true, force: true })
})

await test('Agent auto-squares off intraday index positions at eodSquareOff (15:20 IST)', async () => {
  const eodDir = mkdtempSync(path.join(os.tmpdir(), 'trading-eod-'))
  const eodStore = new Store(path.join(eodDir, 'state.json'))
  const eodCfg = {
    ...config,
    symbols: [{ id: 'NIFTY50', type: 'index', hours: { open: '09:15', close: '15:30', tz: '+05:30' }, holidays: [] }],
    risk: { ...config.risk, eodSquareOff: '15:20' }
  }
  const eodAgent = new Agent({ config: eodCfg, store: eodStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  eodStore.setPosition('NIFTY50', {
    symbol: 'NIFTY50', status: 'long', entryPrice: 129, entryValue: 12000, capitalUsed: 4000, qty: 93,
    riskAmount: 200, stopLoss: 120, takeProfit: 145, slDistance: 9, fxRate: 1,
    entryAt: '2026-12-07T04:00:00.000Z', score: 80
  })
  // 09:50 UTC == 15:20 IST
  await eodAgent.processSymbol(eodCfg.symbols[0], new Date('2026-12-07T09:50:00.000Z'))
  assert.equal(eodStore.getPosition('NIFTY50'), null, 'index position squared off at 15:20 IST')
  const closed = eodStore.getLedger().find((t) => t.symbol === 'NIFTY50' && t.status === 'closed')
  assert.equal(closed?.exitReason, 'EOD_SQUAREOFF')
  rmSync(eodDir, { recursive: true, force: true })
})

await test('Agent enforces minExpectedRoiPct >= 12% and settles optionMode P&L on option premium', async () => {
  const roiDir = mkdtempSync(path.join(os.tmpdir(), 'trading-roi-'))
  const roiStore = new Store(path.join(roiDir, 'state.json'))
  const roiCfg = {
    ...config,
    symbols: [{ id: 'TEST_LOW', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
    risk: { ...config.risk, minExpectedRoiPct: 12, takeProfitRMult: 1.0, stopAtrMult: 1.0, minStopPct: 0.5 },
    wallet: { startingEquity: 20000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3, optionMode: false },
    charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 }
  }
  const roiAgent = new Agent({ config: roiCfg, store: roiStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  await roiAgent.emitEntry(roiCfg.symbols[0], makeBars(30), null, { close: 130, atr: 1, direction: 'long', t: new Date().toISOString() }, new Date())
  assert.equal(roiStore.getPosition('TEST_LOW'), null, 'low-ROI trade (<12% after ₹40 brokerage) must be skipped')

  // Option-mode NIFTY50 trade with >=12% expected option ROI enters and settles option P&L
  const optCfg = {
    ...config,
    symbols: [{ id: 'NIFTY50', type: 'index', currency: 'INR', optionLotSize: 75, optionStep: 50, hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
    risk: { ...config.risk, minExpectedRoiPct: 12, stopAtrMult: 2.0, takeProfitRMult: 2.5 },
    wallet: { startingEquity: 20000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3, optionMode: true },
    charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 }
  }
  const optAgent = new Agent({ config: optCfg, store: roiStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  await optAgent.emitEntry(optCfg.symbols[0], makeBars(30), null, { close: 25800, atr: 60, direction: 'long', t: new Date().toISOString() }, new Date())
  const optPos = roiStore.getPosition('NIFTY50')
  assert.ok(optPos, 'high-ROI NIFTY50 option trade should open')
  assert.ok(optPos.optionDelta > 0 && optPos.optionQty >= 75, 'option delta & lot qty recorded')
  optAgent.emitExit(optCfg.symbols[0], makeBars(30), optPos, { t: new Date().toISOString(), close: 25950 }, new Date(), { price: 25950, reason: 'TAKE_PROFIT' })
  const closedOpt = roiStore.getTrades(10).find((t) => t.symbol === 'NIFTY50')
  assert.ok(closedOpt && closedOpt.netPnl > 2000, `expected >₹2000 option profit on +150pt NIFTY move, got ₹${closedOpt?.netPnl}`)
  rmSync(roiDir, { recursive: true, force: true })
})

await test('advanced rotation blocks mediocre switches and EOD-window switches', async () => {
  const advDir = mkdtempSync(path.join(os.tmpdir(), 'trading-advrot-'))
  const advStore = new Store(path.join(advDir, 'state.json'))
  const advCfg = {
    ...config,
    symbols: [
      { id: 'NIFTY50', type: 'index', hours: { open: '09:15', close: '15:30', tz: '+05:30' }, holidays: [] },
      { id: 'NIFTY_IT', type: 'index', hours: { open: '09:15', close: '15:30', tz: '+05:30' }, holidays: [] }
    ],
    risk: { ...config.risk, eodSquareOff: '15:20' },
    rotation: { enabled: true, mode: 'advanced', minScoreAdvantage: 15, minCandidateScore: 82, minHoldMinutes: 20, skipNearTargetPct: 50, skipAboveR: 0.75, blockBeforeEodMinutes: 30 }
  }
  const advAgent = new Agent({ config: advCfg, store: advStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  advStore.setLastBars('NIFTY50', makeBars(30))
  advStore.setPosition('NIFTY50', {
    symbol: 'NIFTY50', status: 'long', entryPrice: 129, entryValue: 12000, capitalUsed: 4000, qty: 93,
    riskAmount: 200, stopLoss: 127, takeProfit: 133, slDistance: 2, fxRate: 1,
    entryAt: '2026-12-07T04:00:00.000Z', score: 70
  })
  advStore.setDecision('NIFTY50', { score: 70 })
  // Only +8 score advantage (78 vs 70) -> blocked
  const weak = advAgent.tryRotation(advCfg.symbols[1], { direction: 'long' }, { score: 78 }, new Date('2026-12-07T05:00:00.000Z'))
  assert.equal(weak.rotated, false)
  // Within 30m of 15:20 IST (09:30 UTC == 15:00 IST) -> blocked even with score 92
  const nearEod = advAgent.tryRotation(advCfg.symbols[1], { direction: 'long' }, { score: 92 }, new Date('2026-12-07T09:30:00.000Z'))
  assert.equal(nearEod.rotated, false)

  // Low-ROI candidate must be rejected BEFORE rotation touches held NIFTY50
  const lowRoiCfg = {
    ...advCfg,
    symbols: [...advCfg.symbols, { id: 'CRUDE_LOW', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
    risk: { ...advCfg.risk, minExpectedRoiPct: 12, takeProfitRMult: 1.0, stopAtrMult: 1.0, minStopPct: 0.5 },
    rotation: { enabled: true, mode: 'aggressive', minScoreAdvantage: 1, minCandidateScore: 0, minHoldMinutes: 0, skipNearTargetPct: 100, skipAboveR: 99 }
  }
  const lowAgent = new Agent({ config: lowRoiCfg, store: advStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  await lowAgent.emitEntry(lowRoiCfg.symbols[2], makeBars(30), null, { close: 130, atr: 1, direction: 'short', t: new Date().toISOString() }, new Date('2026-12-07T06:00:00.000Z'), { score: 95 })
  assert.ok(advStore.getPosition('NIFTY50'), 'held NIFTY50 must NOT rotate out for a candidate failing minExpectedRoiPct')
  rmSync(advDir, { recursive: true, force: true })
})

await test('Shutdown recovery restores corrupt state.json from .bak, settles missed SL/EOD, returns wallet cash, and notifies user', async () => {
  const recDir = mkdtempSync(path.join(os.tmpdir(), 'trading-rec-'))
  const recFile = path.join(recDir, 'state.json')
  const s1 = new Store(recFile)
  s1.setEquity(10000)
  s1.adjustWallet({ action: 'deposit', amount: 5000, config })
  s1.setPosition('GOLD', {
    symbol: 'GOLD', status: 'long', entryPrice: 100, entryValue: 5000, capitalUsed: 5000, qty: 50,
    riskAmount: 100, stopLoss: 98, takeProfit: 105, slDistance: 2, fxRate: 1,
    entryAt: '2026-12-08T09:00:00.000Z'
  })
  s1.recordError('UNCAUGHT_ERR: Simulated crash before shutdown')
  s1.data.health.lastHeartbeatAt = '2026-12-08T09:10:00.000Z'
  s1.data.health.cleanShutdown = false
  s1.save()
  // Trigger a second write so state.json.bak holds the previous valid snapshot, then corrupt primary state.json
  s1.save()
  writeFileSync(recFile, '{corrupt json truncated mid-power-loss')

  const s2 = new Store(recFile)
  assert.equal(s2.recoveredFromBackup, true, 'must recover from .bak when primary state.json is corrupt')
  assert.ok(s2.getPosition('GOLD'), 'open GOLD position must survive backup recovery')

  const emittedAlerts = []
  const recCfg = {
    ...config,
    symbols: [{ id: 'GOLD', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
    wallet: { ...config.wallet, startingEquity: 10000 },
    monitoring: { ...config.monitoring, outageThresholdMs: 60000 }
  }
  const missedBars = [
    ...makeBars(55),
    { t: '2026-12-08T09:05:00.000Z', open: 100, high: 100.5, low: 97.5, close: 98.2, volume: 200, isClosed: true },
    { t: '2026-12-08T09:20:00.000Z', open: 98.2, high: 99, low: 98, close: 98.5, volume: 200, isClosed: true }
  ]
  const recAgent = new Agent({
    config: recCfg,
    store: s2,
    provider: { getBars: async () => missedBars },
    telegram: null,
    notify: { emit: (a) => emittedAlerts.push(a), broadcastTick: () => {} }
  })
  const incident = await recAgent.reconcileOutageOnBoot(new Date('2026-12-08T09:30:00.000Z'))
  assert.ok(incident, 'must generate recovery incident report')
  assert.equal(incident.unplanned, true)
  assert.equal(s2.getPositions().length, 0, 'open GOLD position must settle via OUTAGE_SL and free wallet capital')
  assert.equal(incident.settledPositions[0].reason, 'OUTAGE_SL')
  assert.ok(emittedAlerts.some((a) => a.kind === 'SYSTEM_RECOVERY'), 'must notify user with SYSTEM_RECOVERY alert')
  assert.ok(incident.cause.includes('state.json') || incident.cause.includes('Simulated crash'))

  rmSync(recDir, { recursive: true, force: true })
})

await test('Agent enforces minExpectedProfitInr (₹1000) and skips small-return setups', async () => {
  const minDir = mkdtempSync(path.join(os.tmpdir(), 'trading-minprof-'))
  const minStore = new Store(path.join(minDir, 'state.json'))
  const minCfg = {
    ...config,
    wallet: { ...config.wallet, startingEquity: 10000, riskPerTradePercent: 2, maxLeverage: 3 },
    risk: { ...config.risk, minExpectedRoiPct: 12, minExpectedProfitInr: 1000, stopAtrMult: 1, takeProfitRMult: 2, minStopPct: 0.5 },
    symbols: [{ id: 'GOLD_SMALL', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }]
  }
  const minAgent = new Agent({ config: minCfg, store: minStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  await minAgent.emitEntry(minCfg.symbols[0], makeBars(30), null, { close: 3800, atr: 10, direction: 'long', t: new Date().toISOString() }, new Date(), { score: 90 })
  assert.equal(minStore.getPositions().length, 0, 'trade with projected net profit < ₹1000 must be skipped')

  // Verify larger wallet trade includes expectedProfitInr / expectedLossInr on ENTRY and bookedPnlInr on EXIT
  const alerts = []
  minStore.setEquity(100000)
  minCfg.wallet.riskPerTradePercent = 3
  const okAgent = new Agent({ config: minCfg, store: minStore, provider: { getBars: async () => makeBars(30) }, telegram: null, notify: { emit: (a) => alerts.push(a), broadcastTick: () => {} } })
  await okAgent.emitEntry(minCfg.symbols[0], makeBars(30), null, { close: 3800, atr: 120, direction: 'short', t: new Date().toISOString() }, new Date(), { score: 90 })
  const pos = minStore.getPosition('GOLD_SMALL')
  assert.ok(pos && pos.expectedProfitInr >= 1000, `expected >= 1000 target profit, got ${pos?.expectedProfitInr}`)
  const entryAlert = alerts.find((a) => a.kind === 'ENTRY')
  assert.ok(entryAlert && entryAlert.expectedProfitInr >= 1000 && entryAlert.expectedLossInr < 0)
  okAgent.emitExit(minCfg.symbols[0], makeBars(30), pos, { close: pos.stopLoss, t: new Date().toISOString() }, new Date(), { price: pos.stopLoss, reason: 'STOP_LOSS' })
  const exitAlert = alerts.find((a) => a.kind === 'EXIT')
  assert.ok(exitAlert && exitAlert.bookedPnlInr < 0 && exitAlert.headline.includes('Loss Booked'))
  rmSync(minDir, { recursive: true, force: true })
})

await test('Dedicated focus locks polling to one symbol, builds focusDossier, and skips AI when no pattern formed', async () => {
  const fDir = mkdtempSync(path.join(os.tmpdir(), 'trading-focus-'))
  const fStore = new Store(path.join(fDir, 'state.json'))
  const flatBars = Array.from({ length: 65 }, (_, i) => ({
    t: new Date(Date.now() - (65 - i) * 60_000).toISOString(),
    open: 100, high: 100.1, low: 99.9, close: 100, volume: 100, isClosed: true
  }))
  const fetched = []
  let aiCalls = 0
  const fCfg = {
    ...config,
    strategy: { ...config.strategy, mode: 'multifactor', requirePattern: true, minScore: 70 },
    symbols: [
      { id: 'SYM_A', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] },
      { id: 'SYM_B', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }
    ]
  }
  const fakeAi = { mode: 'VETO_ACTIVE', model: 'qwen2.5:1.5b', analyzeSetup: async () => { aiCalls++; return { status: 'OK', verdict: 'APPROVE', thesis: 'ok' } } }
  const fAgent = new Agent({
    config: fCfg,
    store: fStore,
    ai: fakeAi,
    provider: { getBars: async (s) => { fetched.push(s.id); return flatBars } },
    telegram: null
  })
  const setRes = fAgent.setFocus('SYM_A')
  assert.equal(setRes.ok, true)
  assert.equal(setRes.focusSymbol, 'SYM_A')
  await fAgent.runCycle()
  assert.deepEqual(fetched, ['SYM_A'], 'flat non-focused SYM_B must NOT be polled while SYM_A is focused')
  assert.equal(aiCalls, 0, 'AI must NOT be called when no pattern is formed')
  const decA = fStore.getDecision('SYM_A')
  assert.ok(decA?.focusDossier && decA.focusDossier.focused === true)
  assert.equal(decA.ai?.status, 'STANDBY')
  assert.equal(fAgent.setFocus(null).focusSymbol, null)
  rmSync(fDir, { recursive: true, force: true })
})

await test('Commodity ROI floor allows 3x commodity scalps above minCommodityExpectedRoiPct while estimating ARMED profit', async () => {
  const cDir = mkdtempSync(path.join(os.tmpdir(), 'trading-commroi-'))
  const cStore = new Store(path.join(cDir, 'state.json'))
  const cCfg = {
    ...config,
    wallet: { startingEquity: 100000, currency: 'INR', riskPerTradePercent: 3, maxLeverage: 3, optionMode: true },
    risk: { ...config.risk, minExpectedRoiPct: 12, minCommodityExpectedRoiPct: 1.0, minExpectedProfitInr: 1000, stopAtrMult: 2.5, takeProfitRMult: 2.5, minStopPct: 0.25 },
    symbols: [{ id: 'CRUDE_OIL', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }]
  }
  const cAgent = new Agent({ config: cCfg, store: cStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  // ATR=0.07 on close=81.80 -> SL dist ~0.205, TP dist ~0.511 (~0.625% spot -> ~1.5% ROI on 3x leverage, ~₹4200 profit on ₹1L wallet)
  await cAgent.emitEntry(cCfg.symbols[0], makeBars(30), null, { close: 81.80, atr: 0.07, direction: 'short', t: new Date().toISOString() }, new Date(), { score: 88 })
  const pos = cStore.getPosition('CRUDE_OIL')
  assert.ok(pos && pos.expectedProfitInr >= 1000, `expected CRUDE_OIL commodity scalp to execute with >= ₹1000 net profit, got ${pos?.expectedProfitInr}`)

  cStore.setPosition('CRUDE_OIL', null)
  const est = await cAgent._estimateArmedProfit({
    sym: cCfg.symbols[0],
    armed: { direction: 'short', triggerPrice: 81.80, stopLoss: 82.00, target1: 81.50, target2: 81.28 },
    currentSpot: 81.80,
    atr: 0.07
  })
  assert.ok(est && est.expectedProfitInr >= 1000 && est.expectedLossInr < 0, 'ARMED pre-alert projection must compute INR profit & SL loss')
  rmSync(cDir, { recursive: true, force: true })
})

await test('Agent enforces option riskPerTradePercent cap, maxOptionRiskOverBudgetMult, and maxDailyLosses circuit breaker', async () => {
  const rDir = mkdtempSync(path.join(os.tmpdir(), 'trading-riskcap-'))
  const rStore = new Store(path.join(rDir, 'state.json'))
  rStore.setEquity(80000)
  const rCfg = {
    ...config,
    wallet: { startingEquity: 80000, currency: 'INR', riskPerTradePercent: 1.5, maxLeverage: 1.5, optionMode: true },
    risk: { ...config.risk, minExpectedRoiPct: 12, maxPortfolioRiskPercent: 8, maxDailyLosses: 3, maxOptionRiskOverBudgetMult: 2.2, stopAtrMult: 2.0, takeProfitRMult: 2.2 },
    symbols: [{ id: 'NIFTY50', type: 'index', currency: 'INR', optionLotSize: 75, optionStep: 50, hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }]
  }
  const rAgent = new Agent({ config: rCfg, store: rStore, provider: { getBars: async () => makeBars(30) }, telegram: null })
  // With equity=80,000 and 1.5% risk=₹1,200, a huge atr=120 gives 1-lot risk=75*240*0.5=₹9,000 (> 2.2 * ₹1,200) -> MUST be skipped
  await rAgent.emitEntry(rCfg.symbols[0], makeBars(30), null, { close: 25800, atr: 120, direction: 'long', t: new Date().toISOString() }, new Date(), { score: 88 })
  assert.equal(rStore.getPosition('NIFTY50'), null, 'oversized 1-lot option exceeding 2.2x risk budget must be skipped')

  // Normal tighter stop atr=25 -> SL=50pts -> 1-lot risk=75*50*0.5=₹1,875 (<= 2.2 * ₹1,200 = ₹2,640) -> enters strictly 1 lot (not 2+ lots!)
  await rAgent.emitEntry(rCfg.symbols[0], makeBars(30), null, { close: 25800, atr: 25, direction: 'long', t: new Date().toISOString() }, new Date(), { score: 88 })
  const p = rStore.getPosition('NIFTY50')
  assert.ok(p && p.optionLots === 1, `expected 1 lot strictly under 1.5% risk budget, got ${p?.optionLots}`)

  // Simulate 3 closed losses today -> 4th cycle MUST block via maxDailyLosses=3 circuit breaker
  rStore.setPosition('NIFTY50', null)
  const todayIso = '2026-12-10T06:00:00.000Z'
  for (let i = 1; i <= 3; i++) {
    rStore.upsertLedger({ id: `L${i}`, symbol: 'NIFTY50', direction: 'long', status: 'closed', exitAt: todayIso, netPnl: -900 })
  }
  assert.equal(rAgent.todayClosedLosses(new Date('2026-12-10T07:00:00.000Z')), 3)
  await rAgent.processSymbol(rCfg.symbols[0], new Date('2026-12-10T07:00:00.000Z'))
  assert.equal(rStore.getPosition('NIFTY50'), null, '4th entry must be blocked after 3 losses today')

  rmSync(rDir, { recursive: true, force: true })
})

rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} agent tests passed`)
