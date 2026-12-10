import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../lib/store.js'
import { NotificationHub } from '../lib/notify.js'
import { withIndicators } from '../lib/strategy.js'
import { computeVolumeSupportResistance } from '../lib/patterns.js'
import { detectPreMomentum, MomentumAgentManager } from '../lib/momentum-agents.js'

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
      mode: 'ADVISORY',
      model: 'qwen2.5:1.5b',
      analyzeSetup: async () => {
        aiCalls++
        return { status: 'OK', model: 'qwen2.5:1.5b', verdict: aiVerdict, thesis: aiVerdict === 'VETO' ? 'Overhead wall' : 'Clean 1m coil breakout', latencyMs: 120 }
      }
    }

    const mgr = new MomentumAgentManager({ config: cfg, store, provider, ai, notify })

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
    const mgr2 = new MomentumAgentManager({ config: cfg, store, provider, ai, notify })
    assert.equal(mgr2.getStatus().activeCount, 1)
    assert.equal(mgr2.getStatus().items.find((i) => i.symbol === 'NIFTY50').enabled, true)
    assert.equal(mgr2.getStatus().items.find((i) => i.symbol === 'GOLD').enabled, false)
    mgr2.stopSymbol('NIFTY50')
    mgr2.stopAllTimers()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} momentum-agent tests passed`)
