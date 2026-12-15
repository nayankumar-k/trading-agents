import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { priceOptionBS, buildOptionChain, selectOptimalOptionStrike, repriceOptionPosition, computePositionLiveMetrics } from '../lib/options.js'
import { Store } from '../lib/store.js'
import { NotificationHub } from '../lib/notify.js'
import { Agent } from '../lib/agent.js'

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

await test('priceOptionBS satisfies Call/Put delta, time value, and strike monotonicity', async () => {
  const cItm = priceOptionBS({ spot: 83800, strike: 83600, dteDays: 3, vol: 0.16, type: 'CE' })
  const cAtm = priceOptionBS({ spot: 83800, strike: 83800, dteDays: 3, vol: 0.16, type: 'CE' })
  const cOtm = priceOptionBS({ spot: 83800, strike: 84000, dteDays: 3, vol: 0.16, type: 'CE' })
  assert.ok(cItm.premium > cAtm.premium && cAtm.premium > cOtm.premium)
  assert.ok(cItm.delta > cAtm.delta && cAtm.delta > cOtm.delta)
  assert.ok(cAtm.thetaPerDay < 0 && cAtm.gamma > 0)

  const pAtm = priceOptionBS({ spot: 83800, strike: 83800, dteDays: 3, vol: 0.16, type: 'PE' })
  const pOtm = priceOptionBS({ spot: 83800, strike: 83600, dteDays: 3, vol: 0.16, type: 'PE' })
  assert.ok(pAtm.premium > pOtm.premium && pAtm.delta > 0.4 && pOtm.delta < pAtm.delta)
})

await test('buildOptionChain & selectOptimalOptionStrike pick right CE/PE inside risk budget', async () => {
  const chain = buildOptionChain({
    symbol: 'SENSEX',
    direction: 'long',
    spotEntry: 83840,
    stopLoss: 83580,
    target1: 84180,
    target2: 84420,
    atr: 140,
    remainingCash: 80000,
    tradeRiskBudget: 1200,
    maxOptionRiskOverBudgetMult: 2.2,
    isFastMomentum: false,
    now: new Date('2026-12-10T05:00:00Z')
  })
  assert.ok(chain && chain.calls.length === 6 && chain.puts.length === 6)
  assert.equal(chain.lotSize, 20)
  assert.equal(chain.activeType, 'CE')
  assert.ok(chain.selected && chain.selected.optType === 'CE')
  assert.ok(chain.selected.optionSlPrem < chain.selected.estPremium && chain.selected.optionTpPrem > chain.selected.estPremium)

  // Fast momentum picks ATM/ITM-1 when affordable within risk cap
  const fastPick = selectOptimalOptionStrike(chain.calls, { tradeRiskBudget: 2500, maxOptionRiskOverBudgetMult: 2.2, isFastMomentum: true })
  assert.equal(fastPick.tag, 'ATM')

  // Tight risk budget selects affordable OTM with delta >= 0.22 rather than failing
  const tightPick = selectOptimalOptionStrike(chain.calls, { tradeRiskBudget: 950, maxOptionRiskOverBudgetMult: 2.0, isFastMomentum: false })
  assert.ok(tightPick && tightPick.delta >= 0.22 && tightPick.offsetSteps >= 1)
})

await test('Agent tracks SENSEX CE option entry, live Gamma+Theta repricing, and exit prices in ledger & alerts', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'opt-sensex-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const cfg = {
      symbols: [
        { id: 'SENSEX', type: 'index', currency: 'INR', optionLotSize: 20, optionStep: 100, exchange: 'BSE', expiryWeekday: 5, hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }
      ],
      wallet: { startingEquity: 80000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 1.5, optionMode: true },
      risk: { stopAtrMult: 2.0, takeProfitRMult: 2.4, minStopPct: 0.25, maxOpenPositions: 1, maxPortfolioRiskPercent: 8, maxOptionRiskOverBudgetMult: 2.5, minExpectedRoiPct: 10, minExpectedProfitInr: 500, autoExecute: true },
      charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 }
    }
    const notify = new NotificationHub({ config: cfg, store })
    const agent = new Agent({ config: cfg, store, provider: { getUsdInr: async () => ({ rate: 1, live: true }) }, notify })
    const bars = Array.from({ length: 35 }, (_, i) => ({
      t: new Date(Date.UTC(2026, 11, 10, 4, i * 5)).toISOString(),
      open: 83700 + i * 4, high: 83730 + i * 4, low: 83680 + i * 4, close: 83720 + i * 4, volume: 0
    }))

    const entryRes = await agent.emitEntry(cfg.symbols[0], bars, null, { close: 83840, atr: 110, direction: 'long', t: new Date().toISOString() }, new Date(), { score: 86, verdict: 'IGNITION' })
    assert.ok(entryRes?.ok && entryRes?.position)
    const pos = store.getPosition('SENSEX')
    assert.ok(pos.optionSymbol.includes('SENSEX') && pos.optionSymbol.includes('CE'))
    assert.ok(pos.optionEntryPrem > 0 && pos.optionSlPrem < pos.optionEntryPrem && pos.optionTpPrem > pos.optionEntryPrem)

    // Reprice live as spot moves +320 pts up
    const repUp = repriceOptionPosition(pos, 84160, new Date(Date.now() + 60 * 60_000))
    assert.ok(repUp.livePrem > pos.optionEntryPrem && repUp.grossPnl > 0)

    // Exit cleanly and verify optionExitPrem persisted to ledger & EXIT alert
    const ex = agent.emitExit(cfg.symbols[0], bars, pos, { t: new Date().toISOString(), close: 84280 }, new Date(), { price: 84280, reason: 'TAKE_PROFIT' })
    assert.ok(ex.netPnl > 0)
    const ledgerRow = store.getLedger(10).find((r) => r.symbol === 'SENSEX' && r.status === 'closed')
    assert.ok(ledgerRow.optionSymbol && ledgerRow.optionEntryPrem > 0 && ledgerRow.optionExitPrem > ledgerRow.optionEntryPrem)
    const exitAlert = notify.getAlerts(10).find((a) => a.kind === 'EXIT')
    assert.ok(exitAlert && exitAlert.optionEntryPrem > 0 && exitAlert.optionExitPrem > exitAlert.optionEntryPrem)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('computePositionLiveMetrics computes long/short target proximity, option live distances, and safe guards', async () => {
  const chargesCfg = { charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 } }

  // 1. Long spot position near TP (entry=24000, sl=23900, tp=24200 -> 50%-centered gauge: +80% to TP = 90%)
  const longPos = { symbol: 'NIFTY50', status: 'long', entryPrice: 24000, stopLoss: 23900, takeProfit: 24200, qty: 10, entryValue: 240000 }
  const nearTp = computePositionLiveMetrics(longPos, 24160, chargesCfg)
  assert.equal(nearTp.currentPrice, 24160)
  assert.equal(nearTp.distToTp, 40)
  assert.equal(nearTp.distToSl, 260)
  assert.equal(nearTp.tpProgressPct, 80)
  assert.equal(nearTp.currentR, 1.6)
  assert.equal(nearTp.proximityTag, '🔥 NEAR TP')
  assert.equal(nearTp.entryAnchorPct, 50)
  assert.equal(nearTp.barFillPct, 90)
  assert.equal(nearTp.targetProfitInr, 2000)
  assert.equal(nearTp.inrToTarget, 400)
  assert.ok(nearTp.mtm === 1600 && nearTp.netMtm < 1600)

  // 2. Short position underwater near SL (entry=84000, sl=84200, tp=83600 -> current=84160 => -80% toward SL = 10%)
  const shortPos = { symbol: 'SENSEX', status: 'short', entryPrice: 84000, stopLoss: 84200, takeProfit: 83600, qty: 5, entryValue: 420000 }
  const nearSl = computePositionLiveMetrics(shortPos, 84160, chargesCfg)
  assert.equal(nearSl.distToSl, 40)
  assert.equal(nearSl.distToTp, 560)
  assert.equal(nearSl.tpProgressPct, -80)
  assert.equal(nearSl.proximityTag, '🚨 NEAR SL')
  assert.equal(nearSl.entryAnchorPct, 50)
  assert.equal(nearSl.barFillPct, 10)
  assert.equal(nearSl.maxLossInr, 1000)
  assert.equal(nearSl.inrCushionToSl, 200)
  assert.ok(nearSl.mtm === -800)

  // 3. Index Option position tracks optionLivePrem, optionDistToTpPrem & optionDistToSlPrem
  const optPos = {
    symbol: 'SENSEX',
    status: 'long',
    entryPrice: 83800,
    stopLoss: 83600,
    takeProfit: 84200,
    qty: 20,
    entryValue: 20 * 240,
    optionSymbol: 'SENSEX 83800 CE',
    optionQty: 20,
    optionDelta: 0.52,
    optionGamma: 0.0005,
    optionThetaPerDay: -18,
    optionEntryPrem: 240,
    optionSlPrem: 140,
    optionTpPrem: 450,
    entryAt: new Date(Date.now() - 30 * 60_000).toISOString()
  }
  const optMetrics = computePositionLiveMetrics(optPos, 84050, chargesCfg)
  assert.ok(optMetrics.optionLivePrem > 240)
  assert.ok(optMetrics.optionDistToTpPrem < 210 && optMetrics.optionDistToSlPrem > 100)
  assert.ok(optMetrics.optionPremMovePct > 0 && optMetrics.mtm > 0)

  // 4. Guards when spot price is missing or SL == TP == Entry
  const flatNoTick = computePositionLiveMetrics({ symbol: 'GOLD', status: 'long', entryPrice: 75000, stopLoss: 75000, takeProfit: 75000, qty: 1 }, null, chargesCfg)
  assert.equal(flatNoTick.hasLivePrice, false)
  assert.equal(flatNoTick.proximityTag, '⏳ WAIT TICK')
  assert.equal(flatNoTick.barFillPct, 50)
})

console.log(`\n${passed} options tests passed`)
