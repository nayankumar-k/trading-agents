import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Orchestrator } from '../lib/orchestrator.js'
import { Researcher, buildCandidateGrid, splitTrainOos, passesWalkForwardGate } from '../lib/researcher.js'
import { LlmTraceStore } from '../lib/llm-trace.js'
import { Store } from '../lib/store.js'
import { Agent } from '../lib/agent.js'
import { OllamaAnalyst } from '../lib/ai.js'

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    console.error(`FAIL - ${name}: ${e.stack || e.message}`)
    process.exitCode = 1
  }
}

function makeFlatBars(count, base = 24000) {
  const t0 = Date.UTC(2026, 5, 1, 4, 0)
  return Array.from({ length: count }, (_, i) => ({
    t: new Date(t0 + i * 5 * 60000).toISOString(),
    open: base,
    high: base + 1,
    low: base - 1,
    close: base,
    volume: 1000,
    isClosed: true
  }))
}

function makeTrendWithPatternBars(count = 70) {
  const t0 = Date.UTC(2026, 5, 1, 4, 0)
  const bars = []
  let p = 100
  for (let i = 0; i < count; i++) {
    if (i < count - 5) {
      // Gentle uptrend with alternating small pullbacks so RSI stays ~58-65 and ADX strong
      p += (i % 3 === 0 ? -0.1 : 0.45)
    } else if (i < count - 2) {
      // Controlled pullback toward EMA20
      p -= 0.45
    } else if (i === count - 2) {
      // Red pullback bar inside zone
      const c = p - 0.5
      bars.push({
        t: new Date(t0 + i * 5 * 60000).toISOString(),
        open: p + 0.1,
        high: p + 0.2,
        low: c - 0.1,
        close: c,
        volume: 1100,
        isClosed: true
      })
      p = c
      continue
    } else {
      // Strong bullish engulfing candle closing above prev open/high
      const c = p + 1.6
      bars.push({
        t: new Date(t0 + i * 5 * 60000).toISOString(),
        open: p - 0.2,
        high: c + 0.2,
        low: p - 0.3,
        close: c,
        volume: 3500,
        isClosed: true
      })
      p = c
      continue
    }
    bars.push({
      t: new Date(t0 + i * 5 * 60000).toISOString(),
      open: p - 0.25,
      high: p + 0.4,
      low: p - 0.4,
      close: p,
      volume: 1200,
      isClosed: true
    })
  }
  return bars
}

await test('Orchestrator runs Loop 1 graph and skips AI cleanly when no pattern formed', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-standby-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const tracer = new LlmTraceStore(path.join(dir, 'traces.jsonl'))
    let aiCalls = 0
    const fakeAi = {
      mode: 'VETO_ACTIVE',
      model: 'qwen2.5:1.5b',
      tracer,
      analyzeSetup: async () => { aiCalls++; return { status: 'OK', verdict: 'APPROVE' } }
    }
    const cfg = {
      symbols: [{ id: 'NIFTY50', type: 'index', currency: 'INR', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
      interval: '5min',
      strategy: { mode: 'multifactor', signalTimeframeMin: 5, requirePattern: true, fastEma: 5, slowEma: 15, rsiPeriod: 14, adxPeriod: 14 },
      risk: { stopAtrMult: 2, takeProfitRMult: 2.5, maxOpenPositions: 1, maxPortfolioRiskPercent: 20 },
      wallet: { startingEquity: 20000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3 },
      monitoring: { pollMs: 15000, skipOutsideHours: false }
    }
    const provider = { getBars: async () => makeFlatBars(30) }
    const agent = new Agent({ config: cfg, store, provider, ai: fakeAi })
    await agent.processSymbol(cfg.symbols[0], new Date('2026-06-01T06:30:00.000Z'))

    assert.equal(aiCalls, 0)
    const status = agent.orchestrator.getStatus()
    assert.equal(status.activeLoop, 'IDLE')
    assert.equal(status.stats.aiSkippedStandby, 1)
    assert.equal(status.lastCycleBySymbol.NIFTY50.steps.map((s) => s.node).join('>'), 'market_node>pattern_node>risk_node')
    assert.equal(tracer.query().length, 0, 'idle standby cycle should not spam disk traces')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('Orchestrator emits parent/child traceId & parentSpanId in JSON & OTLP Protobuf on AI/Risk block', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-trace-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const tracer = new LlmTraceStore(path.join(dir, 'traces.jsonl'))
    const ai = new OllamaAnalyst({
      ai: { provider: 'ollama', model: 'qwen2.5:1.5b', mode: 'VETO_ACTIVE' }
    }, store, tracer)
    ai._chatJson = async ({ traceMeta }) => {
      tracer.append({
        taskType: traceMeta.taskType,
        symbol: traceMeta.symbol,
        evalBarTime: traceMeta.evalBarTime,
        traceId: traceMeta.traceId,
        parentSpanId: traceMeta.parentSpanId,
        provider: 'ollama',
        model: 'qwen2.5:1.5b',
        status: 'OK',
        latencyMs: 35,
        rawResponse: '{"v":"V","r":"Resistance overhead"}'
      })
      return { data: { v: 'V', r: 'Resistance overhead' }, latencyMs: 35, usedModel: 'qwen2.5:1.5b' }
    }

    const cfg = {
      symbols: [{ id: 'GOLD', type: 'commodity', currency: 'USD', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
      interval: '5min',
      strategy: { mode: 'simple', allowShorts: false, fastEma: 3, slowEma: 5, rsiPeriod: 14 },
      risk: { stopAtrMult: 1, takeProfitRMult: 2, maxOpenPositions: 1, maxPortfolioRiskPercent: 50, minExpectedRoiPct: 0, minExpectedProfitInr: 0 },
      wallet: { startingEquity: 50000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3, optionMode: false },
      monitoring: { pollMs: 15000, skipOutsideHours: false }
    }
    const provider = { getBars: async () => makeTrendWithPatternBars(50) }
    const agent = new Agent({ config: cfg, store, provider, ai })
    await agent.processSymbol(cfg.symbols[0], new Date('2026-06-01T10:00:00.000Z'))

    const rows = tracer.query({ limit: 50 })
    const root = rows.find((r) => r.taskType === 'orchestratorCycle')
    assert.ok(root, 'root orchestratorCycle span emitted')
    const children = rows.filter((r) => r.parentSpanId === root.spanId && r.traceId === root.traceId)
    assert.ok(children.length >= 4, `expected nested children sharing root trace/parentSpanId, got ${children.length}`)
    assert.ok(children.some((c) => c.taskType === 'analyzeSetup'), 'LLM call nested under root cycle span')

    const otlp = tracer.toOtlpExport(rows)
    const otlpRoot = otlp.resourceSpans[0].scopeSpans[0].spans.find((s) => s.name.startsWith('orchestratorCycle'))
    assert.ok(otlpRoot && !otlpRoot.parentSpanId)
    const otlpChild = otlp.resourceSpans[0].scopeSpans[0].spans.find((s) => s.parentSpanId === otlpRoot.spanId)
    assert.ok(otlpChild, 'OTLP JSON preserves parentSpanId')

    const pb = tracer.toOtlpProtobuf(rows)
    assert.ok(Buffer.isBuffer(pb) && pb.length > 100)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('Orchestrator expires stale crash checkpoints on boot and blocks duplicate idempotent execution', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-cp-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    store.saveOrchestratorCheckpoint({
      executedKeys: { 'NIFTY50:long:2026-06-01T05:00:00.000Z:t0': Date.now() },
      inFlight: {
        crashed123: { symbol: 'NIFTY50', lastNode: 'ai_vet_node', startedAt: new Date(Date.now() - 180_000).toISOString(), updatedAt: new Date(Date.now() - 180_000).toISOString() }
      }
    })
    const tracer = new LlmTraceStore(path.join(dir, 'traces.jsonl'))
    const orch = new Orchestrator({ store, tracer, config: { orchestrator: { checkpointMaxAgeMs: 90_000 } } })
    assert.equal(orch.stats.checkpointsExpired, 1)
    assert.equal(orch.hasExecutedKey('NIFTY50:long:2026-06-01T05:00:00.000Z:t0'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('Orchestrator handles node timeouts, stale lag abort, and Loop 1 preemption of Loop 2', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-preempt-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const tracer = new LlmTraceStore(path.join(dir, 'traces.jsonl'))
    const orch = new Orchestrator({ store, tracer, config: { orchestrator: { nodeTimeoutMs: 60 } } })

    let preemptedReason = null
    orch.setLoop2Running(true)
    orch.registerLoop2Preemptor((reason) => { preemptedReason = reason })

    const { summary } = await orch.runGraph({
      graphName: 'timeout_test',
      entryNode: 'slow_node',
      preemptLoop2: true,
      initialState: { symbol: 'NIFTY50' },
      nodes: {
        slow_node: {
          timeoutMs: 30,
          onError: 'fallback_node',
          run: () => new Promise((r) => setTimeout(() => r({ _next: 'END' }), 150))
        },
        fallback_node: {
          run: () => ({ _next: 'END', execution: { action: 'STALE_ABORT' } })
        }
      }
    })

    assert.equal(preemptedReason, 'loop1_NIFTY50')
    assert.equal(orch.stats.preemptions, 1)
    assert.equal(orch.stats.nodeErrors, 1)
    assert.equal(orch.stats.staleAborts, 1)
    assert.equal(summary.steps[0].status, 'ERROR')
    assert.equal(summary.steps[1].node, 'fallback_node')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('Walk-Forward gate rejects sparse/overfit candidates and accepts robust OOS gains', () => {
  const sparse = passesWalkForwardGate({
    baselineOos: { netPnl: 1000, maxDrawdownPct: 3 },
    candTrain: { expectancy: 200 },
    candOos: { tradesCount: 4, netPnl: 3000, profitFactor: 2.0, maxDrawdownPct: 2, expectancy: 750 }
  })
  assert.equal(sparse.ok, false)

  const overfit = passesWalkForwardGate({
    baselineOos: { netPnl: 1000, maxDrawdownPct: 3 },
    candTrain: { expectancy: 500 },
    candOos: { tradesCount: 12, netPnl: 1600, profitFactor: 1.5, maxDrawdownPct: 3, expectancy: 120 }
  })
  assert.equal(overfit.ok, false)

  const valid = passesWalkForwardGate({
    baselineOos: { netPnl: 1000, maxDrawdownPct: 3 },
    candTrain: { expectancy: 300 },
    candOos: { tradesCount: 14, netPnl: 2200, profitFactor: 1.85, maxDrawdownPct: 3.5, expectancy: 190 }
  })
  assert.equal(valid.ok, true)
  assert.ok(valid.retention >= 0.5)
  assert.ok(buildCandidateGrid({}).length > 10 && buildCandidateGrid({}).length <= 24)
  assert.equal(splitTrainOos(makeFlatBars(300), { trainRatio: 0.7, warmup: 55 }).splitIdx, 210)
})

await test('Researcher runs walk-forward cycle cleanly without touching config and supports proposal lifecycle', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-res-'))
  try {
    const store = new Store(path.join(dir, 'state.json'))
    const tracer = new LlmTraceStore(path.join(dir, 'traces.jsonl'))
    const orch = new Orchestrator({ store, tracer })
    const cfg = {
      symbols: [{ id: 'NIFTY50', type: 'index', currency: 'INR', hours: { open: '09:15', close: '15:30', tz: '+05:30' }, holidays: [] }],
      interval: '1min',
      strategy: { mode: 'multifactor', signalTimeframeMin: 5, requirePattern: false, fastEma: 8, slowEma: 21, minScore: 76, minAdx: 20 },
      risk: { stopAtrMult: 2.5, takeProfitRMult: 2.5, minStopPct: 0.2 },
      wallet: { startingEquity: 20000, currency: 'INR', riskPerTradePercent: 2, maxLeverage: 3 },
      charges: { brokerFlatFee: 40, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 },
      research: { enabled: true, trainRatio: 0.7, minTrainTrades: 5 }
    }
    const provider = {
      getResearchBars: async () => ({ bars: makeTrendWithPatternBars(260), quality: { usable: true } })
    }
    const researcher = new Researcher({ config: cfg, store, provider, tracer, orchestrator: orch })
    const res = await researcher.runWalkForwardCycle({ symbols: ['NIFTY50'], manual: true })

    assert.equal(res.ok, true)
    assert.equal(res.reports.length, 1)
    assert.equal(cfg.strategy.minScore, 76, 'researcher must not silently overwrite live config')

    const prop = store.addResearchProposal({
      id: 'PROP-TEST-1',
      symbol: 'NIFTY50',
      status: 'PENDING',
      diff: { strategy: { minScore: 80, minAdx: 24 }, risk: { stopAtrMult: 2.0, takeProfitRMult: 3.0 } },
      baselineOos: { netPnl: 1000, profitFactor: 1.3 },
      candidateOos: { netPnl: 2100, profitFactor: 1.9, maxDrawdownPct: 2.5, tradesCount: 12 }
    })
    assert.equal(store.getResearchProposals().length, 1)
    const rej = store.updateResearchProposal(prop.id, { status: 'REJECTED' })
    assert.equal(rej.status, 'REJECTED')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} orchestrator tests passed`)
