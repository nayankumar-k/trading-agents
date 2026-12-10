import path from 'node:path'
import { loadConfig } from './lib/config.js'
import { Store } from './lib/store.js'
import { Provider } from './lib/provider.js'
import { LlmTraceStore } from './lib/llm-trace.js'
import { OllamaAnalyst } from './lib/ai.js'
import { NotificationHub } from './lib/notify.js'
import { Agent } from './lib/agent.js'
import { TelegramBot } from './lib/telegram.js'
import { startServer } from './lib/server.js'

const config = loadConfig()
const store = new Store(path.join(process.cwd(), 'data', 'state.json'))
const tracer = new LlmTraceStore(path.join(process.cwd(), 'data', 'llm-traces.jsonl'), {
  retentionDays: config.ai?.traceRetentionDays || 10,
  collectorUrl: process.env.PHOENIX_COLLECTOR_ENDPOINT || store.getRuntime()?.phoenixEndpoint || config.ai?.phoenixEndpoint || ''
})
const provider = new Provider(config, store)
const ai = new OllamaAnalyst(config, store, tracer)
ai.warmUp()
const telegram = new TelegramBot({ store, config, ai })
const notify = new NotificationHub({ config, store, telegram })
const agent = new Agent({ config, store, provider, telegram, ai, notify })
telegram.setAgent(agent)

agent.start()
telegram.start()
startServer({ store, config, agent, ai, notify, telegram, tracer })

const shutdown = () => {
  agent.stop()
  telegram.stop()
  store.markCleanShutdown()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('uncaughtException', (err) => {
  const msg = `UNCAUGHT_ERR: ${err?.stack || err?.message || err}`
  store.recordError(msg)
  store.log(msg)
})
process.on('unhandledRejection', (err) => {
  const msg = `UNHANDLED_REJECTION: ${err?.stack || err?.message || err}`
  store.recordError(msg)
  store.log(msg)
})
