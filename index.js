import path from 'node:path'
import { loadConfig } from './lib/config.js'
import { Store } from './lib/store.js'
import { Provider } from './lib/provider.js'
import { OllamaAnalyst } from './lib/ai.js'
import { NotificationHub } from './lib/notify.js'
import { Agent } from './lib/agent.js'
import { TelegramBot } from './lib/telegram.js'
import { startServer } from './lib/server.js'

const config = loadConfig()
const store = new Store(path.join(process.cwd(), 'data', 'state.json'))
const provider = new Provider(config, store)
const ai = new OllamaAnalyst(config, store)
ai.warmUp()
const telegram = new TelegramBot({ store, config })
const notify = new NotificationHub({ config, store, telegram })
const agent = new Agent({ config, store, provider, telegram, ai, notify })
telegram.setAgent(agent)

agent.start()
telegram.start()
startServer({ store, config, agent, ai, notify, telegram })

const shutdown = () => {
  agent.stop()
  telegram.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('uncaughtException', (err) => {
  store.log(`UNCAUGHT_ERR: ${err?.stack || err?.message || err}`)
})
process.on('unhandledRejection', (err) => {
  store.log(`UNHANDLED_REJECTION: ${err?.stack || err?.message || err}`)
})
