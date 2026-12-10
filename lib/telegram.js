// Interactive Telegram Bot + Persistent Notification Dispatcher + Hermes Chat Bridge.
// Token & Chat ID resolve in priority: ENV -> Store runtime (data/state.json) -> config.json.
// Supports hot configuration from the UI, safe HTML escaping, /start Chat ID auto-capture,
// remote commands (/status /armed /positions /wallet /rules /signals /trades /pause /resume /ai),
// and interactive Hermes NVIDIA NIM (+ Gemini fallback) chat via /hermes, /ask, or plain messages.

import { buildMarketPacket } from './ai.js'
import { withIndicators, evaluateSetup } from './strategy.js'
import { resampleBars, sessionKeyLevels } from './ta.js'
import { parseOffsetMinutes } from './hours.js'
import { detectSupplyDemandZones } from './patterns.js'

function fmt(v) {
  return Number.isFinite(Number(v)) ? Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : String(v ?? '—')
}

function fmtInr(v, signed = false) {
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  const sign = n < 0 ? '-' : (signed ? '+' : '')
  return `${sign}₹${Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function fmtTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })
}

export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

export class TelegramBot {
  constructor({ store, config, agent = null, ai = null }) {
    this.store = store
    this.config = config
    this.agent = agent
    this.ai = ai || agent?.ai || null
    this.offset = 0
    this.running = false
    this.botInfo = null
    this.lastError = null
    this._refreshCreds()
    if (!this.enabled) {
      this.store.log(`TELEGRAM: disabled (set ${config.telegram?.tokenEnv || 'TELEGRAM_BOT_TOKEN'} or configure in UI Alerts tab)`)
    }
  }

  setAgent(agent) {
    this.agent = agent
    if (agent?.ai) this.ai = agent.ai
  }

  getAiClient() {
    return this.ai || this.agent?.ai || null
  }

  _refreshCreds() {
    const rt = this.store?.getRuntime?.() || {}
    const envName = this.config.telegram?.tokenEnv || 'TELEGRAM_BOT_TOKEN'
    const envToken = process.env[envName] || ''
    const rtToken = rt.telegramToken || ''
    const cfgToken = this.config.telegram?.token || ''
    this.token = String(envToken || rtToken || cfgToken || '').trim()
    this.tokenSource = envToken ? 'env' : rtToken ? 'ui' : cfgToken ? 'config' : 'none'

    const envChat = process.env.TELEGRAM_CHAT_ID || ''
    const rtChat = rt.telegramChatId || ''
    const cfgChat = this.config.telegram?.chatId || ''
    this.targetChatId = String(envChat || rtChat || cfgChat || '').trim() || null

    this.enabled = Boolean(this.token)
    this.base = this.token ? `https://api.telegram.org/bot${this.token}` : null
  }

  getStatus() {
    const cid = this.targetChatId ? String(this.targetChatId) : ''
    const chatIdMasked = cid.length > 4 ? `${cid.slice(0, 2)}***${cid.slice(-3)}` : cid || null
    return {
      enabled: this.enabled,
      running: this.running,
      hasToken: Boolean(this.token),
      tokenSource: this.tokenSource,
      hasChatId: Boolean(this.targetChatId),
      chatId: cid || null,
      chatIdMasked,
      botUsername: this.botInfo?.username || null,
      botName: this.botInfo?.first_name || null,
      lastError: this.lastError
    }
  }

  async verifyConnection() {
    this._refreshCreds()
    if (!this.enabled) return { ok: false, error: 'Bot token not set' }
    try {
      const res = await fetch(`${this.base}/getMe`, { signal: AbortSignal.timeout(8000) })
      const json = await res.json()
      if (!json.ok) throw new Error(json.description || `HTTP ${res.status}`)
      this.botInfo = json.result
      this.lastError = null
      return { ok: true, bot: json.result, ...this.getStatus() }
    } catch (e) {
      this.lastError = e.message
      return { ok: false, error: e.message, ...this.getStatus() }
    }
  }

  async configure({ token, chatId } = {}) {
    const patch = {}
    if (typeof token === 'string') patch.telegramToken = token.trim()
    if (chatId !== undefined) patch.telegramChatId = String(chatId || '').trim()
    this.store?.setRuntime?.(patch)
    this._refreshCreds()
    this.botInfo = null
    this.lastError = null

    if (!this.enabled) {
      this.stop()
      this.store?.log('TELEGRAM: disabled via config')
      return { ok: true, ...this.getStatus() }
    }
    const check = await this.verifyConnection()
    if (check.ok && !this.running) {
      this.start()
    }
    if (check.ok) {
      this.store?.log(`TELEGRAM: connected as @${check.bot.username}${this.targetChatId ? ` (chat ${this.targetChatId})` : ' (send /start to bot)'}`)
    }
    return check
  }

  start() {
    this._refreshCreds()
    if (!this.enabled || this.running) return
    this.running = true
    this.verifyConnection().catch(() => {})
    this.store.log('TELEGRAM: polling started')
    this._loop()
  }

  stop() {
    this.running = false
  }

  async _loop() {
    while (this.running) {
      try {
        await this.pollOnce()
      } catch (e) {
        this.lastError = e.message
        this.store.log(`TELEGRAM_ERR: ${e.message}`)
      }
      await delay(Number(this.config.telegram?.pollMs) || 15000)
    }
  }

  async pollOnce() {
    if (!this.base) return
    const url = `${this.base}/getUpdates?offset=${this.offset}&timeout=10&allowed_updates=["message"]`
    const res = await fetch(url, { signal: AbortSignal.timeout(25000) })
    const json = await res.json()
    if (!json.ok) throw new Error(json.description || 'poll failed')
    this.lastError = null
    for (const update of json.result || []) {
      if (update.update_id >= this.offset) this.offset = update.update_id + 1
      const msg = update.message
      if (msg?.text) {
        await this.handleMessage(msg).catch((e) => {
          this.store?.log?.(`TELEGRAM_ERR: handleMessage: ${e.message}`)
        })
      }
    }
  }

  _detectSymbolInText(text) {
    const upper = String(text || '').toUpperCase()
    const syms = this.config.symbols || []
    for (const s of syms) {
      if (upper.includes(s.id.toUpperCase())) return s.id
    }
    const aliases = [
      ['CRUDE_OIL', /\b(CRUDE|CRUDEOIL|OIL|WTI)\b/],
      ['BANKNIFTY', /\b(BANKNIFTY|BANK\s*NIFTY)\b/],
      ['MIDCPNIFTY', /\b(MIDCP|MIDCAP|MIDCPNIFTY)\b/],
      ['NIFTY50', /\bNIFTY\b/],
      ['SENSEX', /\bSENSEX\b/],
      ['BANKEX', /\bBANKEX\b/],
      ['GOLD', /\bGOLD\b/],
      ['SILVER', /\bSILVER\b/]
    ]
    for (const [id, rx] of aliases) {
      if (rx.test(upper) && syms.some((s) => s.id === id)) return id
    }
    return this.agent?.focusSymbol || syms[0]?.id || 'NIFTY50'
  }

  _buildTelegramContext(symbolId) {
    const sym = (this.config.symbols || []).find((s) => s.id === symbolId) || this.config.symbols?.[0] || { id: symbolId, currency: 'INR', hours: { tz: '+05:30' } }
    const raw = this.store.getLastBars?.(sym.id) || []
    const sigTf = Number(this.config.strategy?.signalTimeframeMin) || 15
    const evalBars = sigTf > 5 && raw.length ? resampleBars(raw, sigTf) : raw
    const rowsForInd = evalBars.length >= 30 ? evalBars : raw
    const evalRows = rowsForInd.length ? withIndicators(rowsForInd, this.config.strategy) : []
    const pos = this.store.getPosition?.(sym.id) || null
    const tzOffset = parseOffsetMinutes(sym.hours?.tz || '+05:30')
    const keyLevels = raw.length ? sessionKeyLevels(raw, tzOffset) : {}
    let decision = this.store.getDecision?.(sym.id) || null
    if (!decision && evalRows.length >= 30) {
      decision = evaluateSetup(evalRows, this.config.strategy, pos, {
        quality: this.store.getBarQuality?.(sym.id),
        risk: this.config.risk,
        charges: this.config.charges,
        keyLevels
      })
    }
    const sdZones = evalRows.length ? detectSupplyDemandZones(evalRows, 3) : []
    const packet = buildMarketPacket({
      symbol: sym.id,
      currency: sym.currency || 'INR',
      rows: evalRows,
      decision,
      position: pos,
      keyLevels,
      supplyDemandZones: sdZones,
      journalHistory: this.store.getJournal?.(50) || [],
      playbookRules: this.store.getPlaybook?.() || []
    })
    const openPositions = (this.store.getPositions?.() || Object.values(this.store.data?.positions || {}))
      .map((p) => ({ symbol: p.symbol, side: p.status, entry: p.entryPrice, sl: p.stopLoss, tp: p.takeProfit }))
    return {
      symbolId: sym.id,
      packet,
      portfolioSummary: {
        equity: this.store.getEquity?.(this.config) || 0,
        openPositions
      },
      recentJournal: this.store.getJournal?.(15) || []
    }
  }

  async _sendTyping(chatId) {
    if (!this.base || !chatId) return
    await fetch(`${this.base}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, action: 'typing' }),
      signal: AbortSignal.timeout(4000)
    }).catch(() => {})
  }

  async _answerWithHermes(question, chatId) {
    const aiClient = this.getAiClient()
    if (!aiClient) return this.sendMessage('AI engine is not attached.', chatId)
    const q = String(question || '').trim()
    if (!q) {
      return this.sendMessage(
        '🦅 <b>Hermes Copilot Chat</b>\nAsk anything directly or use:\n• <code>/hermes NIFTY50 setup?</code>\n• <code>/hermes should I hold GOLD?</code>\n• <code>/ai status</code>',
        chatId
      )
    }
    if (/^status$/i.test(q)) {
      const cfg = aiClient.getConfigSummary?.() || {}
      return this.sendMessage(
        `<b>🧠 AI Stack Status</b>\nPrimary: <b>${escHtml(String(cfg.effectivePrimary || 'ollama').toUpperCase())}</b> (<code>${escHtml(cfg.activeModel || aiClient.model)}</code>)\nNVIDIA NIM Key: <b>${cfg.hasNvidiaKey ? 'SET' : 'MISSING'}</b> (${escHtml(cfg.nvidiaModel || '-')})\nGemini Secondary: <b>${cfg.hasGeminiKey ? 'SET' : 'MISSING'}</b> (${escHtml(cfg.geminiModel || '-')})\nGate: <code>${escHtml(aiClient.mode)}</code> | Timeout: <code>${Math.round((cfg.nvidiaTimeoutMs || 35000) / 1000)}s</code>`,
        chatId
      )
    }

    await this._sendTyping(chatId)
    const symbolId = this._detectSymbolInText(q)
    const ctx = this._buildTelegramContext(symbolId)
    try {
      const reply = await aiClient.askCopilot({
        question: q,
        provider: 'nvidia_then_gemini',
        packet: ctx.packet,
        portfolioSummary: ctx.portfolioSummary,
        recentJournal: ctx.recentJournal,
        maxTokens: 320,
        numCtx: 1024
      })
      const badge = reply.provider === 'gemini'
        ? `⚡ <b>Gemini Fallback</b> (<code>${escHtml(reply.model)}</code>)`
        : `🦅 <b>Hermes · NIM</b> (<code>${escHtml(reply.model)}</code>)`
      return this.sendMessage(
        `${badge}\n<i>${escHtml(symbolId)} · ${Math.round(Number(reply.latencyMs) || 0)}ms</i>\n\n${escHtml(reply.answer)}`,
        chatId
      )
    } catch (e) {
      return this.sendMessage(`⚠️ <b>Hermes Unavailable</b>: ${escHtml(e.message)}`, chatId)
    }
  }

  async handleMessage(msg) {
    const text = msg.text.trim()
    const chatId = String(msg.chat.id)
    if (text === '/start' || text === '/connect') {
      this.targetChatId = chatId
      this.store?.setRuntime?.({ telegramChatId: chatId })
      this.store?.log(`TELEGRAM: linked chatId=${chatId}`)
      return this.sendMessage(
        `✅ <b>Connected to Trading Agents + Hermes!</b>\nChat ID: <code>${escHtml(chatId)}</code> (saved permanently)\n\nCommands:\n/hermes &lt;question&gt; (or just send any message!)\n/ai · /status · /armed · /positions\n/wallet · /rules · /signals · /trades\n/pause · /resume`,
        chatId
      )
    }

    if (!text.startsWith('/')) {
      if (!this.targetChatId) {
        return this.sendMessage('Send <code>/start</code> first to link this Telegram chat to Trading Agents &amp; Hermes.', chatId)
      }
      if (String(chatId) !== String(this.targetChatId)) return { ok: false, skipped: 'unauthorized_chat' }
      return this._answerWithHermes(text, chatId)
    }

    const [rawCmd, ...rest] = text.split(/\s+/)
    const cmd = rawCmd.split('@')[0].toLowerCase()
    const arg = rest.join(' ')

    if (cmd === '/help') {
      return this.sendMessage(
        `<b>Commands:</b>\n/hermes &lt;question&gt; (or plain chat) — ask Hermes NIM\n/ask &lt;question&gt; — quick market copilot query\n/ai [hermes|gemini|ollama|advisory|veto|off] — AI settings\n/focus &lt;SYM|off&gt; — lock agent onto 1 symbol\n/status — engine state &amp; AI stack\n/armed — setups coiling before breakout\n/positions — open trades &amp; SL/TP\n/wallet — equity, P&amp;L &amp; fees\n/rules — active Playbook rules &amp; saved ₹\n/signals · /trades — history\n/pause · /resume — control live polling`,
        chatId
      )
    }

    if (cmd === '/hermes' || cmd === '/ask' || cmd === '/chat') {
      if (this.targetChatId && String(chatId) !== String(this.targetChatId)) {
        return { ok: false, skipped: 'unauthorized_chat' }
      }
      return this._answerWithHermes(arg, chatId)
    }

    if (cmd === '/ai') {
      const aiClient = this.getAiClient()
      if (!aiClient) return this.sendMessage('AI client not attached.', chatId)
      const val = String(arg || '').trim().toLowerCase()
      if (!val || val === 'status') {
        return this._answerWithHermes('status', chatId)
      }
      if (['hermes', 'nim', 'nvidia', 'gemini', 'ollama', 'auto'].includes(val)) {
        const mapped = (val === 'hermes' || val === 'nim') ? 'nvidia' : val
        const updated = aiClient.setConfig({ provider: mapped })
        return this.sendMessage(
          `🧠 Primary AI switched to <b>${escHtml(String(updated.effectivePrimary || mapped).toUpperCase())}</b> (<code>${escHtml(updated.activeModel)}</code>)${updated.hasGeminiKey ? `\nSecondary: <code>${escHtml(updated.geminiModel)}</code>` : ''}`,
          chatId
        )
      }
      if (['veto', 'veto_active', 'advisory', 'off'].includes(val)) {
        const mode = val === 'veto' ? 'VETO_ACTIVE' : val.toUpperCase()
        aiClient.setConfig({ mode })
        return this.sendMessage(`🧠 AI Gate Mode set to <b>${escHtml(mode)}</b>`, chatId)
      }
      return this.sendMessage('Usage: <code>/ai status</code>, <code>/ai hermes</code>, <code>/ai gemini</code>, <code>/ai ollama</code>, <code>/ai advisory</code>, <code>/ai veto</code>, <code>/ai off</code>', chatId)
    }

    if (cmd === '/focus') {
      if (!this.agent) return this.sendMessage('Agent reference not attached.', chatId)
      const target = String(arg || '').trim().toUpperCase()
      if (!target) {
        const cur = this.agent.focusSymbol
        return this.sendMessage(cur ? `🎯 Focused on <b>${escHtml(cur)}</b>.\nSend <code>/focus off</code> to clear.` : 'No dedicated focus active. Send <code>/focus NIFTY50</code> (or CRUDE_OIL / GOLD).', chatId)
      }
      const next = (target === 'OFF' || target === 'NONE' || target === 'ALL') ? null : target
      const r = this.agent.setFocus(next)
      if (!r.ok) return this.sendMessage(`❌ ${escHtml(r.error)}`, chatId)
      return this.sendMessage(r.focusSymbol ? `🎯 Dedicated Focus <b>LOCKED</b> on <b>${escHtml(r.focusSymbol)}</b> (monitoring patterns until confirmation).` : '🔓 Dedicated Focus <b>OFF</b> (multi-symbol scan active).', chatId)
    }

    if (cmd === '/status') {
      const runningPos = Object.values(this.store.data.positions || {})
      const aiClient = this.getAiClient()
      const aiMode = aiClient?.mode || this.store.getRuntime()?.aiMode || this.config.ai?.mode || 'OFF'
      const aiProv = String(aiClient?.effectivePrimary || this.store.getRuntime()?.aiProvider || this.config.ai?.provider || 'ollama').toUpperCase()
      const aiModel = aiClient?.activeModel || aiClient?.model || this.store.getRuntime()?.aiModel || this.config.ai?.model || 'qwen3.5:4b'
      const gemPart = aiClient?.geminiKey ? ` · Sec: <code>${escHtml(aiClient.geminiModel)}</code>` : ''
      const eq = this.store.getEquity(this.config)
      const lines = [
        `<b>🤖 Trading Agent Status</b>`,
        `State: <b>${this.agent?.paused ? 'PAUSED' : 'RUNNING'}</b> (${this.agent?.dryRun ? 'DRY-RUN' : 'AUTO-PAPER'})`,
        `Wallet: <b>₹${fmt(eq)}</b> | Open: <b>${runningPos.length}</b>`,
        `AI (${escHtml(aiProv)}): <code>${escHtml(aiMode)}</code> · <code>${escHtml(aiModel)}</code>${gemPart}`,
        `Symbols: ${(this.config.symbols || []).map((s) => s.id).join(', ')}`
      ]
      return this.sendMessage(lines.join('\n'), chatId)
    }

    if (cmd === '/wallet') {
      const ledger = this.store.getLedger(1000).filter((r) => r.status === 'closed')
      const gross = ledger.reduce((s, r) => s + (Number(r.grossPnl) || 0), 0)
      const fees = ledger.reduce((s, r) => s + (Number(r.chargesTotal) || 0), 0)
      const net = ledger.reduce((s, r) => s + (Number(r.netPnl) || 0), 0)
      const eq = this.store.getEquity(this.config)
      return this.sendMessage(
        `<b>💰 Wallet Summary</b>\nBalance: <b>₹${fmt(eq)}</b>\nClosed Trades: ${ledger.length}\nGross P&amp;L: ₹${fmt(gross)}\nTaxes &amp; Fees: -₹${fmt(fees)}\nNet Realized: <b>₹${fmt(net)}</b>`,
        chatId
      )
    }

    if (cmd === '/positions' || cmd === '/pnl') {
      const pos = Object.values(this.store.data.positions || {})
      if (!pos.length) return this.sendMessage('No open positions right now.', chatId)
      const lines = pos.map((p) => {
        const bars = this.store.getLastBars(p.symbol)
        const last = Number(bars[bars.length - 1]?.close ?? p.entryPrice)
        const fx = Number(p.fxRate) > 0 ? Number(p.fxRate) : 1
        const sign = p.status === 'short' ? -1 : 1
        const mtm = (Number(p.qty) || 0) * (last - p.entryPrice) * sign * fx
        const slDist = Number(p.slDistance) || Math.abs(p.entryPrice - p.stopLoss)
        const curR = slDist > 0 ? ((last - p.entryPrice) * sign) / slDist : 0
        return `• <b>${escHtml(p.symbol)}</b> ${String(p.status).toUpperCase()} (${escHtml(p.trailStage || 'initial')})\n  Now: <code>${fmt(last)}</code> | MTM: <b>${mtm >= 0 ? '+' : ''}₹${Math.round(mtm)} (${curR >= 0 ? '+' : ''}${curR.toFixed(2)}R)</b>\n  SL: <code>${fmt(p.stopLoss)}</code> | TP: <code>${fmt(p.takeProfit)}</code>`
      })
      return this.sendMessage(`<b>📊 Live Open P&amp;L</b>\n${lines.join('\n')}`, chatId)
    }

    if (cmd === '/rules') {
      const rules = (this.store.getPlaybook?.() || []).filter((r) => r.active !== false)
      const shadows = (this.store.getShadows?.(200) || []).filter((s) => s.status === 'CLOSED')
      const savedInr = shadows.filter((s) => s.outcome === 'LOSS').reduce((sum, s) => sum + Math.abs(s.pnlInr || 0), 0)
      if (!rules.length) return this.sendMessage(`No active Playbook mistake rules yet. Shadows saved: ₹${fmt(savedInr)}.`, chatId)
      const lines = rules.slice(-6).map((r) =>
        `• [${escHtml(r.enforcement)}] <b>${escHtml(r.symbol)} ${escHtml(String(r.direction).toUpperCase())}</b>: ${escHtml(r.ruleText)}`
      )
      return this.sendMessage(`<b>🧠 AI Playbook (${rules.length} active · Saved ₹${fmt(savedInr)})</b>\n${lines.join('\n')}`, chatId)
    }

    if (cmd === '/pause') {
      if (!this.agent) return this.sendMessage('Agent reference not attached.', chatId)
      this.agent.setPaused(true)
      return this.sendMessage('⏸️ Agent <b>PAUSED</b>.', chatId)
    }

    if (cmd === '/resume') {
      if (!this.agent) return this.sendMessage('Agent reference not attached.', chatId)
      this.agent.setPaused(false)
      return this.sendMessage('▶️ Agent <b>RESUMED</b>.', chatId)
    }

    if (cmd === '/signals') {
      const signals = this.store.getSignals(arg || null, 10)
      if (!signals.length) return this.sendMessage('No signals yet.', chatId)
      const lines = signals.map((s) =>
        `${escHtml(s.type.toUpperCase())} <b>${escHtml(s.symbol)}</b> ${escHtml(s.direction.toUpperCase())} @ ${fmt(s.price)} (${fmtTime(s.createdAt || s.barTime)})`
      )
      return this.sendMessage(`<b>Recent Signals</b>\n${lines.join('\n')}`, chatId)
    }

    if (cmd === '/trades') {
      const trades = this.store.getTrades(10)
      if (!trades.length) return this.sendMessage('No trades recorded yet.', chatId)
      const lines = trades.map((t) =>
        `<b>${escHtml(t.symbol)}</b> ${escHtml(t.type)} | ₹${fmt(t.netPnl)} (${t.pnlPct >= 0 ? '+' : ''}${Number(t.pnlPct || 0).toFixed(2)}%)`
      )
      return this.sendMessage(`<b>Recent Trades</b>\n${lines.join('\n')}`, chatId)
    }

    if (cmd === '/armed') {
      const decisions = Object.values(this.store.data.decisions || {})
      const armed = decisions.filter((d) => d.verdict === 'ARMED' || d.armedSetup?.armed)
      if (!armed.length) return this.sendMessage('No ARMED setups right now.', chatId)
      const lines = armed.map((d) => {
        const a = d.armedSetup || {}
        return `🔔 <b>${escHtml(d.symbol)}</b> ${escHtml(String(a.direction || d.directionBias || '').toUpperCase())} · ${escHtml(a.label || 'Setup')}\nTrigger: <code>${fmt(a.triggerPrice)}</code> | Zone: <code>${fmt(a.entryZoneLow)}–${fmt(a.entryZoneHigh)}</code>`
      })
      return this.sendMessage(lines.join('\n\n'), chatId)
    }
  }

  async sendRichAlert(alert) {
    if (!this.enabled || !this.targetChatId || !alert) return { ok: false, skipped: true }
    const lines = [`<b>${escHtml(alert.headline || alert.kind)}</b>`]

    const priceParts = []
    if (alert.price != null) priceParts.push(`Spot: <b>${fmt(alert.price)}</b>`)
    if (alert.triggerPrice != null) priceParts.push(`Trigger: <b>${fmt(alert.triggerPrice)}</b>`)
    if (alert.optionHint || alert.optionSymbol) {
      const optLbl = alert.optionSymbol || alert.optionHint
      const lotPart = alert.optionLots && alert.optionLotSize ? ` (<b>${alert.optionLots}L × ${alert.optionLotSize}</b>)` : ''
      priceParts.push(`Option: <b>${escHtml(optLbl)}</b>${lotPart}`)
    }
    if (priceParts.length) lines.push(`• ${priceParts.join(' | ')}`)

    if (alert.optionEntryPrem != null && alert.optionExitPrem != null) {
      lines.push(`• Option Exit: <b>₹${fmt(alert.optionEntryPrem)}</b> → <b>₹${fmt(alert.optionExitPrem)}</b>`)
    } else if (alert.optionEntryPrem != null) {
      const optSl = alert.optionSlPrem != null ? ` | Opt SL: <b>₹${fmt(alert.optionSlPrem)}</b>` : ''
      const optTp = alert.optionTpPrem != null ? ` | Opt Target: <b>₹${fmt(alert.optionTpPrem)}</b>` : ''
      lines.push(`• Option Entry: <b>₹${fmt(alert.optionEntryPrem)}</b>${optSl}${optTp}`)
    }

    if (alert.entryPrice != null && alert.exitPrice != null) {
      lines.push(`• Spot Fill: <b>${fmt(alert.entryPrice)}</b> → <b>${fmt(alert.exitPrice)}</b>`)
    }

    if (alert.stopLoss != null) {
      const tpTxt = alert.target2 != null && alert.target1 != null
        ? `T1: <b>${fmt(alert.target1)}</b> | T2: <b>${fmt(alert.target2)}</b>`
        : (alert.target1 != null ? `TP: <b>${fmt(alert.target1)}</b>` : '')
      const rrTxt = alert.rewardToRisk != null ? ` | R:R <b>${escHtml(alert.rewardToRisk)}:1</b>` : ''
      const slWhy = alert.slReason ? ` <i>(${escHtml(alert.slReason)})</i>` : ''
      lines.push(`• SL: <b>${fmt(alert.stopLoss)}</b>${tpTxt ? ` | ${tpTxt}` : ''}${rrTxt}${slWhy}`)
    }

    if (alert.supportText || alert.resistText) {
      lines.push(`• S/R: ${[alert.supportText ? `<b>${escHtml(alert.supportText)}</b>` : '', alert.resistText ? `<b>${escHtml(alert.resistText)}</b>` : ''].filter(Boolean).join(' | ')}`)
    }
    if (alert.entryZone) lines.push(`• Zone: <b>${escHtml(alert.entryZone)}</b>`)

    if (alert.qty != null) {
      lines.push(`• Qty: <b>${Number(alert.qty).toFixed(2)}</b> | Risk: <b>${fmtInr(alert.riskInr || 0)}</b>`)
    }
    if (alert.expectedProfitInr != null && alert.bookedPnlInr == null) {
      lines.push(`• Exp. Profit: <b>${fmtInr(alert.expectedProfitInr, true)}</b> | Max Loss: <b>${fmtInr(-Math.abs(alert.expectedLossInr ?? alert.riskInr ?? 0))}</b>`)
    }
    if (alert.bookedPnlInr != null) {
      const lbl = alert.bookedPnlInr >= 0 ? 'Profit Booked' : 'Loss Booked'
      const feePart = alert.chargesInr != null ? ` | Fees: <b>${fmtInr(alert.chargesInr)}</b>` : ''
      const expPart = alert.expectedProfitInr != null ? ` (Target: <b>${fmtInr(alert.expectedProfitInr, true)}</b>)` : ''
      lines.push(`• ${lbl}: <b>${fmtInr(alert.bookedPnlInr, true)}</b>${feePart}${expPart}`)
    }
    if (alert.walletEquity != null) {
      lines.push(`• Wallet: <b>${fmtInr(alert.walletEquity)}</b>`)
    }
    if (alert.agentSessionPnl != null) {
      lines.push(`• Agent Running P&amp;L: <b>${fmtInr(alert.agentSessionPnl, true)}</b>`)
    }
    if (alert.aiVerdict || alert.aiThesis) {
      lines.push(`• AI (<b>${escHtml(alert.aiVerdict || 'QUANT')}</b>): ${escHtml(alert.aiThesis || '')}`)
    }
    if (alert.summary && alert.bookedPnlInr == null && !alert.qty) {
      lines.push(`• Note: ${escHtml(alert.summary)}`)
    }
    lines.push(`<i>${fmtTime(alert.createdAt || new Date().toISOString())}</i>`)
    return this.sendMessage(lines.join('\n'), this.targetChatId)
  }

  async sendSignal(signal, extra) {
    if (!this.enabled || !this.targetChatId) return { ok: false, skipped: true }
    const dir = signal.direction === 'long' ? 'LONG' : 'SHORT'
    const lines = [`📈 <b>SIGNAL · ${escHtml(signal.symbol)} · ${dir}</b>`, `• Entry: <b>${fmt(signal.price)}</b>`]
    if (extra?.stopLoss != null) lines.push(`• Stop Loss: <b>${fmt(extra.stopLoss)}</b>`)
    if (extra?.takeProfit != null) lines.push(`• Take Profit: <b>${fmt(extra.takeProfit)}</b>`)
    if (extra?.expectedProfitInr != null && extra?.netPnl == null) {
      lines.push(`• Expected Profit: <b>${fmtInr(extra.expectedProfitInr, true)}</b>`)
    }
    if (extra?.netPnl != null) {
      const pLbl = Number(extra.netPnl) >= 0 ? 'Profit Booked' : 'Loss Booked'
      lines.push(`• ${pLbl}: <b>${fmtInr(extra.netPnl, true)}</b>${extra?.pnlPct != null ? ` (<b>${extra.pnlPct >= 0 ? '+' : ''}${extra.pnlPct.toFixed(2)}%</b>)` : ''}`)
    } else if (extra?.pnlPct != null) {
      lines.push(`• P&amp;L: <b>${extra.pnlPct >= 0 ? '+' : ''}${extra.pnlPct.toFixed(2)}%</b>`)
    }
    lines.push(`<i>${fmtTime(signal.createdAt || signal.barTime)}</i>`)
    return this.sendMessage(lines.join('\n'), this.targetChatId)
  }

  async sendTestAlert() {
    this._refreshCreds()
    if (!this.enabled) return { ok: false, error: 'Telegram Bot Token is not configured' }
    if (!this.targetChatId) return { ok: false, error: 'No Chat ID linked yet — open your bot in Telegram and send /start, or enter Chat ID' }
    return this.sendRichAlert({
      kind: 'TEST',
      symbol: 'SYSTEM',
      headline: '✅ Telegram Alert Connection Verified!',
      summary: 'Your Trading Agents desktop will now notify you live on ARMED setups, entries, trailing stops, and exits.',
      createdAt: new Date().toISOString()
    })
  }

  async sendMessage(text, chatId, retries = 3) {
    if (!this.enabled || !chatId) return { ok: false, error: 'Telegram disabled or missing chatId' }
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const res = await fetch(`${this.base}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
          signal: AbortSignal.timeout(15000)
        })
        const json = await res.json()
        if (json.ok) {
          this.lastError = null
          return { ok: true, messageId: json.result?.message_id }
        }
        this.lastError = json.description || `HTTP ${res.status}`
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          this.store.log(`TELEGRAM_ERR: sendMessage: ${this.lastError}`)
          return { ok: false, error: this.lastError }
        }
      } catch (e) {
        this.lastError = e.message
      }
      if (attempt < retries) await delay(1000 * attempt)
    }
    this.store.log(`TELEGRAM_ERR: sendMessage: ${this.lastError}`)
    return { ok: false, error: this.lastError }
  }
}
