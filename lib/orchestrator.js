// Zero-dependency deterministic 2-Loop Agent Orchestrator:
// - Runs Loop 1 real-time execution graphs with typed state patches, node timeouts,
//   atomic checkpoints, idempotency guards, and hierarchical OTLP trace spans.
// - Arbitrates CPU/Ollama priority so Loop 1 preempts background Loop 2 research.
import crypto from 'node:crypto'

export function hexId(bytes) {
  return crypto.randomBytes(bytes).toString('hex')
}

function withTimeout(promise, ms, label = 'node') {
  const limit = Number(ms)
  if (!(limit > 0)) return promise
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${limit}ms`)), limit)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export class Orchestrator {
  constructor({ tracer = null, store = null, config = {} } = {}) {
    this.tracer = tracer
    this.store = store
    this.config = config
    this._loop1Count = 0
    this._loop2Running = false
    this._loop2PreemptCb = null
    this._executedKeys = new Map() // idempotencyKey -> tsMs (persisted subset in checkpoint store)
    this._lastCycleBySymbol = {}
    this._recentRuns = []
    this._activeCycles = {}
    this.stats = {
      cyclesTotal: 0,
      aiSkippedStandby: 0,
      aiInvoked: 0,
      entriesExecuted: 0,
      exitsExecuted: 0,
      staleAborts: 0,
      idempotencySkips: 0,
      preemptions: 0,
      nodeErrors: 0,
      checkpointsExpired: 0
    }
    this._hydrateCheckpointState()
  }

  _hydrateCheckpointState() {
    const saved = this.store?.getOrchestratorCheckpoint?.()
    if (!saved) return
    const nowMs = Date.now()
    for (const [k, ts] of Object.entries(saved.executedKeys || {})) {
      if (nowMs - Number(ts || 0) < 24 * 60 * 60 * 1000) {
        this._executedKeys.set(k, Number(ts))
      }
    }
    const maxAgeMs = Number(this.config.orchestrator?.checkpointMaxAgeMs) || 90_000
    for (const [runId, cp] of Object.entries(saved.inFlight || {})) {
      const age = nowMs - (Date.parse(cp.updatedAt || cp.startedAt || 0) || 0)
      if (age > maxAgeMs) {
        this.stats.checkpointsExpired++
        this.store?.log?.(`ORCHESTRATOR: expired interrupted checkpoint ${runId} (${cp.symbol} @ ${cp.lastNode}, ${Math.round(age / 1000)}s old)`)
        this.tracer?.appendEvent?.({
          taskType: 'orchestratorCycle',
          symbol: cp.symbol || null,
          status: 'ERROR',
          message: `Expired mid-cycle checkpoint @ ${cp.lastNode}`,
          detail: `Interrupted run ${runId} aged ${Math.round(age / 1000)}s — skipped blind replay`,
          meta: { runId, lastNode: cp.lastNode, recovered: true }
        })
      }
    }
    this._persistCheckpointSnapshot()
  }

  _persistCheckpointSnapshot() {
    if (!this.store?.saveOrchestratorCheckpoint) return
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    const executedKeys = {}
    for (const [k, ts] of this._executedKeys.entries()) {
      if (ts >= cutoff) executedKeys[k] = ts
    }
    this.store.saveOrchestratorCheckpoint({
      executedKeys,
      inFlight: { ...this._activeCycles },
      updatedAt: new Date().toISOString()
    })
  }

  hasExecutedKey(key) {
    if (!key) return false
    return this._executedKeys.has(key)
  }

  markExecutedKey(key, nowMs = Date.now()) {
    if (!key) return
    this._executedKeys.set(key, nowMs)
    if (this._executedKeys.size > 200) {
      const oldest = [...this._executedKeys.entries()].sort((a, b) => a[1] - b[1]).slice(0, this._executedKeys.size - 200)
      for (const [k] of oldest) this._executedKeys.delete(k)
    }
    this._persistCheckpointSnapshot()
  }

  registerLoop2Preemptor(cb) {
    this._loop2PreemptCb = typeof cb === 'function' ? cb : null
  }

  setLoop2Running(flag) {
    this._loop2Running = Boolean(flag)
  }

  isLoop1Busy() {
    return this._loop1Count > 0
  }

  preemptLoop2(reason = 'loop1_active') {
    if (!this._loop2Running) return false
    this.stats.preemptions++
    try { this._loop2PreemptCb?.(reason) } catch { /* ignore */ }
    return true
  }

  getStatus() {
    const activeLoop = this._loop1Count > 0
      ? 'LOOP1_ACTIVE'
      : this._loop2Running
        ? 'LOOP2_RESEARCH'
        : 'IDLE'
    return {
      activeLoop,
      loop1ActiveCount: this._loop1Count,
      loop2Running: this._loop2Running,
      stats: { ...this.stats },
      lastCycleBySymbol: { ...this._lastCycleBySymbol },
      recentRuns: this._recentRuns.slice(-20).reverse()
    }
  }

  async runGraph({ graphName = 'loop1_cycle', entryNode, nodes = {}, initialState = {}, ctx = {}, maxSteps = 12, preemptLoop2 = false } = {}) {
    const runId = hexId(6)
    const traceId = hexId(16)
    const rootSpanId = hexId(8)
    const startedMs = Date.now()
    const startedAt = new Date(startedMs).toISOString()

    this._loop1Count++
    if (preemptLoop2) this.preemptLoop2(`loop1_${initialState.symbol || graphName}`)

    let state = {
      ...initialState,
      runId,
      traceId,
      rootSpanId,
      startedAt,
      startedMs,
      stepHistory: []
    }

    this._activeCycles[runId] = {
      symbol: state.symbol || null,
      lastNode: entryNode,
      startedAt,
      updatedAt: startedAt
    }

    let current = entryNode
    let steps = 0
    let fatalError = null
    const pendingChildSpans = []

    try {
      while (current && current !== 'END') {
        steps++
        if (steps > maxSteps) {
          throw new Error(`Graph ${graphName} exceeded maxSteps=${maxSteps} at node=${current}`)
        }
        const def = nodes[current]
        if (!def || typeof def.run !== 'function') {
          throw new Error(`Unknown orchestrator node "${current}" in graph ${graphName}`)
        }
        if (def.preempt || current === 'ai_vet_node' || current === 'execute_node') {
          this.preemptLoop2(`loop1_${state.symbol || graphName}_${current}`)
        }

        const nodeStartMs = Date.now()
        const spanId = hexId(8)
        let patch = null
        let nodeErr = null

        try {
          const timeoutMs = Number(def.timeoutMs) || Number(this.config.orchestrator?.nodeTimeoutMs) || 35_000
          patch = await withTimeout(
            Promise.resolve(def.run(state, { ...ctx, traceId, rootSpanId, spanId, orchestrator: this })),
            timeoutMs,
            current
          )
        } catch (err) {
          nodeErr = err
          this.stats.nodeErrors++
        }

        const nodeLatencyMs = Math.max(1, Date.now() - nodeStartMs)
        const nextNode = nodeErr ? (def.onError || 'END') : (patch?._next || def.defaultNext || 'END')

        if (patch && typeof patch === 'object') {
          const { _next, ...cleanPatch } = patch
          state = { ...state, ...cleanPatch }
        }

        const stepRecord = {
          node: current,
          taskType: def.taskType || current,
          spanId,
          status: nodeErr ? 'ERROR' : (patch?._spanStatus || 'OK'),
          latencyMs: nodeLatencyMs,
          next: nextNode,
          summary: patch?._summary || (nodeErr ? nodeErr.message : ''),
          error: nodeErr ? nodeErr.message : null
        }
        state.stepHistory = [...state.stepHistory, stepRecord]

        if (def.trace !== false && this.tracer?.appendEvent && (!def.traceOnlyWhen || def.traceOnlyWhen(state, stepRecord))) {
          pendingChildSpans.push({
            taskType: def.taskType || current,
            symbol: state.symbol || null,
            evalBarTime: state.evalBarTime || null,
            traceId,
            spanId,
            parentSpanId: rootSpanId,
            ts: new Date().toISOString(),
            status: nodeErr ? 'ERROR' : 'OK',
            latencyMs: nodeLatencyMs,
            message: `${current}${state.symbol ? ` [${state.symbol}]` : ''} -> ${nextNode}`,
            detail: stepRecord.summary || (nodeErr ? nodeErr.message : 'ok'),
            error: nodeErr ? nodeErr.message : null,
            meta: patch?._traceMeta || { node: current, next: nextNode }
          })
        }

        this._activeCycles[runId] = {
          symbol: state.symbol || null,
          lastNode: current,
          startedAt,
          updatedAt: new Date().toISOString()
        }
        if (def.checkpoint) this._persistCheckpointSnapshot()

        if (nodeErr && !def.onError) {
          fatalError = nodeErr
          break
        }
        current = nextNode
      }
    } finally {
      delete this._activeCycles[runId]
      this._persistCheckpointSnapshot()
      this._loop1Count = Math.max(0, this._loop1Count - 1)
    }

    const totalLatencyMs = Math.max(1, Date.now() - startedMs)
    this.stats.cyclesTotal++
    if (state.ai?.status === 'STANDBY') this.stats.aiSkippedStandby++
    if (state.ai?.invoked) this.stats.aiInvoked++
    if (state.execution?.action === 'ENTER') this.stats.entriesExecuted++
    if (state.execution?.action === 'EXIT') this.stats.exitsExecuted++
    if (state.execution?.action === 'STALE_ABORT') this.stats.staleAborts++
    if (state.execution?.action === 'IDEMPOTENCY_SKIP') this.stats.idempotencySkips++

    const summary = {
      runId,
      traceId,
      rootSpanId,
      graphName,
      symbol: state.symbol || null,
      focused: Boolean(state.focused),
      status: fatalError ? 'ERROR' : 'OK',
      error: fatalError ? fatalError.message : null,
      latencyMs: totalLatencyMs,
      action: state.execution?.action || 'NONE',
      aiStatus: state.ai?.status || 'NONE',
      aiVerdict: state.ai?.verdict || null,
      steps: state.stepHistory.map((s) => ({
        node: s.node,
        status: s.status,
        latencyMs: s.latencyMs,
        next: s.next,
        summary: s.summary
      })),
      finishedAt: new Date().toISOString()
    }

    if (state.symbol) this._lastCycleBySymbol[state.symbol] = summary
    // Record compact trace history only for meaningful cycles (AI call, entry, exit, stale abort, error)
    const isInteresting = Boolean(
      fatalError ||
      state.ai?.invoked ||
      ['ENTER', 'EXIT', 'BLOCKED', 'STALE_ABORT', 'IDEMPOTENCY_SKIP'].includes(state.execution?.action)
    )
    if (isInteresting) {
      for (const cs of pendingChildSpans) {
        this.tracer?.appendEvent?.(cs)
      }
      this._recentRuns.push(summary)
      if (this._recentRuns.length > 60) this._recentRuns.splice(0, this._recentRuns.length - 60)
      this.tracer?.appendEvent?.({
        taskType: 'orchestratorCycle',
        symbol: state.symbol || null,
        evalBarTime: state.evalBarTime || null,
        traceId,
        spanId: rootSpanId,
        status: fatalError ? 'ERROR' : 'OK',
        latencyMs: totalLatencyMs,
        message: `${graphName} ${state.symbol || ''} [${summary.action}] (${summary.steps.map((s) => s.node).join(' -> ')})`,
        detail: `AI=${summary.aiStatus}${summary.aiVerdict ? `/${summary.aiVerdict}` : ''} · ${totalLatencyMs}ms`,
        error: fatalError ? fatalError.message : null,
        meta: { runId, steps: summary.steps }
      })
    } else {
      // Keep last few fast standby runs too in UI memory without polluting disk JSONL traces
      this._recentRuns.push(summary)
      if (this._recentRuns.length > 60) this._recentRuns.splice(0, this._recentRuns.length - 60)
    }

    return { state, summary, fatalError }
  }
}
