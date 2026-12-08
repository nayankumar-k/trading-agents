// Closed-loop mistake learning engine:
// 1) Deterministic post-mortem classifier for losing/breakeven trades
// 2) Persistent Mistake Playbook (data/playbook.json) with Balanced escalation & decay
// 3) Compact (~45-token) AI memory builder safe for CPU qwen3.5:4b num_ctx=512
// 4) Counterfactual shadow-trade outcome evaluator & AI calibration scorecard
// 5) Ollama Modelfile + JSONL fine-tuning dataset exporter

export function parseNearestBarrierAtr(nearestLevel = '') {
  const m = /([0-9]+(?:\.[0-9]+)?)\s*ATR\s+to\s+([A-Z0-9_]+)/i.exec(String(nearestLevel || ''))
  if (!m) return { distAtr: null, levelName: null }
  return { distAtr: Number(m[1]), levelName: m[2].toUpperCase() }
}

export function extractPatternCode(entry = {}) {
  if (entry.pattern) return String(entry.pattern)
  const known = [
    'BULL_ENGULF_PULLBACK', 'BEAR_ENGULF_PULLBACK',
    'PINBAR_HAMMER', 'SHOOTING_STAR',
    'BREAK_RETEST_LONG', 'BREAK_RETEST_SHORT',
    'INSIDE_BAR_BREAK_LONG', 'INSIDE_BAR_BREAK_SHORT',
    'DOUBLE_BOTTOM_NECKLINE', 'DOUBLE_TOP_NECKLINE'
  ]
  const thesis = String(entry.entryThesis || '')
  if (/Shooting Star/i.test(thesis)) return 'SHOOTING_STAR'
  if (/Hammer|Pin Bar/i.test(thesis)) return 'PINBAR_HAMMER'
  if (/Bullish Engulf/i.test(thesis)) return 'BULL_ENGULF_PULLBACK'
  if (/Bearish Engulf/i.test(thesis)) return 'BEAR_ENGULF_PULLBACK'
  if (/Double Bottom/i.test(thesis)) return 'DOUBLE_BOTTOM_NECKLINE'
  if (/Double Top/i.test(thesis)) return 'DOUBLE_TOP_NECKLINE'
  if (/Break & Retest/i.test(thesis)) return entry.direction === 'short' ? 'BREAK_RETEST_SHORT' : 'BREAK_RETEST_LONG'
  if (/Inside Bar/i.test(thesis)) return entry.direction === 'short' ? 'INSIDE_BAR_BREAK_SHORT' : 'INSIDE_BAR_BREAK_LONG'
  for (const k of known) {
    if ((entry.tags || []).includes(k) || thesis.includes(k)) return k
  }
  return '*'
}

export function classifyMistake(entry = {}) {
  const net = Number(entry.netPnl)
  const gross = Number(entry.grossPnl)
  if (Number.isFinite(net) && net > 0) {
    return {
      category: 'NONE',
      label: 'Winner',
      avoidanceRule: null
    }
  }

  const { distAtr, levelName } = parseNearestBarrierAtr(entry.nearestLevel)
  const adx = Number(entry.adx)
  const mfe = Number(entry.maxFavorableR) || 0
  const mae = Number(entry.maxAdverseR) || 0
  const dur = Number(entry.durationMin)
  const rReal = Number(entry.rMultipleRealized) || 0
  const dir = String(entry.direction || '').toUpperCase()
  const sym = entry.symbol || '*'

  if (distAtr !== null && distAtr < 0.5) {
    return {
      category: 'BARRIER_ENTRY',
      label: `Entered too close to ${levelName || 'key level'} (${distAtr.toFixed(2)} ATR)`,
      avoidanceRule: `Avoid ${sym} ${dir} within 0.5 ATR of ${levelName || 'key level'}`
    }
  }
  if (Number.isFinite(gross) && gross > 0 && Number.isFinite(net) && net <= 0) {
    return {
      category: 'FEE_DRAG_LOSS',
      label: 'Gross profit wiped out by brokerage & taxes',
      avoidanceRule: `Require >=5x fee cushion on ${sym} before entry`
    }
  }
  if (entry.exitReason === 'STOP_LOSS' && mfe >= 0.8) {
    return {
      category: 'GIVEBACK_REVERSAL',
      label: `Reached +${mfe.toFixed(2)}R MFE before stopping out`,
      avoidanceRule: `Lock gains earlier on ${sym} ${dir} (+0.8R breakeven)`
    }
  }
  if (Number.isFinite(adx) && adx < 25) {
    return {
      category: 'WEAK_TREND_CHOP',
      label: `Low ADX (${adx.toFixed(1)}) chop stop-out`,
      avoidanceRule: `Wait for ADX >= 25 on ${sym} ${dir} setups`
    }
  }
  if (entry.exitReason === 'STOP_LOSS' && Number.isFinite(dur) && dur <= 35 && mfe < 0.45 && mae >= 0.5) {
    return {
      category: 'NOISE_STOP_OUT',
      label: `Rapid stop-out in ${dur}m noise (${mae.toFixed(2)}R MAE)`,
      avoidanceRule: `Skip tight noise stop on ${sym} ${dir}; wait pullback`
    }
  }
  if (entry.aiVerdict === 'APPROVE' && rReal <= -0.8) {
    return {
      category: 'AI_FALSE_APPROVE',
      label: 'AI approved trade that stopped out cleanly',
      avoidanceRule: `Be stricter with ${sym} ${dir} ${extractPatternCode(entry)}`
    }
  }
  return {
    category: entry.exitReason === 'STOP_LOSS' ? 'STOP_OUT' : 'EARLY_EXIT',
    label: `Closed at ${rReal.toFixed(2)}R (${entry.exitReason || 'EXIT'})`,
    avoidanceRule: `Review ${sym} ${dir} confirmation before entry`
  }
}

export function ruleMatchesContext(rule, ctx = {}, nowMs = Date.now()) {
  if (!rule || rule.active === false) return false
  if (rule.expiresAt && Date.parse(rule.expiresAt) <= nowMs) return false
  if (rule.symbol && rule.symbol !== '*' && rule.symbol !== ctx.symbol) return false
  if (rule.direction && rule.direction !== '*' && rule.direction !== ctx.direction) return false
  if (rule.pattern && rule.pattern !== '*' && ctx.pattern && rule.pattern !== ctx.pattern) return false
  if (rule.regime && rule.regime !== '*' && ctx.regime && rule.regime !== ctx.regime) return false
  if (rule.mistakeCategory === 'BARRIER_ENTRY' && Number.isFinite(ctx.nearestBarrierDistAtr)) {
    if (ctx.nearestBarrierDistAtr >= 0.55) return false
  }
  return true
}

export function buildRuleId(symbol, direction, pattern, category) {
  return `${symbol || '*'}|${direction || '*'}|${pattern || '*'}|${category || 'GEN'}`
}

export function updatePlaybookFromTrade(rules = [], entry = {}, aiPostMortem = null) {
  const next = rules.map((r) => ({ ...r }))
  if (!entry || entry.status !== 'closed') return { rules: next, classification: null, changedRule: null }

  const pattern = extractPatternCode(entry)
  const dir = String(entry.direction || '*').toLowerCase()
  const netPnl = Number(entry.netPnl) || 0
  const rReal = Number(entry.rMultipleRealized) || 0
  const nowIso = new Date().toISOString()

  if (netPnl > 0) {
    // Reward matching rules & relax non-pinned penalties if setup recovers
    for (const r of next) {
      if (r.symbol === entry.symbol && r.direction === dir && (r.pattern === '*' || r.pattern === pattern)) {
        r.winsCount = (r.winsCount || 0) + 1
        r.consecutiveLosses = 0
        r.netPnl = Math.round(((r.netPnl || 0) + netPnl) * 100) / 100
        const total = (r.winsCount || 0) + (r.lossesCount || 0)
        r.avgR = Math.round((((r.avgR || 0) * (total - 1)) + rReal) / Math.max(1, total) * 100) / 100
        r.updatedAt = nowIso
        if (!r.pinnedByUser && r.winsCount >= 2 && r.avgR > 0 && r.enforcement !== 'WARN_PROMPT') {
          r.enforcement = 'WARN_PROMPT'
        }
      }
    }
    return { rules: next, classification: { category: 'NONE', label: 'Winner', avoidanceRule: null }, changedRule: null }
  }

  const cls = classifyMistake(entry)
  const ruleText = String(aiPostMortem?.avoidanceRule || cls.avoidanceRule || `${entry.symbol} ${dir} guard`).slice(0, 95)
  const id = buildRuleId(entry.symbol, dir, pattern, cls.category)
  let rule = next.find((r) => r.id === id)

  if (!rule) {
    rule = {
      id,
      symbol: entry.symbol,
      direction: dir,
      pattern,
      regime: entry.regime || '*',
      mistakeCategory: cls.category,
      ruleText,
      sourceTradeId: entry.id,
      lossesCount: 1,
      winsCount: 0,
      consecutiveLosses: 1,
      netPnl: Math.round(netPnl * 100) / 100,
      avgR: Math.round(rReal * 100) / 100,
      shadowSavedCount: 0,
      shadowSavedInr: 0,
      shadowFalseBlocks: 0,
      consecutiveShadowMisses: 0,
      enforcement: 'WARN_PROMPT', // Balanced: 1st loss warns AI & trader; 2+ consecutive losses drop to 0.5x caution
      pinnedByUser: false,
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastTriggeredAt: nowIso
    }
    next.push(rule)
  } else {
    rule.lossesCount = (rule.lossesCount || 0) + 1
    rule.consecutiveLosses = (rule.consecutiveLosses || 0) + 1
    rule.netPnl = Math.round(((rule.netPnl || 0) + netPnl) * 100) / 100
    const total = (rule.winsCount || 0) + (rule.lossesCount || 0)
    rule.avgR = Math.round((((rule.avgR || 0) * (total - 1)) + rReal) / Math.max(1, total) * 100) / 100
    rule.ruleText = ruleText
    rule.active = true
    rule.updatedAt = nowIso
    rule.lastTriggeredAt = nowIso
    // Balanced escalation: 2+ consecutive losses -> SOFT_CAUTION (0.5x size + score penalty)
    if (!rule.pinnedByUser && rule.consecutiveLosses >= 2 && rule.enforcement === 'WARN_PROMPT') {
      rule.enforcement = 'SOFT_CAUTION'
    }
  }

  return { rules: next.slice(-120), classification: cls, changedRule: rule }
}

export function updatePlaybookFromUserNote(rules = [], entry = {}) {
  const next = rules.map((r) => ({ ...r }))
  if (!entry || !entry.symbol) return next
  const rating = Number(entry.rating)
  const dir = String(entry.direction || '*').toLowerCase()
  const pattern = extractPatternCode(entry)
  const cls = classifyMistake(entry)
  const category = cls.category === 'NONE' ? 'USER_NOTE' : cls.category
  const id = buildRuleId(entry.symbol, dir, pattern, category)
  const customText = String(entry.lesson || entry.notes || cls.avoidanceRule || '').trim().slice(0, 95)
  const nowIso = new Date().toISOString()

  if (Number.isFinite(rating) && rating >= 1 && rating <= 2) {
    let rule = next.find((r) => r.id === id)
    if (!rule) {
      rule = {
        id,
        symbol: entry.symbol,
        direction: dir,
        pattern,
        regime: entry.regime || '*',
        mistakeCategory: category,
        ruleText: customText || `User-pinned block on ${entry.symbol} ${dir} ${pattern}`,
        sourceTradeId: entry.id,
        lossesCount: Number(entry.netPnl) <= 0 ? 1 : 0,
        winsCount: Number(entry.netPnl) > 0 ? 1 : 0,
        consecutiveLosses: Number(entry.netPnl) <= 0 ? 1 : 0,
        netPnl: Math.round((Number(entry.netPnl) || 0) * 100) / 100,
        avgR: Number(entry.rMultipleRealized) || 0,
        shadowSavedCount: 0,
        shadowSavedInr: 0,
        shadowFalseBlocks: 0,
        consecutiveShadowMisses: 0,
        enforcement: 'TEMP_BLOCK',
        pinnedByUser: true,
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastTriggeredAt: nowIso
      }
      next.push(rule)
    } else {
      if (customText) rule.ruleText = customText
      rule.pinnedByUser = true
      rule.enforcement = 'TEMP_BLOCK'
      rule.active = true
      rule.updatedAt = nowIso
    }
  } else if (Number.isFinite(rating) && rating >= 4) {
    for (const r of next) {
      if (r.symbol === entry.symbol && r.direction === dir && !r.pinnedByUser) {
        r.enforcement = 'WARN_PROMPT'
        r.consecutiveLosses = 0
        r.updatedAt = nowIso
      }
    }
  }
  return next
}

export function evaluatePlaybookGuards(rules = [], ctx = {}, nowMs = Date.now()) {
  const matches = (rules || []).filter((r) => ruleMatchesContext(r, ctx, nowMs))
  if (!matches.length) {
    return {
      matchingRules: [],
      enforcement: 'NONE',
      sizeMultiplier: 1,
      scorePenalty: 0,
      blockReason: null,
      promptLines: []
    }
  }
  const hasBlock = matches.find((r) => r.enforcement === 'TEMP_BLOCK')
  const hasCaution = matches.find((r) => r.enforcement === 'SOFT_CAUTION')
  const enforcement = hasBlock ? 'TEMP_BLOCK' : hasCaution ? 'SOFT_CAUTION' : 'WARN_PROMPT'
  const sizeMultiplier = hasBlock ? 0 : hasCaution ? 0.5 : 1
  const scorePenalty = hasCaution ? 10 : 0
  const blockReason = hasBlock ? `Playbook Guardrail (${hasBlock.id}): ${hasBlock.ruleText}` : null
  const promptLines = matches
    .sort((a, b) => (b.pinnedByUser ? 1 : 0) - (a.pinnedByUser ? 1 : 0) || (b.lossesCount || 0) - (a.lossesCount || 0))
    .slice(0, 3)
    .map((r, idx) => `${idx + 1})${r.ruleText}`)
  return { matchingRules: matches, enforcement, sizeMultiplier, scorePenalty, blockReason, promptLines }
}

export function buildCompactMemoryContext({
  symbol,
  direction = 'neutral',
  pattern = '*',
  regime = '*',
  nearestBarrierDistAtr = null,
  journalHistory = [],
  playbookRules = []
} = {}) {
  const closed = (journalHistory || []).filter((j) => j.status === 'closed')
  const symClosed = closed.filter((j) => j.symbol === symbol)
  const dirClosed = symClosed.filter((j) => String(j.direction || '').toLowerCase() === String(direction || '').toLowerCase())

  const fmtBucket = (arr) => {
    if (!arr.length) return '0W/0L'
    const w = arr.filter((x) => Number(x.netPnl) > 0).length
    const l = arr.length - w
    const avgR = arr.reduce((s, x) => s + (Number(x.rMultipleRealized) || 0), 0) / arr.length
    return `${w}W/${l}L(${avgR >= 0 ? '+' : ''}${avgR.toFixed(2)}R)`
  }

  const guards = evaluatePlaybookGuards(playbookRules, {
    symbol,
    direction: String(direction || '').toLowerCase(),
    pattern,
    regime,
    nearestBarrierDistAtr
  })

  const histLine = symClosed.length
    ? `HIST:${symbol}=${fmtBucket(symClosed)} ${String(direction || '').toUpperCase()}=${fmtBucket(dirClosed)}`
    : ''
  const memLine = guards.promptLines.length ? `MEM:${guards.promptLines.slice(0, 2).join(';')}` : ''

  return {
    histLine,
    memLine,
    guards
  }
}

export function evaluateShadowOutcome(shadow, bar) {
  if (!shadow || shadow.status !== 'OPEN' || !bar) return null
  const high = Number(bar.high)
  const low = Number(bar.low)
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null
  const isLong = shadow.direction === 'long'
  const slHit = isLong ? low <= Number(shadow.stopLoss) : high >= Number(shadow.stopLoss)
  const tpHit = isLong ? high >= Number(shadow.target1) : low <= Number(shadow.target1)
  const barMs = Date.parse(bar.t)

  // Conservative ordering: if both hit inside one bar, mark LOSS
  if (slHit) {
    return {
      status: 'CLOSED',
      outcome: 'LOSS', // Shadow stopped out -> the block SAVED capital
      exitPrice: Number(shadow.stopLoss),
      resolvedAt: bar.t || new Date().toISOString(),
      pnlInr: -(Number(shadow.estRiskInr) || 0)
    }
  }
  if (tpHit) {
    const rMult = Number(shadow.slDistance) > 0
      ? Math.abs(Number(shadow.target1) - Number(shadow.entryPrice)) / Number(shadow.slDistance)
      : 1.2
    return {
      status: 'CLOSED',
      outcome: 'WIN', // Shadow would have hit TP1 -> the block MISSED gains
      exitPrice: Number(shadow.target1),
      resolvedAt: bar.t || new Date().toISOString(),
      pnlInr: Math.round(((Number(shadow.estRiskInr) || 0) * rMult) * 100) / 100
    }
  }
  if (shadow.expiresAt && Number.isFinite(barMs) && barMs >= Date.parse(shadow.expiresAt)) {
    return {
      status: 'CLOSED',
      outcome: 'EXPIRED',
      exitPrice: Number(bar.close) || shadow.entryPrice,
      resolvedAt: bar.t || new Date().toISOString(),
      pnlInr: 0
    }
  }
  return null
}

export function updatePlaybookFromShadow(rules = [], shadow = {}) {
  if (!shadow.ruleId || shadow.outcome === 'EXPIRED') return rules
  return (rules || []).map((r) => {
    if (r.id !== shadow.ruleId) return r
    const copy = { ...r }
    if (shadow.outcome === 'LOSS') {
      copy.shadowSavedCount = (copy.shadowSavedCount || 0) + 1
      copy.shadowSavedInr = Math.round(((copy.shadowSavedInr || 0) + Math.abs(shadow.pnlInr || 0)) * 100) / 100
      copy.consecutiveShadowMisses = 0
    } else if (shadow.outcome === 'WIN') {
      copy.shadowFalseBlocks = (copy.shadowFalseBlocks || 0) + 1
      copy.consecutiveShadowMisses = (copy.consecutiveShadowMisses || 0) + 1
      // Auto-unlearn false positive blocks after 3 consecutive shadow wins (unless user pinned)
      if (!copy.pinnedByUser && copy.consecutiveShadowMisses >= 3 && copy.enforcement !== 'WARN_PROMPT') {
        copy.enforcement = 'WARN_PROMPT'
      }
    }
    copy.updatedAt = new Date().toISOString()
    return copy
  })
}

export function computeCalibrationMetrics(journal = [], shadows = [], playbook = []) {
  const closed = (journal || []).filter((j) => j.status === 'closed')
  const mistakesMap = {}
  for (const j of closed) {
    if ((Number(j.netPnl) || 0) > 0) continue
    const cat = j.mistakeCategory || classifyMistake(j).category
    const g = (mistakesMap[cat] = mistakesMap[cat] || { category: cat, count: 0, netPnl: 0 })
    g.count++
    g.netPnl = Math.round((g.netPnl + (Number(j.netPnl) || 0)) * 100) / 100
  }

  const byAiVerdict = {}
  for (const j of closed) {
    const v = j.aiVerdict || 'NONE'
    const g = (byAiVerdict[v] = byAiVerdict[v] || { verdict: v, trades: 0, wins: 0, netPnl: 0, sumR: 0 })
    g.trades++
    if ((Number(j.netPnl) || 0) > 0) g.wins++
    g.netPnl = Math.round((g.netPnl + (Number(j.netPnl) || 0)) * 100) / 100
    g.sumR += Number(j.rMultipleRealized) || 0
  }
  const aiVerdictStats = Object.values(byAiVerdict).map((g) => ({
    ...g,
    winRate: g.trades ? Math.round((g.wins / g.trades) * 1000) / 10 : 0,
    avgR: g.trades ? Math.round((g.sumR / g.trades) * 100) / 100 : 0
  }))

  const closedShadows = (shadows || []).filter((s) => s.status === 'CLOSED')
  const aiVetoes = closedShadows.filter((s) => s.blockSource === 'AI_VETO')
  const savedShadows = closedShadows.filter((s) => s.outcome === 'LOSS')
  const missedShadows = closedShadows.filter((s) => s.outcome === 'WIN')
  const savedInr = Math.round(savedShadows.reduce((s, x) => s + Math.abs(x.pnlInr || 0), 0) * 100) / 100
  const missedInr = Math.round(missedShadows.reduce((s, x) => s + Math.abs(x.pnlInr || 0), 0) * 100) / 100
  const decisive = savedShadows.length + missedShadows.length
  const vetoAccuracyPct = decisive ? Math.round((savedShadows.length / decisive) * 1000) / 10 : null

  return {
    closedLosses: closed.filter((j) => (Number(j.netPnl) || 0) <= 0).length,
    mistakesByCategory: Object.values(mistakesMap).sort((a, b) => a.netPnl - b.netPnl),
    aiVerdictStats,
    shadowStats: {
      openCount: (shadows || []).filter((s) => s.status === 'OPEN').length,
      closedCount: closedShadows.length,
      aiVetoCount: aiVetoes.length,
      savedCount: savedShadows.length,
      missedCount: missedShadows.length,
      expiredCount: closedShadows.filter((s) => s.outcome === 'EXPIRED').length,
      vetoAccuracyPct,
      savedInr,
      missedInr,
      netValueSavedInr: Math.round((savedInr - missedInr) * 100) / 100
    },
    playbookStats: {
      total: (playbook || []).length,
      active: (playbook || []).filter((r) => r.active !== false).length,
      pinned: (playbook || []).filter((r) => r.pinnedByUser).length,
      caution: (playbook || []).filter((r) => r.active !== false && r.enforcement === 'SOFT_CAUTION').length,
      blocked: (playbook || []).filter((r) => r.active !== false && r.enforcement === 'TEMP_BLOCK').length
    }
  }
}

export function buildTrainingExports({ journal = [], shadows = [], playbook = [], baseModel = 'qwen3.5:4b' } = {}) {
  const activeRules = (playbook || []).filter((r) => r.active !== false).slice(0, 12)
  const ruleLines = activeRules.map((r, i) => `${i + 1}. [${r.symbol} ${String(r.direction || '*').toUpperCase()}] ${r.ruleText}`).join('\n')
  const systemText = [
    'Intraday risk gate. v: A=approve, C=caution(half size), V=veto. Keep r under 12 words.',
    ruleLines ? `Learned Playbook Guardrails:\n${ruleLines}` : ''
  ].filter(Boolean).join('\n')

  const modelfile = [
    `FROM ${baseModel}`,
    'PARAMETER temperature 0.1',
    'PARAMETER num_ctx 512',
    `SYSTEM """\n${systemText}\n"""`
  ].join('\n')

  const jsonlRows = []
  for (const j of (journal || []).filter((x) => x.status === 'closed')) {
    const net = Number(j.netPnl) || 0
    const idealV = net > 0 ? 'A' : ((j.rMultipleRealized ?? 0) <= -0.8 ? 'V' : 'C')
    const reason = net > 0
      ? `${j.pattern || 'Trend'} cleanly hit +${j.rMultipleRealized ?? 0}R`
      : `${j.mistakeCategory || 'LOSS'}: ${j.lesson || j.aiReview || 'avoid repeat'}`.slice(0, 80)
    const userLine = `${j.symbol} ${String(j.direction || '').toUpperCase()} s=${j.score ?? 75} ADX=${Math.round(j.adx || 0)} RSI=${Math.round(j.rsi || 50)} lvl=${j.nearestLevel || '-'}`
    jsonlRows.push(JSON.stringify({
      messages: [
        { role: 'system', content: 'Intraday risk gate. v: A=approve, C=caution(half size), V=veto. Keep r under 12 words.' },
        { role: 'user', content: userLine },
        { role: 'assistant', content: JSON.stringify({ v: idealV, r: reason, ruleRef: j.mistakeCategory || '' }) }
      ]
    }))
  }
  for (const s of (shadows || []).filter((x) => x.status === 'CLOSED' && x.outcome !== 'EXPIRED')) {
    const idealV = s.outcome === 'LOSS' ? 'V' : 'A'
    const reason = s.outcome === 'LOSS'
      ? `Blocked setup hit shadow SL (${s.blockedBy || 'guard'})`.slice(0, 80)
      : `Setup reached shadow TP1 cleanly (+${s.pnlInr || 0} INR)`
    jsonlRows.push(JSON.stringify({
      messages: [
        { role: 'system', content: 'Intraday risk gate. v: A=approve, C=caution(half size), V=veto. Keep r under 12 words.' },
        { role: 'user', content: s.compactLine || `${s.symbol} ${String(s.direction || '').toUpperCase()} blocked=${s.blockedBy}` },
        { role: 'assistant', content: JSON.stringify({ v: idealV, r: reason, ruleRef: s.ruleId || '' }) }
      ]
    }))
  }

  return {
    modelfile,
    jsonl: jsonlRows.join('\n'),
    exampleCount: jsonlRows.length,
    activeRuleCount: activeRules.length
  }
}

export function computeAdaptiveEdge({ symbol, direction = 'neutral', pattern = '*', journalHistory = [] } = {}) {
  const closed = (journalHistory || []).filter((j) => j.status === 'closed' && j.symbol === symbol)
  const dir = String(direction || '').toLowerCase()
  const pat = String(pattern || '*').toUpperCase()
  const patBucket = pat && pat !== '*' ? closed.filter((j) => String(j.pattern || '').toUpperCase() === pat) : []
  const bucket = patBucket.length >= 2
    ? patBucket
    : closed.filter((j) => String(j.direction || '').toLowerCase() === dir)

  if (bucket.length < 2) {
    return { scoreAdj: 0, sizeMultiplier: 1, tag: 'NEUTRAL', trades: bucket.length, winRate: null, avgR: null, reason: 'Building baseline sample' }
  }
  const sorted = [...bucket].sort((a, b) => Date.parse(a.exitAt || a.entryAt || 0) - Date.parse(b.exitAt || b.entryAt || 0))
  const wins = sorted.filter((x) => Number(x.netPnl) > 0).length
  const winRate = wins / sorted.length
  const avgR = sorted.reduce((s, x) => s + (Number(x.rMultipleRealized) || 0), 0) / sorted.length
  const tail = sorted.slice(-2)
  const last2Losses = tail.length === 2 && tail.every((x) => Number(x.netPnl) <= 0)
  const last2Wins = tail.length === 2 && tail.every((x) => Number(x.netPnl) > 0)

  if (sorted.length >= 3 && winRate >= 0.6 && avgR > 0.25 && !last2Losses) {
    return {
      scoreAdj: 8,
      sizeMultiplier: 1,
      tag: 'PROVEN_EDGE',
      trades: sorted.length,
      winRate: Math.round(winRate * 1000) / 10,
      avgR: Math.round(avgR * 100) / 100,
      reason: `Proven edge (${wins}/${sorted.length} wins, +${avgR.toFixed(2)}R avg)`
    }
  }
  if (last2Losses || (sorted.length >= 2 && avgR <= -0.35)) {
    return {
      scoreAdj: -10,
      sizeMultiplier: 0.5,
      tag: 'ADAPT_DEFENSE',
      trades: sorted.length,
      winRate: Math.round(winRate * 1000) / 10,
      avgR: Math.round(avgR * 100) / 100,
      reason: last2Losses
        ? `2 consecutive losses on ${symbol} ${pat !== '*' ? pat : dir.toUpperCase()} — 0.5x size & -10 score`
        : `Negative expectancy (${avgR.toFixed(2)}R avg) — 0.5x size & -10 score`
    }
  }
  return {
    scoreAdj: last2Wins ? 4 : 0,
    sizeMultiplier: 1,
    tag: last2Wins ? 'WARM_STREAK' : 'NEUTRAL',
    trades: sorted.length,
    winRate: Math.round(winRate * 1000) / 10,
    avgR: Math.round(avgR * 100) / 100,
    reason: `${wins}/${sorted.length} wins (${avgR >= 0 ? '+' : ''}${avgR.toFixed(2)}R avg)`
  }
}

export function summarizeAiBrain({ journal = [], shadows = [], playbook = [] } = {}) {
  const closed = (journal || []).filter((j) => j.status === 'closed')
  const wins = closed.filter((j) => Number(j.netPnl) > 0)
  const losses = closed.filter((j) => Number(j.netPnl) <= 0)
  const grossWin = wins.reduce((s, x) => s + (Number(x.netPnl) || 0), 0)
  const grossLoss = Math.abs(losses.reduce((s, x) => s + (Number(x.netPnl) || 0), 0))
  const avgR = closed.length ? closed.reduce((s, x) => s + (Number(x.rMultipleRealized) || 0), 0) / closed.length : 0
  const cal = computeCalibrationMetrics(journal, shadows, playbook)
  const recentLessons = closed
    .filter((j) => j.aiReview || j.lesson || j.avoidanceRule)
    .slice(0, 6)
    .map((j) => ({
      id: j.id,
      symbol: j.symbol,
      direction: j.direction,
      netPnl: j.netPnl,
      r: j.rMultipleRealized,
      text: j.aiReview || j.avoidanceRule || j.lesson,
      exitAt: j.exitAt
    }))
  return {
    totalTrades: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : null,
    profitFactor: grossLoss > 0 ? Math.round((grossWin / grossLoss) * 100) / 100 : (grossWin > 0 ? 9.99 : null),
    avgR: Math.round(avgR * 100) / 100,
    recentLessons,
    ...cal
  }
}

