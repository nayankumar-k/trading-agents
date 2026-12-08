// Interactive Telegram Bot + Persistent Notification Dispatcher.
// Token & Chat ID resolve in priority: ENV -> Store runtime (data/state.json) -> config.json.
// Supports hot configuration from the UI, safe HTML escaping, /start Chat ID auto-capture,
// and remote commands (/status /armed /positions /wallet /rules /signals /trades /pause /resume).

function fmt(v) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(2) : String(v ?? '—')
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
  constructor({ store, config, agent = null }) {
    this.store = store
    this.config = config
    this.agent = agent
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
      if (msg?.text) this.handleMessage(msg)
    }
  }

  handleMessage(msg) {
    const text = msg.text.trim()
    const chatId = String(msg.chat.id)
    if (text === '/start' || text === '/connect') {
      this.targetChatId = chatId
      this.store?.setRuntime?.({ telegramChatId: chatId })
      this.store?.log(`TELEGRAM: linked chatId=${chatId}`)
      this.sendMessage(
        `✅ <b>Connected to Trading Agents!</b>\nChat ID: <code>${escHtml(chatId)}</code> (saved permanently)\n\nCommands:\n/status · /armed · /positions\n/wallet · /rules · /signals · /trades\n/pause · /resume`,
        chatId
      )
      return
    }
    const [rawCmd, ...rest] = text.split(/\s+/)
    const cmd = rawCmd.split('@')[0].toLowerCase()
    const arg = rest.join(' ')

    if (cmd === '/help') {
      return this.sendMessage(
        `<b>Commands:</b>\n/focus &lt;SYM|off&gt; — lock agent onto 1 symbol\n/status — engine state & AI mode\n/armed — setups coiling before breakout\n/positions — open trades & SL/TP\n/wallet — equity, P&amp;L &amp; fees\n/rules — active Playbook rules &amp; saved ₹\n/signals · /trades — history\n/pause · /resume — control live polling`,
        chatId
      )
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
      const aiMode = this.agent?.ai?.mode || this.store.getRuntime()?.aiMode || this.config.ai?.mode || 'OFF'
      const aiModel = this.agent?.ai?.model || this.store.getRuntime()?.aiModel || this.config.ai?.model || 'qwen3.5:4b'
      const eq = this.store.getEquity(this.config)
      const lines = [
        `<b>🤖 Trading Agent Status</b>`,
        `State: <b>${this.agent?.paused ? 'PAUSED' : 'RUNNING'}</b> (${this.agent?.dryRun ? 'DRY-RUN' : 'AUTO-PAPER'})`,
        `Wallet: <b>₹${fmt(eq)}</b> | Open: <b>${runningPos.length}</b>`,
        `AI Gate: <code>${escHtml(aiMode)}</code> (<code>${escHtml(aiModel)}</code>)`,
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
    if (alert.summary) lines.push(escHtml(alert.summary))
    if (alert.entryZone) lines.push(`Entry Zone: <code>${escHtml(alert.entryZone)}</code>`)
    if (alert.optionHint) lines.push(`Option Strike: <code>${escHtml(alert.optionHint)}</code>`)
    if (alert.triggerPrice != null) lines.push(`Trigger: <code>${fmt(alert.triggerPrice)}</code>`)
    if (alert.stopLoss != null) {
      lines.push(`SL: <code>${fmt(alert.stopLoss)}</code> | T1: <code>${fmt(alert.target1)}</code> | T2: <code>${fmt(alert.target2)}</code>`)
    }
    if (alert.qty != null) lines.push(`Qty: ${Number(alert.qty).toFixed(2)} | Risk: ₹${Number(alert.riskInr || 0).toFixed(0)}`)
    if (alert.expectedProfitInr != null && alert.bookedPnlInr == null) {
      lines.push(`Expected Profit: <code>+₹${Math.round(alert.expectedProfitInr)}</code> | Loss at SL: <code>₹${Math.round(alert.expectedLossInr ?? -Math.abs(alert.riskInr || 0))}</code>`)
    }
    if (alert.bookedPnlInr != null) {
      const lbl = alert.bookedPnlInr >= 0 ? 'Profit Booked' : 'Loss Booked'
      const val = `${alert.bookedPnlInr >= 0 ? '+' : '-'}₹${Math.abs(alert.bookedPnlInr).toFixed(2)}`
      const exp = alert.expectedProfitInr != null ? ` (Expected +₹${Math.round(alert.expectedProfitInr)})` : ''
      lines.push(`${lbl}: <code>${val}</code>${escHtml(exp)}`)
    }
    if (alert.aiThesis) lines.push(`AI (${escHtml(alert.aiVerdict)}): ${escHtml(alert.aiThesis)}`)
    lines.push(`<i>${fmtTime(alert.createdAt || new Date().toISOString())}</i>`)
    return this.sendMessage(lines.join('\n'), this.targetChatId)
  }

  async sendSignal(signal, extra) {
    if (!this.enabled || !this.targetChatId) return { ok: false, skipped: true }
    const dir = signal.direction === 'long' ? 'LONG' : 'SHORT'
    const lines = [`📈 <b>SIGNAL | ${escHtml(signal.symbol)} | ${dir}</b>`, `Entry: <code>${fmt(signal.price)}</code>`]
    if (extra?.stopLoss != null) lines.push(`Stop loss: <code>${fmt(extra.stopLoss)}</code>`)
    if (extra?.takeProfit != null) lines.push(`Take profit: <code>${fmt(extra.takeProfit)}</code>`)
    if (extra?.expectedProfitInr != null && extra?.netPnl == null) {
      lines.push(`Expected Profit: <code>+₹${Math.round(extra.expectedProfitInr)}</code>`)
    }
    if (extra?.netPnl != null) {
      const pLbl = Number(extra.netPnl) >= 0 ? 'Profit Booked' : 'Loss Booked'
      const pVal = `${Number(extra.netPnl) >= 0 ? '+' : '-'}₹${Math.abs(Number(extra.netPnl)).toFixed(2)}`
      lines.push(`${pLbl}: <code>${pVal}</code>${extra?.pnlPct != null ? ` (${extra.pnlPct >= 0 ? '+' : ''}${extra.pnlPct.toFixed(2)}%)` : ''}`)
    } else if (extra?.pnlPct != null) {
      lines.push(`P&amp;L: ${extra.pnlPct >= 0 ? '+' : ''}${extra.pnlPct.toFixed(2)}%`)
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
