import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { priceOptionBS, buildOptionChain, selectOptimalOptionStrike, repriceOptionPosition } from '../lib/options.js'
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
    isFastMomentum: false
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

console.log(`\n${passed} options tests passed`)
