// Unit & integration tests for closed-loop mistake learning, Playbook guardrails,
// compact AI memory prompts, shadow trade evaluation, and Modelfile/JSONL exports.
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OllamaAnalyst, buildMarketPacket, estimateDenseTokens, fitPromptToBudget } from '../lib/ai.js'
import { computeRiskMetrics } from '../lib/risk-metrics.js'
import { LlmTraceStore, scrubSecrets } from '../lib/llm-trace.js'
import {
  classifyMistake,
  computeAdaptiveEdge,
  summarizeAiBrain,
  updatePlaybookFromTrade,
  evaluatePlaybookGuards,
  buildCompactMemoryContext,
  evaluateShadowOutcome,
  computeCalibrationMetrics,
  buildTrainingExports
} from '../lib/learner.js'
import { Store } from '../lib/store.js'
import { Agent } from '../lib/agent.js'
import { TelegramBot, escHtml } from '../lib/telegram.js'
import { NotificationHub } from '../lib/notify.js'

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

await test('classifyMistake detects BARRIER_ENTRY and FEE_DRAG_LOSS accurately', () => {
  const goldLoss = classifyMistake({
    symbol: 'GOLD', direction: 'short', nearestLevel: '0.03 ATR to S1',
    exitReason: 'STOP_LOSS', netPnl: -256.81, grossPnl: -199.14, rMultipleRealized: -1.29,
    maxFavorableR: 0.36, maxAdverseR: 0.64, durationMin: 29
  })
  assert.equal(goldLoss.category, 'BARRIER_ENTRY')
  assert.ok(goldLoss.avoidanceRule.includes('S1'))

  const feeLoss = classifyMistake({
    symbol: 'NIFTY50', direction: 'long', nearestLevel: '2.5 ATR to R1',
    exitReason: 'EMA_CROSS_EXIT', netPnl: -12, grossPnl: 18, rMultipleRealized: -0.05
  })
  assert.equal(feeLoss.category, 'FEE_DRAG_LOSS')
})

await test('Balanced Playbook escalates on 2 consecutive losses and blocks on 1-2 star rating', () => {
  let rules = []
  const loss1 = {
    id: 't1', symbol: 'GOLD', direction: 'short', status: 'closed', netPnl: -250,
    rMultipleRealized: -1.2, nearestLevel: '0.03 ATR to S1', entryThesis: 'Shooting Star @ EMA20', regime: 'TRENDING_DOWN'
  }
  rules = updatePlaybookFromTrade(rules, loss1).rules
  assert.equal(rules.length, 1)
  assert.equal(rules[0].enforcement, 'WARN_PROMPT')

  // 2nd consecutive loss -> escalates to SOFT_CAUTION (0.5x size)
  const loss2 = { ...loss1, id: 't2', netPnl: -180, rMultipleRealized: -0.9 }
  rules = updatePlaybookFromTrade(rules, loss2).rules
  assert.equal(rules[0].enforcement, 'SOFT_CAUTION')

  const g = evaluatePlaybookGuards(rules, { symbol: 'GOLD', direction: 'short', pattern: 'SHOOTING_STAR', nearestBarrierDistAtr: 0.1 })
  assert.equal(g.sizeMultiplier, 0.5)
  assert.equal(g.enforcement, 'SOFT_CAUTION')
})

await test('buildMarketPacket injects compact HIST and MEM lines within token budget', () => {
  const packet = buildMarketPacket({
    symbol: 'GOLD',
    currency: 'USD',
    rows: [{ close: 3521, ema20: 3530, ema50: 3546, ema200: 3589, supertrendDir: -1, adx: 27, rsi: 36, stochK: 41 }],
    decision: { score: 84, directionBias: 'short', regime: 'TRENDING_DOWN', htf15mTrend: 'bearish', htf1hTrend: 'bearish', detectedPattern: { pattern: 'SHOOTING_STAR' }, checks: [{ id: 'levels', value: '0.03 ATR to S1' }] },
    journalHistory: [{ symbol: 'GOLD', direction: 'short', status: 'closed', netPnl: -256.81, rMultipleRealized: -1.29 }],
    playbookRules: [{ id: 'GOLD|short|SHOOTING_STAR|BARRIER_ENTRY', symbol: 'GOLD', direction: 'short', pattern: 'SHOOTING_STAR', mistakeCategory: 'BARRIER_ENTRY', ruleText: 'Avoid GOLD SHORT <0.5 ATR S1', enforcement: 'WARN_PROMPT', active: true, lossesCount: 1, updatedAt: '2026-11-25T09:00:00Z' }]
  })
  assert.ok(packet.compactLine.includes('HIST:GOLD=0W/1L(-1.29R)'), packet.compactLine)
  assert.ok(packet.compactLine.includes('MEM:1)Avoid GOLD SHORT <0.5 ATR S1'), packet.compactLine)
})

await test('Shadow evaluation tracks VETO accuracy and auto-demotes 3 consecutive false blocks', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'trading-learner-'))
  const store = new Store(path.join(dir, 'state.json'))
  const rule = store.upsertPlaybookRule({
    id: 'TEST|long|*|NOISE_STOP_OUT',
    symbol: 'TEST', direction: 'long', pattern: '*',
    mistakeCategory: 'NOISE_STOP_OUT',
    ruleText: 'Avoid noisy TEST long',
    enforcement: 'TEMP_BLOCK',
    pinnedByUser: false
  })
  assert.ok(existsSync(path.join(dir, 'playbook.json')))

  // Simulate 3 blocked shadow setups that all hit target1 (WIN = missed winners)
  for (let i = 1; i <= 3; i++) {
    const sh = store.addShadow({
      id: `sh-${i}`, symbol: 'TEST', direction: 'long', status: 'OPEN',
      entryPrice: 100, stopLoss: 98, target1: 103, slDistance: 2,
      estRiskInr: 150, blockedBy: 'Playbook Guardrail', blockSource: 'PLAYBOOK_BLOCK',
      ruleId: rule.id, barTime: `2026-11-25T0${i}:00:00Z`, createdAt: `2026-11-25T0${i}:00:00Z`
    })
    const out = evaluateShadowOutcome(sh, { high: 103.5, low: 99.5, close: 103, t: `2026-11-25T0${i}:15:00Z` })
    assert.equal(out.outcome, 'WIN')
    store.updateShadow(sh.id, out)
  }

  const updatedRule = store.getPlaybook().find((r) => r.id === rule.id)
  assert.equal(updatedRule.shadowFalseBlocks, 3)
  assert.equal(updatedRule.enforcement, 'WARN_PROMPT', 'auto-demoted after 3 consecutive false blocks')

  const cal = computeCalibrationMetrics(store.getJournal(), store.getShadows(), store.getPlaybook())
  assert.equal(cal.shadowStats.missedCount, 3)
  assert.equal(cal.shadowStats.vetoAccuracyPct, 0)

  const exp = buildTrainingExports({ journal: [], shadows: store.getShadows(), playbook: store.getPlaybook() })
  assert.ok(exp.modelfile.includes('FROM qwen3.5:4b'))
  assert.equal(exp.exampleCount, 3)

  rmSync(dir, { recursive: true, force: true })
})

await test('Agent creates shadow trade on AI VETO and closes it when bar hits SL', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'trading-shadow-agent-'))
  const store = new Store(path.join(dir, 'state.json'))
  const t0 = Date.UTC(2026, 0, 1, 3, 45)
  const makeRising = (n, lastLow = null) => Array.from({ length: n }, (_, i) => {
    const close = 100 + i
    return {
      t: new Date(t0 + i * 5 * 60_000).toISOString(),
      open: close - 0.4,
      high: close + 0.6,
      low: i === n - 1 && lastLow !== null ? lastLow : close - 0.6,
      close,
      volume: 1000
    }
  })
  let bars = makeRising(30)
  const cfg = {
    symbols: [{ id: 'TEST', type: 'index', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }],
    interval: '5min',
    strategy: { fastEma: 3, slowEma: 5, rsiPeriod: 14, allowShorts: false },
    risk: { stopAtrMult: 1, takeProfitRMult: 1.5, minStopPct: 0.1, maxOpenPositions: 3, maxPortfolioRiskPercent: 50 },
    wallet: { startingEquity: 20000, currency: 'INR', riskPerTradePercent: 1, maxLeverage: 10 },
    charges: { brokerFlatFee: 0, exchangePct: 0.05, sttPct: 0.025, gstPct: 18 },
    monitoring: { pollMs: 60000, skipOutsideHours: false },
    ai: { model: 'qwen3.5:4b', mode: 'VETO_ACTIVE', minQuantScoreToConsult: 0 }
  }
  const vetoAi = { mode: 'VETO_ACTIVE', analyzeSetup: async () => ({ status: 'OK', model: 'qwen3.5:4b', verdict: 'VETO', thesis: 'Barrier ahead', riskFlags: ['R1'], suggestedAction: 'SKIP', latencyMs: 10 }) }
  const agent = new Agent({ config: cfg, store, provider: { getBars: async () => bars.map((b) => ({ ...b })) }, telegram: null, ai: vetoAi })
  await agent.processSymbol(cfg.symbols[0], new Date('2026-01-01T06:00:00Z'))
  assert.equal(store.getPosition('TEST'), null, 'AI VETO skips real trade')
  assert.equal(store.getShadows().length, 1, 'Shadow entry logged for AI VETO')
  assert.equal(store.getShadows()[0].status, 'OPEN')

  // Next bar drops sharply through shadow SL -> AI VETO validated as SAVED
  bars = makeRising(30, 80)
  await agent.processSymbol(cfg.symbols[0], new Date('2026-01-01T06:05:00Z'))
  const closedShadow = store.getShadows()[0]
  assert.equal(closedShadow.status, 'CLOSED')
  assert.equal(closedShadow.outcome, 'LOSS')

  rmSync(dir, { recursive: true, force: true })
})

await test('TelegramBot persists token/chatId across reload, escapes HTML, and handles /start /wallet /pause', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'trading-tg-'))
  const s1 = new Store(path.join(dir, 'state.json'))
  s1.setRuntime({ telegramToken: '999:TEST_TOKEN' })
  const cfg = { symbols: [{ id: 'GOLD' }], interval: '5min', wallet: { startingEquity: 20000 }, telegram: { tokenEnv: 'UNUSED_ENV_TEST', pollMs: 30000 }, notifications: {} }
  const sent = []
  let pausedCalled = false
  const bot1 = new TelegramBot({ store: s1, config: cfg })
  bot1.setAgent({ paused: false, dryRun: false, setPaused: (v) => { pausedCalled = v } })
  bot1.sendMessage = async (text, chatId) => { sent.push({ text, chatId }); return { ok: true, messageId: 1 } }

  bot1.handleMessage({ text: '/start', chat: { id: 12345678 } })
  bot1.handleMessage({ text: '/wallet', chat: { id: 12345678 } })
  bot1.handleMessage({ text: '/pause', chat: { id: 12345678 } })
  assert.equal(pausedCalled, true)
  assert.equal(sent.length, 3)

  // Reload Store and TelegramBot -> token & chatId survive restart
  const s2 = new Store(path.join(dir, 'state.json'))
  const bot2 = new TelegramBot({ store: s2, config: cfg })
  assert.equal(bot2.enabled, true)
  assert.equal(bot2.targetChatId, '12345678')
  assert.equal(escHtml('A < 0.35 & B > 1'), 'A &lt; 0.35 &amp; B &gt; 1')

  // NotificationHub routes once per alert and respects skipTelegram + event toggles
  const hub = new NotificationHub({ config: cfg, store: s2, telegram: bot2 })
  let tgCalls = 0
  bot2.sendRichAlert = async () => { tgCalls++; return { ok: true } }
  hub.emit({ kind: 'PRE_ENTRY', symbol: 'GOLD', headline: 'Armed <0.35 ATR' })
  hub.emit({ kind: 'TEST', symbol: 'SYSTEM', headline: 'Local only', skipTelegram: true })
  hub.setConfig({ preAlerts: false })
  const suppressed = hub.emit({ kind: 'PRE_ENTRY', symbol: 'SILVER', headline: 'Muted' })
  assert.equal(tgCalls, 1)
  assert.equal(suppressed, null)

  rmSync(dir, { recursive: true, force: true })
})

await test('OllamaAnalyst falls back to Gemini API when Ollama is unreachable', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'trading-ai-gem-'))
  const store = new Store(path.join(dir, 'state.json'))
  const cfg = { ai: { baseUrl: 'http://127.0.0.1:19999', model: 'qwen3.5:4b', geminiModel: 'gemini-3.6-flash', mode: 'VETO_ACTIVE' } }
  const analyst = new OllamaAnalyst(cfg, store)
  analyst.setConfig({ geminiApiKey: 'test-gem-key' })

  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('19999')) throw new Error('ECONNREFUSED')
    if (u.includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ v: 'A', r: 'Clean breakout' }) }] } }]
        })
      }
    }
    throw new Error(`unexpected URL: ${u}`)
  }
  try {
    const h = await analyst.checkHealth(true)
    assert.equal(h.ok, true)
    assert.equal(h.provider, 'gemini')
    const res = await analyst.analyzeSetup({ symbol: 'NIFTY50', directionBias: 'long', compactLine: 'NIFTY50 LONG s=85' }, { evalBarTime: '2026-11-27T04:00:00Z' })
    assert.equal(res.status, 'OK')
    assert.equal(res.model, 'gemini-3.6-flash')
    assert.equal(res.verdict, 'APPROVE')
  } finally {
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('computeAdaptiveEdge rewards proven edge and tightens cold streaks', async () => {
  const winHist = [
    { status: 'closed', symbol: 'NIFTY50', direction: 'long', pattern: 'EMA_RECLAIM', netPnl: 400, rMultipleRealized: 1.5, exitAt: '2026-12-01T05:00:00Z' },
    { status: 'closed', symbol: 'NIFTY50', direction: 'long', pattern: 'EMA_RECLAIM', netPnl: 300, rMultipleRealized: 1.1, exitAt: '2026-12-01T06:00:00Z' },
    { status: 'closed', symbol: 'NIFTY50', direction: 'long', pattern: 'EMA_RECLAIM', netPnl: 500, rMultipleRealized: 1.8, exitAt: '2026-12-01T07:00:00Z' }
  ]
  const edge = computeAdaptiveEdge({ symbol: 'NIFTY50', direction: 'long', pattern: 'EMA_RECLAIM', journalHistory: winHist })
  assert.equal(edge.tag, 'PROVEN_EDGE')
  assert.equal(edge.scoreAdj, 8)
  assert.equal(edge.sizeMultiplier, 1)

  const coldHist = [
    { status: 'closed', symbol: 'BANKNIFTY', direction: 'short', pattern: 'BREAKDOWN', netPnl: -300, rMultipleRealized: -1.0, exitAt: '2026-12-01T05:00:00Z' },
    { status: 'closed', symbol: 'BANKNIFTY', direction: 'short', pattern: 'BREAKDOWN', netPnl: -250, rMultipleRealized: -0.9, exitAt: '2026-12-01T06:00:00Z' }
  ]
  const cold = computeAdaptiveEdge({ symbol: 'BANKNIFTY', direction: 'short', pattern: 'BREAKDOWN', journalHistory: coldHist })
  assert.equal(cold.tag, 'ADAPT_DEFENSE')
  assert.equal(cold.scoreAdj, -10)
  assert.equal(cold.sizeMultiplier, 0.5)

  const brain = summarizeAiBrain({ journal: [...winHist, ...coldHist], shadows: [], playbook: [] })
  assert.equal(brain.totalTrades, 5)
  assert.equal(brain.wins, 3)
  assert.equal(brain.losses, 2)
})

await test('LlmTraceStore logs prompts, scrubs secrets, enforces 10-day retention, and exports OTLP spans', async () => {
  const tDir = mkdtempSync(path.join(os.tmpdir(), 'trading-trace-'))
  const tFile = path.join(tDir, 'llm-traces.jsonl')
  const tracer = new LlmTraceStore(tFile, { retentionDays: 10 })
  const oldTs = new Date(Date.now() - 11 * 24 * 60 * 60 * 1000).toISOString()
  tracer.append({ ts: oldTs, symbol: 'NIFTY50', taskType: 'analyzeSetup', provider: 'ollama', model: 'qwen2.5:1.5b', user: 'old setup' })
  tracer.append({
    symbol: 'CRUDE_OIL', taskType: 'analyzeSetup', provider: 'gemini', model: 'gemini-3.6-flash',
    user: 'https://x?key=AIzaSecretValue12345678901234567890', rawResponse: '{"v":"A","r":"Clean"}',
    latencyMs: 420, promptTokens: 50, completionTokens: 12
  })
  const pruneRes = tracer.prune(10)
  assert.equal(pruneRes.removed, 1, 'entries older than 10 days must be pruned')
  const kept = tracer.query({ days: 10 })
  assert.equal(kept.length, 1)
  assert.ok(!kept[0].user.includes('AIzaSecretValue'), 'API keys must be scrubbed from traces')
  const otlp = tracer.toOtlpExport(kept)
  assert.equal(otlp.resourceSpans[0].scopeSpans[0].spans.length, 1)
  assert.equal(otlp.resourceSpans[0].scopeSpans[0].spans[0].name, 'analyzeSetup.CRUDE_OIL')
  const projAttr = otlp.resourceSpans[0].resource.attributes.find((a) => a.key === 'openinference.project.name')
  assert.equal(projAttr?.value?.stringValue, 'trading-agent')

  // Verify non-LLM essential monitoring events (tradeEntry, entrySkip, providerError)
  tracer.appendEvent({ taskType: 'entrySkip', symbol: 'NIFTY50', message: 'Skipped NIFTY50', detail: 'AI VETO' })
  tracer.appendEvent({ taskType: 'providerError', symbol: 'SILVER', status: 'ERROR', message: 'Fetch failed', error: 'timeout' })
  const allOtlp = tracer.toOtlpExport(tracer.query({ days: 10 }))
  const skipSpan = allOtlp.resourceSpans[0].scopeSpans[0].spans.find((s) => s.name === 'entrySkip.NIFTY50')
  assert.equal(skipSpan.attributes.find((a) => a.key === 'openinference.span.kind')?.value?.stringValue, 'GUARDRAIL')
  const errSpan = allOtlp.resourceSpans[0].scopeSpans[0].spans.find((s) => s.name === 'providerError.SILVER')
  assert.equal(errSpan.status.code, 2)
  const pb = tracer.toOtlpProtobuf(tracer.query({ days: 10 }))
  assert.ok(Buffer.isBuffer(pb) && pb.length > 50, 'OTLP protobuf encoder must emit non-empty binary payload')

  // Verify OllamaAnalyst records into tracer
  const store = new Store(path.join(tDir, 'state.json'))
  const analyst = new OllamaAnalyst({ ai: { baseUrl: 'http://127.0.0.1:19999', model: 'qwen2.5:1.5b', geminiModel: 'gemini-3.6-flash', mode: 'VETO_ACTIVE' } }, store, tracer)
  analyst.setConfig({ geminiApiKey: 'test-key' })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (u) => {
    if (String(u).includes('19999')) throw new Error('ECONNREFUSED')
    return {
      ok: true,
      json: async () => ({
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
        candidates: [{ content: { parts: [{ text: JSON.stringify({ v: 'A', r: 'Trend aligned' }) }] } }]
      })
    }
  }
  try {
    await analyst.analyzeSetup({ symbol: 'GOLD', directionBias: 'long', compactLine: 'GOLD LONG s=82' }, { evalBarTime: '2026-12-08T10:00:00Z' })
    const goldTraces = tracer.query({ symbol: 'GOLD' })
    assert.equal(goldTraces.length, 1)
    assert.equal(goldTraces[0].provider, 'gemini')
    assert.ok(goldTraces[0].fallbackFrom?.includes('qwen2.5:1.5b'))
    assert.equal(goldTraces[0].promptTokens, 40)

    const rich = buildMarketPacket({
      symbol: 'NIFTY50',
      rows: [{ open: 25932, high: 25954, low: 25930, close: 25950, ema20: 25940, ema50: 25900, adx: 28, rsi: 60, atr: 20, atrPctRank: 64, vwap: 25930 }],
      decision: {
        score: 84, directionBias: 'long', regime: 'TRENDING_UP', htf15mTrend: 'bullish', htf1hTrend: 'bullish',
        structure: { bias: 'BULLISH', event: 'BREAK_UP', lastSwingLow: 25905, lastSwingHigh: 25945 },
        detectedPattern: { pattern: 'EMA20_PULLBACK', triggerReason: 'Reclaimed EMA20' },
        tradePlan: { stopLoss: 25910, target2: 26030 },
        checks: [{ id: 'levels', passed: true, value: 'R1 @ 25980 (1.5 ATR)' }]
      },
      supplyDemandZones: [{ type: 'DEMAND', low: 25920, high: 25935 }],
      adaptive: { tag: 'PROVEN_EDGE', reason: '4/5 wins' },
      expectedProfitInr: 3200,
      expectedLossInr: -1200
    })
    assert.ok(rich.compactLine.includes('PAT:EMA20_PULLBACK|FORMING'))
    assert.ok(rich.compactLine.includes('PLAN:SL=25910.00 TP=26030.00 RR=2.00x ExpProfit=+₹3200 Risk=₹-1200'))
    assert.ok(rich.compactLine.includes('SD:DEMAND@25920.00-25935.00'))
    assert.ok(rich.compactLine.includes('ADAPT:PROVEN_EDGE'))
    assert.ok(rich.compactLine.includes('ATR%=64'))
    assert.ok(rich.compactLine.includes('STR:BULLISH/BREAK_UP inv=25905.00'))
    assert.ok(rich.compactLine.includes('cur[b='))
  } finally {
    globalThis.fetch = origFetch
    rmSync(tDir, { recursive: true, force: true })
  }
})

await test('computeRiskMetrics computes Sharpe, Sortino, Calmar, 95% VaR, and filters split outliers', () => {
  const rm = computeRiskMetrics({
    startingEquity: 20000,
    trades: [
      { netPnl: 1200 },
      { netPnl: -400 },
      { netPnl: 1500 },
      { netPnl: -350 },
      { netPnl: 900 },
      { netPnl: 1100 }
    ]
  })
  assert.equal(rm.samplesCount, 6)
  assert.ok(rm.sharpe > 1, `expected positive Sharpe, got ${rm.sharpe}`)
  assert.ok(rm.sortino > 1, `expected positive Sortino, got ${rm.sortino}`)
  assert.ok(rm.calmar > 1, `expected positive Calmar, got ${rm.calmar}`)
  assert.ok(rm.var95Pct > 0 && rm.expectedShortfallPct >= rm.var95Pct)
  assert.equal(rm.maxDrawdownRecovered, true)

  const splitRm = computeRiskMetrics({
    startingEquity: 20000,
    trades: [{ netPnl: 1000 }, { netPnl: -12000 }, { netPnl: 1100 }, { netPnl: 900 }, { netPnl: 800 }]
  })
  assert.equal(splitRm.splitFilteredCount, 1)

  const depRm = computeRiskMetrics({
    startingEquity: 20000,
    trades: [
      { netPnl: 2000, equityBefore: 100000 },
      { netPnl: -1000, equityBefore: 102000 },
      { netPnl: 2500, equityBefore: 101000 },
      { netPnl: 1500, equityBefore: 103500 }
    ]
  })
  assert.ok(depRm.totalReturnPct < 10 && depRm.sharpe > 1, 'deposit-adjusted basis avoids skewed return %')
})

await test('fitPromptToBudget & underPolicy preserve MEM/PAT under 2 chars/token budget and recover from truncated/overflow replies', async () => {
  assert.equal(estimateDenseTokens('12345'), 3)
  const bigUser = [
    'CRUDE_OIL SHORT s=85 px=81.80',
    'PAT:DOUBLE_TOP|CONFIRMED',
    'PLAN:SL=82.00 TP=81.20 RR=2.50x',
    'EXTRA:' + 'X'.repeat(800),
    'MEM:1)Avoid COUNTERTREND'
  ].join('\n')
  const fit = fitPromptToBudget({ system: 'Risk gate', user: bigUser, numCtx: 256, maxOutputTokens: 80 })
  assert.equal(fit.trimmed, true)
  assert.ok(fit.user.includes('PAT:DOUBLE_TOP|CONFIRMED'))
  assert.ok(fit.user.includes('MEM:1)Avoid COUNTERTREND'))

  const rDir = mkdtempSync(path.join(os.tmpdir(), 'ai-recovery-'))
  const store = new Store(path.join(rDir, 'state.json'))
  const analyst = new OllamaAnalyst({ ai: { provider: 'ollama', model: 'qwen2.5:1.5b', mode: 'VETO_ACTIVE' } }, store)
  const origFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ predict: body.options.num_predict, len: body.messages[1].content.length })
    if (calls.length === 1) {
      return { ok: true, json: async () => ({ message: { content: '{"v":' } }) } // truncated JSON -> 2x predict
    }
    if (calls.length === 2) {
      return { ok: false, status: 400, text: async () => 'context length exceeded' } // shrink once
    }
    return { ok: true, json: async () => ({ message: { content: JSON.stringify({ v: 'A', r: 'Clean breakout aligned' }) } }) }
  }
  try {
    const out = await analyst.analyzeSetup({ symbol: 'CRUDE_OIL', directionBias: 'short', compactLine: bigUser }, { evalBarTime: 't1', provider: 'ollama' })
    assert.equal(out.status, 'OK')
    assert.equal(out.verdict, 'APPROVE')
    assert.equal(calls.length, 3)
    assert.ok(calls[1].predict > calls[0].predict, 'underPolicy doubled num_predict on truncated JSON')
    assert.ok(calls[2].len <= calls[1].len, 'underPolicy shrunk context on overflow')
    store.setRuntime({ aiMode: 'VETO_ACTIVE' })
    const swapped = analyst.setConfig({ mode: 'ADVISORY' })
    assert.equal(swapped.mode, 'ADVISORY')
    assert.equal(analyst.mode, 'ADVISORY')
  } finally {
    globalThis.fetch = origFetch
    rmSync(rDir, { recursive: true, force: true })
  }
})

await test('NVIDIA NIM Hermes primary + Gemini secondary fallback + Quant fallback + secret redaction', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ai-nim-'))
  const store = new Store(path.join(dir, 'state.json'))
  const analyst = new OllamaAnalyst({
    ai: { provider: 'ollama', model: 'qwen2.5:1.5b', nvidiaModel: 'nousresearch/hermes-3-llama-3.1-405b', geminiModel: 'gemini-3.6-flash', mode: 'VETO_ACTIVE' }
  }, store)

  const summary = analyst.setConfig({ nvidiaApiKey: 'nvapi-secret-test-key-123456', geminiApiKey: 'AIzaTestGeminiKey123456789012' })
  assert.equal(analyst.effectivePrimary, 'nvidia', 'saving NIM key auto-switches primary to NVIDIA NIM Hermes')
  assert.equal(summary.hasNvidiaKey, true)
  assert.equal(summary.nvidiaApiKey, undefined, 'setConfig must never echo raw NVIDIA key')
  assert.equal(scrubSecrets('Authorization: Bearer nvapi-abc1234567890123 and AIzaTestGeminiKey123456789012'), 'Authorization: Bearer nvapi-*** and AIza***')
  assert.equal(scrubSecrets('Bearer otherSecretToken987654'), 'Bearer ***')

  const origFetch = globalThis.fetch
  let mode = 'nim_ok'
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('integrate.api.nvidia.com/v1/models')) {
      return { ok: true, json: async () => ({ data: [{ id: 'meta/llama-3.3-70b-instruct' }] }) }
    }
    if (u.includes('integrate.api.nvidia.com/v1/chat/completions')) {
      assert.equal(init.headers.Authorization, 'Bearer nvapi-secret-test-key-123456')
      const reqBody = JSON.parse(init.body)
      if (mode === 'nim_rotate_404' && reqBody.model === 'nousresearch/hermes-3-llama-3.1-405b') {
        return { ok: false, status: 404, text: async () => 'model not found on NIM' }
      }
      if (mode === 'nim_ok' || mode === 'nim_rotate_404') {
        return {
          ok: true,
          json: async () => ({
            model: reqBody.model,
            usage: { prompt_tokens: 60, completion_tokens: 18 },
            choices: [{ message: { content: '<think>checking setup</think>\n```json\n{"v":"A","r":"Strong breakout above VWAP with volume"}\n```' } }]
          })
        }
      }
      return { ok: false, status: 429, text: async () => 'NIM rate limit exceeded' }
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      if (mode === 'both_fail') {
        return { ok: false, status: 429, text: async () => 'Gemini quota exceeded' }
      }
      return {
        ok: true,
        json: async () => ({
          usageMetadata: { promptTokenCount: 45, candidatesTokenCount: 12 },
          candidates: [{ content: { parts: [{ text: JSON.stringify({ v: 'C', r: 'Caution near resistance' }) }] } }]
        })
      }
    }
    throw new Error(`unexpected URL ${u}`)
  }

  try {
    const h = await analyst.checkHealth(true)
    assert.equal(h.ok, true)
    assert.equal(h.provider, 'nvidia')
    assert.equal(h.activeModel, 'nousresearch/hermes-3-llama-3.1-405b')

    const res1 = await analyst.analyzeSetup({ symbol: 'NIFTY50', directionBias: 'long', compactLine: 'NIFTY50 LONG s=88' }, { evalBarTime: 't-nim-1' })
    assert.equal(res1.status, 'OK')
    assert.equal(res1.provider, 'nvidia')
    assert.equal(res1.model, 'nousresearch/hermes-3-llama-3.1-405b')
    assert.equal(res1.verdict, 'APPROVE')

    mode = 'nim_rotate_404'
    const resRot = await analyst.analyzeSetup({ symbol: 'NIFTY50', directionBias: 'long', compactLine: 'NIFTY50 LONG s=88' }, { evalBarTime: 't-nim-rot' })
    assert.equal(resRot.status, 'OK')
    assert.equal(resRot.provider, 'nvidia')
    assert.equal(resRot.model, 'meta/llama-3.3-70b-instruct', '404 model rotates automatically to live NIM chat model')

    mode = 'nim_fail_gem_ok'
    const res2 = await analyst.analyzeSetup({ symbol: 'NIFTY50', directionBias: 'long', compactLine: 'NIFTY50 LONG s=88' }, { evalBarTime: 't-nim-2' })
    assert.equal(res2.status, 'OK')
    assert.equal(res2.verdict, 'CAUTION')
    assert.equal(res2.model, 'gemini-3.6-flash')

    mode = 'both_fail'
    const res3 = await analyst.analyzeSetup({ symbol: 'NIFTY50', directionBias: 'long', compactLine: 'NIFTY50 LONG s=88' }, { evalBarTime: 't-nim-3' })
    assert.equal(res3.status, 'UNAVAILABLE')
    assert.equal(res3.verdict, 'APPROVE', 'quant_only policy falls back safely when both NIM and Gemini fail')
  } finally {
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('TelegramBot routes /hermes, /ask, /ai commands and free-text chat to Hermes NIM + Gemini fallback', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-'))
  const store = new Store(path.join(dir, 'state.json'))
  const cfg = {
    symbols: [{ id: 'GOLD', currency: 'USD', hours: { tz: '+05:30' } }, { id: 'NIFTY50', currency: 'INR', hours: { tz: '+05:30' } }],
    strategy: { signalTimeframeMin: 15 },
    wallet: { startingEquity: 50000, currency: 'INR' },
    ai: { provider: 'nvidia', nvidiaModel: 'nousresearch/hermes-3-llama-3.1-405b', geminiModel: 'gemini-3.6-flash', mode: 'ADVISORY' },
    telegram: { enabled: true }
  }
  store.setRuntime({ telegramToken: '123456:TESTTOKEN_ABC', telegramChatId: '998877', nvidiaApiKey: 'nvapi-tg-test-key', geminiApiKey: 'AIzaTestTgKey1234567890' })
  const ai = new OllamaAnalyst(cfg, store)
  const bot = new TelegramBot({ store, config: cfg, ai })
  const sentMessages = []
  const origFetch = globalThis.fetch
  let forceNimFail = false
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('api.telegram.org')) {
      const body = JSON.parse(init.body)
      if (u.includes('/sendMessage')) sentMessages.push(body)
      return { ok: true, json: async () => ({ ok: true, result: { message_id: sentMessages.length } }) }
    }
    if (u.includes('integrate.api.nvidia.com/v1/chat/completions')) {
      if (forceNimFail) return { ok: false, status: 503, text: async () => 'NIM busy' }
      return {
        ok: true,
        json: async () => ({
          model: 'nousresearch/hermes-3-llama-3.1-405b',
          choices: [{ message: { content: 'GOLD trend stays bullish above support; keep stops tight.' } }]
        })
      }
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'NIFTY50 secondary analysis: wait for breakout confirmation.' }] } }]
        })
      }
    }
    throw new Error(`unexpected fetch ${u}`)
  }

  try {
    await bot.handleMessage({ chat: { id: '998877' }, text: '/hermes GOLD trend check?' })
    assert.equal(sentMessages.length, 1)
    assert.ok(sentMessages[0].text.includes('Hermes · NIM'))
    assert.ok(sentMessages[0].text.includes('GOLD trend stays bullish'))

    forceNimFail = true
    await bot.handleMessage({ chat: { id: '998877' }, text: 'what about NIFTY50 today?' })
    assert.equal(sentMessages.length, 2)
    assert.ok(sentMessages[1].text.includes('Gemini Fallback'), 'plain text chat falls back to Gemini when NIM is unavailable')
    assert.ok(sentMessages[1].text.includes('NIFTY50'))

    await bot.handleMessage({ chat: { id: '998877' }, text: '/ai veto' })
    assert.equal(ai.mode, 'VETO_ACTIVE')
    assert.ok(sentMessages[2].text.includes('VETO_ACTIVE'))
  } finally {
    globalThis.fetch = origFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} learner tests passed`)

