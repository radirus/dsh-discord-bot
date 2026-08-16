/**
 * dsh-discord-bridge — a persistent host plugin that bridges one Discord
 * channel into real DSH agent sessions.
 *
 * It connects to the Discord Gateway v10 as a bot, registers native slash
 * commands (so typing `/` pops the menu), listens for messages and command
 * interactions in the configured channels, and for each chat message creates
 * or resumes a durable agent session (keyed by channel) exactly the way the
 * web GUI does — via `agents.create` / `agents.resume` with the default agent
 * preset mounted — then feeds the message with `agent.followup` and posts the
 * assistant reply back to the channel over the Discord REST API.
 *
 * Slash commands are registered as GUILD commands (immediate effect, no
 * 1-hour global propagation) on READY and on GUILD_CREATE. Interaction
 * responses use DEFERRED (type 5) then webhook followups.
 *
 * No npm dependencies: Node >= 22 provides global `fetch` and `WebSocket`.
 *
 * Config (loader row `config`):
 *   token        optional bot token (preferred over env/file)
 *   channels     array of channel ids to bridge; empty = all
 *   preset       optional agent preset id (defaults to the roster default)
 *   cwd          optional working directory for sessions (default process.cwd())
 *   tokenFile    optional path to a file containing the token
 *   logFile      optional path for a status log (default $DSH_HOME/discord-bridge.log)
 *
 * Token resolution order: config.token -> env DISCORD_BOT_TOKEN -> tokenFile.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { homedir, platform, totalmem, freemem } from 'node:os'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { resolveSessionPreset } from '@deepseek-ai/dsh-agent-presets'

export const name = 'dsh-discord-bridge'

const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json'
const REST_BASE = 'https://discord.com/api/v10'
// GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT (guild list + reading message content)
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15)
const MAX_MESSAGE_LENGTH = 2000

const OP = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, HEARTBEAT_ACK: 11 }

/** Fatal gateway close codes that must not be retried. */
const FATAL_CLOSE_CODES = new Set([4004, 4013, 4014])

/** Per-channel conversation epochs: `/new` bumps the id so history resets. */
const STATE_FILE = process.env.DSH_HOME ? join(process.env.DSH_HOME, 'discord-bridge-state.json') : join(homedir(), '.dsh', 'discord-bridge-state.json')
const NOTES_DIR = process.env.DSH_HOME ? join(process.env.DSH_HOME, 'discord-notes') : join(homedir(), '.dsh', 'discord-notes')

const COMMANDS = [
  { name: 'help', usage: '/help', description: '列出所有指令' },
  { name: 'ping', usage: '/ping', description: '檢查 bot 是否在線' },
  { name: 'status', usage: '/status', description: '顯示系統狀態（記憶體、模型、上線時間）' },
  { name: 'id', usage: '/id', description: '顯示本頻道 / 伺服器 / 你的 ID' },
  { name: 'time', usage: '/time', description: '顯示目前時間' },
  { name: 'roll', usage: '/roll [最大]', description: '擲骰子（預設 1-100）' },
  { name: 'pick', usage: '/pick A, B, C', description: '隨機選一個選項' },
  { name: 'echo', usage: '/echo <文字>', description: '回覆你輸入的文字' },
  { name: 'note', usage: '/note <文字>', description: '存一條筆記到本機檔案' },
  { name: 'notes', usage: '/notes', description: '顯示本頻道存的筆記' },
  { name: 'search', usage: '/search <關鍵字>', description: '網路搜尋（回傳前幾個結果）' },
  { name: 'history', usage: '/history [n]', description: '顯示最近 n 則對話（預設 5）' },
  { name: 'new', usage: '/new', description: '開啟全新的對話（清除此頻道記憶）' },
]

/** Native slash-command option definitions per command. */
const OPTION_DEFS = {
  roll: [{ type: 4, name: 'max', description: '最大值（預設 100）', required: false }],
  pick: [{ type: 3, name: 'options', description: '用逗號分隔的選項', required: true }],
  echo: [{ type: 3, name: 'text', description: '要回覆的文字', required: true }],
  note: [{ type: 3, name: 'text', description: '要存的筆記內容', required: true }],
  search: [{ type: 3, name: 'query', description: '搜尋關鍵字', required: true }],
  history: [{ type: 4, name: 'n', description: '要顯示的訊息數（預設 5）', required: false }],
}

/** The payload used to register native slash commands on a guild. */
function commandPayload() {
  return COMMANDS.map((c) => ({
    name: c.name,
    description: c.description,
    options: OPTION_DEFS[c.name] ?? [],
  }))
}

/** Truncate a long assistant reply into Discord-sized chunks at newline breaks. */
function chunkText(text) {
  const chunks = []
  let rest = text.trim()
  while (rest.length > MAX_MESSAGE_LENGTH) {
    let cut = rest.lastIndexOf('\n', MAX_MESSAGE_LENGTH)
    if (cut <= 0) cut = MAX_MESSAGE_LENGTH
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

/** Recursively snapshot (path -> mtimeMs) of every regular file under a directory. */
function snapshotFiles(root) {
  const map = new Map()
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      try {
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.isFile()) {
          const stat = statSync(full)
          map.set(full, stat.mtimeMs)
        }
      } catch {}
    }
  }
  try {
    walk(root)
  } catch {}
  return map
}

/** Files newly created or modified between two snapshots (ignores the DSH home). */
function changedFiles(before, after, excludePrefix) {
  const changed = []
  for (const [path, mtime] of after) {
    if (excludePrefix && path.startsWith(excludePrefix)) continue
    if (before.get(path) !== mtime) changed.push(path)
  }
  return changed.sort()
}

/** Upload one or more files to a Discord channel as attachments on one message. */
async function restSendFiles(token, channelId, filePaths, caption) {
  const form = new FormData()
  const uploaded = []
  const slices = filePaths.slice(0, 10)
  for (let i = 0; i < slices.length; i++) {
    try {
      const data = readFileSync(slices[i])
      form.append(`files[${i}]`, new Blob([data]), basename(slices[i]))
      uploaded.push(slices[i])
    } catch (error) {
      console.log(`[discord-bridge] skip unreadable file ${slices[i]}: ${error.message}`)
    }
  }
  form.append('payload_json', JSON.stringify({ content: caption ?? '' }))
  const response = await fetch(`${REST_BASE}/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bot ${token}` },
    body: form,
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`discord send files ${response.status}: ${body.slice(0, 200)}`)
  }
  await response.json()
  return uploaded
}

/** Delete local files after they were successfully delivered to Discord. */
function deleteLocalFiles(filePaths, log) {
  let removed = 0
  for (const path of filePaths) {
    try {
      const stat = statSync(path)
      if (!stat.isFile()) continue
      unlinkSync(path)
      removed += 1
      log(`deleted delivered file: ${basename(path)}`)
    } catch (error) {
      log(`could not delete ${path}: ${error.message}`)
    }
  }
  return removed
}

/** Recursively collect file sizes under a directory (skipping DSH home and node_modules). */
function collectSizes(root, excludePrefix) {
  let total = 0
  const files = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' && entry.isDirectory()) continue
      const full = join(dir, entry.name)
      if (excludePrefix && full.startsWith(excludePrefix)) continue
      try {
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.isFile()) {
          const stat = statSync(full)
          total += stat.size
          files.push({ path: full, size: stat.size, mtimeMs: stat.mtimeMs })
        }
      } catch {}
    }
  }
  walk(root)
  return { total, files }
}

/**
* Enforce a workdir size cap: when total bytes exceed the limit, delete the
* oldest files (excluding DSH home / node_modules) until under the cap.
* @returns number of files deleted.
*/
function pruneWorkdir(root, limitBytes, excludePrefix, log) {
  if (limitBytes <= 0) return 0
  let { total, files } = collectSizes(root, excludePrefix)
  if (total <= limitBytes) return 0
  files.sort((a, b) => a.mtimeMs - b.mtimeMs) // oldest first
  let removed = 0
  for (const file of files) {
    if (total <= limitBytes) break
    try {
      unlinkSync(file.path)
      total -= file.size
      removed += 1
      log(`pruned old workdir file: ${basename(file.path)}`)
    } catch {}
  }
  return removed
}

/** A tiny per-channel mutex so two Discord messages never interleave in one session. */
class Mutex {
  chain = Promise.resolve()
  run(task) {
    const next = this.chain.then(task, task)
    this.chain = next.then(() => {}, () => {})
    return next
  }
}

/** Minimal status logger; always console + optional file. */
function makeLogger(logFile) {
  const write = (line) => {
    const stamp = new Date().toISOString()
    console.log(`[discord-bridge] ${line}`)
    if (logFile) {
      try {
        mkdirSync(dirname(logFile), { recursive: true })
        appendFileSync(logFile, `${stamp} ${line}\n`)
      } catch {}
    }
  }
  return write
}

/** Load the persisted per-channel conversation epochs. */
function loadState(log) {
  try {
    const raw = readFileSync(STATE_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && typeof parsed.epochs === 'object') {
      return new Map(Object.entries(parsed.epochs).map(([k, v]) => [k, Number(v) || 0]))
    }
  } catch {}
  return new Map()
}

/** Persist epochs so `/new` survives web-app restarts. */
function saveState(epochs) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true })
    writeFileSync(STATE_FILE, JSON.stringify({ epochs: Object.fromEntries(epochs) }, null, 2))
  } catch {}
}

/** The session id for one channel: epoch 0 keeps the legacy id, later epochs append `-n`. */
function sessionIdFor(channelId, epochs) {
  const epoch = epochs.get(channelId) ?? 0
  return epoch === 0 ? `discord-${channelId}` : `discord-${channelId}-${epoch}`
}

/**
 * Compose the agent setup exactly like the web API proxy: install the model
 * selection and mount the requested (or default) agent preset.
 */
async function composeAgent(ctx, presetId) {
  const selection = ctx.agentDefaultModel.currentSelection()
  const agentOptions = { provider: selection.provider, model: selection.model }
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    return {
      agentOptions,
      setup: (agentCtx) => {
        installModelSelection(agentCtx, { current: selection, assembled: undefined })
        return Promise.resolve()
      },
    }
  }
  const resolvedId = (await presets.resolve(presetId)).id
  return {
    agentOptions,
    agentPreset: resolvedId,
    setup: async (agentCtx) => {
      installModelSelection(agentCtx, { current: selection, assembled: undefined })
      await presets.mount(agentCtx, resolvedId)
    },
  }
}

/** Create or resume the persistent agent for one Discord channel. */
async function ensureAgent(ctx, channelId, config, epochs) {
  const sessionId = SessionId(sessionIdFor(channelId, epochs))
  const live = ctx.agents.get(sessionId)
  if (live !== undefined) return live

  const persistence = ctx.get('sessionPersistence')
  if (persistence !== undefined) {
    const stored = (await persistence.list()).find((header) => header.id === sessionId)
    if (stored !== undefined) {
      const inspected = await persistence.inspect(sessionId)
      const storedPreset = resolveSessionPreset({ header: inspected.meta, events: inspected.events })
      const composed = await composeAgent(ctx, storedPreset)
      const handle = await ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: composed.agentOptions,
        setup: composed.setup,
      })
      return handle.agent
    }
  }

  const cwd = config.cwd ?? process.cwd()
  try {
    mkdirSync(cwd, { recursive: true })
  } catch {}
  const composed = await composeAgent(ctx, config.preset)
  const handle = await ctx.agents.create({
    sessionId,
    agentOptions: composed.agentOptions,
    meta: { cwd, ...(composed.agentPreset === undefined ? {} : { agentPreset: composed.agentPreset }) },
    setup: composed.setup,
  })
  return handle.agent
}

/** Drive one user message through the agent and return the assistant text. */
async function runTurn(ctx, agent, text) {
  const firstSeq = agent.session.seq
  agent.followup(createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const flush = ctx.get('sessions')
  if (flush !== undefined) await flush.flush(agent.session)

  let reply = ''
  let reason
  let started = false
  for (const event of agent.session.events) {
    if (event.seq < firstSeq) continue
    if (event.type === 'turn/start') { started = true; continue }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = event.data.message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
      if (joined !== '') reply = joined
    }
    if (event.type === 'turn/end') reason = event.data.reason
  }
  if (reason?.kind === 'error') {
    const message = reason.error?.message ?? String(reason.error ?? reason)
    return `⚠️ 出錯了：${message}`
  }
  return reply
}

/** Discord REST: create a message in a channel. */
async function restSend(token, channelId, content) {
  const response = await fetch(`${REST_BASE}/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`discord send ${response.status}: ${body.slice(0, 200)}`)
  }
}

/** Discord REST: typing indicator. */
async function restTyping(token, channelId) {
  try {
    await fetch(`${REST_BASE}/channels/${channelId}/typing`, {
      method: 'POST',
      headers: { Authorization: `Bot ${token}` },
    })
  } catch {}
}

/** Discord REST: register native slash commands for one guild (immediate effect). */
async function registerGuildCommands(token, applicationId, guildId, log) {
  const response = await fetch(`${REST_BASE}/applications/${applicationId}/guilds/${guildId}/commands`, {
    method: 'PUT',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commandPayload()),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    log(`slash command registration failed for guild ${guildId}: ${response.status} ${body.slice(0, 200)}`)
    return
  }
  log(`registered ${COMMANDS.length} slash commands for guild ${guildId}`)
}

/** Respond to a command interaction: DEFERRED callback, then webhook followups. */
async function respondInteraction(token, applicationId, interaction, content, log) {
  const chunks = chunkText(content || '(沒有回應)')
  const id = interaction.id
  const itoken = interaction.token
  await fetch(`${REST_BASE}/interactions/${id}/${itoken}/callback`, {
    method: 'POST',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 5 }), // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
  })
  const original = `${REST_BASE}/webhooks/${applicationId}/${itoken}/messages/@original`
  for (let i = 0; i < chunks.length; i++) {
    const url = i === 0
      ? original // PATCH replaces the "thinking" placeholder
      : `${REST_BASE}/webhooks/${applicationId}/${itoken}` // POST appends followups
    const response = await fetch(url, {
      method: i === 0 ? 'PATCH' : 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: chunks[i] }),
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      log(`interaction reply chunk ${i} failed: ${response.status} ${body.slice(0, 200)}`)
    }
  }
}

function resolveToken(config, log) {
  if (config.token) return config.token
  if (process.env.DISCORD_BOT_TOKEN) return process.env.DISCORD_BOT_TOKEN
  if (config.tokenFile) {
    try {
      const value = readFileSync(config.tokenFile, 'utf8').trim()
      if (value) return value
    } catch (error) {
      log(`could not read tokenFile ${config.tokenFile}: ${error.message}`)
    }
  }
  return undefined
}

/** Extract plain text from one session event, if it carries a message. */
function messageText(event) {
  if (event.type !== 'user/message' && event.type !== 'assistant/message') return undefined
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return undefined
  const text = content.filter((block) => block.type === 'text').map((block) => block.text).join('').trim()
  return text || undefined
}

/** Handle `/command` messages; returns a reply string, or undefined when not a command. */
async function handleCommand(ctx, state, message, text, startedAt) {
  const body = text.trim()
  if (!body.startsWith('/')) return undefined
  const [rawCmd, ...rest] = body.slice(1).split(/\s+/)
  const cmd = rawCmd.toLowerCase()
  const arg = rest.join(' ').trim()
  const channelId = String(message.channel_id)
  const uptime = () => {
    const secs = Math.floor((Date.now() - startedAt) / 1000)
    const h = Math.floor(secs / 3600)
    const m = Math.floor((secs % 3600) / 60)
    const s = secs % 60
    return `${h} 時 ${m} 分 ${s} 秒`
  }

  switch (cmd) {
    case 'help': {
      const lines = COMMANDS.map((c) => `\`${c.usage}\` — ${c.description}`)
      return `**可用指令**\n${lines.join('\n')}`
    }
    case 'ping':
      return `🏓 Pong！bot 已上線 ${uptime()}。`
    case 'status': {
      const mem = process.memoryUsage()
      const used = (mem.rss / 1024 / 1024).toFixed(0)
      const total = (totalmem() / 1024 / 1024 / 1024).toFixed(1)
      const free = (freemem() / 1024 / 1024 / 1024).toFixed(1)
      let model = 'unknown'
      try {
        const selection = ctx.get('agentDefaultModel')?.currentSelection()
        if (selection) model = `${selection.provider} / ${selection.model}`
      } catch {}
      const agents = ctx.get('agents')?.list()?.length ?? 0
      const sessionId = sessionIdFor(channelId, state.epochs)
      return [
        '**系統狀態**',
        `🕐 上線時間：${uptime()}`,
        `🧠 記憶體：${used} MB（系統剩餘 ${free} / ${total} GB）`,
        `⚙️ 平台：${platform()}`,
        `🤖 模型：${model}`,
        `💬 目前 session 數：${agents}`,
        `📎 此頻道 session：\`${sessionId}\``,
      ].join('\n')
    }
    case 'id': {
      const guildId = message.guild_id ?? 'DM（無伺服器）'
      return [
        '**ID 資訊**',
        `📢 頻道 ID：\`${channelId}\``,
        `🏠 伺服器 ID：\`${guildId}\``,
        `👤 你的 ID：\`${message.author?.id ?? 'unknown'}\``,
        `🤖 bot ID：\`${state.botUserId ?? 'unknown'}\``,
      ].join('\n')
    }
    case 'time':
      return `🕐 現在時間：${new Date().toLocaleString('zh-TW', { timeZone: process.env.DISCORD_TZ || undefined })}`
    case 'roll': {
      const max = Math.min(100000, Math.max(2, Number.parseInt(arg, 10) || 100))
      return `🎲 你擲出了 **${1 + Math.floor(Math.random() * max)}**（1-${max}）`
    }
    case 'pick': {
      const options = arg.split(/[,，、]/).map((s) => s.trim()).filter(Boolean)
      if (options.length === 0) return '⚠️ 請提供選項，例如：`/pick 奶茶, 咖啡, 水`'
      return `🎯 我選：**${options[Math.floor(Math.random() * options.length)]}**`
    }
    case 'echo':
      return arg || '⚠️ 請輸入要回覆的內容'
    case 'note': {
      if (!arg) return '⚠️ 請輸入要存的筆記內容'
      try {
        mkdirSync(NOTES_DIR, { recursive: true })
        const file = join(NOTES_DIR, `${channelId}.md`)
        const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16)
        appendFileSync(file, `- ${stamp} ${message.author?.username}: ${arg}\n`)
        return `✅ 已存筆記：${arg.slice(0, 60)}${arg.length > 60 ? '…' : ''}`
      } catch (error) {
        return `⚠️ 寫入筆記失敗：${error.message}`
      }
    }
    case 'notes': {
      try {
        const file = join(NOTES_DIR, `${channelId}.md`)
        const content = readFileSync(file, 'utf8').trim()
        if (!content) return '📒 這個頻道還沒有筆記。'
        const lines = content.split('\n')
        const tail = lines.slice(-20)
        return `**📒 本頻道筆記（最近 ${tail.length} 條）**\n${tail.join('\n')}`
      } catch {
        return '📒 這個頻道還沒有筆記。'
      }
    }
    case 'search': {
      if (!arg) return '⚠️ 請輸入關鍵字，例如：`/search 台北天氣`'
      const web = ctx.get('web')
      if (!web) return '⚠️ 搜尋服務目前不可用。'
      try {
        const result = await web.search({ query: arg, maxResults: 5 })
        if (!result.sources.length) return `🔍 找不到「${arg}」的結果。`
        const lines = [`**🔍 搜尋「${arg}」**`]
        for (const source of result.sources.slice(0, 5)) {
          const title = source.title ?? source.url
          const snippet = source.snippet ? ` — ${source.snippet.slice(0, 120)}` : ''
          lines.push(`• **${title}**${snippet}\n  <${source.url}>`)
        }
        return lines.join('\n')
      } catch (error) {
        return `⚠️ 搜尋失敗：${error.message}`
      }
    }
    case 'history': {
      const n = Math.min(20, Math.max(1, Number.parseInt(arg, 10) || 5))
      const sessionId = SessionId(sessionIdFor(channelId, state.epochs))
      const persistence = ctx.get('sessionPersistence')
      let events = []
      const live = ctx.get('agents')?.get(sessionId)
      if (live !== undefined) events = live.session.events
      else if (persistence !== undefined) {
        try {
          const stored = (await persistence.list()).find((header) => header.id === sessionId)
          if (stored) {
            const inspected = await persistence.inspect(sessionId)
            events = inspected.events
          }
        } catch {}
      }
      const pairs = []
      for (const event of events) {
        const textOf = messageText(event)
        if (textOf === undefined) continue
        const role = event.type === 'user/message' ? '你' : 'AI'
        pairs.push(`**${role}**：${textOf.slice(0, 200)}`)
      }
      if (pairs.length === 0) return '📜 這個頻道還沒有對話紀錄。'
      const tail = pairs.slice(-n * 2)
      return `**📜 最近對話（${Math.ceil(tail.length / 2)} 則）**\n${tail.join('\n')}`
    }
    case 'new': {
      const next = (state.epochs.get(channelId) ?? 0) + 1
      state.epochs.set(channelId, next)
      saveState(state.epochs)
      return `🆕 已開啟全新對話（session #${next}）。之後的訊息會從空白記憶開始。`
    }
    default:
      return `❓ 不認識的指令 \`/${rawCmd}\`。輸入 \`/help\` 查看可用指令。`
  }
}

export function apply(ctx, config) {
  const log = makeLogger(config.logFile ?? (process.env.DSH_HOME ? `${process.env.DSH_HOME}/discord-bridge.log` : undefined))
  const channels = new Set(Array.isArray(config.channels) ? config.channels.map(String) : [])
  const token = resolveToken(config, log)
  const startedAt = Date.now()

  if (!token) {
    log('no Discord token: set config.token, env DISCORD_BOT_TOKEN, or config.tokenFile. Bridge disabled.')
    return
  }

  const state = {
    epochs: loadState(log),
    botUserId: undefined,
    applicationId: undefined,
    registeredGuilds: new Set(),
  }

  const mutexes = new Map()
  const mutexFor = (channelId) => {
    let mutex = mutexes.get(channelId)
    if (mutex === undefined) mutexes.set(channelId, mutex = new Mutex())
    return mutex
  }

  let ws
  let heartbeatTimer
  let heartbeatAcked = true
  let seq = null
  let sessionId = null
  let reconnectAttempts = 0
  let shutdown = false

  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) { clearInterval(heartbeatTimer); heartbeatTimer = undefined }
  }

  const send = (payload) => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(payload))
  }

  const scheduleReconnect = (code, resumable) => {
    clearHeartbeat()
    if (shutdown) return
    if (FATAL_CLOSE_CODES.has(code)) {
      log(`gateway closed with fatal code ${code}; not reconnecting.`)
      return
    }
    const delay = Math.min(15000, 1000 * (2 ** reconnectAttempts))
    reconnectAttempts += 1
    log(`gateway closed (code ${code}); reconnecting in ${delay}ms (resume=${resumable})`)
    setTimeout(() => connect(resumable), delay)
  }

  const handlePayload = (payload) => {
    const { op, d, s, t } = payload
    if (s !== null && s !== undefined) seq = s
    switch (op) {
      case OP.HELLO: {
        clearHeartbeat()
        heartbeatAcked = true
        heartbeatTimer = setInterval(() => {
          if (!heartbeatAcked) {
            log('heartbeat timeout; forcing reconnect')
            try { ws.close(4000) } catch {}
            return
          }
          heartbeatAcked = false
          send({ op: OP.HEARTBEAT, d: seq })
        }, d.heartbeat_interval)
        reconnectAttempts = 0
        send({ op: OP.IDENTIFY, d: { token, intents: INTENTS, properties: { os: platform(), browser: 'dsh', device: 'dsh' }, compress: false } })
        break
      }
      case OP.HEARTBEAT_ACK:
        heartbeatAcked = true
        break
      case OP.RECONNECT:
        log('received RECONNECT; reconnecting')
        try { ws.close(4000) } catch {}
        break
      case OP.INVALID_SESSION:
        clearHeartbeat()
        if (d === true) send({ op: OP.RESUME, d: { token, session_id: sessionId, seq } })
        else { sessionId = null; seq = null; connect(false) }
        break
      case OP.DISPATCH:
        if (t === 'READY') {
          sessionId = d.session_id
          state.botUserId = d.user?.id
          state.applicationId = d.application?.id
          log(`connected as @${d.user?.username} (id ${d.user?.id})${channels.size ? `, listening on ${channels.size} channel(s)` : ', listening on all channels'}`)
          for (const guild of d.guilds ?? []) {
            if (!guild?.unavailable && guild.id) void registerGuildCommands(token, state.applicationId, String(guild.id), log)
          }
        } else if (t === 'GUILD_CREATE') {
          const guildId = d?.id
          if (guildId && state.applicationId && !state.registeredGuilds.has(String(guildId))) {
            state.registeredGuilds.add(String(guildId))
            void registerGuildCommands(token, state.applicationId, String(guildId), log)
          }
        } else if (t === 'INTERACTION_CREATE') {
          void handleInteraction(d)
        } else if (t === 'MESSAGE_CREATE') {
          void handleMessage(d)
        }
        break
    }
  }

  const handleInteraction = async (interaction) => {
    try {
      // Only chat-input application commands (type 2) with data (type 1).
      if (interaction.type !== 2 || interaction.data?.type !== 1) return
      if (channels.size && !channels.has(String(interaction.channel_id))) return
      const name = interaction.data.name
      const options = {}
      for (const option of interaction.data.options ?? []) options[option.name] = option.value
      const arg = String(options.text ?? options.options ?? options.query ?? options.max ?? options.n ?? '').trim()
      const fakeMessage = {
        channel_id: interaction.channel_id,
        guild_id: interaction.guild_id,
        author: {
          id: interaction.member?.user?.id ?? interaction.user?.id,
          username: interaction.member?.user?.username ?? interaction.user?.username,
        },
      }
      log(`slash command /${name} from ${fakeMessage.author.username} in ${fakeMessage.channel_id}${arg ? `: ${arg}` : ''}`)
      const reply = await handleCommand(ctx, state, fakeMessage, `/${name} ${arg}`, startedAt)
      await respondInteraction(token, state.applicationId, interaction, reply ?? `❓ 未知指令 /${name}`, log)
    } catch (error) {
      log(`failed to handle interaction: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      try {
        await respondInteraction(token, state.applicationId, interaction, `⚠️ 處理指令時出錯：${error instanceof Error ? error.message : String(error)}`, log)
      } catch {}
    }
  }

  const handleMessage = async (message) => {
    try {
      if (message.author?.bot || message.webhook_id) return
      if (channels.size && !channels.has(String(message.channel_id))) return
      const text = (message.content ?? '').trim()
      if (!text) return
      const channelId = String(message.channel_id)
      log(`message from ${message.author?.username} in ${channelId}: ${text.slice(0, 120)}`)
      await restTyping(token, channelId)

      // Command layer: `/xxx` never reaches the agent.
      const commandReply = await handleCommand(ctx, state, message, text, startedAt)
      if (commandReply !== undefined) {
        for (const chunk of chunkText(commandReply)) {
          await restSend(token, channelId, chunk)
        }
        return
      }

      const reply = await mutexFor(channelId).run(async () => {
        const agent = await ensureAgent(ctx, channelId, config, state.epochs)
        // Snapshot the working directory before the turn, then upload any
        // files the agent created or modified during the turn.
        const cwd = agent.session?.header?.cwd ?? config.cwd ?? process.cwd()
        const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : undefined
        const before = snapshotFiles(cwd)
        const result = await runTurn(ctx, agent, text)
        const after = snapshotFiles(cwd)
        const changed = changedFiles(before, after, dshHome)
        if (changed.length > 0) {
          log(`uploading ${changed.length} produced file(s): ${changed.map((p) => basename(p)).join(', ')}`)
          try {
            const delivered = await restSendFiles(token, channelId, changed, `📎 產出的檔案（${changed.length}）`)
            // Delivered files are kept only on Discord; remove the local copy.
            deleteLocalFiles(delivered, log)
          } catch (error) {
            log(`file upload failed: ${error.message}`)
          }
        }
        // Enforce the workdir size cap so stale/un-delivered files cannot
        // accumulate forever on the volume.
        pruneWorkdir(cwd, config.maxWorkdirBytes ?? 100 * 1024 * 1024, dshHome, log)
        return result
      })
      for (const chunk of chunkText(reply || '(沒有回應)')) {
        await restSend(token, channelId, chunk)
      }
    } catch (error) {
      log(`failed to handle message: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      try {
        await restSend(token, String(message.channel_id), `⚠️ 處理訊息時出錯：${error instanceof Error ? error.message : String(error)}`)
      } catch {}
    }
  }

  const connect = (resumable) => {
    if (shutdown) return
    try { ws = new WebSocket(GATEWAY_URL) } catch (error) {
      log(`failed to open gateway socket: ${error.message}`)
      scheduleReconnect(0, false)
      return
    }
    ws.onopen = () => log('gateway socket open')
    ws.onmessage = (event) => {
      try { handlePayload(JSON.parse(event.data)) } catch (error) { log(`bad gateway frame: ${error.message}`) }
    }
    ws.onerror = () => {}
    ws.onclose = (event) => {
      const resumableClose = resumable && sessionId !== null
      if (!shutdown) scheduleReconnect(event.code ?? 0, resumableClose)
    }
  }

  connect(true)

  ctx.effect(() => () => {
    shutdown = true
    clearHeartbeat()
    saveState(state.epochs)
    try { ws?.close(1000) } catch {}
  })

  // Expose a tiny status handle for diagnostics (client RPC is unused).
  console.log(`[discord-bridge] mounted (channels=${channels.size ? [...channels].join(',') : 'all'})`)
}
