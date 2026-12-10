// Market data providers + bar sanitization, quality scoring, and live USD/INR FX.
// Primary: Twelve Data (optional API key)
// Fallback: Alpha Vantage (optional API key)
// Zero-key default: Yahoo Finance v8 chart API.
// Every bar returned has: { t (ISO UTC), open, high, low, close, volume, isClosed }.

export function parseTs(s) {
  let str = String(s || '').trim().replace(' ', 'T')
  const m = /([+-])(\d{2})(\d{2})$/.exec(str)
  if (m) str = str.slice(0, -5) + `${m[1]}${m[2]}:${m[3]}`
  const d = new Date(str)
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
}

export function intervalToMinutes(interval) {
  const s = String(interval || '5min').toLowerCase().trim()
  const m = /^(\d+)/.exec(s)
  if (!m) return 5
  const n = parseInt(m[1], 10)
  if (s.includes('h')) return n * 60
  if (s.includes('d')) return n * 1440
  return n || 5
}

// Merge ticks within the same time bucket instead of overwriting OHLCV,
// validate OHLC invariants, reject extreme single-bar spikes, and tag isClosed.
export function sanitizeBars(rawBars, intervalMinutes = 5, nowMs = Date.now()) {
  const stepSec = intervalMinutes > 0 ? intervalMinutes * 60 : 300
  const byBucket = new Map()
  let droppedInvalid = 0
  let repairedOhlc = 0

  for (const b of rawBars || []) {
    const ms = typeof b.t === 'number' ? b.t : Date.parse(b.t)
    if (!Number.isFinite(ms) || ms <= 0) { droppedInvalid++; continue }
    let open = Number(b.open)
    let high = Number(b.high)
    let low = Number(b.low)
    let close = Number(b.close)
    const volume = Number.isFinite(Number(b.volume)) && Number(b.volume) >= 0 ? Number(b.volume) : 0
    if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) {
      droppedInvalid++
      continue
    }
    const trueHigh = Math.max(high, open, close)
    const trueLow = Math.min(low, open, close)
    if (trueHigh !== high || trueLow !== low) {
      high = trueHigh
      low = trueLow
      repairedOhlc++
    }
    const rawSec = Math.floor(ms / 1000)
    const bucket = Math.floor(rawSec / stepSec) * stepSec
    const prev = byBucket.get(bucket)
    if (!prev) {
      byBucket.set(bucket, {
        t: new Date(bucket * 1000).toISOString(),
        open,
        high,
        low,
        close,
        volume,
        _bucketSec: bucket
      })
    } else {
      prev.high = Math.max(prev.high, high)
      prev.low = Math.min(prev.low, low)
      prev.close = close
      prev.volume = Math.max(prev.volume, volume)
    }
  }

  let sorted = [...byBucket.values()].sort((a, b) => a._bucketSec - b._bucketSec)

  // Drop isolated corrupt spike bars (>12% single-bar jump that reverts back within 2% on next bar).
  let droppedOutliers = 0
  if (sorted.length >= 3) {
    const filtered = [sorted[0]]
    for (let i = 1; i < sorted.length - 1; i++) {
      const p = filtered[filtered.length - 1].close
      const c = sorted[i].close
      const n = sorted[i + 1].close
      const jumpPrev = Math.abs(c - p) / p
      const revertNext = Math.abs(n - p) / p
      if (jumpPrev > 0.12 && revertNext < 0.025) {
        droppedOutliers++
        continue
      }
      filtered.push(sorted[i])
    }
    filtered.push(sorted[sorted.length - 1])
    sorted = filtered
  }

  const stepMs = stepSec * 1000
  const bars = sorted.map(({ _bucketSec, ...rest }) => {
    const barEndMs = _bucketSec * 1000 + stepMs
    return { ...rest, isClosed: barEndMs <= nowMs }
  })

  return {
    bars,
    stats: {
      rawCount: (rawBars || []).length,
      cleanCount: bars.length,
      droppedInvalid,
      droppedOutliers,
      repairedOhlc
    }
  }
}

export function computeBarQuality(bars, stats = {}, providerName = 'unknown', intervalMinutes = 5, nowMs = Date.now()) {
  const list = bars || []
  const recent = list.slice(-100)
  const n = recent.length
  if (!n) {
    return {
      provider: providerName,
      qualityScore: 0,
      hasVolume: false,
      barCount: 0,
      zeroVolPct: 100,
      flatBarPct: 100,
      droppedCount: (stats.droppedInvalid || 0) + (stats.droppedOutliers || 0),
      lastBarAgeSec: null,
      lastBarClosed: false,
      isStale: true,
      warnings: ['No bars available']
    }
  }

  const zeroVolCount = recent.filter((b) => !(Number(b.volume) > 0)).length
  const flatBarCount = recent.filter((b) => b.open === b.high && b.high === b.low && b.low === b.close).length
  const zeroVolPct = Math.round((zeroVolCount / n) * 100)
  const flatBarPct = Math.round((flatBarCount / n) * 100)
  const hasVolume = zeroVolPct < 80

  const last = list[list.length - 1]
  const lastMs = Date.parse(last.t)
  const lastBarAgeSec = Number.isFinite(lastMs) ? Math.max(0, Math.round((nowMs - lastMs) / 1000)) : null
  const staleThresholdSec = Math.max(intervalMinutes * 60 * 3, 900)
  const isStale = lastBarAgeSec !== null && lastBarAgeSec > staleThresholdSec

  // Check if recent 3 closed bars are completely identical (frozen feed)
  const closed = list.filter((b) => b.isClosed !== false)
  let frozen = false
  if (closed.length >= 3) {
    const c3 = closed.slice(-3)
    if (c3[0].close === c3[1].close && c3[1].close === c3[2].close && c3[0].high === c3[1].high) frozen = true
  }

  let score = 100
  const warnings = []
  if (!hasVolume) {
    score -= 15
    warnings.push('No volume reported by feed — VWAP & RVOL disabled (price-action + ADX active)')
  }
  if (flatBarPct > 15) {
    score -= Math.min(25, Math.round((flatBarPct - 15) * 0.6))
    warnings.push(`${flatBarPct}% flat candles in recent window`)
  }
  if ((stats.droppedOutliers || 0) > 0) {
    score -= 10
    warnings.push(`Filtered ${stats.droppedOutliers} outlier spike bar(s)`)
  }
  if ((stats.droppedInvalid || 0) > 5) {
    score -= 10
    warnings.push(`Dropped ${stats.droppedInvalid} empty/invalid bars`)
  }
  if (frozen) {
    score -= 20
    warnings.push('Last 3 closed bars are identical — feed may be frozen')
  }
  if (last.isClosed === false) {
    warnings.push('Latest candle is still forming — decisions evaluate on last closed candle')
  }

  return {
    provider: providerName,
    qualityScore: Math.max(0, Math.min(100, score)),
    hasVolume,
    barCount: list.length,
    zeroVolPct,
    flatBarPct,
    droppedCount: (stats.droppedInvalid || 0) + (stats.droppedOutliers || 0),
    repairedOhlc: stats.repairedOhlc || 0,
    lastBarAgeSec,
    lastBarClosed: last.isClosed !== false,
    isStale,
    frozen,
    warnings
  }
}

export class Provider {
  constructor(config, store) {
    this.config = config
    this.store = store
    this.fxCache = { rate: 84.5, updatedAt: 0, live: false }
  }

  async getUsdInr() {
    const ageMs = Date.now() - this.fxCache.updatedAt
    if (this.fxCache.live && ageMs < 10 * 60 * 1000) {
      return { rate: this.fxCache.rate, live: true, updatedAt: new Date(this.fxCache.updatedAt).toISOString() }
    }
    try {
      const url = 'https://query1.finance.yahoo.com/v8/finance/chart/USDINR%3DX?interval=5m&range=1d'
      const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0 (trading-agent)' } })
      const json = await res.json()
      const r0 = json?.chart?.result?.[0]
      const metaRate = Number(r0?.meta?.regularMarketPrice)
      const closes = r0?.indicators?.quote?.[0]?.close || []
      const lastValid = [...closes].reverse().find((v) => Number.isFinite(Number(v)) && Number(v) > 40)
      const rate = Number.isFinite(metaRate) && metaRate > 40 ? metaRate : Number(lastValid)
      if (Number.isFinite(rate) && rate > 40 && rate < 200) {
        this.fxCache = { rate, updatedAt: Date.now(), live: true }
        return { rate, live: true, updatedAt: new Date(this.fxCache.updatedAt).toISOString() }
      }
    } catch {
      /* keep cached fallback */
    }
    return {
      rate: this.fxCache.rate,
      live: this.fxCache.live,
      updatedAt: this.fxCache.updatedAt ? new Date(this.fxCache.updatedAt).toISOString() : null
    }
  }

  async getFxRate(currency = 'INR') {
    if (!currency || String(currency).toUpperCase() === 'INR') return { rate: 1, live: true }
    if (String(currency).toUpperCase() === 'USD') return this.getUsdInr()
    return { rate: 1, live: false }
  }

  async getBars(symDef) {
    const res = await this.getBarsWithMeta(symDef)
    return res.bars
  }

  async getBarsWithMeta(symDef) {
    const entries = Object.entries(this.config.data || {})
    const intervalMin = intervalToMinutes(this.config.interval)
    let lastErr
    for (const [, entry] of entries) {
      const apikey = process.env[entry.apikeyEnv] || (entry.provider === 'yahoo' ? 'free' : '')
      if (!apikey) continue
      try {
        let raw = []
        if (entry.provider === 'twelvedata') raw = await this._twelve(symDef, apikey)
        else if (entry.provider === 'alphavantage') raw = await this._av(symDef, apikey)
        else if (entry.provider === 'yahoo') {
          const y = await this._yahoo(symDef)
          raw = y.rows
          // Yahoo's intraday OHLC series for futures (GC=F, SI=F, CL=F) can stall for
          // hours while meta.regularMarketPrice keeps ticking. Fold that live quote
          // into the current candle so charts, signals and MTM are never stale.
          if (y.live) raw = [...raw, y.live]
        } else { lastErr = new Error(`unknown provider: ${entry.provider}`); continue }

        const { bars: clean, stats } = sanitizeBars(raw, intervalMin)
        const limit = Number(this.config.outputSize) || 600
        const bars = clean.slice(-limit)
        const quality = computeBarQuality(bars, stats, entry.provider, intervalMin)
        return { bars, quality, provider: entry.provider }
      } catch (e) {
        lastErr = e
      }
    }
    if (lastErr) throw lastErr
    throw new Error(
      `no market data provider available for ${symDef.id} (set ${(entries[0] && entries[0][1] && entries[0][1].apikeyEnv) || 'a provider key'} in the environment; yahoo works without a key)`
    )
  }

  async get1mBars(symDef) {
    if (!this._cache1m) this._cache1m = new Map()
    const cached = this._cache1m.get(symDef.id)
    if (cached && (Date.now() - cached.fetchedAt) < 10000) return cached.data
    const { rows, live } = await this._yahoo(symDef, '1m', '1d')
    const raw = live ? [...rows, live] : rows
    const { bars, stats } = sanitizeBars(raw, 1)
    const clean = bars.slice(-400)
    const data = { bars: clean, quality: computeBarQuality(clean, stats, 'yahoo', 1) }
    this._cache1m.set(symDef.id, { fetchedAt: Date.now(), data })
    return data
  }

  async getResearchBars(symDef, interval = '5m', range = '60d', maxAgeMs = 10 * 60 * 1000) {
    if (!this._researchCache) this._researchCache = new Map()
    const key = `${symDef.id}|${interval}|${range}`
    const cached = this._researchCache.get(key)
    if (cached && (Date.now() - cached.fetchedAt) < maxAgeMs) return cached.data
    const intervalMin = intervalToMinutes(interval)
    const { rows, live } = await this._yahoo(symDef, interval, range)
    const raw = (intervalMin <= 5 && live) ? [...rows, live] : rows
    const { bars, stats } = sanitizeBars(raw, intervalMin)
    const clean = bars.slice(-4500)
    const data = { bars: clean, quality: computeBarQuality(clean, stats, 'yahoo', intervalMin), interval }
    this._researchCache.set(key, { fetchedAt: Date.now(), data })
    return data
  }

  async _yahoo(symDef, intervalOverride = null, rangeOverride = null) {
    const interval = intervalOverride || String(this.config.interval).replace('min', 'm')
    const isIntraday = interval.endsWith('m') || interval.endsWith('h')
    const range = rangeOverride || (interval === '1m' ? '5d' : isIntraday ? '60d' : '2y')
    const url =
      `https://query1.finance.yahoo.com/v8/finance/chart/` +
      `${encodeURIComponent(symDef.providerSymbol)}?interval=${encodeURIComponent(interval)}&range=${range}`
    const res = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (trading-agent)' } })
    const json = await res.json()
    const err = json?.chart?.error || json?.error
    if (err) throw new Error(`yahoo: ${err.description || err.code || 'error'}`)
    const r0 = json?.chart?.result?.[0]
    if (!r0) throw new Error(`yahoo: no data found for ${symDef.providerSymbol}`)
    const timeline = r0.timeline || r0
    const ts = timeline.timestamp || r0.timestamp || []
    const quote = timeline.indicators?.quote?.[0] || r0.indicators?.quote?.[0] || {}
    const open = quote.open || []
    const high = quote.high || []
    const low = quote.low || []
    const close = quote.close || []
    const volume = quote.volume || []
    const n = Math.min(ts.length, close.length)
    const rows = []
    for (let i = 0; i < n; i++) {
      const raw = Number(ts[i])
      if (!Number.isFinite(raw) || raw <= 0) continue
      rows.push({
        t: raw * 1000,
        open: Number(open[i]),
        high: Number(high[i]),
        low: Number(low[i]),
        close: Number(close[i]),
        volume: Number(volume[i] ?? 0)
      })
    }
    return { rows, live: this._liveTick(r0.meta, rows) }
  }

  // Build one synthetic OHLC bar from the always-fresh meta quote.
  // Returns null when the quote is missing, stale or clearly corrupt.
  _liveTick(meta, rows) {
    const price = Number(meta?.regularMarketPrice)
    if (!Number.isFinite(price) || price <= 0) return null
    const now = Date.now()
    const tickMs = Number(meta?.regularMarketTime) > 0 ? Number(meta.regularMarketTime) * 1000 : now
    const tickAgeMs = now - tickMs
    // Quote older than 15 min: the chart series is the better source.
    if (tickAgeMs > 15 * 60 * 1000 || tickAgeMs < -2 * 60 * 1000) return null
    const last = rows[rows.length - 1]
    const ref = last && Number.isFinite(Number(last.close)) && Number(last.close) > 0 ? Number(last.close) : null
    // Reject absurd jumps (bad symbol mapping / split / stale quote).
    if (ref && Math.abs(price - ref) / ref > 0.25) return null
    const open = ref || price
    return {
      t: tickMs,
      open,
      high: Math.max(open, price),
      low: Math.min(open, price),
      close: price,
      volume: 0
    }
  }

  async _twelve(symDef, apikey) {
    const outSize = Math.max(Number(this.config.outputSize) || 600, 300)
    const url =
      `https://api.twelvedata.com/time_series` +
      `?symbol=${encodeURIComponent(symDef.providerSymbol)}` +
      `&interval=${encodeURIComponent(this.config.interval)}` +
      `&outputsize=${outSize}&format=json&apikey=${encodeURIComponent(apikey)}`
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) })
    const json = await res.json()
    if (json.status === 'error' || json.message) {
      throw new Error(`twelvedata: ${json.message || json.status}`)
    }
    const data = json.data || []
    const rows = data.map((d) => ({
      t: parseTs(d.datetime),
      open: Number(d.open),
      high: Number(d.high),
      low: Number(d.low),
      close: Number(d.close),
      volume: Number(d.volume || 0)
    }))
    rows.reverse()
    return rows
  }

  async _av(symDef, apikey) {
    const url =
      `https://www.alphavantage.co/query` +
      `?function=TIME_SERIES_INTRADAY` +
      `&symbol=${encodeURIComponent(symDef.providerSymbol)}` +
      `&interval=${encodeURIComponent(this.config.interval)}` +
      `&outputsize=full&apikey=${encodeURIComponent(apikey)}`
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) })
    const json = await res.json()
    if (json.Error || json['Error Message'] || json.Information) {
      throw new Error(`alphavantage: ${json['Error Message'] || json.Error || json.Information}`)
    }
    const key = Object.keys(json).find((k) => /^\d{4}-\d{2}-\d{2}/.test(k))
    if (!key) throw new Error('alphavantage: no time series data in response')
    const series = json[key] || {}
    const rows = Object.entries(series)
      .filter(([k]) => /^\d/.test(k))
      .map(([k, v]) => ({
        t: parseTs(k),
        open: Number(v['1. open']),
        high: Number(v['2. high']),
        low: Number(v['3. low']),
        close: Number(v['4. close']),
        volume: Number(v['5. volume'] || 0)
      }))
    rows.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))
    return rows
  }
}
