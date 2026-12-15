import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../lib/store.js'
import { NotificationHub } from '../lib/notify.js'
import { Agent } from '../lib/agent.js'
import { TelegramBot } from '../lib/telegram.js'
import { withIndicators } from '../lib/strategy.js'
import { computeVolumeSupportResistance } from '../lib/patterns.js'
import { detectPreMomentum, MomentumAgentManager } from '../lib/momentum-agents.js'
import { checkStopTarget } from '../lib/sizing.js'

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

function makeSqueezeBreakout1mBars() {
  const t0 = Date.UTC(2026, 11, 10, 4, 0)
  const bars = []
  // 40 initial wide swing bars so BB width history is elevated
  for (let i = 0; i < 40; i++) {
    const wave = 25000 + Math.sin(i / 2.2) * 35
    bars.push({
      t: new Date(t0 + i * 60_000).toISOString(),
      open: wave - 8,
      high: wave + 22,
      low: wave - 22,
      close: wave + 6,
      volume: 1000,
      isClosed: true
    })
  }
  // 18 tight BB squeeze coiling bars stepping higher lows toward 25014
  for (let k = 0; k < 18; k++) {
    const base = 25002 + k * 0.45
    const loOff = k >= 14 ? 4 - (k - 14) : 6
    bars.push({
      t: new Date(t0 + (40 + k) * 60_000).toISOString(),
      open: base - 1,
      high: 25013,
      low: base - loOff,
      close: base + 1,
      volume: 950,
      isClosed: true
    })
  }
  // Latest 1m bar: piercing range high (25013 -> 25018) with volume ignition
  bars.push({
    t: new Date(t0 + 58 * 60_000).toISOString(),
    open: 25010,
    high: 25019,
    low: 25009,
    close: 25018,
    volume: 2400,
    isClosed: true
  })
  return bars
}

function makeFlatChop1mBars() {
  const t0 = Date.UTC(2026, 11, 10, 4, 0)
  return Array.from({ length: 65 }, (_, i) => ({
    t: new Date(t0 + i * 60_000).toISOString(),
    open: 100,
    high: 100.1,
    low: 99.9,
    close: 100,
    volume: 1000,
    isClosed: true
  }))
}

await test('detectPreMomentum spots tight squeeze + coil + volume ignition BEFORE run-away', async () => {
  const bars = makeSqueezeBreakout1mBars()
  const det = detectPreMomentum(bars, { symbol: 'NIFTY50', minIgnitionScore: 65 })
  assert.equal(det.direction, 'long')
  assert.ok(det.ignitionScore >= 65, `expected score >= 65, got ${det.ignitionScore} (${det.signals.join(', ')})`)
  assert.ok(['PRE_MOMENTUM', 'IGNITION'].includes(det.phase), `unexpected phase ${det.phase}`)
  assert.equal(det.shouldConsultAi, true)
  assert.ok(det.stopLoss < det.price && det.target1 > det.price && det.target2 > det.target1)
  assert.ok(det.optionHint && det.optionHint.includes('CE'), `expected CE option hint, got ${det.optionHint}`)
  assert.ok(det.metrics.atrPctRank === null || typeof det.metrics.atrPctRank === 'number', 'atrPctRank must be a scalar number or null')
})

await test('detectPreMomentum stays quiet on flat tape without triggering AI', async () => {
  const det = detectPreMomentum(makeFlatChop1mBars(), { symbol: 'GOLD', minIgnitionScore: 65 })
  assert.equal(det.shouldConsultAi, false)
  assert.ok(det.ignitionScore < 65)
})

await test('computeVolumeSupportResistance & detectPreMomentum anchor SL below Demand/Volume Support', async () => {
  const t0 = Date.UTC(2026, 11, 10, 4, 0)
  const bars = []
  // 25 baseline bars around 100
  for (let i = 0; i < 25; i++) {
    bars.push({ t: new Date(t0 + i * 60_000).toISOString(), open: 100, high: 100.4, low: 99.6, close: 100.1, volume: 800, isClosed: true })
  }
  // Strong Demand Base at i=25 (low 99.0) followed by 2 high-volume displacement bars up to 102.2
  bars.push({ t: new Date(t0 + 25 * 60_000).toISOString(), open: 99.3, high: 99.8, low: 99.0, close: 99.5, volume: 1800, isClosed: true })
  bars.push({ t: new Date(t0 + 26 * 60_000).toISOString(), open: 99.5, high: 101.2, low: 99.4, close: 101.0, volume: 3200, isClosed: true })
  bars.push({ t: new Date(t0 + 27 * 60_000).toISOString(), open: 101.0, high: 102.3, low: 100.9, close: 102.1, volume: 2900, isClosed: true })
  // Pullback / coil near 101.6
  for (let k = 0; k < 12; k++) {
    const base = 101.3 + (k % 3) * 0.1
    bars.push({ t: new Date(t0 + (28 + k) * 60_000).toISOString(), open: base, high: base + 0.35, low: base - 0.15, close: base + 0.2, volume: 1100, isClosed: true })
  }
  const rows = withIndicators(bars, { fastEma: 20, slowEma: 50, rsiPeriod: 14, adxPeriod: 14 })
  const sr = computeVolumeSupportResistance(rows)
  assert.equal(sr.hasVolume, true)
  assert.ok(Number.isFinite(sr.poc), 'Volume POC should be computed')
  assert.ok(sr.supports.length >= 1 && sr.supports[0].price <= bars[bars.length - 1].close + 0.2)

  const det = detectPreMomentum(rows, { symbol: 'CRUDE_OIL', minIgnitionScore: 60 })
  assert.ok(det.volumeProfile && Number.isFinite(det.volumeProfile.poc))
  assert.ok(Array.isArray(det.supports) && Array.isArray(det.resistances))
  assert.ok(det.slReason && det.slReason.length > 0)
  assert.ok(det.rewardToRisk >= 1.2, `expected R:R >= 1.2, got ${det.rewardToRisk}`)
})

await test('MomentumAgentManager runs per-symbol 1m agent, asks LLM, notifies on APPROVE, and suppresses VETO', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'momo-agent-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const cfg = {
      symbols: [
        { id: 'NIFTY50', type: 'index', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] },
        { id: 'GOLD', type: 'commodity', currency: 'USD', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }
      ],
      monitoring: { skipOutsideHours: false },
      notifications: { telegramEnabled: false }
    }
    const notify = new NotificationHub({ config: cfg, store })
    const squeezeBars = makeSqueezeBreakout1mBars()
    const chopBars = makeFlatChop1mBars()
    const provider = {
      getResearchBars: async (sym) => ({
        bars: sym.id === 'NIFTY50' ? squeezeBars : chopBars,
        interval: '1m'
      })
    }

    let aiCalls = 0
    let aiVerdict = 'APPROVE'
    const ai = {
      mode: 'VETO_ACTIVE',
      model: 'qwen2.5:1.5b',
      analyzeSetup: async () => {
        aiCalls++
        return { status: 'OK', model: 'qwen2.5:1.5b', verdict: aiVerdict, thesis: aiVerdict === 'VETO' ? 'Overhead wall' : 'Clean 1m coil breakout', latencyMs: 120 }
      }
    }

    const mgr = new MomentumAgentManager({ config: cfg, store, provider, ai, notify })
    let mgr2 = null
    try {

    // 1) Start ONLY NIFTY50: asks LLM once, notifies once; GOLD remains untouched/disabled
    const sRes = await mgr.startSymbol('NIFTY50', { intervalMs: 60_000, runNow: true })
    assert.equal(sRes.ok, true)
    assert.equal(aiCalls, 1)
    assert.equal(sRes.agent.enabled, true)
    assert.equal(sRes.agent.lastResult.confirmed, true)
    assert.equal(sRes.agent.lastResult.notified, true)
    assert.equal(mgr.getStatus().activeCount, 1)
    assert.equal(notify.getAlerts(10).filter((a) => a.kind === 'PRE_MOMENTUM').length, 1)

    // 2) GOLD flat market skips LLM and sends no alert
    const gRes = await mgr.runSymbol('GOLD', { manual: false })
    assert.equal(gRes.ok, true)
    assert.equal(aiCalls, 1, 'flat GOLD should not waste LLM calls')

    // 3) VETO suppresses notification even on high ignitionScore
    aiVerdict = 'VETO'
    const vRes = await mgr.runSymbol('NIFTY50', { manual: true })
    assert.equal(aiCalls, 2)
    assert.equal(vRes.agent.lastResult.confirmed, false)
    assert.equal(vRes.agent.lastResult.notified, false)
    assert.equal(vRes.agent.lastResult.aiConfirm.verdict, 'VETO')
    assert.equal(notify.getAlerts(10).filter((a) => a.kind === 'PRE_MOMENTUM').length, 1, 'VETO must not emit alert')

    // 4) Enabled symbols persist across restart
    mgr.stopAllTimers()
    mgr2 = new MomentumAgentManager({ config: cfg, store, provider, ai, notify })
    assert.equal(mgr2.getStatus().activeCount, 1)
    assert.equal(mgr2.getStatus().items.find((i) => i.symbol === 'NIFTY50').enabled, true)
    assert.equal(mgr2.getStatus().items.find((i) => i.symbol === 'GOLD').enabled, false)
    mgr2.stopSymbol('NIFTY50')
    } finally {
      mgr.stopAllTimers()
      mgr2?.stopAllTimers()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('Agent auto-trades on Quant 100% Fast-Track even when AI delays, delivers async AI answer, tracks session P&L, and relies 99% on Quant when AI is offline', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'momo-exec-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const cfg = {
      symbols: [
        { id: 'GOLD', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }
      ],
      wallet: { startingEquity: 100000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3, optionMode: false },
      risk: { stopLossPct: 2, takeProfitPct: 4, stopAtrMult: 2.0, takeProfitRMult: 2.0, minStopPct: 0.25, maxOpenPositions: 1, maxPortfolioRiskPercent: 8, autoExecute: true, minCommodityExpectedRoiPct: 0.1, minExpectedProfitInr: 10 },
      charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 },
      monitoring: { skipOutsideHours: false, pollMs: 60000, fastPollMs: 15000 },
      notifications: { telegramEnabled: false },
      ai: { mode: 'VETO_ACTIVE', cautionSizeMultiplier: 0.5 }
    }
    const notify = new NotificationHub({ config: cfg, store })
    const squeezeBars = makeSqueezeBreakout1mBars()
    const provider = {
      getResearchBars: async () => ({ bars: squeezeBars, interval: '1m' }),
      getUsdInr: async () => ({ rate: 1, live: true })
    }
    const delayedAi = {
      mode: 'VETO_ACTIVE',
      model: 'qwen2.5:1.5b',
      analyzeSetup: async () => {
        await new Promise((r) => setTimeout(r, 180))
        return { status: 'OK', model: 'qwen2.5:1.5b', verdict: 'APPROVE', thesis: 'Delayed LLM confirms coil', latencyMs: 180 }
      },
      reviewClosedTrade: async () => null
    }
    const agent = new Agent({ config: cfg, store, provider, ai: delayedAi, notify })
    agent.momentumAgents.setSettings({ aiFastWaitMs: 30, quantFastTrackScore: 80, tradeMinScore: 72 })

    // 1) Quant 100% fast-track enters BEFORE slow 180ms AI returns
    const rFast = await agent.momentumAgents.runSymbol('GOLD', { manual: true })
    assert.equal(rFast.ok, true)
    assert.equal(rFast.agent.lastResult.tradeExecuted, true, `expected fast-track execution, got status=${rFast.agent.lastResult.tradeStatus}`)
    assert.equal(rFast.agent.lastResult.tradeStatus, 'EXECUTED_QUANT_FASTTRACK')
    assert.equal(rFast.agent.lastResult.aiConfirm.verdict, 'PENDING')
    const openPos = store.getPosition('GOLD')
    assert.ok(openPos && openPos.status === 'long', 'open position should exist right after fast-track')
    const goldItem = agent.momentumAgents.getStatus().items[0]
    assert.equal(goldItem.openPosition.side, 'long')
    assert.ok(goldItem.livePrice > 0 && goldItem.openPosition.currentPrice > 0)
    assert.ok(Number.isFinite(goldItem.openPosition.distToTp) && Number.isFinite(goldItem.openPosition.distToSl))
    assert.ok(goldItem.openPosition.entryAnchorPct > 0 && goldItem.openPosition.barFillPct >= 0)

    // 2) Wait for delayed AI to arrive asynchronously and confirm
    await new Promise((r) => setTimeout(r, 260))
    assert.equal(agent.momentumAgents.getStatus().items[0].lastResult.aiConfirm.verdict, 'APPROVE')
    assert.ok(notify.getAlerts(20).some((a) => a.kind === 'AI_FOLLOWUP'), 'delayed AI should emit AI_FOLLOWUP notification')

    // 3) Exit trade at +2% profit -> session P&L ("since running") updates immediately
    const winExit = agent.emitExit(cfg.symbols[0], [], store.getPosition('GOLD'), { t: new Date().toISOString(), close: openPos.entryPrice * 1.02 }, new Date(), { price: openPos.entryPrice * 1.02, reason: 'TAKE_PROFIT' })
    assert.ok(winExit.netPnl > 0)
    const stAfter = agent.momentumAgents.getStatus()
    assert.equal(stAfter.totalSessionTrades, 1)
    assert.equal(stAfter.totalSessionWins, 1)
    assert.ok(stAfter.totalSessionNetPnl > 0, `expected positive session P&L, got ${stAfter.totalSessionNetPnl}`)

    // 4) Reset session P&L keeps all-time net while resetting session counter
    const resetSt = agent.momentumAgents.resetSessionPnl()
    assert.equal(resetSt.totalSessionTrades, 0)
    assert.equal(resetSt.totalSessionNetPnl, 0)
    assert.ok(resetSt.totalAllTimeNetPnl > 0)

    // 5) AI offline / UNAVAILABLE -> relies 99% on Quant and executes
    store.setCooldown('GOLD', null)
    delayedAi.analyzeSetup = async () => ({ status: 'UNAVAILABLE', model: 'qwen2.5:1.5b', verdict: 'APPROVE', thesis: 'AI offline — falling back to quant', latencyMs: 0 })
    const rOff = await agent.momentumAgents.runSymbol('GOLD', { manual: true })
    assert.equal(rOff.agent.lastResult.tradeExecuted, true)
    assert.ok(store.getPosition('GOLD'), 'should execute using 99% Quant when AI is unavailable')

    agent.momentumAgents.stopAllTimers()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('TelegramBot.sendRichAlert formats scannable bold numbers & agent running P&L', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tg-bold-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const bot = new TelegramBot({ store, config: { telegram: { token: 't123', chatId: 'c456', tokenEnv: 'NONE_ENV' } } })
    let sentHtml = ''
    bot.sendMessage = async (text) => { sentHtml = text; return { ok: true } }
    await bot.sendRichAlert({
      kind: 'EXIT',
      symbol: 'BANKNIFTY',
      headline: '✅ EXIT BANKNIFTY [TAKE_PROFIT] · Profit Booked +₹2,380.50',
      entryPrice: 64120,
      exitPrice: 64320,
      stopLoss: 64040,
      target1: 64320,
      bookedPnlInr: 2380.5,
      chargesInr: 118.2,
      expectedProfitInr: 2400,
      walletEquity: 77709.93,
      agentSessionPnl: 3420.5,
      aiVerdict: 'APPROVE',
      aiThesis: 'Clean trend ride'
    })
    assert.ok(!sentHtml.includes('<code>'), 'should use bold instead of code blocks')
    assert.ok(sentHtml.includes('<b>64,120.00</b>') && sentHtml.includes('<b>64,320.00</b>'))
    assert.ok(sentHtml.includes('<b>+₹2,380.50</b>'))
    assert.ok(sentHtml.includes('Agent Running P&amp;L: <b>+₹3,420.50</b>'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('MomentumAgentManager arms PRE_MOMENTUM trigger, picks trade when live price crosses triggerPrice, and settles SL / TP on 1m ticks', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'momo-arm-sl-tp-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const cfg = {
      symbols: [
        { id: 'GOLD', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }
      ],
      wallet: { startingEquity: 100000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3, optionMode: false },
      risk: { stopLossPct: 2, takeProfitPct: 4, stopAtrMult: 2.0, takeProfitRMult: 2.0, minStopPct: 0.25, maxOpenPositions: 1, maxPortfolioRiskPercent: 8, autoExecute: true, minCommodityExpectedRoiPct: 0.1, minExpectedProfitInr: 10, cooldownBarsAfterSl: 0 },
      charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 },
      monitoring: { skipOutsideHours: false, pollMs: 60000, fastPollMs: 10000 },
      notifications: { telegramEnabled: false },
      ai: { mode: 'VETO_ACTIVE' }
    }
    const notify = new NotificationHub({ config: cfg, store })
    const baseBars = makeSqueezeBreakout1mBars()
    let currentBars = [...baseBars]
    const provider = {
      getResearchBars: async () => ({ bars: currentBars, interval: '1m' }),
      getUsdInr: async () => ({ rate: 1, live: true })
    }
    const ai = {
      mode: 'VETO_ACTIVE',
      model: 'qwen2.5:1.5b',
      analyzeSetup: async () => ({ status: 'OK', model: 'qwen2.5:1.5b', verdict: 'APPROVE', thesis: 'Clean coil', latencyMs: 10 }),
      reviewClosedTrade: async () => null
    }
    const agent = new Agent({ config: cfg, store, provider, ai, notify })
    agent.momentumAgents.setSettings({ minIgnitionScore: 60, tradeMinScore: 95, quantFastTrackScore: 98 })

    const stGold = agent.momentumAgents.agents.get('GOLD')
    stGold.armedTrigger = {
      direction: 'long',
      triggerPrice: 25020,
      stopLoss: 24960,
      target1: 25120,
      target2: 25200,
      slReason: 'Below DEMAND',
      score: 69,
      aiConfirm: { verdict: 'APPROVE' },
      createdAt: new Date().toISOString(),
      expiresAtMs: Date.now() + 15 * 60_000
    }

    // 1) Live 1m bar crosses ABOVE triggerPrice (25030 >= 25020) -> MUST pick up trade automatically!
    const crossBar = {
      t: new Date(Date.parse(baseBars[baseBars.length - 1].t) + 60_000).toISOString(),
      open: 25015, high: 25032, low: 25012, close: 25030, volume: 1800
    }
    currentBars = [...baseBars, crossBar]
    const rEnter = await agent.momentumAgents.runSymbol('GOLD', { manual: true })
    assert.equal(rEnter.ok, true)
    assert.equal(rEnter.agent.lastResult.tradeExecuted, true, `expected armed trigger entry, got ${rEnter.agent.lastResult.tradeStatus}`)
    assert.equal(rEnter.agent.lastResult.tradeStatus, 'EXECUTED_TRIGGER_BREAKOUT')
    const openPos = store.getPosition('GOLD')
    assert.ok(openPos && Math.abs(openPos.stopLoss - 24960) < 1e-6 && Math.abs(openPos.takeProfit - 25200) < 1e-6)

    // 2) Live 1m bar drops BELOW StopLoss (24950 <= 24960) -> MUST settle trade immediately via 1m exit!
    const slBar = {
      t: new Date(Date.parse(crossBar.t) + 60_000).toISOString(),
      open: 25020, high: 25020, low: 24948, close: 24950, volume: 1900
    }
    currentBars = [...baseBars, crossBar, slBar]
    const rSl = await agent.momentumAgents.runSymbol('GOLD', { manual: true })
    assert.equal(rSl.ok, true)
    assert.equal(rSl.agent.lastResult.tradeStatus, 'EXIT_STOP_LOSS')
    assert.equal(store.getPosition('GOLD'), null, 'position must close when price drops below SL')

    // 3) Check liveSpot parameter on checkStopTarget catches TP/SL even before bar high/low expands
    const dummyPos = { status: 'long', entryPrice: 100, stopLoss: 95, takeProfit: 110 }
    const tpHit = checkStopTarget(dummyPos, { open: 105, high: 107, low: 104, close: 107 }, 110.5)
    assert.ok(tpHit && tpHit.reason === 'TAKE_PROFIT' && tpHit.price === 110.5)
    const slHit = checkStopTarget(dummyPos, { open: 100, high: 101, low: 98, close: 98 }, 94.2)
    assert.ok(slHit && slHit.reason === 'STOP_LOSS' && slHit.price === 94.2)

    agent.momentumAgents.stopAllTimers()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('MomentumAgentManager blocks starting during holidays/closed hours and Store persists uiLayout.agentOrder', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'momo-closed-layout-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const cfg = {
      symbols: [
        {
          id: 'NIFTY50', type: 'index', currency: 'INR',
          hours: { open: '09:15', close: '15:30', tz: '+05:30' },
          holidays: ['2026-12-10']
        }
      ],
      monitoring: { skipOutsideHours: true }
    }
    const mgr = new MomentumAgentManager({ config: cfg, store, provider: {} })
    const blocked = await mgr.startSymbol('NIFTY50', { now: new Date('2026-12-10T05:00:00.000Z'), runNow: false })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.blocked, true)
    assert.equal(blocked.marketLabel, 'HOLIDAY')
    assert.ok(blocked.error.includes('non-working hours or holidays'))

    store.setRuntime({ uiLayout: { agentOrder: ['GOLD', 'NIFTY50'] } })
    const store2 = new Store(path.join(dir, 'state.json'))
    assert.deepEqual(store2.getRuntime().uiLayout.agentOrder, ['GOLD', 'NIFTY50'])
    mgr.stopAllTimers()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('Agent enforces dailyMaxLossInr hard stop, resets via resetSessionPnl/resetDailyRiskGuard, and auto-books maxProfitPerTradeInr', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'momo-risk-limits-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const cfg = {
      symbols: [
        { id: 'GOLD', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }
      ],
      wallet: { startingEquity: 100000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3, optionMode: false },
      risk: {
        stopLossPct: 2, takeProfitPct: 6, stopAtrMult: 2.0, takeProfitRMult: 3.0, minStopPct: 0.25,
        maxOpenPositions: 1, maxPortfolioRiskPercent: 8, autoExecute: true,
        minCommodityExpectedRoiPct: 0.1, minExpectedProfitInr: 10,
        dailyMaxLossInr: 2000, dailyMaxLossPct: 10, maxDailyLosses: 3, maxProfitPerTradeInr: 2500, cooldownBarsAfterSl: 0
      },
      charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 },
      monitoring: { skipOutsideHours: false, pollMs: 60000, fastPollMs: 10000 },
      notifications: { telegramEnabled: false },
      ai: { mode: 'OFF' }
    }
    const notify = new NotificationHub({ config: cfg, store })
    const bars = makeSqueezeBreakout1mBars()
    const nowBarTime = new Date().toISOString()
    // Record a pre-reset ₹-2,500 loss today
    store.upsertLedger({
      id: 'old-loss-1', symbol: 'GOLD', direction: 'long', status: 'closed',
      entryAt: new Date(Date.now() - 120_000).toISOString(),
      exitAt: new Date(Date.now() - 60_000).toISOString(),
      entryPrice: 25000, exitPrice: 24800, qty: 12.5, netPnl: -2500
    })

    const provider = { getResearchBars: async () => ({ bars, interval: '1m' }), getUsdInr: async () => ({ rate: 1, live: true }) }
    const agent = new Agent({ config: cfg, store, provider, notify })

    // 1) Guard blocks because today's loss (-₹2500) <= -₹2000 dailyMaxLossInr
    const blockMsg = agent.checkEntryGuards(cfg.symbols[0], new Date())
    assert.ok(blockMsg && blockMsg.includes('Day hard stop hit'), `expected day hard stop, got ${blockMsg}`)

    // 2) Reset session P&L clears daily guard baseline -> guard returns null and ledger remains intact!
    agent.momentumAgents.resetSessionPnl()
    assert.equal(agent.checkEntryGuards(cfg.symbols[0], new Date()), null)
    assert.equal(store.getLedger(10).length, 1)

    // 3) maxProfitPerTradeInr (₹2500) auto-books when live MTM reaches >= ₹2500
    const rEnter = await agent.momentumAgents.runSymbol('GOLD', { manual: true })
    assert.equal(rEnter.agent.lastResult.tradeExecuted, true)
    const openPos = store.getPosition('GOLD')
    assert.ok(openPos)
    const capHit = checkStopTarget(openPos, { t: nowBarTime, open: openPos.entryPrice, high: openPos.entryPrice + 50, low: openPos.entryPrice, close: openPos.entryPrice + 50 }, openPos.entryPrice + 50, { maxProfitPerTradeInr: 2500, liveMtm: 2600 })
    assert.ok(capHit && capHit.reason === 'MAX_PROFIT_CAP')

    // 4) Zero (0) edge case: setting all 5 Risk Hard-Stops & Profit Limits to 0 NEVER blocks entries or triggers profit cap
    cfg.risk.dailyMaxLossInr = 0
    cfg.risk.dailyMaxLossPct = 0
    cfg.risk.maxDailyLosses = 0
    cfg.risk.minExpectedProfitInr = 0
    cfg.risk.maxProfitPerTradeInr = 0
    store.upsertLedger({
      id: 'huge-loss-zero-check', symbol: 'GOLD', direction: 'long', status: 'closed',
      entryAt: new Date(Date.now() - 10_000).toISOString(),
      exitAt: new Date().toISOString(),
      entryPrice: 25000, exitPrice: 24000, qty: 15, netPnl: -15000
    })
    assert.equal(agent.checkEntryGuards(cfg.symbols[0], new Date()), null, 'zero day limits must not block entries')
    assert.equal(checkStopTarget(openPos, { t: nowBarTime, open: openPos.entryPrice, high: openPos.entryPrice + 1, low: openPos.entryPrice - 1, close: openPos.entryPrice }, openPos.entryPrice, { maxProfitPerTradeInr: 0, liveMtm: 99999 }), null, 'zero maxProfitPerTradeInr must not prematurely exit')
    store.setPosition('GOLD', null)
    const zeroEntry = await agent.emitEntry(cfg.symbols[0], bars, null, { close: 3800, atr: 5, direction: 'long', t: nowBarTime }, new Date(), { score: 90 })
    assert.ok(zeroEntry?.ok && zeroEntry?.position, 'zero minExpectedProfitInr must allow entry cleanly')

    agent.momentumAgents.stopAllTimers()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('detectPreMomentum blocks PA wick traps, opposing S/R barriers during breakout piercing, and AI=OFF low-score bypass', async () => {
  // 1) Long breakout piercing directly below PDH or SUPPLY must still be blocked unless PA cleanly clears above barrier
  const barsLong = makeSqueezeBreakout1mBars() // close=25018, high=25019
  const detBlockedRes = detectPreMomentum(barsLong, {
    symbol: 'NIFTY50',
    minIgnitionScore: 65,
    keyLevels: { pdh: 25021, r1: 25022 }
  })
  assert.ok(detBlockedRes.signals.some((s) => s.startsWith('Blocked by PDH')), `expected PDH block even on piercing, got ${detBlockedRes.signals.join(', ')}`)

  // 2) Shooting star / upper wick trap (long) or hammer lower wick (short) blocks PA trap
  const wickTrapBars = makeSqueezeBreakout1mBars()
  wickTrapBars[wickTrapBars.length - 1] = {
    ...wickTrapBars[wickTrapBars.length - 1],
    open: 25011, high: 25035, low: 25010, close: 25014 // huge upper rejection wick, closes near low
  }
  const detWick = detectPreMomentum(wickTrapBars, { symbol: 'NIFTY50', minIgnitionScore: 65 })
  assert.ok(detWick.signals.some((s) => s.includes('Blocked by PA wick rejection')), `expected PA wick trap block, got ${detWick.signals.join(', ')}`)

  // 3) AI=OFF must NOT allow sub-tradeMinScore triggers to bypass tradeMinScore
  const dir = mkdtempSync(path.join(os.tmpdir(), 'momo-aioff-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const cfg = {
      symbols: [{ id: 'GOLD', type: 'commodity', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
      wallet: { startingEquity: 100000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3, optionMode: false },
      risk: { stopLossPct: 2, takeProfitPct: 4, stopAtrMult: 2, takeProfitRMult: 2, minStopPct: 0.25, maxOpenPositions: 1, autoExecute: true, minCommodityExpectedRoiPct: 0.1, minExpectedProfitInr: 10 },
      charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 },
      monitoring: { skipOutsideHours: false },
      ai: { mode: 'OFF' }
    }
    const notify = new NotificationHub({ config: cfg, store })
    const subThresholdBars = makeSqueezeBreakout1mBars()
    // Remove 3-bar coil, volume surge, and PA impulse so setup scores ~70-80 (below tradeMinScore=95)
    for (let j = subThresholdBars.length - 5; j < subThresholdBars.length - 1; j++) {
      subThresholdBars[j].low = 24995 - (j % 2) * 3
    }
    subThresholdBars[subThresholdBars.length - 1] = {
      ...subThresholdBars[subThresholdBars.length - 1],
      open: 25012, high: 25015, low: 25010, close: 25013.2, volume: 700
    }
    const provider = { getResearchBars: async () => ({ bars: subThresholdBars, interval: '1m' }), getUsdInr: async () => ({ rate: 1, live: true }) }
    const ai = { mode: 'OFF', model: 'quant', analyzeSetup: async () => ({ status: 'OFF', verdict: 'APPROVE' }), reviewClosedTrade: async () => null }
    const agent = new Agent({ config: cfg, store, provider, ai, notify })
    // Force tradeMinScore=95 higher than ~86 setup score so AI=OFF cannot sneak it through
    agent.momentumAgents.setSettings({ minIgnitionScore: 60, tradeMinScore: 95, quantFastTrackScore: 99 })
    const r = await agent.momentumAgents.runSymbol('GOLD', { manual: true })
    assert.equal(r.agent.lastResult.tradeExecuted, false, `AI=OFF must respect tradeMinScore=95, got ${r.agent.lastResult.tradeStatus}`)
    agent.momentumAgents.stopAllTimers()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} momentum-agent tests passed`)
