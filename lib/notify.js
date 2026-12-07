// Multi-channel real-time notification hub:
// - Stores alert history in memory + optional store log
// - Deduplicates repeated PRE_ENTRY alerts for the same (symbol, kind, dedupKey)
// - Broadcasts instantly to Dashboard clients via Server-Sent Events (SSE)
// - Dispatches to Telegram & optional Webhook URL

export class NotificationHub {
  constructor({ config, store, telegram = null }) {
    this.config = config
    this.store = store
    this.telegram = telegram
    this.alerts = store?.getAlerts ? store.getAlerts(100).reverse() : []
    this.seenKeys = new Map() // key -> timestamp
    this.sseClients = new Set()
  }

  get cfg() {
    const base = this.config.notifications || {}
    const rt = this.store?.getRuntime?.()?.notifications || {}
    return { ...base, ...rt }
  }

  setConfig(patch = {}) {
    const next = { ...this.cfg, ...patch }
    this.config.notifications = next
    this.store?.setRuntime?.({ notifications: next })
    return next
  }

  subscribeSse(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    })
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, serverTime: new Date().toISOString() })}\n\n`)
    this.sseClients.add(res)
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n') } catch {}
    }, 20000)
    res.on('close', () => {
      clearInterval(keepAlive)
      this.sseClients.delete(res)
    })
  }

  getAlerts(limit = 60) {
    return this.alerts.slice(-limit).reverse()
  }

  broadcastTick(tick = {}) {
    if (!this.sseClients.size) return
    const payload = `event: tick\ndata: ${JSON.stringify(tick)}\n\n`
    for (const client of this.sseClients) {
      try { client.write(payload) } catch { this.sseClients.delete(client) }
    }
  }

  emit(alert) {
    if (!alert || !alert.kind || !alert.symbol) return null
    if (alert.kind === 'PRE_ENTRY' && this.cfg.preAlerts === false) return null
    if (alert.kind === 'ENTRY' && this.cfg.entryAlerts === false) return null
    if (alert.kind === 'TRAIL' && this.cfg.trailAlerts === false) return null
    if ((alert.kind === 'MILESTONE' || alert.kind === 'NEAR_TP' || alert.kind === 'SL_WARN') && this.cfg.milestoneAlerts === false) return null
    if (alert.kind === 'EXIT' && this.cfg.exitAlerts === false) return null

    // Deduplicate identical pre-alerts within the same candle/bar
    if (alert.dedupKey) {
      const k = `${alert.symbol}|${alert.kind}|${alert.dedupKey}`
      const prev = this.seenKeys.get(k)
      if (prev && Date.now() - prev < 30 * 60 * 1000) return null
      this.seenKeys.set(k, Date.now())
      if (this.seenKeys.size > 400) {
        const oldest = this.seenKeys.keys().next().value
        this.seenKeys.delete(oldest)
      }
    }

    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt: new Date().toISOString(),
      ...alert
    }
    this.alerts.push(record)
    if (this.alerts.length > 200) this.alerts.shift()
    this.store?.pushAlert?.(record)

    // Log concise summary in Agent logs
    this.store?.log(`ALERT [${record.kind}] ${record.symbol}: ${record.headline || record.summary || ''}`)

    // Broadcast to live SSE dashboard clients
    const payload = `event: alert\ndata: ${JSON.stringify(record)}\n\n`
    for (const client of this.sseClients) {
      try { client.write(payload) } catch { this.sseClients.delete(client) }
    }

    // Dispatch to Telegram (if configured and enabled)
    if (!alert.skipTelegram && this.cfg.telegramEnabled !== false && this.telegram && typeof this.telegram.sendRichAlert === 'function') {
      this.telegram.sendRichAlert(record).catch(() => {})
    }

    // Dispatch to optional Webhook URL (Discord / Slack / custom)
    const webhookUrl = String(this.cfg.webhookUrl || '').trim()
    if (webhookUrl) {
      fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `${record.headline}\n${record.summary || ''}`,
          content: `**${record.headline}**\n${record.summary || ''}`,
          alert: record
        }),
        signal: AbortSignal.timeout(5000)
      }).catch(() => {})
    }

    return record
  }
}

