// Local 10-day rolling JSONL LLM trace store + OpenInference OTLP exporter
// for Arize Phoenix (localhost:6006). Zero cloud uploads, bounded disk usage.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'

const DAY_MS = 24 * 60 * 60 * 1000

export function scrubSecrets(text) {
  return String(text ?? '')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1***')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, 'AIza***')
    .replace(/\bnvapi-[0-9A-Za-z_-]{10,}\b/g, 'nvapi-***')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{10,}\b/gi, 'Bearer ***')
    .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '***:***')
}

function toNanoStr(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : (Date.parse(isoOrMs || '') || Date.now())
  return `${BigInt(Math.max(0, Math.trunc(ms))) * 1000000n}`
}

function hexId(bytes) {
  return crypto.randomBytes(bytes).toString('hex')
}

function attrStr(key, val) {
  return { key, value: { stringValue: String(val ?? '') } }
}

function attrInt(key, val) {
  return { key, value: { intValue: String(Math.trunc(Number(val) || 0)) } }
}

// Minimal zero-dependency OTLP/HTTP protobuf encoder for ExportTraceServiceRequest
function pbVarint(n) {
  let v = BigInt(n)
  const out = []
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}
function pbFieldBytes(num, buf) {
  if (!buf || !buf.length) return Buffer.alloc(0)
  return Buffer.concat([pbVarint((num << 3) | 2), pbVarint(buf.length), buf])
}
function pbFieldStr(num, str) {
  const s = String(str ?? '')
  return s ? pbFieldBytes(num, Buffer.from(s, 'utf8')) : Buffer.alloc(0)
}
function pbFieldVarint(num, val) {
  return Buffer.concat([pbVarint((num << 3) | 0), pbVarint(val)])
}
function pbFieldFixed64(num, nanoStr) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(nanoStr || '0'))
  return Buffer.concat([pbVarint((num << 3) | 1), b])
}
function pbKeyValue(kv) {
  const valBuf = kv.value?.intValue !== undefined
    ? pbFieldVarint(3, BigInt(kv.value.intValue))
    : pbFieldStr(1, kv.value?.stringValue ?? '')
  return Buffer.concat([pbFieldStr(1, kv.key), pbFieldBytes(2, valBuf)])
}
function pbEncodeExport(otlpObj) {
  const rsList = (otlpObj.resourceSpans || []).map((rs) => {
    const resBuf = Buffer.concat((rs.resource?.attributes || []).map((a) => pbFieldBytes(1, pbKeyValue(a))))
    const ssList = (rs.scopeSpans || []).map((ss) => {
      const scopeBuf = Buffer.concat([pbFieldStr(1, ss.scope?.name), pbFieldStr(2, ss.scope?.version)])
      const spanBufs = (ss.spans || []).map((sp) => Buffer.concat([
        pbFieldBytes(1, Buffer.from(sp.traceId, 'hex')),
        pbFieldBytes(2, Buffer.from(sp.spanId, 'hex')),
        sp.parentSpanId ? pbFieldBytes(4, Buffer.from(sp.parentSpanId, 'hex')) : Buffer.alloc(0),
        pbFieldStr(5, sp.name),
        pbFieldVarint(6, sp.kind || 3),
        pbFieldFixed64(7, sp.startTimeUnixNano),
        pbFieldFixed64(8, sp.endTimeUnixNano),
        ...(sp.attributes || []).map((a) => pbFieldBytes(9, pbKeyValue(a))),
        pbFieldBytes(15, Buffer.concat([
          pbFieldStr(2, sp.status?.message),
          pbFieldVarint(3, sp.status?.code ?? 1)
        ]))
      ]))
      return pbFieldBytes(2, Buffer.concat([pbFieldBytes(1, scopeBuf), ...spanBufs.map((b) => pbFieldBytes(2, b))]))
    })
    return pbFieldBytes(1, Buffer.concat([pbFieldBytes(1, resBuf), ...ssList]))
  })
  return Buffer.concat(rsList)
}

function spanKindFor(taskType) {
  if (['analyzeSetup', 'reviewClosedTrade', 'askCopilot', 'researchCoach', 'llm'].includes(taskType)) return 'LLM'
  if (['entrySkip', 'learnAdapt', 'shadowOutcome', 'nodeRisk', 'nodeManageOpen'].includes(taskType)) return 'GUARDRAIL'
  if (['nodeMarket'].includes(taskType)) return 'TOOL'
  if (['orchestratorCycle', 'nodeExecute', 'researchCycle', 'tradeEntry', 'tradeExit', 'tradeOutcome', 'tradeTrail', 'rotation', 'armedSetup'].includes(taskType)) return 'AGENT'
  return 'CHAIN'
}

function normHex(val, bytes) {
  const clean = String(val || '').replace(/[^0-9a-f]/gi, '').toLowerCase()
  const len = bytes * 2
  if (!clean) return ''
  return clean.length >= len ? clean.slice(0, len) : clean.padStart(len, '0')
}

export class LlmTraceStore {
  constructor(filePath, { retentionDays = 10, maxBytes = 25 * 1024 * 1024, collectorUrl = '' } = {}) {
    this.file = filePath
    this.retentionDays = Math.max(1, Number(retentionDays) || 10)
    this.maxBytes = Math.max(256 * 1024, Number(maxBytes) || 25 * 1024 * 1024)
    this.collectorUrl = String(collectorUrl || '').trim()
    this._writesSincePrune = 0
    this._lastPrunedAt = 0
    this._inFlightPushes = 0
    this.lastPushAt = null
    this.lastPushError = null
    this.prune(this.retentionDays)
  }

  setCollectorUrl(url) {
    this.collectorUrl = String(url || '').trim()
  }

  getStats() {
    return {
      retentionDays: this.retentionDays,
      collectorUrl: this.collectorUrl || null,
      lastPushAt: this.lastPushAt,
      lastPushError: this.lastPushError,
      count10d: this._readAll().length
    }
  }

  async pushTraces(traces = []) {
    if (!this.collectorUrl || !traces.length) return { ok: false, skipped: true }
    if (this._inFlightPushes >= 20) return { ok: false, error: 'push queue busy' }
    this._inFlightPushes++
    try {
      const body = this.toOtlpProtobuf(traces)
      const res = await fetch(this.collectorUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-protobuf' },
        body,
        signal: AbortSignal.timeout(2500)
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      this.lastPushAt = new Date().toISOString()
      this.lastPushError = null
      return { ok: true, pushed: traces.length }
    } catch (err) {
      this.lastPushError = String(err?.message || err).slice(0, 140)
      return { ok: false, error: this.lastPushError }
    } finally {
      this._inFlightPushes = Math.max(0, this._inFlightPushes - 1)
    }
  }

  _readAll() {
    if (!existsSync(this.file)) return []
    try {
      const text = readFileSync(this.file, 'utf8')
      const out = []
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        try { out.push(JSON.parse(line)) } catch { /* skip corrupt tail line */ }
      }
      return out
    } catch {
      return []
    }
  }

  _rewrite(rows) {
    const dir = path.dirname(this.file)
    if (dir) mkdirSync(dir, { recursive: true })
    const tmp = `${this.file}.tmp`
    const body = rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : ''
    writeFileSync(tmp, body)
    renameSync(tmp, this.file)
  }

  append(entry = {}) {
    const nowIso = new Date().toISOString()
    const id = entry.id || hexId(8)
    const record = {
      id,
      traceId: normHex(entry.traceId, 16) || null,
      spanId: normHex(entry.spanId, 8) || null,
      parentSpanId: normHex(entry.parentSpanId, 8) || null,
      ts: entry.ts || nowIso,
      ts: entry.ts || nowIso,
      taskType: entry.taskType || 'llm',
      symbol: entry.symbol || null,
      evalBarTime: entry.evalBarTime || null,
      provider: entry.provider || 'ollama',
      model: entry.model || '',
      fallbackFrom: entry.fallbackFrom || null,
      status: entry.status || 'OK',
      latencyMs: Math.max(0, Math.round(Number(entry.latencyMs) || 0)),
      promptTokens: Number.isFinite(Number(entry.promptTokens)) ? Number(entry.promptTokens) : null,
      completionTokens: Number.isFinite(Number(entry.completionTokens)) ? Number(entry.completionTokens) : null,
      system: scrubSecrets(entry.system || '').slice(0, 2000),
      user: scrubSecrets(entry.user || '').slice(0, 4000),
      rawResponse: scrubSecrets(entry.rawResponse || '').slice(0, 4000),
      parsed: entry.parsed ?? null,
      error: entry.error ? scrubSecrets(entry.error).slice(0, 500) : null,
      meta: entry.meta || null
    }
    try {
      const dir = path.dirname(this.file)
      if (dir) mkdirSync(dir, { recursive: true })
      appendFileSync(this.file, `${JSON.stringify(record)}\n`)
      this._writesSincePrune++
      if (this._writesSincePrune >= 100 || Date.now() - this._lastPrunedAt > 60 * 60 * 1000) {
        this.prune(this.retentionDays)
      }
      if (this.collectorUrl) {
        this.pushTraces([record]).catch(() => {})
      }
    } catch { /* never break trading loop */ }
    return record
  }

  appendEvent({ taskType = 'event', symbol = null, status = 'OK', message = '', detail = '', error = null, evalBarTime = null, meta = null, traceId = null, spanId = null, parentSpanId = null, latencyMs = 1, ts = null } = {}) {
    return this.append({
      taskType,
      symbol,
      evalBarTime,
      traceId,
      spanId,
      parentSpanId,
      ...(ts ? { ts } : {}),
      provider: 'agent',
      model: taskType,
      status,
      latencyMs,
      user: message,
      rawResponse: detail,
      error,
      meta
    })
  }

  prune(days = this.retentionDays, nowMs = Date.now()) {
    this._writesSincePrune = 0
    this._lastPrunedAt = nowMs
    if (!existsSync(this.file)) return { removed: 0, remaining: 0 }
    const rows = this._readAll()
    const d = Number(days)
    if (d <= 0) {
      this._rewrite([])
      return { removed: rows.length, remaining: 0 }
    }
    const cutoff = nowMs - d * DAY_MS
    let kept = rows.filter((r) => {
      const t = Date.parse(r.ts || 0)
      return !Number.isFinite(t) || t >= cutoff
    })
    let overSize = false
    try {
      overSize = statSync(this.file).size > this.maxBytes
    } catch {}
    if (overSize && kept.length > 500) {
      kept = kept.slice(-Math.floor(kept.length * 0.7))
    }
    const removed = rows.length - kept.length
    if (removed > 0 || overSize) this._rewrite(kept)
    return { removed, remaining: kept.length }
  }

  query({ days = this.retentionDays, limit = 200, symbol = '', status = '', taskType = '', since = '' } = {}) {
    const cutoff = Number(days) > 0 ? Date.now() - Number(days) * DAY_MS : 0
    const sinceMs = since ? Date.parse(since) : 0
    const sym = String(symbol || '').trim().toUpperCase()
    const st = String(status || '').trim().toUpperCase()
    const tt = String(taskType || '').trim()
    const rows = this._readAll().filter((r) => {
      const t = Date.parse(r.ts || 0) || 0
      if (cutoff && t < cutoff) return false
      if (sinceMs && t <= sinceMs) return false
      if (sym && String(r.symbol || '').toUpperCase() !== sym) return false
      if (st && String(r.status || '').toUpperCase() !== st) return false
      if (tt && r.taskType !== tt) return false
      return true
    })
    const lim = Math.max(1, Math.min(2000, Number(limit) || 200))
    return rows.slice(-lim)
  }

  toOtlpExport(traces = []) {
    const spans = traces.map((t) => {
      const endMs = Date.parse(t.ts || '') || Date.now()
      const startMs = Math.max(0, endMs - (Number(t.latencyMs) || 1))
      const traceId = normHex(t.traceId, 16) || normHex(t.id, 16) || hexId(16)
      const spanId = normHex(t.spanId, 8) || normHex(t.id, 8) || hexId(8)
      const parentSpanId = normHex(t.parentSpanId, 8) || undefined
      const pt = Number(t.promptTokens) || 0
      const ct = Number(t.completionTokens) || 0
      const attrs = [
        attrStr('openinference.span.kind', spanKindFor(t.taskType)),
        attrStr('llm.model_name', t.model || 'unknown'),
        attrStr('llm.provider', t.provider || 'ollama'),
        attrStr('llm.system', t.provider || 'ollama'),
        attrStr('llm.input_messages.0.message.role', 'system'),
        attrStr('llm.input_messages.0.message.content', t.system || ''),
        attrStr('llm.input_messages.1.message.role', 'user'),
        attrStr('llm.input_messages.1.message.content', t.user || ''),
        attrStr('llm.output_messages.0.message.role', 'assistant'),
        attrStr('llm.output_messages.0.message.content', t.rawResponse || t.error || ''),
        attrStr('input.value', `${t.system ? `[system] ${t.system}\n` : ''}${t.user || ''}`),
        attrStr('output.value', t.rawResponse || t.error || ''),
        attrStr('trading.task_type', t.taskType || 'llm'),
        attrStr('trading.symbol', t.symbol || ''),
        attrStr('trading.status', t.status || 'OK')
      ]
      if (t.fallbackFrom) attrs.push(attrStr('trading.fallback_from', t.fallbackFrom))
      if (t.evalBarTime) attrs.push(attrStr('trading.eval_bar_time', t.evalBarTime))
      if (t.meta) attrs.push(attrStr('metadata', JSON.stringify(t.meta)))
      if (pt > 0 || ct > 0) {
        attrs.push(attrInt('llm.token_count.prompt', pt))
        attrs.push(attrInt('llm.token_count.completion', ct))
        attrs.push(attrInt('llm.token_count.total', pt + ct))
      }
      return {
        traceId,
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name: `${t.taskType || 'llm'}${t.symbol ? `.${t.symbol}` : ''}`,
        kind: 3, // SPAN_KIND_CLIENT
        startTimeUnixNano: toNanoStr(startMs),
        endTimeUnixNano: toNanoStr(endMs),
        attributes: attrs,
        status: t.status === 'ERROR'
          ? { code: 2, message: t.error || 'LLM error' }
          : { code: 1 }
      }
    })
    return {
      resourceSpans: [{
        resource: {
          attributes: [
            attrStr('service.name', 'trading-agent'),
            attrStr('openinference.project.name', 'trading-agent')
          ]
        },
        scopeSpans: [{
          scope: { name: 'trading-agents.llm', version: '1.0.0' },
          spans
        }]
      }]
    }
  }

  toOtlpProtobuf(traces = []) {
    return pbEncodeExport(this.toOtlpExport(traces))
  }
}
