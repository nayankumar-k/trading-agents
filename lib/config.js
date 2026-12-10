import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'

export const DEFAULT_CONFIG = {
  symbols: [
    { id: 'NIFTY50', providerSymbol: '^NSEI', type: 'index', currency: 'INR', unit: 'pts', hours: { open: '09:15', close: '15:30', tz: '+05:30' }, holidays: [] },
    { id: 'BANKNIFTY', providerSymbol: '^NSEBANK', type: 'index', currency: 'INR', unit: 'pts', hours: { open: '09:15', close: '15:30', tz: '+05:30' }, holidays: [] },
    { id: 'GOLD', providerSymbol: 'GC=F', type: 'commodity', currency: 'USD', unit: 'oz', hours: { open: '00:00', close: '23:59', tz: '+05:30' }, holidays: [] },
    { id: 'SILVER', providerSymbol: 'SI=F', type: 'commodity', currency: 'USD', unit: 'oz', hours: { open: '00:00', close: '23:59', tz: '+05:30' }, holidays: [] },
    { id: 'CRUDE_OIL', providerSymbol: 'CL=F', type: 'commodity', currency: 'USD', unit: 'bbl', hours: { open: '00:00', close: '23:59', tz: '+00:00' }, holidays: [] }
  ],
  interval: '5min',
  outputSize: 1200,
  strategy: {
    name: 'Sniper-Pattern-v3',
    mode: 'multifactor',
    signalTimeframeMin: 15,
    requirePattern: true,
    minRewardToFeeMult: 4.5,
    fastEma: 20,
    slowEma: 50,
    supertrendPeriod: 10,
    supertrendMult: 2.2,
    rsiPeriod: 14,
    adxPeriod: 14,
    allowShorts: true,
    minScore: 70,
    minAdx: 18,
    minRsiLong: 44,
    maxRsiLong: 67,
    minRsiShort: 33,
    maxRsiShort: 56,
    maxExtensionAtr: 1.3,
    htfFilter: true,
    htfIntervalMin: 60,
    requireClosedBar: true,
    exitConfirmBars: 99
  },
  risk: {
    stopLossPct: 2.0,
    takeProfitPct: 4.0,
    stopAtrMult: 2.0,
    takeProfitRMult: 2.5,
    minStopPct: 0.45,
    breakevenAtR: 1.2,
    trailStartR: 1.8,
    trailAtrMult: 1.3,
    cooldownBarsAfterSl: 4,
    dailyMaxLossPct: 4,
    minCommodityExpectedRoiPct: 1.0,
    maxOpenPositions: 1,
    maxPortfolioRiskPercent: 8,
    equityPercentPerTrade: 2.0,
    autoExecute: true
  },
  wallet: {
    startingEquity: 20000,
    currency: 'INR',
    riskPerTradePercent: 2,
    maxLeverage: 3,
    capitalPerTradePercent: 100,
    note: 'One position at a time. Each entry deploys the full free wallet capital (notional = capital x maxLeverage), still capped by risk.'
  },
  rotation: {
    enabled: true,
    mode: 'aggressive',
    minScoreAdvantage: 1,
    minCandidateScore: 55,
    minHoldMinutes: 0,
    skipNearTargetPct: 90,
    skipAboveR: 1.5,
    trimToMaxOnStart: true,
    note: 'When the wallet is committed, exit the weakest open trade and redeploy into a higher-scoring setup.'
  },
  charges: { brokerFlatFee: 0, exchangePct: 0.05, sttPct: 0.025, gstPct: 18, note: 'Assumes NSE intraday equity segment; tune to your broker/exchange.' },
  monitoring: { pollMs: 60000, fastPollMs: 15000, skipOutsideHours: true },
  earlyTrigger: {
    enabled: true,
    use5mReversalIn15mZone: true,
    liveBreakoutTrigger: true,
    breakoutBufferAtr: 0.12
  },
  notifications: {
    preAlerts: true,
    sound: true,
    desktop: true,
    webhookUrl: ''
  },
  server: { port: 3000 },
  ai: {
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'qwen3.5:4b',
    nvidiaBaseUrl: 'https://integrate.api.nvidia.com/v1',
    nvidiaKeyEnv: 'NVIDIA_API_KEY',
    nvidiaModel: 'nousresearch/hermes-3-llama-3.1-405b',
    nvidiaTimeoutMs: 35000,
    geminiKeyEnv: 'GEMINI_API_KEY',
    geminiModel: 'gemini-3.6-flash',
    mode: 'VETO_ACTIVE',
    minQuantScoreToConsult: 60,
    cautionSizeMultiplier: 0.5,
    failPolicy: 'quant_only',
    timeoutMs: 60000,
    keepAlive: '30m'
  },
  telegram: { enabled: true, tokenEnv: 'TELEGRAM_BOT_TOKEN', pollMs: 30000 },
  orchestrator: {
    enabled: true,
    nodeTimeoutMs: 35000,
    maxNodeLagMs: 45000,
    maxDriftAtr: 0.45,
    checkpointMaxAgeMs: 90000
  },
  research: {
    enabled: true,
    autoApplyMode: 'manual',
    intervalHours: 12,
    maxSymbolsPerRun: 4,
    trainRatio: 0.7,
    minTrainTrades: 10,
    gate: {
      minOosTrades: 8,
      minProfitFactor: 1.25,
      minImprovementMult: 1.15,
      maxDdSlackPct: 1.5,
      minExpectancyRetention: 0.5
    }
  },
  data: {
    twelve: { provider: 'twelvedata', apikeyEnv: 'TWELVE_DATA_API_KEY' },
    alphaVantage: { provider: 'alphavantage', apikeyEnv: 'ALPHA_VANTAGE_API_KEY' },
    yahoo: { provider: 'yahoo', apikeyEnv: '' }
  }
}

function deepMerge(target, source) {
  const out = { ...target }
  for (const [k, v] of Object.entries(source || {})) {
    const existing = out[k]
    out[k] =
      v && typeof v === 'object' && !Array.isArray(v) &&
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? deepMerge(existing, v)
        : v
  }
  return out
}

export function defaultConfigFile() {
  return path.join(process.cwd(), 'config.json')
}

export function loadConfig(configPath) {
  const file = configPath || defaultConfigFile()
  let user = {}
  if (existsSync(file)) {
    try {
      user = JSON.parse(readFileSync(file, 'utf8'))
    } catch (e) {
      console.error(`config.json parse error: ${e.message}`)
    }
  }
  return deepMerge(DEFAULT_CONFIG, user)
}

export function saveConfig(config, file) {
  writeFileSync(file || defaultConfigFile(), JSON.stringify(config, null, 2) + '\n')
}
