import http from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { withIndicators, evaluateSetup } from './strategy.js'
import { resampleBars, sessionKeyLevels } from './ta.js'
import { marketStatus, parseOffsetMinutes } from './hours.js'
import { compareBacktests } from './backtest.js'
import { buildMarketPacket } from './ai.js'
import { roundTripCharges } from './sizing.js'
import { scanRecentPatterns, detectPatternAt, buildTradePlan, detectSupplyDemandZones, computeVolumeSupportResistance, computeOptionPlan } from './patterns.js'
import { computePositionLiveMetrics } from './options.js'
import { computeCalibrationMetrics, buildTrainingExports, summarizeAiBrain } from './learner.js'
import { computeRiskMetrics } from './risk-metrics.js'
import { saveConfig } from './config.js'

const here = path.dirname(fileURLToPath(import.meta.url))

function sendJson(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function sendFile(res, filePath) {
  if (!existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(readFileSync(filePath))
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 65536) req.destroy()
    })
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

function fxForSymbol(sym, store) {
  const cur = String(sym?.currency || 'INR').toUpperCase()
  if (cur === 'INR') return 1
  return store.getFxRate(`${cur}INR`)?.rate || 84.5
}

export function startServer({ store, config, agent, ai = null, notify = null, telegram = null, tracer = null }) {
  const aiClient = ai || agent?.ai || null
  const llmTracer = tracer || aiClient?.tracer || null
  const notifyHub = notify || agent?.notify || null
  const tgBot = telegram || agent?.telegram || notifyHub?.telegram || null
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')

    if (url.pathname === '/') {
      return sendFile(res, path.join(here, '..', 'ui', 'index.html'))
    }
    if (url.pathname === '/api/events') {
      if (!notifyHub) return sendJson(res, { error: 'notification hub unavailable' }, 503)
      return notifyHub.subscribeSse(res)
    }
    if (url.pathname === '/api/alerts') {
      const limit = parseInt(url.searchParams.get('limit') || '60', 10)
      return sendJson(res, { alerts: notifyHub ? notifyHub.getAlerts(limit) : [] })
    }
    if (url.pathname === '/api/telegram/status') {
      const tg = tgBot ? tgBot.getStatus() : { enabled: false }
      const notif = notifyHub ? notifyHub.cfg : (config.notifications || {})
      return sendJson(res, { telegram: tg, notifications: notif })
    }
    if (req.method === 'POST' && url.pathname === '/api/telegram/config') {
      const body = await readBody(req)
      const notifPatch = {}
      for (const k of ['preAlerts', 'entryAlerts', 'trailAlerts', 'exitAlerts', 'telegramEnabled', 'webhookUrl']) {
        if (body[k] !== undefined) notifPatch[k] = body[k]
      }
      if (notifyHub && Object.keys(notifPatch).length) notifyHub.setConfig(notifPatch)
      let tgRes = tgBot ? tgBot.getStatus() : { enabled: false }
      if (tgBot && (body.token !== undefined || body.chatId !== undefined)) {
        tgRes = await tgBot.configure({ token: body.token, chatId: body.chatId })
      }
      return sendJson(res, { ok: tgRes.ok !== false, telegram: tgRes, notifications: notifyHub?.cfg || notifPatch })
    }
    if (req.method === 'POST' && url.pathname === '/api/telegram/test') {
      const results = { sse: false, telegram: null }
      if (notifyHub) {
        const rec = notifyHub.emit({
          kind: 'TEST',
          symbol: 'SYSTEM',
          headline: '🔔 TEST ALERT — Multi-Channel Check',
          summary: `Dashboard + Sound + Webhook test at ${new Date().toLocaleTimeString('en-IN')}`,
          dedupKey: `test-${Date.now()}`,
          skipTelegram: true
        })
        results.sse = Boolean(rec)
      }
      if (tgBot) {
        results.telegram = await tgBot.sendTestAlert()
      }
      return sendJson(res, { ok: Boolean(results.sse || results.telegram?.ok), results })
    }

    // ---- Interactive Agent Controls (POST) ----
    if (req.method === 'POST' && (url.pathname === '/api/agent/pause' || url.pathname === '/api/pause' || url.pathname === '/api/resume')) {
      const body = await readBody(req)
      const fallback = url.pathname === '/api/pause' ? true : url.pathname === '/api/resume' ? false : !agent?.paused
      const paused = agent ? agent.setPaused(body.paused ?? fallback) : false
      return sendJson(res, { ok: true, paused })
    }
    if (req.method === 'POST' && (url.pathname === '/api/agent/dryrun' || url.pathname === '/api/mode')) {
      const body = await readBody(req)
      const dryRun = agent ? agent.setDryRun(body.dryRun ?? !agent.dryRun) : false
      return sendJson(res, { ok: true, dryRun })
    }
    if (req.method === 'POST' && url.pathname === '/api/agent/focus') {
      if (!agent) return sendJson(res, { error: 'agent unavailable' }, 400)
      const body = await readBody(req)
      const result = agent.setFocus(body.symbol ?? null)
      return sendJson(res, result, result.ok ? 200 : 400)
    }
    if (url.pathname === '/api/momentum-agents') {
      if (!agent?.momentumAgents) return sendJson(res, { error: 'momentum agents unavailable' }, 400)
      return sendJson(res, agent.momentumAgents.getStatus())
    }
    if (req.method === 'POST' && url.pathname === '/api/momentum-agents/start') {
      if (!agent?.momentumAgents) return sendJson(res, { error: 'momentum agents unavailable' }, 400)
      const body = await readBody(req)
      const r = await agent.momentumAgents.startSymbol(body.symbol, {
        intervalMs: body.intervalMs,
        minIgnitionScore: body.minIgnitionScore,
        force: Boolean(body.force),
        runNow: body.runNow !== false
      })
      return sendJson(res, r, r.ok ? 200 : 400)
    }
    if (req.method === 'POST' && url.pathname === '/api/ui/layout') {
      const body = await readBody(req)
      const known = new Set((config.symbols || []).map((s) => s.id))
      const rawOrder = Array.isArray(body.agentOrder) ? body.agentOrder : []
      const cleanOrder = body.reset ? [] : [...new Set(rawOrder.map((s) => String(s || '').trim().toUpperCase()).filter((id) => known.has(id)))]
      store.setRuntime?.({ uiLayout: { agentOrder: cleanOrder, updatedAt: new Date().toISOString() } })
      return sendJson(res, { ok: true, uiLayout: store.getRuntime?.()?.uiLayout || { agentOrder: [] } })
    }
    if (req.method === 'POST' && url.pathname === '/api/momentum-agents/stop') {
      if (!agent?.momentumAgents) return sendJson(res, { error: 'momentum agents unavailable' }, 400)
      const body = await readBody(req)
      const r = agent.momentumAgents.stopSymbol(body.symbol)
      return sendJson(res, r, r.ok ? 200 : 400)
    }
    if (req.method === 'POST' && url.pathname === '/api/momentum-agents/run') {
      if (!agent?.momentumAgents) return sendJson(res, { error: 'momentum agents unavailable' }, 400)
      const body = await readBody(req)
      const r = await agent.momentumAgents.runSymbol(body.symbol, { manual: true })
      return sendJson(res, r, r.ok ? 200 : 400)
    }
    if (req.method === 'POST' && url.pathname === '/api/momentum-agents/bulk') {
      if (!agent?.momentumAgents) return sendJson(res, { error: 'momentum agents unavailable' }, 400)
      const body = await readBody(req)
      const r = body.action === 'start_all' ? await agent.momentumAgents.startAllOpen() : agent.momentumAgents.stopAll()
      return sendJson(res, r)
    }
    if (req.method === 'POST' && url.pathname === '/api/momentum-agents/settings') {
      if (!agent?.momentumAgents) return sendJson(res, { error: 'momentum agents unavailable' }, 400)
      const body = await readBody(req)
      return sendJson(res, { ok: true, status: agent.momentumAgents.setSettings(body) })
    }
    if (req.method === 'POST' && url.pathname === '/api/momentum-agents/reset-pnl') {
      if (!agent?.momentumAgents) return sendJson(res, { error: 'momentum agents unavailable' }, 400)
      return sendJson(res, { ok: true, status: agent.momentumAgents.resetSessionPnl() })
    }
    if (req.method === 'POST' && url.pathname === '/api/risk/config') {
      const body = await readBody(req)
      const numFields = ['dailyMaxLossInr', 'dailyMaxLossPct', 'maxDailyLosses', 'minExpectedProfitInr', 'maxProfitPerTradeInr', 'takeProfitRMult']
      const patch = {}
      for (const k of numFields) {
        if (body[k] !== undefined && body[k] !== null && body[k] !== '') {
          const val = Number(body[k])
          if (!Number.isFinite(val) || val < 0) {
            return sendJson(res, { error: `${k} must be >= 0` }, 400)
          }
          patch[k] = val
        }
      }
      if (Object.keys(patch).length) {
        config.risk = { ...(config.risk || {}), ...patch }
        const prevOverrides = store.getRuntime?.()?.riskOverrides || {}
        store.setRuntime?.({ riskOverrides: { ...prevOverrides, ...patch } })
        try { saveConfig(config) } catch {}
        store.log(`RISK: limits updated (${Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(', ')})`)
      }
      if (body.resetDailyGuard === true) {
        agent?.resetDailyRiskGuard?.()
      }
      const riskSummary = {
        dailyMaxLossInr: Number(config.risk?.dailyMaxLossInr) || 0,
        dailyMaxLossPct: Number(config.risk?.dailyMaxLossPct) || 0,
        maxDailyLosses: Number(config.risk?.maxDailyLosses) || 0,
        minExpectedProfitInr: Number(config.risk?.minExpectedProfitInr) || 0,
        maxProfitPerTradeInr: Number(config.risk?.maxProfitPerTradeInr) || 0,
        takeProfitRMult: Number(config.risk?.takeProfitRMult) || 2.6,
        todayPnl: Math.round((agent?.todayRealizedPnl?.() || 0) * 100) / 100,
        todayLosses: agent?.todayClosedLosses?.() || 0,
        riskResetAt: store.getRuntime?.()?.riskResetAt || null
      }
      notifyHub?.broadcastTick?.({ serverTime: new Date().toISOString(), risk: riskSummary })
      return sendJson(res, { ok: true, risk: riskSummary })
    }
    if (req.method === 'POST' && (url.pathname === '/api/agent/cycle' || url.pathname === '/api/cycle')) {
      if (!agent) return sendJson(res, { error: 'agent unavailable' }, 400)
      agent.runCycle().catch((e) => store.log(`CYCLE_ERR: ${e.message}`))
      return sendJson(res, { ok: true, started: true })
    }
    if (req.method === 'POST' && url.pathname === '/api/position/close') {
      const body = await readBody(req)
      if (!agent || !body.symbol) return sendJson(res, { error: 'symbol required' }, 400)
      const result = agent.closePositionManual(body.symbol)
      return sendJson(res, result, result.error ? 400 : 200)
    }
    if (req.method === 'POST' && url.pathname === '/api/wallet/reset') {
      store.resetPaperWallet(config.wallet.startingEquity)
      return sendJson(res, { ok: true, equity: store.getEquity(config) })
    }
    if (req.method === 'POST' && url.pathname === '/api/incident/dismiss') {
      store.setLastIncident?.(null)
      return sendJson(res, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/api/wallet') {
      const body = await readBody(req)
      const result = store.adjustWallet({
        action: body.action || 'set',
        amount: body.amount,
        note: body.note || '',
        config
      })
      if (!result.ok) return sendJson(res, result, 400)
      notifyHub?.broadcastTick?.({ serverTime: new Date().toISOString(), equity: result.equity })
      return sendJson(res, result)
    }
    if (req.method === 'POST' && url.pathname === '/api/journal') {
      const body = await readBody(req)
      if (!body.id) return sendJson(res, { error: 'journal entry id required' }, 400)
      const updated = store.updateJournalNote(body.id, body)
      if (!updated) return sendJson(res, { error: 'journal entry not found' }, 404)
      aiClient?.cache?.clear?.()
      return sendJson(res, { ok: true, entry: updated })
    }
    if (url.pathname === '/api/playbook') {
      if (req.method === 'POST') {
        const body = await readBody(req)
        const rule = store.upsertPlaybookRule(body)
        aiClient?.cache?.clear?.()
        return sendJson(res, { ok: true, rule })
      }
      if (req.method === 'DELETE') {
        const id = url.searchParams.get('id')
        if (!id) return sendJson(res, { error: 'id required' }, 400)
        const removed = store.deletePlaybookRule(id)
        aiClient?.cache?.clear?.()
        return sendJson(res, { ok: removed })
      }
      const rules = store.getPlaybook()
      const shadows = store.getShadows(100)
      const calibration = computeCalibrationMetrics(store.getJournal(500), shadows, rules)
      return sendJson(res, { rules, shadows, calibration })
    }
    if (req.method === 'POST' && url.pathname === '/api/playbook/delete') {
      const body = await readBody(req)
      if (!body.id) return sendJson(res, { error: 'id required' }, 400)
      const removed = store.deletePlaybookRule(body.id)
      aiClient?.cache?.clear?.()
      return sendJson(res, { ok: removed })
    }
    if (url.pathname === '/api/ai/export-dataset') {
      const exp = buildTrainingExports({
        journal: store.getJournal(500),
        shadows: store.getShadows(200),
        playbook: store.getPlaybook(),
        baseModel: aiClient?.model || 'qwen3.5:4b'
      })
      return sendJson(res, exp)
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/build-model') {
      if (!aiClient) return sendJson(res, { error: 'AI client unavailable' }, 400)
      const body = await readBody(req)
      const targetModel = String(body.targetModel || 'trading-qwen').trim()
      const exp = buildTrainingExports({
        journal: store.getJournal(500),
        shadows: store.getShadows(200),
        playbook: store.getPlaybook(),
        baseModel: body.baseModel || aiClient.model || 'qwen3.5:4b'
      })
      try {
        const activeRules = store.getPlaybook().filter((r) => r.active !== false).slice(0, 12)
        const ruleLines = activeRules.map((r, i) => `${i + 1}. [${r.symbol} ${String(r.direction || '*').toUpperCase()}] ${r.ruleText}`).join('\n')
        const system = [
          'Intraday risk gate. v: A=approve, C=caution(half size), V=veto. Keep r under 12 words.',
          ruleLines ? `Learned Playbook Guardrails:\n${ruleLines}` : ''
        ].filter(Boolean).join('\n')
        const r = await fetch(`${aiClient.baseUrl}/api/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: targetModel,
            from: body.baseModel || aiClient.model || 'qwen3.5:4b',
            system,
            parameters: { temperature: 0.1, num_ctx: 512 },
            stream: false
          }),
          signal: AbortSignal.timeout(45000)
        })
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        if (body.activate) aiClient.setConfig({ model: targetModel })
        return sendJson(res, { ok: true, model: targetModel, activeRuleCount: activeRules.length, activated: Boolean(body.activate) })
      } catch (e) {
        return sendJson(res, { ok: false, error: e.message, modelfile: exp.modelfile }, 500)
      }
    }

    // ---- Ollama AI Endpoints ----
    if (url.pathname === '/api/ai/status') {
      if (!aiClient) return sendJson(res, { ok: false, models: [], mode: 'OFF', error: 'AI client not initialized' })
      const health = await aiClient.checkHealth(url.searchParams.get('force') === '1')
      return sendJson(res, { ...health, tracer: llmTracer?.getStats?.() || null })
    }
    if (url.pathname === '/api/ai/traces') {
      if (!llmTracer) return sendJson(res, { count: 0, retentionDays: 10, traces: [] })
      const days = url.searchParams.get('days') ?? 10
      const limit = url.searchParams.get('limit') ?? 300
      const symbol = url.searchParams.get('symbol') || ''
      const status = url.searchParams.get('status') || ''
      const taskType = url.searchParams.get('taskType') || ''
      const since = url.searchParams.get('since') || ''
      const format = String(url.searchParams.get('format') || 'json').toLowerCase()
      const traces = llmTracer.query({ days, limit, symbol, status, taskType, since })
      if (format === 'jsonl') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
        return res.end(traces.map((t) => JSON.stringify(t)).join('\n') + (traces.length ? '\n' : ''))
      }
      if (format === 'otlp-pb') {
        const pb = llmTracer.toOtlpProtobuf(traces)
        res.writeHead(200, { 'Content-Type': 'application/x-protobuf' })
        return res.end(pb)
      }
      if (format === 'otlp') {
        return sendJson(res, llmTracer.toOtlpExport(traces))
      }
      return sendJson(res, { count: traces.length, retentionDays: llmTracer.retentionDays, traces })
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/traces/prune') {
      if (!llmTracer) return sendJson(res, { ok: true, removed: 0, remaining: 0 })
      const body = await readBody(req)
      const days = body.days !== undefined ? Number(body.days) : llmTracer.retentionDays
      return sendJson(res, { ok: true, ...llmTracer.prune(days) })
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/traces/push') {
      if (!llmTracer) return sendJson(res, { ok: false, error: 'Tracer unavailable' }, 400)
      const body = await readBody(req)
      if (body.collectorUrl) {
        llmTracer.setCollectorUrl(String(body.collectorUrl))
        store.setRuntime?.({ phoenixEndpoint: String(body.collectorUrl).trim() })
      }
      const traces = llmTracer.query({ days: body.days ?? 10, limit: body.limit ?? 500 })
      const pushed = await llmTracer.pushTraces(traces)
      return sendJson(res, { ...pushed, stats: llmTracer.getStats() }, pushed.ok ? 200 : 502)
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/config') {
      if (!aiClient) return sendJson(res, { error: 'AI client unavailable' }, 400)
      const body = await readBody(req)
      if (body.phoenixEndpoint !== undefined) {
        const ep = String(body.phoenixEndpoint || '').trim()
        llmTracer?.setCollectorUrl?.(ep)
        store.setRuntime?.({ phoenixEndpoint: ep })
      }
      const updated = aiClient.setConfig({
        ...(body.provider !== undefined ? { provider: String(body.provider) } : {}),
        ...(body.model ? { model: String(body.model) } : {}),
        ...(body.mode ? { mode: String(body.mode) } : {}),
        ...(body.nvidiaApiKey !== undefined ? { nvidiaApiKey: String(body.nvidiaApiKey) } : {}),
        ...(body.nvidiaModel ? { nvidiaModel: String(body.nvidiaModel) } : {}),
        ...(body.nvidiaBaseUrl ? { nvidiaBaseUrl: String(body.nvidiaBaseUrl) } : {}),
        ...(body.nvidiaTimeoutMs !== undefined ? { nvidiaTimeoutMs: Number(body.nvidiaTimeoutMs) } : {}),
        ...(body.geminiApiKey !== undefined ? { geminiApiKey: String(body.geminiApiKey) } : {}),
        ...(body.geminiModel ? { geminiModel: String(body.geminiModel) } : {})
      })
      return sendJson(res, { ok: true, ai: updated, tracer: llmTracer?.getStats?.() || null })
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/analyze') {
      if (!aiClient) return sendJson(res, { error: 'AI client unavailable' }, 400)
      const body = await readBody(req)
      const sym = config.symbols.find((s) => s.id === body.symbol) || config.symbols[0]
      const raw = store.getLastBars(sym.id)
      const sigTf = Number(config.strategy?.signalTimeframeMin) || 15
      const evalBars = sigTf > 5 ? resampleBars(raw, sigTf) : raw
      const evalRows = withIndicators(evalBars.length >= 30 ? evalBars : raw, config.strategy)
      const pos = store.getPosition(sym.id)
      const tzOffset = parseOffsetMinutes(sym.hours?.tz || '+05:30')
      const keyLevels = sessionKeyLevels(raw, tzOffset)
      const decision = store.getDecision(sym.id) || evaluateSetup(evalRows, config.strategy, pos, {
        quality: store.getBarQuality(sym.id), risk: config.risk, charges: config.charges, keyLevels
      })
      const sdZones = detectSupplyDemandZones(evalRows, 3)
      const packet = buildMarketPacket({
        symbol: sym.id,
        currency: sym.currency || 'INR',
        rows: evalRows,
        decision,
        position: pos,
        keyLevels,
        supplyDemandZones: sdZones,
        journalHistory: store.getJournal(50),
        playbookRules: store.getPlaybook()
      })
      const result = await aiClient.analyzeSetup(packet, { force: true, evalBarTime: decision?.evalBarTime || '', provider: body.provider || 'auto' })
      store.setAiInsight(sym.id, result)
      return sendJson(res, { ok: true, symbol: sym.id, ai: result })
    }

    // ---- Track A: 2-Loop Orchestrator & Walk-Forward Research Endpoints ----
    if (url.pathname === '/api/orchestrator/status') {
      const proposals = store.getResearchProposals?.(30) || []
      return sendJson(res, {
        orchestrator: agent?.orchestrator?.getStatus?.() || null,
        momentumAgents: agent?.momentumAgents?.getStatus?.() || null,
        research: {
          enabled: config.research?.enabled !== false,
          running: Boolean(agent?.researcher?.isRunning?.()),
          lastRunAt: agent?.researcher?.lastRunAt || null,
          lastRunSummary: agent?.researcher?.lastRunSummary || null,
          pendingProposals: proposals.filter((p) => p.status === 'PENDING').length
        }
      })
    }
    if (url.pathname === '/api/orchestrator/proposals') {
      return sendJson(res, {
        proposals: store.getResearchProposals?.(50) || [],
        researchState: store.getResearchState?.() || {}
      })
    }
    if (req.method === 'POST' && url.pathname === '/api/orchestrator/research/run') {
      if (!agent?.researcher) return sendJson(res, { ok: false, error: 'Researcher unavailable' }, 400)
      const body = await readBody(req)
      const symbols = Array.isArray(body.symbols) && body.symbols.length ? body.symbols : null
      const resRun = await agent.researcher.runWalkForwardCycle({ symbols, manual: true })
      if (resRun.conflict || resRun.error === 'Research loop already running') {
        return sendJson(res, { ok: false, ...resRun }, 409)
      }
      return sendJson(res, resRun)
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/orchestrator/proposals/')) {
      const m = /^\/api\/orchestrator\/proposals\/([^/]+)\/(approve|reject|rollback)$/.exec(url.pathname)
      if (!m) return sendJson(res, { ok: false, error: 'Invalid proposal action' }, 404)
      const id = decodeURIComponent(m[1])
      const action = m[2]
      const prop = (store.getResearchProposals?.(100) || []).find((p) => p.id === id)
      if (!prop) return sendJson(res, { ok: false, error: 'Proposal not found' }, 404)

      if (action === 'reject') {
        const updated = store.updateResearchProposal(id, { status: 'REJECTED' })
        store.log(`ORCHESTRATOR: rejected research proposal ${id}`)
        return sendJson(res, { ok: true, proposal: updated })
      }

      if (action === 'approve') {
        if (prop.status === 'APPLIED') return sendJson(res, { ok: true, proposal: prop })
        const rollbackSnapshot = {
          strategy: {
            minScore: config.strategy?.minScore,
            minAdx: config.strategy?.minAdx
          },
          risk: {
            stopAtrMult: config.risk?.stopAtrMult,
            takeProfitRMult: config.risk?.takeProfitRMult
          }
        }
        if (prop.diff?.strategy) Object.assign(config.strategy, prop.diff.strategy)
        if (prop.diff?.risk) Object.assign(config.risk, prop.diff.risk)
        try { saveConfig(config) } catch { /* tests without disk config */ }
        aiClient?.cache?.clear?.()
        const updated = store.updateResearchProposal(id, {
          status: 'APPLIED',
          appliedAt: new Date().toISOString(),
          rollbackSnapshot
        })
        store.log(`ORCHESTRATOR: applied walk-forward proposal ${id} (${prop.symbol}: score=${config.strategy.minScore}, adx=${config.strategy.minAdx}, sl=${config.risk.stopAtrMult}, tp=${config.risk.takeProfitRMult})`)
        return sendJson(res, { ok: true, proposal: updated, strategy: config.strategy, risk: config.risk })
      }

      if (action === 'rollback') {
        const snap = prop.rollbackSnapshot
        if (!snap) return sendJson(res, { ok: false, error: 'No rollback snapshot on proposal' }, 400)
        if (snap.strategy) Object.assign(config.strategy, snap.strategy)
        if (snap.risk) Object.assign(config.risk, snap.risk)
        try { saveConfig(config) } catch { /* ignore */ }
        aiClient?.cache?.clear?.()
        const updated = store.updateResearchProposal(id, { status: 'ROLLED_BACK', rolledBackAt: new Date().toISOString() })
        store.log(`ORCHESTRATOR: rolled back proposal ${id}`)
        return sendJson(res, { ok: true, proposal: updated, strategy: config.strategy, risk: config.risk })
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/ask') {
      if (!aiClient) return sendJson(res, { error: 'AI client unavailable' }, 400)
      const body = await readBody(req)
      const sym = config.symbols.find((s) => s.id === body.symbol) || config.symbols[0]
      const raw = store.getLastBars(sym.id)
      const sigTf = Number(config.strategy?.signalTimeframeMin) || 15
      const evalBars = sigTf > 5 ? resampleBars(raw, sigTf) : raw
      const evalRows = withIndicators(evalBars.length >= 30 ? evalBars : raw, config.strategy)
      const pos = store.getPosition(sym.id)
      const tzOffset = parseOffsetMinutes(sym.hours?.tz || '+05:30')
      const keyLevels = sessionKeyLevels(raw, tzOffset)
      const decision = store.getDecision(sym.id)
      const sdZones = detectSupplyDemandZones(evalRows, 3)
      const packet = buildMarketPacket({
        symbol: sym.id,
        currency: sym.currency || 'INR',
        rows: evalRows,
        decision,
        position: pos,
        keyLevels,
        supplyDemandZones: sdZones,
        journalHistory: store.getJournal(50),
        playbookRules: store.getPlaybook()
      })
      try {
        const reply = await aiClient.askCopilot({
          question: body.question,
          provider: body.provider || 'auto',
          packet,
          portfolioSummary: {
            equity: store.getEquity(config),
            openPositions: store.getPositions().map((p) => ({ symbol: p.symbol, side: p.status, entry: p.entryPrice, sl: p.stopLoss, tp: p.takeProfit }))
          },
          recentJournal: store.getJournal(15)
        })
        return sendJson(res, { ok: true, ...reply })
      } catch (e) {
        return sendJson(res, { error: e.message }, 500)
      }
    }

    // ---- Read APIs (GET) ----
    if (url.pathname === '/api/status') {
      const positions = Object.values(store.data.positions || {})
      return sendJson(res, {
        running: agent ? agent.running : false,
        paused: agent ? agent.paused : false,
        dryRun: agent ? agent.dryRun : false,
        focusSymbol: agent ? agent.focusSymbol : null,
        symbols: config.symbols.map((s) => ({
          id: s.id,
          type: s.type,
          currency: s.currency || 'INR',
          unit: s.unit || ''
        })),
        pollMs: agent ? agent.currentPollMs : config.monitoring.pollMs,
        fastMode: agent ? agent.currentPollMs < config.monitoring.pollMs : false,
        nextPollAt: agent ? agent.nextPollAt : null,
        startedAt: store.data.startedAt,
        serverTime: new Date().toISOString(),
        signalCount: (store.data.signals || []).length,
        tradeCount: store.getLedger(1000).filter((r) => r.status === 'closed').length,
        lastFetchAt: store.data.lastFetchAt || {},
        fxRates: store.data.fxRates || {},
        ai: aiClient ? { ...(aiClient.getConfigSummary?.() || {}), model: aiClient.activeModel || aiClient.model, mode: aiClient.mode, hasGeminiKey: Boolean(aiClient.geminiKey), geminiModel: aiClient.geminiModel } : null,
        aiBrain: summarizeAiBrain({
          journal: store.getJournal?.(300) || [],
          shadows: store.getShadows?.(300) || [],
          playbook: store.getPlaybook?.() || []
        }),
        orchestrator: agent?.orchestrator?.getStatus?.() || null,
        momentumAgents: agent?.momentumAgents?.getStatus?.() || null,
        research: {
          running: Boolean(agent?.researcher?.isRunning?.()),
          lastRunAt: agent?.researcher?.lastRunAt || null,
          pendingProposals: (store.getResearchProposals?.(30) || []).filter((p) => p.status === 'PENDING').length
        },
        lastIncident: store.getLastIncident?.() || null,
        uiLayout: store.getRuntime?.()?.uiLayout || { agentOrder: [] },
        risk: {
          dailyMaxLossInr: Number(config.risk?.dailyMaxLossInr) || 0,
          dailyMaxLossPct: Number(config.risk?.dailyMaxLossPct) || 0,
          maxDailyLosses: Number(config.risk?.maxDailyLosses) || 0,
          maxOpenPositions: Number(config.risk?.maxOpenPositions) || 1,
          minExpectedProfitInr: Number(config.risk?.minExpectedProfitInr) || 0,
          maxProfitPerTradeInr: Number(config.risk?.maxProfitPerTradeInr) || 0,
          takeProfitRMult: Number(config.risk?.takeProfitRMult) || 2.6,
          rotationEnabled: config.rotation?.enabled !== false,
          todayPnl: Math.round((agent?.todayRealizedPnl?.() || 0) * 100) / 100,
          todayLosses: agent?.todayClosedLosses?.() || 0,
          riskResetAt: store.getRuntime?.()?.riskResetAt || null
        },
        recentSkips: (store.data.logs || []).filter((l) => /ENTRY_SKIP|MOMO_VETO|MOMO_SKIP|BLOCKED|CIRCUIT|DAILY/i.test(l)).slice(-6).reverse(),
        positions
      })
    }

    if (url.pathname === '/api/scanner') {
      const now = new Date()
      const items = config.symbols.map((sym) => {
        const bars = store.getLastBars(sym.id)
        const quality = store.getBarQuality(sym.id)
        const position = store.getPosition(sym.id)
        const mkt = marketStatus(sym.hours, sym.holidays, sym.id, now)
        const fxRate = fxForSymbol(sym, store)
        const rows = bars.length ? withIndicators(bars, config.strategy) : []
        const last = rows[rows.length - 1] || null
        const prev = rows.length >= 2 ? rows[rows.length - 2] : null
        // Look back ~12 bars (1h) or first bar of session for change %
        const refBar = rows.length >= 13 ? rows[rows.length - 13] : rows[0]
        const barClose = last ? Number(last.close) : null
        const latestSpot = store.getLatestSpotPrice?.(sym.id)
        const lastPrice = Number.isFinite(Number(latestSpot)) && Number(latestSpot) > 0 ? Number(latestSpot) : barClose
        const changePct = lastPrice && refBar?.close ? ((lastPrice - Number(refBar.close)) / Number(refBar.close)) * 100 : null
        let decision = store.getDecision(sym.id)
        if (!decision && rows.length >= (config.strategy.slowEma || 50) + 2) {
          const sigTf = Number(config.strategy?.signalTimeframeMin) || 5
          const evalInput = sigTf > 5 ? resampleBars(bars, sigTf) : bars
          const evalRows = evalInput.length >= (config.strategy.slowEma || 50) + 2 ? withIndicators(evalInput, config.strategy) : rows
          decision = evaluateSetup(evalRows, config.strategy, position, {
            quality, risk: config.risk, charges: config.charges
          })
        }
        const isClosed = mkt.status !== 'open'
        return {
          symbol: sym.id,
          type: sym.type,
          currency: sym.currency || 'INR',
          unit: sym.unit || '',
          fxRate,
          lastPrice,
          inrPrice: lastPrice !== null ? lastPrice * fxRate : null,
          change1hPct: changePct,
          rsi: last ? last.rsi : null,
          adx: last ? last.adx : null,
          ema20: last ? last.ema20 : null,
          ema50: last ? last.ema50 : null,
          prevClose: prev ? prev.close : null,
          regime: isClosed ? mkt.label : (decision?.regime || 'UNKNOWN'),
          score: isClosed ? 0 : (decision?.score ?? 0),
          effectiveScore: isClosed ? 0 : (decision?.effectiveScore ?? decision?.score ?? 0),
          adaptive: isClosed ? null : (decision?.adaptive || null),
          verdict: isClosed ? mkt.label : (decision?.verdict || 'WAIT'),
          directionBias: isClosed ? 'neutral' : (decision?.directionBias || 'neutral'),
          htf15mTrend: isClosed ? 'neutral' : (decision?.htf15mTrend || 'neutral'),
          htf1hTrend: isClosed ? 'neutral' : (decision?.htf1hTrend || 'neutral'),
          patternLabel: isClosed ? null : (decision?.detectedPattern?.label || decision?.armedSetup?.label || decision?.tradePlan?.patternLabel || null),
          zoneStatus: isClosed ? null : (decision?.tradePlan?.zoneStatus || null),
          armedSetup: isClosed ? null : (decision?.armedSetup || null),
          summary: isClosed ? `${mkt.label} · ${mkt.nextOpenText}` : (decision?.summary || ''),
          qualityScore: quality?.qualityScore ?? null,
          hasVolume: quality?.hasVolume ?? false,
          isStale: quality?.isStale ?? false,
          marketStatus: mkt.status,
          marketReason: mkt.reason,
          marketLabel: mkt.label,
          nextOpenText: mkt.nextOpenText,
          focused: Boolean(agent?.focusSymbol && agent.focusSymbol === sym.id),
          focusDossier: isClosed ? null : (decision?.focusDossier || null),
          position: position ? {
            status: position.status,
            qty: position.qty,
            entryPrice: position.entryPrice,
            stopLoss: position.stopLoss,
            takeProfit: position.takeProfit,
            trailStage: position.trailStage || 'initial'
          } : null,
          lastBarTime: last?.t || null,
          lastFetchAt: store.getLastFetchAt(sym.id)
        }
      })
      return sendJson(res, { serverTime: now.toISOString(), focusSymbol: agent?.focusSymbol || null, fxRates: store.data.fxRates || {}, items })
    }

    if (url.pathname === '/api/market') {
      const symbol = url.searchParams.get('symbol') || config.symbols[0]?.id
      const sym = config.symbols.find((s) => s.id === symbol)
      if (!sym) return sendJson(res, { symbol: null })
      const status = marketStatus(sym.hours, sym.holidays, sym.id)
      return sendJson(res, { symbol: sym.id, type: sym.type, currency: sym.currency || 'INR', unit: sym.unit || '', ...status })
    }

    if (url.pathname === '/api/portfolio') {
      const equity = store.getEquity(config)
      const startingEquity = config.wallet.startingEquity
      const maxLev = Number(config.wallet?.maxLeverage) > 0 ? Number(config.wallet.maxLeverage) : 3
      const positions = Object.values(store.data.positions || {}).map((p) => {
        const sym = config.symbols.find((s) => s.id === p.symbol)
        const fxRate = Number(p.fxRate) > 0 ? Number(p.fxRate) : fxForSymbol(sym, store)
        const entryValue = p.entryValue ?? (p.qty * p.entryPrice * fxRate)
        const capitalUsed = Number.isFinite(Number(p.capitalUsed)) ? Number(p.capitalUsed) : (entryValue / maxLev)
        const qty = p.qty ?? 1
        const riskAmount = p.riskAmount ?? Math.min(entryValue, (equity * config.wallet.riskPerTradePercent) / 100)
        const bars = store.getLastBars(p.symbol)
        const spotNow = store.getLatestSpotPrice?.(p.symbol) ?? bars[bars.length - 1]?.close
        const metrics = computePositionLiveMetrics(p, spotNow, config, new Date(), fxRate) || {}
        return {
          ...p,
          currency: p.currency || sym?.currency || 'INR',
          fxRate,
          qty,
          entryValue,
          capitalUsed: Math.round(capitalUsed * 100) / 100,
          riskAmount,
          ...metrics
        }
      })
      const ledger = store.getLedger(500)
      const closed = ledger.filter((r) => r.status === 'closed')
      const realizedGrossPnl = closed.reduce((s, r) => s + (Number(r.grossPnl) || 0), 0)
      const realizedNetPnl = closed.reduce((s, r) => s + (Number(r.netPnl) || 0), 0)
      const chargesPaid = closed.reduce((s, r) => s + (Number(r.chargesTotal) || 0), 0)
      const unrealizedPnl = positions.reduce((s, p) => s + (Number(p.mtm) || 0), 0)
      const estOpenCharges = positions.reduce((s, p) => s + (Number(p.estCharges) || 0), 0)
      const netUnrealizedPnl = unrealizedPnl - estOpenCharges

      const chargeBreakdown = {
        sebiTurnoverTax: 0,
        stt: 0,
        gst: 0,
        brokerFlatFee: 0,
        chargesTotal: 0
      }
      for (const r of closed) {
        const ch = roundTripCharges(Number(r.entryValue) || 0, Number(r.exitValue) || 0, config)
        chargeBreakdown.sebiTurnoverTax += ch.sebiTurnoverTax
        chargeBreakdown.stt += ch.stt
        chargeBreakdown.gst += ch.gst
        chargeBreakdown.brokerFlatFee += ch.brokerFlatFee
        chargeBreakdown.chargesTotal += Number(r.chargesTotal) || ch.chargesTotal
      }

      const wins = closed.filter((r) => Number(r.netPnl) > 0)
      const losses = closed.filter((r) => Number(r.netPnl) < 0)
      const grossWin = wins.reduce((s, r) => s + Number(r.netPnl), 0)
      const grossLoss = Math.abs(losses.reduce((s, r) => s + Number(r.netPnl), 0))
      const profitFactor = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 99 : null)

      let runningNetEq = startingEquity
      let runningGrossEq = startingEquity
      let runningCharges = 0
      const equityCurve = [{ t: store.data.startedAt, equity: startingEquity, grossEquity: startingEquity, chargesCum: 0, label: 'START' }]
      const walletTimeline = [{
        t: store.data.startedAt,
        kind: 'START',
        symbol: 'WALLET',
        title: 'Paper wallet initialized',
        balanceAfter: startingEquity,
        grossPnl: 0,
        charges: 0,
        netPnl: 0
      }]

      const sortedLedger = [...ledger].sort((a, b) => (a.entryAt < b.entryAt ? -1 : 1))
      let timelineUsed = 0
      const openCapById = new Map()
      for (const r of sortedLedger) {
        const capUsed = Math.round((((Number(r.entryValue) || 0) / maxLev)) * 100) / 100
        openCapById.set(r.id, capUsed)
        timelineUsed += capUsed
        walletTimeline.push({
          t: r.entryAt,
          kind: 'ENTRY',
          symbol: r.symbol,
          direction: r.direction,
          qty: r.qty,
          price: r.entryPrice,
          notionalInr: r.entryValue,
          capitalUsed: capUsed,
          remainingAfter: Math.max(0, Math.round((runningNetEq - timelineUsed) * 100) / 100),
          riskAmount: r.riskAmount,
          stopLoss: r.stopLoss,
          takeProfit: r.takeProfit,
          notes: r.notes || '',
          title: `Opened ${String(r.direction || '').toUpperCase()} ${r.symbol}`,
          balanceAfter: Math.max(0, Math.round((runningNetEq - timelineUsed) * 100) / 100)
        })
        if (r.status === 'closed') {
          const gp = Number(r.grossPnl) || 0
          const ch = Number(r.chargesTotal) || 0
          const np = Number(r.netPnl) || 0
          const chDetail = roundTripCharges(Number(r.entryValue) || 0, Number(r.exitValue) || 0, config)
          const released = openCapById.get(r.id) || capUsed
          timelineUsed = Math.max(0, timelineUsed - released)
          runningNetEq += np
          runningGrossEq += gp
          runningCharges += ch
          equityCurve.push({
            t: r.exitAt || r.entryAt,
            equity: runningNetEq,
            grossEquity: runningGrossEq,
            chargesCum: runningCharges,
            netPnl: np,
            grossPnl: gp,
            charges: ch,
            symbol: r.symbol,
            reason: r.exitReason
          })
          walletTimeline.push({
            t: r.exitAt || r.entryAt,
            kind: 'EXIT',
            symbol: r.symbol,
            direction: r.direction,
            qty: r.qty,
            entryPrice: r.entryPrice,
            exitPrice: r.exitPrice,
            notionalInr: r.exitValue || r.entryValue,
            capitalReleased: released,
            remainingAfter: Math.max(0, Math.round((runningNetEq - timelineUsed) * 100) / 100),
            grossPnl: gp,
            charges: ch,
            chargeDetail: {
              sebi: chDetail.sebiTurnoverTax,
              stt: chDetail.stt,
              gst: chDetail.gst,
              broker: chDetail.brokerFlatFee
            },
            netPnl: np,
            pnlPct: r.pnlPct,
            reason: r.exitReason,
            title: `Closed ${r.symbol} (${r.exitReason || 'EXIT'})`,
            balanceBefore: runningNetEq - np,
            balanceAfter: Math.max(0, Math.round((runningNetEq - timelineUsed) * 100) / 100)
          })
        }
      }

      const utilizedCapital = Math.round(positions.reduce((s, p) => s + (Number(p.capitalUsed) || 0), 0) * 100) / 100
      const rawRemaining = equity - utilizedCapital
      const remainingCash = Math.max(0, Math.round(rawRemaining * 100) / 100)
      const overUtilizedInr = rawRemaining < 0 ? Math.round(Math.abs(rawRemaining) * 100) / 100 : 0
      const totalNotionalDeployed = Math.round(positions.reduce((s, p) => s + (Number(p.entryValue) || 0), 0) * 100) / 100
      const utilizationPct = equity > 0 ? Math.round((utilizedCapital / equity) * 1000) / 10 : 0

      // Live MTM tail point for both chart and timeline
      const nowIso = new Date().toISOString()
      equityCurve.push({
        t: nowIso,
        equity: equity + netUnrealizedPnl,
        grossEquity: runningGrossEq + unrealizedPnl,
        chargesCum: runningCharges + estOpenCharges,
        isLive: true
      })

      return sendJson(res, {
        equity,
        utilizedCapital,
        remainingCash,
        overUtilizedInr,
        utilizationPct,
        totalNotionalDeployed,
        netLiveEquity: equity + netUnrealizedPnl,
        grossLiveEquity: runningGrossEq + unrealizedPnl,
        startingEquity,
        totalPnl: realizedNetPnl + unrealizedPnl,
        netTotalPnl: realizedNetPnl + netUnrealizedPnl,
        returnPct: startingEquity ? ((realizedNetPnl + netUnrealizedPnl) / startingEquity) * 100 : 0,
        realizedGrossPnl,
        realizedNetPnl,
        unrealizedPnl,
        netUnrealizedPnl,
        estOpenCharges,
        chargesPaid,
        chargeBreakdown,
        wins: wins.length,
        losses: losses.length,
        winRate: closed.length ? (wins.length / closed.length) * 100 : null,
        profitFactor,
        expectancy: closed.length ? realizedNetPnl / closed.length : null,
        closedTrades: closed.length,
        riskMetrics: (() => {
          const wEvents = (store.getWalletEvents?.() || []).slice().sort((a, b) => (a.t < b.t ? -1 : 1))
          let cumPnl = 0
          const closedWithBasis = closed.map((r) => {
            const ts = r.exitAt || r.entryAt || ''
            const depDelta = wEvents.filter((ev) => ev.t <= ts).reduce((s, ev) => s + (Number(ev.delta) || 0), 0)
            const equityBefore = Math.max(startingEquity, startingEquity + depDelta + cumPnl)
            cumPnl += Number(r.netPnl) || 0
            return { ...r, equityBefore }
          })
          return computeRiskMetrics({ equityCurve, trades: closedWithBasis, startingEquity })
        })(),
        currency: config.wallet.currency,
        riskPerTradePercent: config.wallet.riskPerTradePercent,
        maxLeverage: config.wallet.maxLeverage,
        maxOpenPositions: config.risk.maxOpenPositions,
        maxPortfolioRiskPercent: config.risk.maxPortfolioRiskPercent,
        charges: config.charges,
        openRiskTotal: positions.reduce((s, p) => s + (Number(p.riskAmount) || 0), 0),
        positions,
        equityCurve,
        walletTimeline: [
          ...walletTimeline,
          ...(store.getWalletEvents?.() || []).map((ev) => ({
            t: ev.t,
            kind: ev.kind,
            symbol: 'WALLET',
            title: `${ev.kind === 'DEPOSIT' ? 'Added' : ev.kind === 'WITHDRAW' ? 'Withdrew' : 'Set'} Capital (${ev.delta >= 0 ? '+' : ''}₹${Math.round(ev.delta)})`,
            netPnl: ev.delta,
            balanceAfter: ev.balanceAfter,
            notes: ev.note
          }))
        ].sort((a, b) => (a.t < b.t ? 1 : -1)),
        ledger,
        trades: store.getTrades(200)
      })
    }

    if (url.pathname === '/api/ledger') {
      const limit = parseInt(url.searchParams.get('limit') || '200', 10)
      return sendJson(res, { ledger: store.getLedger(Number.isFinite(limit) ? limit : 200) })
    }

    if (url.pathname === '/api/journal') {
      const limit = parseInt(url.searchParams.get('limit') || '300', 10)
      return sendJson(res, {
        entries: store.getJournal(Number.isFinite(limit) ? limit : 300),
        analytics: store.getJournalAnalytics()
      })
    }

    if (url.pathname === '/api/signals') {
      const symbol = url.searchParams.get('symbol')
      const limit = parseInt(url.searchParams.get('limit') || '50', 10)
      return sendJson(res, { signals: store.getSignals(symbol, Number.isFinite(limit) ? limit : 50) })
    }

    if (url.pathname === '/api/trades') {
      const limit = parseInt(url.searchParams.get('limit') || '50', 10)
      return sendJson(res, { trades: store.getTrades(Number.isFinite(limit) ? limit : 50) })
    }

    if (url.pathname === '/api/logs') {
      const limit = parseInt(url.searchParams.get('limit') || '200', 10)
      return sendJson(res, { logs: (store.data.logs || []).slice(-limit) })
    }

    if (url.pathname === '/api/bars') {
      const symbol = url.searchParams.get('symbol')
      const limit = parseInt(url.searchParams.get('limit') || '390', 10)
      const tf = url.searchParams.get('tf') || '1m'
      const todayOnly = url.searchParams.get('today') !== '0'
      const sym = config.symbols.find((s) => s.id === symbol) || config.symbols[0]
      if (!sym) return sendJson(res, { symbol: symbol || null, bars: [] })
      let raw = store.getLastBars(sym.id)
      let quality = store.getBarQuality(sym.id)
      const baseMin = String(config.interval).startsWith('1m') ? 1 : 5
      if (tf === '1m' && baseMin > 1 && typeof agent?.provider?.get1mBars === 'function') {
        try {
          const res1m = await agent.provider.get1mBars(sym)
          if (res1m?.bars?.length) {
            raw = res1m.bars
            quality = res1m.quality || quality
          }
        } catch { /* fallback to stored bars */ }
      } else if (tf === '5m' && baseMin === 1) raw = resampleBars(raw, 5)
      else if (tf === '15m') raw = resampleBars(raw, 15)
      else if (tf === '1h' || tf === '60m') raw = resampleBars(raw, 60)

      const fullRows = withIndicators(raw, config.strategy)
      const tzOffset = parseOffsetMinutes(sym.hours?.tz || '+05:30')
      let sessionRows = fullRows
      if (todayOnly && fullRows.length) {
        const localDay = (iso) => new Date(Date.parse(iso) + tzOffset * 60000).toISOString().slice(0, 10)
        const latestDay = localDay(fullRows[fullRows.length - 1].t)
        const filtered = fullRows.filter((r) => localDay(r.t) === latestDay)
        if (filtered.length) sessionRows = filtered
      }
      const rows = sessionRows.slice(-limit)
      const position = store.getPosition(sym.id)
      const fxRate = fxForSymbol(sym, store)
      const keyLevels = sessionKeyLevels(store.getLastBars(sym.id), tzOffset)

      let decision = tf === '5m' ? store.getDecision(sym.id) : null
      if (!decision && fullRows.length >= 25) {
        decision = evaluateSetup(fullRows, { ...config.strategy, symbol: sym.id }, position, {
          quality, risk: config.risk, charges: config.charges, keyLevels
        })
      }
      const chartPatterns = scanRecentPatterns(rows, config.strategy, 14)
      const supplyDemandZones = detectSupplyDemandZones(fullRows, 4)
      const supportResistance = computeVolumeSupportResistance(fullRows, keyLevels, supplyDemandZones, { lookback: 180, maxLevels: 4 })
      const liveIdx = fullRows.length - 1
      const closedIdx = fullRows.length >= 2 && fullRows[liveIdx].isClosed === false ? liveIdx - 1 : liveIdx
      const livePat = liveIdx >= 20 ? detectPatternAt(fullRows, liveIdx, config.strategy) : null
      const evalIdx = livePat ? liveIdx : closedIdx
      const evalPat = livePat || (closedIdx >= 20 ? detectPatternAt(fullRows, closedIdx, config.strategy) : null)
      const tradePlan = (livePat && evalIdx >= 20)
        ? buildTradePlan(fullRows, evalIdx, livePat, { ...config.strategy, symbol: sym.id }, config.risk, config.charges)
        : (decision?.tradePlan || (evalIdx >= 20
          ? buildTradePlan(fullRows, evalIdx, evalPat, { ...config.strategy, symbol: sym.id }, config.risk, config.charges)
          : null))
      const equity = store.getEquity(config)
      const maxLev = Number(config.wallet?.maxLeverage) > 0 ? Number(config.wallet.maxLeverage) : 3
      const allPos = Object.values(store.data.positions || {})
      const utilizedCapital = allPos.reduce((s, p) => {
        const cap = Number.isFinite(Number(p.capitalUsed)) ? Number(p.capitalUsed) : ((Number(p.entryValue) || 0) / maxLev)
        return s + cap
      }, 0)
      const remainingCash = Math.max(0, equity - utilizedCapital)
      const latestBar = fullRows[fullRows.length - 1] || {}
      const optionPlan = computeOptionPlan({
        symbol: sym.id,
        symCfg: sym,
        direction: position?.status || decision?.directionBias || tradePlan?.direction || 'long',
        spotEntry: position?.entryPrice || Number(latestBar.close),
        currentSpot: Number(latestBar.close),
        stopLoss: position?.stopLoss || tradePlan?.stopLoss,
        target1: tradePlan?.target1,
        target2: position?.takeProfit || tradePlan?.target2,
        atr: Number(latestBar.atr),
        bars: fullRows,
        walletEquity: equity,
        utilizedCapital,
        remainingCash,
        tradeRiskBudget: (equity * (Number(config.wallet?.riskPerTradePercent) || 1.5)) / 100,
        maxOptionRiskOverBudgetMult: Number(config.risk?.maxOptionRiskOverBudgetMult) || 2.2,
        capitalUsedActual: position?.capitalUsed || null,
        qtyActual: position?.qty || null
      })

      const mkt = marketStatus(sym.hours, sym.holidays, sym.id, new Date())
      const isClosed = mkt.status !== 'open'
      return sendJson(res, {
        symbol: sym.id,
        type: sym.type,
        currency: sym.currency || 'INR',
        unit: sym.unit || '',
        fxRate,
        interval: tf === '5m' ? config.interval : tf,
        serverTime: new Date().toISOString(),
        lastBarTime: raw.length ? raw[raw.length - 1].t : null,
        lastFetchAt: store.getLastFetchAt(sym.id),
        market: mkt,
        quality,
        keyLevels,
        decision: isClosed ? { ...decision, verdict: mkt.label, directionBias: 'neutral', score: 0, effectiveScore: 0, summary: `${mkt.label} · ${mkt.nextOpenText}` } : decision,
        armedSetup: isClosed ? null : (decision?.armedSetup || null),
        tradePlan: isClosed ? null : tradePlan,
        optionPlan: isClosed ? null : optionPlan,
        chartPatterns,
        supplyDemandZones,
        supportResistance,
        ai: store.getAiInsight(sym.id) || decision?.ai || null,
        position,
        bars: rows
      })
    }

    if (url.pathname === '/api/backtest') {
      const symbol = url.searchParams.get('symbol') || config.symbols[0]?.id
      const sym = config.symbols.find((s) => s.id === symbol) || config.symbols[0]
      if (!sym) return sendJson(res, { error: 'unknown symbol' }, 404)
      const bars = store.getLastBars(sym.id)
      const fxRate = fxForSymbol(sym, store)
      const report = compareBacktests(bars, config, fxRate)
      return sendJson(res, { symbol: sym.id, currency: sym.currency || 'INR', fxRate, ...report })
    }

    if (url.pathname === '/api/config') {
      return sendJson(res, {
        symbols: config.symbols.map((s) => ({ id: s.id, type: s.type, currency: s.currency || 'INR', unit: s.unit || '' })),
        strategy: config.strategy,
        risk: config.risk,
        wallet: config.wallet,
        charges: config.charges,
        interval: config.interval,
        port: config.server.port,
        telegramEnabled: Boolean(process.env[config.telegram.tokenEnv])
      })
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
  })

  server.listen(config.server.port, () => {
    store.log(`HTTP: UI at http://localhost:${config.server.port}`)
  })
  return server
}
