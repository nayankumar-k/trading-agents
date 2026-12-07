# Trading Agents (`Sniper-Pattern-v3`)

Paper-trading monitor, pattern sniper, AI setup reviewer, and trading journal built with zero external runtime dependencies (Node.js built-ins + Yahoo Finance `5m` OHLCV + local Ollama `qwen3.5:4b` + TradingView Lightweight Charts UI).

## What It Monitors
Configured in [config.json](config.json):
- **Indices (NSE / INR)**: `NIFTY50` (`^NSEI`), `BANKNIFTY` (`^NSEBANK`)
- **Commodities (COMEX / NYMEX USD converted live via `USDINR=X`)**: `GOLD` (`GC=F`), `SILVER` (`SI=F`), `CRUDE_OIL` (`CL=F`)

## Key Capabilities

### 1. Data Hygiene, FX & Session Timing
- **OHLCV Sanitization (`lib/provider.js`)**: Filters invalid bars, aligns timestamps, fills flat bars, clips high-spike outliers, and computes real-time feed quality metrics (`qualityGrade`, gaps, flat-bar %, dropped bars).
- **Live FX Conversion (`USDINR=X`)**: Quotes USD commodities in INR for unified ₹20,000 paper wallet accounting and brokerage/tax calculation.
- **Timezone-Accurate Market Hours (`lib/hours.js`)**: Supports Asia/Kolkata (`+05:30`) and US commodity windows (`-05:00`) with holiday lists.

### 2. `Sniper-Pattern-v3` Quantitative Strategy (`lib/strategy.js`, `lib/patterns.js`)
Evaluates signals on resampled **`15m` closed bars** aligned with the **`1h` higher timeframe** (`supertrend`, EMA stack, and slope):
- **Hard Gates**:
  - `1h` HTF alignment (`allowCounterTrend: false`)
  - Minimum trend strength (`ADX >= 22`)
  - Pattern confirmation (`requirePattern: true`): Bull/Bear Engulfing Pullback, Pin Bar / Hammer / Shooting Star Rejection, Break & Retest, Inside Bar Squeeze Breakout, or Double Bottom / Double Top Neckline Break
  - Key Session Level clearance (`PDH`, `PDL`, `PP`, `R1`, `S1`): entries within `< 0.35 ATR` directly into a barrier are blocked
  - Fee cushion (`>= 4.5x` round-trip charges) and `minScore >= 72`
- **Risk & Exits (`lib/agent.js`, `lib/sizing.js`)**:
  - Bidirectional Long/Short paper execution (`riskPerTradePercent: 0.75%`, ATR stops `2.0x` SL / `2.5x` TP1 / `3.8x` TP2)
  - Breakeven move at `1.0R` and ATR trailing at `1.3R` (`trailAtrMult: 1.5`)
  - Post-stop-loss cooldown measured in signal timeframe bars (`cooldownBarsAfterSl * 15m`)

### 3. 3-Stage Early Momentum Capture (`lib/patterns.js`, `lib/notify.js`)
Catches breakouts before the 15-minute candle settles:
1. **`ARMED` Radar**: Detects coiling setups (`PATTERN_COIL`, `PINBAR_FORMING`, `SQUEEZE_ARMED`, `RETEST_COIL`, `NECKLINE_ARMED`), plots Entry Trigger Zones on the chart, and engages **`15s` fast polling**.
2. **`PRE_ENTRY` Alert**: Fires live SSE, Web Audio chime, Desktop Notification, and Telegram alert (deduplicated per bar/pattern; suppressed if AI issues `VETO` in `VETO_ACTIVE` mode).
3. **Early Execution Triggers**: Fires mid-candle on a **`5M_EARLY_REVERSAL`** inside the 15m zone or a **`LIVE_BREAKOUT`** (`0.12 ATR` past trigger price) — keeping the `15m` protective stop.

### 4. Local Ollama AI Analyst (`lib/ai.js`)
Uses a single fast local model (`qwen3.5:4b` on `http://127.0.0.1:11434`, `think: false`, `num_ctx: 512`):
- **Modes**: `VETO_ACTIVE` (vetoes weak setups, halves risk on `CAUTION`), `ADVISORY` (commentary only), or `OFF`.
- **Interactive Copilot**: Ask contextual questions on any selected symbol from the UI (`65s` client timeout).
- **Post-Trade Review & Closed-Loop Playbook (`lib/learner.js`)**: Automatically classifies closed losing trades (`BARRIER_ENTRY`, `FEE_DRAG_LOSS`, `GIVEBACK_REVERSAL`, `WEAK_TREND_CHOP`, `NOISE_STOP_OUT`), distills avoidance rules into `data/playbook.json`, injects compact historical memory into `qwen3.5:4b`, tracks counterfactual Shadow Vetoes, and supports rebuilding a custom Ollama `trading-qwen` model or JSONL dataset export.

### 5. Wallet Timeline, Brokerage/Tax Drag & Persistent Journal (`lib/store.js`)
- Tracks itemized charges (`brokerFlatFee`, `exchangePct`, `sttPct`, `gstPct`), MFE/MAE in `R`, Gross vs. Net Wallet Equity Curve, and a step-by-step Wallet & Trade Timeline.
- Persists trades, journal notes/tags/ratings, alerts, and UI runtime toggles (`paused`, `dryRun`, `ai.mode`) in `data/state.json`, `data/journal.json`, and `data/ledger.csv`.

## Quick Start
```powershell
npm start
```
Then open `http://localhost:3000`.

Override runtime credentials if desired:
- `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID` (optional Telegram alerts)
- `OLLAMA_URL` / `PORT`
- Copy [config.example.json](config.example.json) if starting from a clean template.

## Tests & Validation
Run the unit and lifecycle test suite:
```powershell
npm test
```

## Main API Endpoints
- `GET /api/status` — agent state, runtime modes, next poll, and AI status
- `GET /api/scanner` — multi-symbol live `15m` + `ARMED` scanner summary
- `GET /api/bars?symbol=NIFTY50&tf=15m&limit=200` — OHLCV, indicators, patterns, `armedSetup`, and AI verdict
- `GET /api/portfolio` — wallet equity, gross vs. net P&L, charges breakdown, and timeline
- `GET /api/journal` / `POST /api/journal/note` — persistent trade journal and user annotations
- `GET /api/alerts` & `GET /api/events` — persisted alerts + real-time Server-Sent Events stream
- `GET /api/backtest?symbol=NIFTY50` — walk-forward comparison (`Legacy 5m EMA` vs. `Sniper v3`)
- `POST /api/ai/analyze`, `POST /api/ai/ask`, `POST /api/ai/config` — Ollama AI controls
- `POST /api/agent/pause`, `POST /api/agent/resume`, `POST /api/agent/mode`, `POST /api/agent/poll` — agent controls
