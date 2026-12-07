// Tests for position sizing + charge math.
import { sizePosition, netPnlAfterCharges, mtm } from '../lib/sizing.js'

let passed = 0
function test(name, fn) {
  try { fn(); passed++; console.log(`ok - ${name}`) } catch (e) { console.error(`FAIL - ${name}: ${e.message}`); process.exitCode = 1 }
}

test('sizePosition long: riskAmount = equity * pct, qty = riskAmount / slDistance', () => {
  const r = sizePosition({ entryPrice: 10000, stopLoss: 9900, equity: 20000, riskPct: 2, direction: 'long' })
  // slDistance = 100; riskAmount = 400; qty = 4; entryValue = 40000
  if (Math.abs(r.slDistance - 100) > 1e-9) throw new Error('slDistance')
  if (Math.abs(r.riskAmount - 400) > 1e-9) throw new Error('riskAmount')
  if (Math.abs(r.qty - 4) > 1e-9) throw new Error('qty')
  if (Math.abs(r.entryValue - 40000) > 1e-9) throw new Error('entryValue')
})

test('sizePosition short: sl above entry', () => {
  const r = sizePosition({ entryPrice: 10000, stopLoss: 10100, equity: 20000, riskPct: 2, direction: 'short' })
  if (Math.abs(r.slDistance - 100) > 1e-9) throw new Error('slDistance')
  if (Math.abs(r.qty - 4) > 1e-9) throw new Error('qty')
})

test('sizePosition rejects bad stop placement', () => {
  const r = sizePosition({ entryPrice: 10000, stopLoss: 10100, equity: 20000, riskPct: 2, direction: 'long' })
  if (!r.error) throw new Error('expected error')
})

test('netPnlAfterCharges: charges reduce P&L', () => {
  const cfg = { charges: { brokerFlatFee: 0, exchangePct: 0.05, sttPct: 0.025, gstPct: 0.25 } }
  const r = netPnlAfterCharges(40000, 41000, cfg, 'long') // +1000 gross
  if (!(r.grossPnl > 0)) throw new Error('grossPnl should be positive')
  if (!(r.netPnl < r.grossPnl)) throw new Error('charges should reduce netPnl')
  if (!(r.chargesTotal > 0)) throw new Error('chargesTotal should be positive')
})

test('netPnlAfterCharges: percentages are per-cent, not fractions', () => {
  const cfg = { charges: { brokerFlatFee: 0, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 } }
  const r = netPnlAfterCharges(100000, 101000, cfg, 'long') // turnover 201000
  // exchange 0.05% of 201000 = 100.50; STT 0.025% of 101000 = 25.25; GST 18% of 125.75 = 22.635
  if (Math.abs(r.sebiTurnoverTax - 100.5) > 1e-6) throw new Error(`exchange=${r.sebiTurnoverTax}`)
  if (Math.abs(r.stt - 25.25) > 1e-6) throw new Error(`stt=${r.stt}`)
  if (Math.abs(r.gst - 22.635) > 1e-6) throw new Error(`gst=${r.gst}`)
  if (Math.abs(r.chargesTotal - 148.385) > 1e-6) throw new Error(`total=${r.chargesTotal}`)
  // A +1% move must stay profitable after realistic Indian intraday charges.
  if (!(r.netPnl > 800)) throw new Error(`net=${r.netPnl}`)
})

test('mtm: long positive when price rises', () => {
  const m = mtm(4, 10100, 10000, 'long')
  if (Math.abs(m - 400) > 1e-9) throw new Error('mtm should be 400')
})

test('sizePosition & mtm convert USD quote to INR via fxRate', () => {
  const r = sizePosition({ entryPrice: 100, stopLoss: 98, equity: 20000, riskPct: 2, direction: 'long', fxRate: 80 })
  // risk = 400 INR; slDistWallet = 2 * 80 = 160 INR; qty = 2.5; entryValue = 2.5 * 100 * 80 = 20000 INR
  if (Math.abs(r.qty - 2.5) > 1e-9) throw new Error(`qty=${r.qty}`)
  if (Math.abs(r.entryValue - 20000) > 1e-9) throw new Error(`entryValue=${r.entryValue}`)
  const m = mtm(2.5, 102, 100, 'long', 80)
  if (Math.abs(m - 400) > 1e-9) throw new Error(`mtm=${m}`)
})

console.log(`\n${passed} sizing tests passed`)
