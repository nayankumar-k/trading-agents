// Local Ollama AI Analyst & Co-Pilot (single model: qwen3.5:4b).
// Optimized for low-latency CPU inference: ultra-compact single-line prompt,
// minimal JSON output ({ v: 'A'|'C'|'V', r: '<short reason>', ruleRef }),
// num_ctx=512, serial request queue, closed-loop Playbook memory, and startup pre-warming.
import { buildCompactMemoryContext, extractPatternCode, parseNearestBarrierAtr } from './learner.js'
import { candleAnatomy } from './patterns.js'

const ANALYST_SCHEMA = {
  type: 'object',
  properties: {
    v: { type: 'string', enum: ['A', 'C', 'V'] },
    r: { type: 'string' },
    ruleRef: { type: 'string' },
    invalidation: { type: 'string' }
  },
  required: ['v', 'r']
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    aiReview: { type: 'string' },
    tag: { type: 'string' },
    avoidanceRule: { type: 'string' }
  },
  required: ['aiReview', 'tag', 'avoidanceRule']
}

function num(v, d = 2) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(d) : '-'
}

// Conservative market-data token estimator (Tauric budget heuristic: ~2 chars/token for digits & tables).
export function estimateDenseTokens(text, charsPerToken = 2) {
  const len = String(text ?? '').length
  return Math.ceil(len / Math.max(1, Number(charsPerToken) || 2))
}

// Preserve high-priority directive lines (PAT/PLAN/MEM/Q) if a packet approaches Ollama's numCtx limit.
export function fitPromptToBudget({ system = '', user = '', numCtx = 768, maxOutputTokens = 160, marginTokens = 28 } = {}) {
  const sysTok = estimateDenseTokens(system)
  const availTokens = Math.max(80, Number(numCtx) - Number(maxOutputTokens) - Number(marginTokens) - sysTok)
  const maxUserChars = availTokens * 2
  const rawUser = String(user ?? '')
  if (rawUser.length <= maxUserChars) {
    return { user: rawUser, trimmed: false, estimatedTokens: sysTok + estimateDenseTokens(rawUser) + maxOutputTokens }
  }
  const lines = rawUser.split('\n')
  if (lines.length <= 2) {
    const sliced = rawUser.slice(0, maxUserChars)
    return { user: sliced, trimmed: true, estimatedTokens: sysTok + estimateDenseTokens(sliced) + maxOutputTokens }
  }
  // Keep first line (live telemetry) and bottom lines (MEM/HIST/Q), eliding middle supplementary lines first.
  const keepIndices = new Set([0])
  for (let i = 1; i < lines.length; i++) {
    if (/^(PAT:|PLAN:|MEM:|Q:)/.test(lines[i])) keepIndices.add(i)
  }
  const optional = lines.map((l, i) => ({ l, i })).filter((x) => !keepIndices.has(x.i))
  const working = [...lines]
  for (const opt of optional) {
    if (working.join('\n').length <= maxUserChars) break
    working[opt.i] = null
  }
  let packed = working.filter((x) => x !== null).join('\n')
  if (packed.length > maxUserChars) packed = packed.slice(0, maxUserChars)
  return { user: packed, trimmed: true, estimatedTokens: sysTok + estimateDenseTokens(packed) + maxOutputTokens }
}

export function buildMarketPacket({
  symbol,
  currency = 'INR',
  rows = [],
  decision = null,
  position = null,
  keyLevels = null,
  supplyDemandZones = [],
  adaptive = null,
  expectedProfitInr = null,
  expectedLossInr = null,
  journalHistory = [],
  playbookRules = []
}) {
  const last5 = rows.slice(-5).map((b) => {
    const an = candleAnatomy(b, Number(b.atr) || Number(rows[rows.length - 1]?.atr))
    return an ? `${an.dir}(b${an.bodyPct}%pos${an.closePosPct}%)` : (Number(b.close) >= Number(b.open) ? 'G' : 'R')
  }).join('->')
  const last = rows[rows.length - 1] || {}
  const px = Number(last.close)
  const atr = Number(last.atr)
  const curAn = candleAnatomy(last, atr)
  const anatomyStr = curAn
    ? `cur[b=${curAn.bodyPct}% wU=${curAn.upperWickPct}% wL=${curAn.lowerWickPct}% pos=${curAn.closePosPct}%${curAn.rangeAtr != null ? ` r=${curAn.rangeAtr}ATR` : ''}]`
    : ''
  const str = decision?.structure || null
  const dirBias = decision?.directionBias || 'neutral'
  const swingInv = dirBias === 'short' ? str?.lastSwingHigh : str?.lastSwingLow
  const strLine = str
    ? `STR:${str.bias}${str.event && str.event !== 'NONE' ? `/${str.event}` : ''}${swingInv != null ? ` inv=${num(swingInv)}` : ''}`
    : ''
  const weakChecks = (decision?.checks || []).filter((c) => !c.passed).slice(0, 2).map((c) => c.id).join(',')
  const atrPctStr = Number.isFinite(Number(last.atrPctRank)) ? `ATR%=${Math.round(Number(last.atrPctRank))}` : ''
  const patternObj = decision?.detectedPattern || decision?.armedSetup || null
  const pattern = patternObj?.pattern || extractPatternCode({ entryThesis: decision?.summary })
  const stage = decision?.entry ? 'CONFIRMED' : decision?.armedSetup ? 'ARMED' : patternObj ? 'FORMING' : 'SCAN'
  const lvlText = decision?.entry?.nearestLevel || decision?.checks?.find((c) => c.id === 'levels')?.value || ''
  const { distAtr } = parseNearestBarrierAtr(lvlText)

  // Compute nearest S/D zone distance in ATR for clear LLM spatial context
  let sdSummary = ''
  if (Array.isArray(supplyDemandZones) && supplyDemandZones.length && Number.isFinite(px) && atr > 0) {
    const ranked = supplyDemandZones
      .map((z) => {
        const dist = px < z.low ? (z.low - px) : px > z.high ? (px - z.high) : 0
        return { ...z, distAtr: dist / atr, pos: px < z.low ? 'ahead' : px > z.high ? 'below' : 'inside' }
      })
      .sort((a, b) => a.distAtr - b.distAtr)
    const nz = ranked[0]
    if (nz) sdSummary = `SD:${nz.type}@${num(nz.low)}-${num(nz.high)}(${nz.distAtr.toFixed(2)}ATR ${nz.pos})`
  }

  const plan = decision?.tradePlan || decision?.armedSetup || null
  const sl = plan?.stopLoss ?? null
  const tp = plan?.target2 ?? plan?.target1 ?? null
  const rr = sl != null && tp != null && Number.isFinite(px) && Math.abs(px - sl) > 0
    ? (Math.abs(tp - px) / Math.abs(px - sl)).toFixed(2)
    : null
  const planLine = plan
    ? `PLAN:SL=${num(sl)} TP=${num(tp)}${rr ? ` RR=${rr}x` : ''}` +
      (expectedProfitInr != null ? ` ExpProfit=+₹${Math.round(expectedProfitInr)}` : '') +
      (expectedLossInr != null ? ` Risk=₹${Math.round(expectedLossInr)}` : '')
    : ''

  const vwapRel = Number.isFinite(last.vwap) && Number.isFinite(px) ? (px >= last.vwap ? 'aboveVWAP' : 'belowVWAP') : ''
  const patLine = pattern && pattern !== '*'
    ? `PAT:${pattern}|${stage}${patternObj?.triggerReason ? `|${String(patternObj.triggerReason).slice(0, 60)}` : ''}`
    : `PAT:NONE|${stage}`
  const barrierLine = lvlText ? `BARRIER:${lvlText}` : ''
  const adaptLine = adaptive?.tag && adaptive.tag !== 'NEUTRAL' ? `ADAPT:${adaptive.tag}(${adaptive.reason || ''})` : ''

  const mem = buildCompactMemoryContext({
    symbol,
    direction: decision?.directionBias || 'neutral',
    pattern,
    regime: decision?.regime || '*',
    nearestBarrierDistAtr: distAtr,
    journalHistory,
    playbookRules
  })
  return {
    symbol,
    currency,
    price: Number.isFinite(px) ? px : null,
    quantScore: decision?.score ?? 0,
    quantVerdict: decision?.verdict || 'WAIT',
    directionBias: decision?.directionBias || 'neutral',
    regime: decision?.regime || 'UNKNOWN',
    htf15mTrend: decision?.htf15mTrend || 'neutral',
    htf1hTrend: decision?.htf1hTrend || 'neutral',
    pattern,
    stage,
    playbookVersion: mem.guards.matchingRules.map((r) => `${r.id}:${r.updatedAt}`).join('|'),
    matchingRuleTexts: mem.guards.promptLines,
    compactLine:
      `${symbol} ${String(decision?.directionBias || 'neutral').toUpperCase()} s=${decision?.score ?? 0} ` +
      `px=${num(last.close)} E20=${num(last.ema20)} E50=${num(last.ema50)} ` +
      `ST=${last.supertrendDir === 1 ? 'BULL' : last.supertrendDir === -1 ? 'BEAR' : '-'} ` +
      `ADX=${num(last.adx, 0)} RSI=${num(last.rsi, 0)} ATR=${num(last.atr)}${atrPctStr ? ` ${atrPctStr}` : ''} ` +
      `15m=${decision?.htf15mTrend || '-'} 1h=${decision?.htf1hTrend || '-'} ${vwapRel} ` +
      (keyLevels ? `PDH=${num(keyLevels.pdh)} PDL=${num(keyLevels.pdl)} R1=${num(keyLevels.r1)} S1=${num(keyLevels.s1)} ` : '') +
      `c5=${last5}${anatomyStr ? ` ${anatomyStr}` : ''}` +
      (strLine ? ` ${strLine}` : '') +
      (weakChecks ? ` WEAK=${weakChecks}` : '') +
      (position ? ` open=${position.status}@${num(position.entryPrice)}` : '') +
      `\n${patLine}` +
      (planLine ? ` | ${planLine}` : '') +
      (barrierLine || sdSummary ? `\n${[barrierLine, sdSummary].filter(Boolean).join(' | ')}` : '') +
      (adaptLine ? `\n${adaptLine}` : '') +
      (mem.histLine ? `\n${mem.histLine}` : '') +
      (mem.memLine ? `\n${mem.memLine}` : '')
  }
}

export const DEFAULT_NVIDIA_MODELS = [
  'thinkingmachines/inkling-2-mini',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'meta/llama-3.3-70b-instruct',
  'qwen/qwen2.5-72b-instruct',
  'deepseek-ai/deepseek-r1'
]

function normalizeProviderName(p) {
  const s = String(p || '').trim().toLowerCase()
  if (s === 'hermes' || s === 'nim' || s === 'nvidia-nim' || s === 'nvidia_nim') return 'nvidia'
  if (s === 'nvidia' || s === 'gemini' || s === 'ollama' || s === 'auto') return s
  return ''
}

function stripReasoningAndFences(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
}

function parseJsonReply(content, modelLabel) {
  const cleaned = stripReasoningAndFences(content)
  try {
    return JSON.parse(cleaned)
  } catch {
    const m = /\{[\s\S]*\}/.exec(cleaned)
    if (!m) throw new Error(`invalid JSON from ${modelLabel}`)
    return JSON.parse(m[0])
  }
}

export class OllamaAnalyst {
  constructor(config, store, tracer = null) {
    this.config = config
    this.store = store
    this.tracer = tracer
    this.cache = new Map()
    this.lastHealth = { ok: false, models: [], checkedAt: 0, error: null }
    this._queue = Promise.resolve()
  }

  get cfg() {
    return this.config.ai || {}
  }

  get baseUrl() {
    return String(process.env.OLLAMA_BASE_URL || this.cfg.baseUrl || 'http://127.0.0.1:11434').replace('://localhost:', '://127.0.0.1:').replace(/\/$/, '')
  }

  get provider() {
    const rt = this.store?.getRuntime?.() || {}
    return normalizeProviderName(rt.aiProvider || process.env.AI_PROVIDER || this.cfg.provider) || 'ollama'
  }

  get model() {
    return this.store?.getRuntime?.()?.aiModel || process.env.OLLAMA_MODEL || this.cfg.model || 'qwen3.5:4b'
  }

  get mode() {
    return this.store?.getRuntime?.()?.aiMode || this.cfg.mode || 'VETO_ACTIVE'
  }

  get nvidiaBaseUrl() {
    return String(this.store?.getRuntime?.()?.nvidiaBaseUrl || process.env.NVIDIA_BASE_URL || this.cfg.nvidiaBaseUrl || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
  }

  get nvidiaKey() {
    return String(this.store?.getRuntime?.()?.nvidiaApiKey || process.env[this.cfg.nvidiaKeyEnv || 'NVIDIA_API_KEY'] || this.cfg.nvidiaApiKey || '').trim()
  }

  get nvidiaModel() {
    return this.store?.getRuntime?.()?.nvidiaModel || process.env.NVIDIA_MODEL || this.cfg.nvidiaModel || 'thinkingmachines/inkling-2-mini'
  }

  get cloudTimeoutMs() {
    const rt = Number(this.store?.getRuntime?.()?.nvidiaTimeoutMs)
    if (rt >= 5000) return rt
    const cfg = Number(this.cfg.nvidiaTimeoutMs)
    if (cfg >= 5000) return cfg
    return Math.max(Number(this.cfg.timeoutMs) || 35000, 35000)
  }

  get geminiKey() {
    return String(this.store?.getRuntime?.()?.geminiApiKey || process.env[this.cfg.geminiKeyEnv || 'GEMINI_API_KEY'] || this.cfg.geminiApiKey || '').trim()
  }

  get geminiModel() {
    const m = this.store?.getRuntime?.()?.geminiModel || this.cfg.geminiModel || 'gemini-3.6-flash'
    return m === 'gemini-2.5-flash' ? 'gemini-3.6-flash' : m
  }

  get effectivePrimary() {
    const p = this.provider
    if (p === 'nvidia' || p === 'gemini' || p === 'ollama') return p
    return this.nvidiaKey ? 'nvidia' : 'ollama'
  }

  get activeModel() {
    const p = this.effectivePrimary
    if (p === 'nvidia') return this.nvidiaModel
    if (p === 'gemini') return this.geminiModel
    return this.model
  }

  getConfigSummary() {
    return {
      provider: this.provider,
      effectivePrimary: this.effectivePrimary,
      model: this.model,
      activeModel: this.activeModel,
      mode: this.mode,
      nvidiaBaseUrl: this.nvidiaBaseUrl,
      nvidiaModel: this.nvidiaModel,
      nvidiaTimeoutMs: this.cloudTimeoutMs,
      hasNvidiaKey: Boolean(this.nvidiaKey),
      hasGeminiKey: Boolean(this.geminiKey),
      geminiModel: this.geminiModel,
      defaultNvidiaModels: DEFAULT_NVIDIA_MODELS
    }
  }

  setConfig(patch = {}) {
    const safePatch = { ...patch }
    delete safePatch.nvidiaApiKey
    delete safePatch.geminiApiKey
    this.config.ai = { ...(this.config.ai || {}), ...safePatch }

    if (patch.provider !== undefined) {
      const norm = normalizeProviderName(patch.provider) || 'auto'
      this.store?.setRuntime?.({ aiProvider: norm })
      this.cache.clear()
    }
    if (patch.mode) this.store?.setRuntime?.({ aiMode: String(patch.mode).trim() })
    if (patch.model) {
      this.store?.setRuntime?.({ aiModel: String(patch.model).trim() })
      this.cache.clear()
    }
    if (patch.nvidiaApiKey !== undefined) {
      const k = String(patch.nvidiaApiKey || '').trim()
      const rtPatch = { nvidiaApiKey: k }
      // Auto-switch primary to Hermes NVIDIA NIM when a fresh key is saved and no explicit provider was passed
      if (k && patch.provider === undefined && (this.provider === 'ollama' || this.provider === 'auto')) {
        rtPatch.aiProvider = 'nvidia'
      }
      this.store?.setRuntime?.(rtPatch)
      this.cache.clear()
    }
    if (patch.nvidiaModel) {
      this.store?.setRuntime?.({ nvidiaModel: String(patch.nvidiaModel).trim() })
      this.cache.clear()
    }
    if (patch.nvidiaBaseUrl) {
      this.store?.setRuntime?.({ nvidiaBaseUrl: String(patch.nvidiaBaseUrl).trim() })
      this.cache.clear()
    }
    if (patch.nvidiaTimeoutMs !== undefined && Number(patch.nvidiaTimeoutMs) >= 5000) {
      this.store?.setRuntime?.({ nvidiaTimeoutMs: Number(patch.nvidiaTimeoutMs) })
    }
    if (patch.geminiApiKey !== undefined) {
      this.store?.setRuntime?.({ geminiApiKey: String(patch.geminiApiKey || '').trim() })
      this.cache.clear()
    }
    if (patch.geminiModel) {
      this.store?.setRuntime?.({ geminiModel: String(patch.geminiModel).trim() })
      this.cache.clear()
    }
    this.lastHealth.checkedAt = 0
    this.store?.log(`AI: config updated primary=${this.effectivePrimary} model=${this.activeModel} mode=${this.mode}${this.geminiKey ? ` secondary=gemini:${this.geminiModel}` : ''}`)
    return { ...this.cfg, ...this.getConfigSummary() }
  }

  warmUp() {
    if (this.mode === 'OFF') return
    if (this.effectivePrimary !== 'ollama') return
    this._enqueue(() =>
      fetch(`${this.baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, prompt: '', keep_alive: this.cfg.keepAlive || '60m', options: { num_ctx: 512 } }),
        signal: AbortSignal.timeout(45000)
      }).catch(() => {})
    )
  }

  _enqueue(fn) {
    const p = this._queue.then(fn, fn)
    this._queue = p.catch(() => {})
    return p
  }

  async checkHealth(force = false) {
    if (!force && Date.now() - this.lastHealth.checkedAt < 20_000) {
      return this.lastHealth
    }
    const primary = this.effectivePrimary
    const baseSummary = this.getConfigSummary()
    if (primary === 'nvidia') {
      if (!this.nvidiaKey) {
        this.lastHealth = {
          ...baseSummary,
          ok: Boolean(this.geminiKey),
          provider: this.geminiKey ? 'gemini' : 'nvidia',
          fallbackActive: Boolean(this.geminiKey),
          models: DEFAULT_NVIDIA_MODELS.map((name) => ({ name, param: 'NIM', quant: 'CLOUD' })),
          activeModel: this.geminiKey ? this.geminiModel : this.nvidiaModel,
          checkedAt: Date.now(),
          error: this.geminiKey ? 'NVIDIA NIM key missing — using Gemini secondary' : 'NVIDIA NIM API key not configured'
        }
        return this.lastHealth
      }
      try {
        const res = await fetch(`${this.nvidiaBaseUrl}/models`, {
          headers: { Authorization: `Bearer ${this.nvidiaKey}` },
          signal: AbortSignal.timeout(6000)
        })
        if (!res.ok) throw new Error(`NIM HTTP ${res.status}`)
        const json = await res.json().catch(() => ({}))
        const fetchedIds = (json?.data || []).map((m) => m.id).filter(Boolean)
        this._liveNimModels = fetchedIds
        const matching = fetchedIds.filter((id) => /inkling|nemotron|llama|qwen|deepseek|mistral|gemma/i.test(id) && !/embed|rerank|guard|safety|reward|whisper|parakeet|tts/i.test(id))
        const curated = [...new Set([this.nvidiaModel, ...matching.slice(0, 30), ...DEFAULT_NVIDIA_MODELS])]
        this.lastHealth = {
          ...baseSummary,
          ok: true,
          provider: 'nvidia',
          models: curated.map((name) => ({ name, param: 'NIM', quant: 'CLOUD' })),
          activeModel: this.nvidiaModel,
          checkedAt: Date.now(),
          error: null
        }
      } catch (e) {
        this.lastHealth = {
          ...baseSummary,
          ok: Boolean(this.geminiKey),
          provider: this.geminiKey ? 'gemini' : 'nvidia',
          fallbackActive: Boolean(this.geminiKey),
          models: DEFAULT_NVIDIA_MODELS.map((name) => ({ name, param: 'NIM', quant: 'CLOUD' })),
          activeModel: this.geminiKey ? this.geminiModel : this.nvidiaModel,
          checkedAt: Date.now(),
          error: `NVIDIA NIM check failed (${e.message})${this.geminiKey ? ' — Gemini secondary ready' : ''}`
        }
      }
      return this.lastHealth
    }

    if (primary === 'gemini') {
      this.lastHealth = {
        ...baseSummary,
        ok: Boolean(this.geminiKey),
        provider: 'gemini',
        models: [this.geminiModel, 'gemini-3.6-flash', 'gemini-3.5-flash'].filter((v, i, a) => a.indexOf(v) === i).map((name) => ({ name, param: 'CLOUD', quant: 'GEMINI' })),
        activeModel: this.geminiModel,
        checkedAt: Date.now(),
        error: this.geminiKey ? null : 'Gemini API key not configured'
      }
      return this.lastHealth
    }

    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(3000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      const models = (json.models || []).map((m) => ({
        name: m.name,
        param: m.details?.parameter_size || '',
        quant: m.details?.quantization_level || ''
      }))
      this.lastHealth = { ...baseSummary, ok: true, provider: 'ollama', models, activeModel: this.model, checkedAt: Date.now(), error: null }
    } catch (e) {
      if (this.geminiKey) {
        this.lastHealth = { ...baseSummary, ok: true, provider: 'gemini', fallbackActive: true, models: [], activeModel: this.geminiModel, checkedAt: Date.now(), error: `Ollama offline (${e.message}) — using Gemini` }
      } else {
        this.lastHealth = { ...baseSummary, ok: false, provider: 'ollama', models: [], activeModel: this.model, checkedAt: Date.now(), error: e.message }
      }
    }
    return this.lastHealth
  }

  async _pickFallbackNimModel(failedModel, key) {
    let live = Array.isArray(this._liveNimModels) ? this._liveNimModels : []
    if (!live.length) {
      try {
        const res = await fetch(`${this.nvidiaBaseUrl}/models`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(5000)
        })
        if (res.ok) {
          const j = await res.json().catch(() => ({}))
          live = (j?.data || []).map((m) => m.id).filter(Boolean)
          this._liveNimModels = live
        }
      } catch { /* ignore */ }
    }
    const source = live.length ? live : DEFAULT_NVIDIA_MODELS
    const pool = [...new Set(source)]
      .filter((id) => id && id !== failedModel && !/embed|rerank|guard|safety|reward|vl-|vision|whisper|parakeet|tts/i.test(id))
    return (
      pool.find((id) => /hermes/i.test(id)) ||
      pool.find((id) => /llama-3\.3-70b/i.test(id)) ||
      pool.find((id) => /nemotron.*super|nemotron-3|qwen2\.5-72b|deepseek/i.test(id)) ||
      pool[0] ||
      null
    )
  }

  async _chatNvidia({ system, user, schema, maxTokens = 160 }) {
    const key = this.nvidiaKey
    if (!key) throw new Error('NVIDIA NIM API key not configured')
    let model = this.nvidiaModel
    const t0 = Date.now()
    const timeoutMs = this.cloudTimeoutMs
    const schemaKeys = schema?.properties ? Object.keys(schema.properties).join(', ') : ''
    const sysPrompt = schema
      ? `${system}\nRespond ONLY with a valid JSON object matching keys: ${schemaKeys}. No markdown fences, no commentary.`
      : system

    const makeBody = (targetModel, withFormat, tokenCap) => ({
      model: targetModel,
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: user }
      ],
      temperature: schema ? 0.15 : 0.3,
      max_tokens: tokenCap,
      stream: false,
      ...(withFormat && schema ? { response_format: { type: 'json_object' } } : {})
    })

    let useFormat = Boolean(schema)
    let rotatedModel = false
    let tokenCap = Math.max(1024, Number(maxTokens) * 5)
    let json = null
    let lastErr = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${this.nvidiaBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`
          },
          body: JSON.stringify(makeBody(model, useFormat, tokenCap)),
          signal: AbortSignal.timeout(timeoutMs)
        })
        if (res.ok) {
          const cand = await res.json()
          const msgObj = cand?.choices?.[0]?.message || {}
          const rawStr = Array.isArray(msgObj.content) ? msgObj.content.map((p) => p?.text || '').join('') : msgObj.content
          const stripped = stripReasoningAndFences(rawStr)
          if (!stripped && attempt < 2) {
            tokenCap = Math.min(4096, tokenCap * 2)
            lastErr = new Error(`empty reply from ${model}`)
            continue
          }
          json = cand
          break
        }
        const txt = await res.text().catch(() => '')
        lastErr = new Error(`nvidia ${res.status} (${model}): ${txt.slice(0, 140)}`)
        if (useFormat && (res.status === 400 || res.status === 422) && /response_format|json_object|unsupported/i.test(txt)) {
          useFormat = false
          continue
        }
        if (!rotatedModel && res.status === 404) {
          const alt = await this._pickFallbackNimModel(model, key)
          if (alt) {
            rotatedModel = true
            model = alt
            continue
          }
        }
        if ([429, 500, 502, 503, 504].includes(res.status) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 450))
          continue
        }
        throw lastErr
      } catch (err) {
        lastErr = err
        if (/timeout|abort/i.test(String(err?.name || '') + ' ' + String(err?.message || ''))) break
        if (attempt === 0 && /fetch failed|ECONNRESET|ETIMEDOUT/i.test(String(err?.message || ''))) {
          await new Promise((r) => setTimeout(r, 350))
          continue
        }
        break
      }
    }
    if (!json) throw lastErr || new Error(`NVIDIA NIM request failed (${model})`)

    const msgObj = json?.choices?.[0]?.message || {}
    const rawContent = msgObj.content
    let content = stripReasoningAndFences(Array.isArray(rawContent) ? rawContent.map((p) => p?.text || '').join('') : rawContent)
    if (!content && msgObj.reasoning_content && schema) {
      const m = /\{[\s\S]*\}/.exec(String(msgObj.reasoning_content))
      if (m) content = m[0]
    }
    if (!content) throw new Error(`empty reply from ${model}`)
    const latencyMs = Date.now() - t0
    const usedModel = json?.model || model
    const promptTokens = json?.usage?.prompt_tokens ?? null
    const completionTokens = json?.usage?.completion_tokens ?? null
    if (!schema) {
      return { text: content, rawText: content, latencyMs, usedModel, usedProvider: 'nvidia', promptTokens, completionTokens }
    }
    const parsed = parseJsonReply(content, usedModel)
    return { data: parsed, rawText: content, latencyMs, usedModel, usedProvider: 'nvidia', promptTokens, completionTokens }
  }

  async _chatGemini({ system, user, schema, maxTokens = 85 }) {
    const key = this.geminiKey
    if (!key) throw new Error('Gemini API key not configured')
    const t0 = Date.now()
    const candidates = [...new Set([this.geminiModel, 'gemini-2.5-flash', 'gemini-3.6-flash', 'gemini-3.5-flash'])]
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: Math.max(128, maxTokens * 2),
        ...(schema ? { responseMimeType: 'application/json', responseSchema: schema } : {})
      }
    }

    let model = candidates[0]
    let json = null
    let lastErr = null
    for (const candidate of candidates) {
      model = candidate
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(45000)
        })
        if (res.ok) {
          json = await res.json()
          break
        }
        const txt = await res.text().catch(() => '')
        lastErr = new Error(`gemini ${res.status} (${model}): ${txt.slice(0, 120)}`)
        if (![404, 429, 503].includes(res.status)) throw lastErr
      } catch (err) {
        lastErr = err
        if (!/timeout|404|429|503|abort/i.test(String(err?.name || '') + ' ' + String(err?.message || ''))) throw err
      }
    }
    if (!json) throw lastErr || new Error('Gemini request failed')

    const parts = json?.candidates?.[0]?.content?.parts || []
    const content = String(parts.find((p) => typeof p?.text === 'string' && !p.thought)?.text ?? parts[0]?.text ?? '').trim()
    const latencyMs = Date.now() - t0
    const promptTokens = json?.usageMetadata?.promptTokenCount ?? null
    const completionTokens = json?.usageMetadata?.candidatesTokenCount ?? null
    if (!schema) return { text: content, rawText: content, latencyMs, usedModel: model, usedProvider: 'gemini', promptTokens, completionTokens }
    let parsed
    try {
      parsed = JSON.parse(content)
    } catch {
      const m = /\{[\s\S]*\}/.exec(content)
      if (!m) throw new Error(`invalid JSON from ${model}`)
      parsed = JSON.parse(m[0])
    }
    return { data: parseJsonReply(content, model), rawText: content, latencyMs, usedModel: model, usedProvider: 'gemini', promptTokens, completionTokens }
  }

  _resolveChain(requestedProvider = 'auto') {
    const req = String(requestedProvider || 'auto').trim().toLowerCase()
    if (req === 'nvidia_then_gemini') {
      return ['nvidia', ...(this.geminiKey ? ['gemini'] : [])]
    }
    if (req === 'hermes' || req === 'nim') return ['nvidia']
    if (req === 'nvidia' || req === 'gemini' || req === 'ollama') return [req]
    const primary = this.effectivePrimary
    const chain = [primary]
    if (primary !== 'gemini' && this.geminiKey) chain.push('gemini')
    if (primary === 'gemini' && this.nvidiaKey) chain.push('nvidia')
    return chain
  }

  async _runOllamaWithRetry({ system, user, schema, maxTokens, numCtx }) {
    const t0 = Date.now()
    const timeoutMs = Number(this.cfg.timeoutMs) || 60000
    const budgetFit = fitPromptToBudget({ system, user, numCtx, maxOutputTokens: maxTokens })
    let curUser = budgetFit.user
    let curPredict = maxTokens

    const runOllama = async (predictTokens, userText) => {
      const body = {
        model: this.model,
        stream: false,
        think: false,
        keep_alive: this.cfg.keepAlive || '60m',
        options: { temperature: 0.1, num_ctx: numCtx, num_predict: predictTokens },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userText }
        ]
      }
      if (schema) body.format = schema
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      })
      if (!res.ok) {
        const txt = await res.text().catch(() => '')
        throw new Error(`ollama ${res.status}: ${txt.slice(0, 120)}`)
      }
      const json = await res.json()
      const content = String(json?.message?.content || '').trim()
      const latencyMs = Date.now() - t0
      const promptTokens = json?.prompt_eval_count ?? null
      const completionTokens = json?.eval_count ?? null
      if (!content) throw new Error(`empty reply from ${this.model}`)
      if (!schema) {
        return { text: content, rawText: content, latencyMs, usedModel: this.model, usedProvider: 'ollama', promptTokens, completionTokens }
      }
      return { data: parseJsonReply(content, this.model), rawText: content, latencyMs, usedModel: this.model, usedProvider: 'ollama', promptTokens, completionTokens }
    }

    // Unified underPolicy recovery loop (Tauric recovery pattern):
    // transient -> backoff retry; blank/JSON cut -> 2x predict tokens; context overflow -> shrink once.
    let ollamaErr = null
    let shrunk = false
    let doubled = false
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await runOllama(curPredict, curUser)
      } catch (err) {
        ollamaErr = err
        const msg = String(err?.message || '')
        if (!doubled && /empty reply|invalid JSON/i.test(msg)) {
          doubled = true
          curPredict = Math.min(360, Math.max(220, curPredict * 2))
          continue
        }
        if (!shrunk && /context|too long|exceeds|length/i.test(msg)) {
          shrunk = true
          curUser = fitPromptToBudget({ system, user: curUser, numCtx: Math.floor(numCtx * 0.72), maxOutputTokens: curPredict }).user
          continue
        }
        if (attempt < 2 && /fetch failed|ECONNREFUSED|ECONNRESET|ollama 5\d\d/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)))
          continue
        }
        break
      }
    }
    throw ollamaErr
  }

  async _chatJson({ system, user, schema, maxTokens = 65, numCtx = 512, provider = 'auto', traceMeta = {} }) {
    return this._enqueue(async () => {
      const logTrace = (resOrErr, extra = {}) => {
        this.tracer?.append?.({
          taskType: traceMeta.taskType || 'llm',
          symbol: traceMeta.symbol || null,
          evalBarTime: traceMeta.evalBarTime || null,
          traceId: traceMeta.traceId || null,
          spanId: traceMeta.spanId || null,
          parentSpanId: traceMeta.parentSpanId || null,
          provider: extra.provider || resOrErr?.usedProvider || provider,
          model: extra.model || resOrErr?.usedModel || this.activeModel,
          fallbackFrom: extra.fallbackFrom || null,
          status: extra.status || 'OK',
          latencyMs: extra.latencyMs ?? resOrErr?.latencyMs ?? 0,
          promptTokens: resOrErr?.promptTokens ?? null,
          completionTokens: resOrErr?.completionTokens ?? null,
          system,
          user,
          rawResponse: resOrErr?.rawText ?? resOrErr?.text ?? '',
          parsed: resOrErr?.data ?? null,
          error: extra.error || null
        })
      }

      const chain = this._resolveChain(provider)
      const errors = []
      const tTotal = Date.now()
      for (let i = 0; i < chain.length; i++) {
        const prov = chain[i]
        try {
          let out
          if (prov === 'nvidia') {
            out = await this._chatNvidia({ system, user, schema, maxTokens })
          } else if (prov === 'gemini') {
            out = await this._chatGemini({ system, user, schema, maxTokens })
          } else {
            out = await this._runOllamaWithRetry({ system, user, schema, maxTokens, numCtx })
          }
          logTrace(out, i > 0 ? { fallbackFrom: errors.join(' -> ') } : {})
          return out
        } catch (err) {
          const label = prov === 'nvidia' ? this.nvidiaModel : prov === 'gemini' ? this.geminiModel : this.model
          errors.push(`${label}: ${err.message}`)
        }
      }

      const lastProv = chain[chain.length - 1]
      const lastModel = lastProv === 'nvidia' ? this.nvidiaModel : lastProv === 'gemini' ? this.geminiModel : this.model
      const combinedErr = errors.join(' -> ')
      logTrace(null, {
        provider: lastProv,
        model: lastModel,
        fallbackFrom: errors.length > 1 ? errors[0] : null,
        status: 'ERROR',
        latencyMs: Date.now() - tTotal,
        error: combinedErr
      })
      throw new Error(combinedErr)
    })
  }

  async analyzeSetup(packet, { force = false, evalBarTime = '', provider = 'auto', traceId = null, parentSpanId = null } = {}) {
    if (this.mode === 'OFF' && !force) {
      return { status: 'OFF', verdict: 'APPROVE', confidenceAdj: 0, thesis: 'AI disabled', riskFlags: [], suggestedAction: 'ENTER_NORMAL', latencyMs: 0 }
    }
    const cacheKey = `${packet.symbol}|${evalBarTime}|${packet.directionBias}|${this.effectivePrimary}:${this.activeModel}|${provider}|${packet.playbookVersion || ''}`
    if (!force && evalBarTime && this.cache.has(cacheKey)) {
      return { ...this.cache.get(cacheKey), cached: true }
    }

    const system = 'Intraday risk gate. Read c5 anatomy, ATR%, STR swing bias, WEAK factors & MEM. v: A=approve, C=caution(half size), V=veto. Never contradict setup direction; if WEAK blocks T1 or MEM rule applies, cite ruleRef. invalidation: exact price/level that breaks setup. r: short plain-English trading reason (5-12 words).'
    const user = packet.compactLine || JSON.stringify(packet)
    try {
      const { data, latencyMs, usedModel, usedProvider } = await this._chatJson({
        system, user, schema: ANALYST_SCHEMA, maxTokens: 160, numCtx: 768, provider,
        traceMeta: { taskType: 'analyzeSetup', symbol: packet.symbol, evalBarTime, traceId, parentSpanId }
      })
      const code = String(data.v || 'C').toUpperCase()
      const verdict = code === 'A' ? 'APPROVE' : code === 'V' ? 'VETO' : 'CAUTION'
      const suggestedAction = verdict === 'VETO' ? 'SKIP' : verdict === 'CAUTION' ? 'HALF_SIZE' : 'ENTER_NORMAL'
      const ruleRef = String(data.ruleRef || '').trim().slice(0, 60)
      const result = {
        status: 'OK',
        provider: usedProvider || this.effectivePrimary,
        model: usedModel || this.activeModel,
        mode: this.mode,
        verdict,
        confidenceAdj: verdict === 'APPROVE' ? 5 : verdict === 'VETO' ? -20 : -5,
        thesis: String(data.r || '').slice(0, 220),
        ruleRef,
        invalidation: data.invalidation ? String(data.invalidation).slice(0, 80) : null,
        matchedRules: packet.matchingRuleTexts || [],
        riskFlags: verdict === 'APPROVE' ? [] : [String(data.r || verdict).slice(0, 60), ...(ruleRef ? [`Rule: ${ruleRef}`] : [])],
        suggestedAction,
        latencyMs,
        evalBarTime,
        updatedAt: new Date().toISOString()
      }
      if (evalBarTime) this.cache.set(cacheKey, result)
      return result
    } catch (e) {
      return {
        status: 'UNAVAILABLE',
        provider: this.effectivePrimary,
        model: this.activeModel,
        mode: this.mode,
        verdict: this.cfg.failPolicy === 'strict_veto' ? 'VETO' : 'APPROVE',
        confidenceAdj: 0,
        thesis: `AI unavailable (${e.message}) — falling back to quant`,
        riskFlags: ['AI offline/timeout'],
        suggestedAction: 'ENTER_NORMAL',
        latencyMs: 0,
        updatedAt: new Date().toISOString()
      }
    }
  }

  async reviewClosedTrade(journalEntry) {
    if (this.mode === 'OFF') return null
    const system = 'Trading coach: 1 short lesson (<18 words), 2-word tag, and concrete avoidanceRule (<12 words) to prevent repeating losses.'
    const user = `${journalEntry.symbol} ${journalEntry.direction} ${journalEntry.exitReason} lvl=${journalEntry.nearestLevel || '-'} ADX=${Math.round(journalEntry.adx || 0)} R=${journalEntry.rMultipleRealized} MFE=+${journalEntry.maxFavorableR}R MAE=-${journalEntry.maxAdverseR}R net=₹${Math.round(journalEntry.netPnl || 0)}`
    try {
      const { data } = await this._chatJson({
        system, user, schema: REVIEW_SCHEMA, maxTokens: 85, numCtx: 512,
        traceMeta: { taskType: 'reviewClosedTrade', symbol: journalEntry.symbol }
      })
      return {
        aiReview: String(data.aiReview || '').slice(0, 240),
        mistakeOrEdgeTag: String(data.tag || '').slice(0, 40),
        avoidanceRule: String(data.avoidanceRule || '').slice(0, 95)
      }
    } catch {
      return null
    }
  }

  async askCopilot({ question, packet, portfolioSummary, recentJournal, provider = 'auto', maxTokens = 160, numCtx = 640 }) {
    const system = 'Concise trading copilot & market analyst. Answer clearly using the given live market packet, open positions, wallet equity, and recent journal context.'
    const openTxt = (portfolioSummary?.openPositions || []).map((p) => `${p.symbol}:${p.side}@${p.entry}`).join(',') || 'none'
    const jTxt = (recentJournal || []).slice(-3).map((j) => `${j.symbol}:${j.status}:${j.rMultipleRealized ?? '-'}R`).join(',') || 'none'
    const user =
      `Mkt: ${packet?.compactLine || packet?.symbol || 'NONE'}\n` +
      `Eq: ₹${Math.round(portfolioSummary?.equity || 0)} Open: ${openTxt} Hist: ${jTxt}\n` +
      `Q: ${String(question || '').slice(0, 500)}`
    const { text, latencyMs, usedModel, usedProvider } = await this._chatJson({
      system,
      user,
      schema: null,
      maxTokens,
      numCtx,
      provider,
      traceMeta: { taskType: 'askCopilot', symbol: packet?.symbol }
    })
    return { answer: text, model: usedModel || this.activeModel, provider: usedProvider || provider, latencyMs }
  }

  async reviewResearchCandidate({ symbol, summaryPrompt, traceId = null, parentSpanId = null }) {
    if (this.mode === 'OFF') return null
    const system = 'Quant research reviewer. Summarize why the walk-forward parameter shift improves OOS expectancy and state 1 risk caution in <= 35 words.'
    try {
      const { text, latencyMs, usedModel, usedProvider } = await this._chatJson({
        system,
        user: String(summaryPrompt || '').slice(0, 1200),
        schema: null,
        maxTokens: 110,
        numCtx: 768,
        provider: 'auto',
        traceMeta: { taskType: 'researchCoach', symbol, traceId, parentSpanId }
      })
      return { note: text, model: usedModel || this.model, provider: usedProvider || 'ollama', latencyMs }
    } catch {
      return null
    }
  }
}
