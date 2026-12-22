/**
 * DSH Link — minimal, from-scratch phone gateway for DSH.
 *
 * It starts a private HTTP server on a random 127.0.0.1 port. A public HTTPS
 * tunnel (e.g. Serveo) can expose it to a phone without exposing DSH's own
 * authenticated web port. Authentication is a one-time 6-digit pairing code
 * that becomes a persistent per-device bearer token.
 */
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import QRCode from 'qrcode'

export const name = 'dsh-link'
export const inject = ['webServer', 'credentials']

const pluginDir = path.dirname(fileURLToPath(import.meta.url))
const VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'))
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  } catch {}
  return '1.0.0'
})()
const UPDATE_REPO = String(process.env.DSH_LINK_UPDATE_REPO || 'zzw1996/dsh-link-plugin').trim()
const UPDATE_BRANCH = String(process.env.DSH_LINK_UPDATE_BRANCH || 'main').trim()
const UPDATE_CHECK_TTL_MS = 5 * 60 * 1000
const UPDATE_FILES = ['index.js', 'client.js', 'package.json', 'cordis.patch.yml', 'README.md']
const stateDir = path.join(os.homedir(), '.dsh', 'dsh-link')
const portFile = path.join(stateDir, 'gateway.json')
const adminFile = path.join(stateDir, 'admin-secret')
const devicesFile = path.join(stateDir, 'devices.json')
const balanceKeyFile = path.join(stateDir, 'deepseek-api-key')
const relayFile = path.join(stateDir, 'relay.json')
const PAIR_TTL_MS = 10 * 60 * 1000
const MAX_BODY = 50_000_000
const LOW_BALANCE_THRESHOLD = (() => {
  const n = Number(process.env.DSH_LINK_LOW_BALANCE_THRESHOLD)
  return Number.isFinite(n) && n >= 0 ? n : 5
})()
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const webPrefix = '/dsh-link'
let webRegistered = false

let server
let adminSecret
let pairing = null
let failureWindows = new Map()
let devicesCache = null
let devicesDirty = false
let devicesFlushTimer = null
let dshAuth = null
let ctxRef
let tunnelTimer = null
let listCache = { at: 0, items: null }
let balanceCache = { at: 0, value: null }
let lastBalanceSource = null
const liveStreams = new Map()
const streamClients = new Map()
const liveBroadcastQueued = new Set()
let tunnelStatus = { url: null, online: false, checkedAt: 0, error: null }
let tunnelCheckInFlight = false
let relayAborts = new Set()
let relayActive = false
let relayStatus = { configured: false, connected: false, url: null, publicUrl: null, error: null }
let updateStatus = {
  currentVersion: VERSION,
  latestVersion: null,
  releaseNotes: [],
  hasUpdate: false,
  checkedAt: 0,
  updating: false,
  needsRestart: false,
  updatedTo: null,
  error: null,
}
let updateCheckInFlight = false

function ensureState() {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  if (fs.existsSync(adminFile)) {
    adminSecret = fs.readFileSync(adminFile, 'utf8').trim()
  } else {
    adminSecret = crypto.randomBytes(32).toString('base64url')
    fs.writeFileSync(adminFile, adminSecret + '\n', { mode: 0o600 })
  }
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8')
  const bufB = Buffer.from(String(b || ''), 'utf8')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function clientRateKey(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  return forwarded || req.socket?.remoteAddress || 'unknown'
}

function checkRateLimit(key, now) {
  const win = failureWindows.get(key)
  if (!win || now - win.start > 60_000) return false
  return win.count >= 12
}

function recordRateFailure(key, now) {
  let win = failureWindows.get(key)
  if (!win || now - win.start > 60_000) {
    win = { start: now, count: 0 }
    if (failureWindows.size >= 500) {
      for (const [k, v] of failureWindows) {
        if (now - v.start > 60_000) failureWindows.delete(k)
      }
      if (failureWindows.size >= 500) failureWindows.delete(failureWindows.keys().next().value)
    }
    failureWindows.set(key, win)
  }
  win.count += 1
}

function loadDevices() {
  if (devicesCache !== null) return devicesCache
  try {
    const parsed = JSON.parse(fs.readFileSync(devicesFile, 'utf8')).devices
    devicesCache = Array.isArray(parsed) ? parsed : []
  } catch {
    devicesCache = []
  }
  return devicesCache
}

function writeDevicesAtomic(devices) {
  const tmpFile = `${devicesFile}.${process.pid}.tmp`
  fs.writeFileSync(tmpFile, JSON.stringify({ version: 1, devices }, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmpFile, devicesFile)
}

function saveDevices(devices) {
  devicesCache = devices
  devicesDirty = false
  if (devicesFlushTimer) { clearTimeout(devicesFlushTimer); devicesFlushTimer = null }
  writeDevicesAtomic(devices)
}

function scheduleDevicesFlush() {
  devicesDirty = true
  if (devicesFlushTimer) return
  devicesFlushTimer = setTimeout(() => {
    devicesFlushTimer = null
    if (!devicesDirty || !devicesCache) return
    devicesDirty = false
    try { writeDevicesAtomic(devicesCache) } catch {}
  }, 10_000)
}

function tokenHash(token) { return crypto.createHash('sha256').update(String(token)).digest('hex') }
function findDevice(token) {
  const h = tokenHash(token)
  return loadDevices().find((d) => safeEqual(d.tokenHash, h)) || null
}
function touchDevice(device) {
  if (!device) return
  const now = Date.now()
  if (device.lastSeenAt && now - device.lastSeenAt < 2000) return
  device.lastSeenAt = now
  scheduleDevicesFlush()
}
function bearer(req) {
  const raw = String(req.headers.authorization || '')
  return raw.startsWith('Bearer ') ? raw.slice(7).trim() : ''
}
function newPairCode() {
  const n = crypto.randomInt(0, 1_000_000)
  return String(n).padStart(6, '0')
}

function json(res, status, value) {
  const text = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

async function readJson(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new Error('invalid JSON') }
}

/** Read a short-lived DSH web-login cookie for this Host's own loopback API. */
async function refreshDshAuth() {
  const origin = ctxRef.webServer.getOrigin()
  const entries = []
  ctxRef.emit(ctxRef.webServer, 'webserver/entry-url', origin, entries)
  const entry = entries.find((item) => item && typeof item.url === 'string' && /[?&]token=/.test(item.url))
  if (!entry) throw new Error('DSH did not publish a login URL')
  const response = await fetch(entry.url, { redirect: 'manual' })
  if (response.status < 300 || response.status >= 400) throw new Error(`DSH login exchange failed (${response.status})`)
  const cookie = response.headers.getSetCookie().map((v) => v.split(';', 1)[0]).join('; ')
  if (!cookie) throw new Error('DSH login exchange set no cookie')
  dshAuth = { origin, cookie }
}

async function dshRpc(method, args) {
  let lastStatus = 0
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!dshAuth) await refreshDshAuth()
    const envelope = {
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method,
      payload: { args },
    }
    const response = await fetch(`${dshAuth.origin}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: dshAuth.cookie },
      body: JSON.stringify(envelope),
    })
    lastStatus = response.status
    if (response.status === 401 && attempt === 0) { dshAuth = null; continue }
    const text = await response.text()
    if (!response.ok) throw new Error(`DSH ${method} HTTP ${response.status}: ${text.slice(0, 160)}`)
    let body
    try { body = JSON.parse(text) } catch { throw new Error(`DSH ${method} returned non-JSON`) }
    if (body.error) throw new Error(body.error.message || String(body.error.code || 'DSH error'))
    const result = body.result
    if (!result || result.ok === false) {
      throw new Error(result?.error?.message || `DSH ${method} failed`)
    }
    return result.value
  }
  throw new Error(`DSH ${method} unauthorized (${lastStatus})`)
}

function blocksText(blocks, { onlyText = false } = {}) {
  if (!Array.isArray(blocks)) return ''
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') return ''
    if (onlyText && block.type !== 'text') return ''
    return typeof block.text === 'string' ? block.text : ''
  }).filter(Boolean).join('\n')
}

function mapSummary(s) {
  const values = s.projections?.values || {}
  const cwd = s.cwd || values.workingDirectory || null
  const selection = values.modelSelection?.next || values.modelSelection?.lastUsed || null
  return {
    id: s.sessionId,
    title: typeof values.title === 'string' && values.title.trim() ? values.title.trim() : '未命名会话',
    updatedAt: Number(s.updatedAt) || 0,
    running: Boolean(s.running),
    blank: Boolean(s.blank),
    cwd,
    project: projectNameFor(cwd),
    model: selection?.model || null,
    modelProvider: selection?.provider || null,
    reasoningEffort: selection?.reasoningEffort || null,
  }
}

function modelSelectionForSession(s) {
  const values = s?.projections?.values || {}
  return values.modelSelection?.next || values.modelSelection?.lastUsed || null
}

function projectNameFor(cwd) {
  if (!cwd) return '未分类'
  const value = String(cwd)
  if (value.includes('/var/folders/')) return '临时目录'
  const name = path.basename(value)
  return name || value
}

function mapMessages(page) {
  const out = []
  const records = Array.isArray(page?.records) ? page.records : []
  const sorted = [...records]
    .map((record) => (record && record.event ? record.event : record))
    .filter((ev) => ev && ev.type && Number.isFinite(ev.seq))
    .sort((a, b) => a.seq - b.seq)
  let currentTurn = null
  let turnTokens = 0
  for (const ev of sorted) {
    if (ev.type === 'turn/start') {
      currentTurn = Number.isFinite(ev.data?.turn) ? ev.data.turn : null
      turnTokens = 0
      continue
    }
    if (ev.type === 'user/message') {
      if (ev.data?.source?.kind !== 'user') continue
      const text = blocksText(ev.data.content)
      const attachments = mapAttachments(ev.data.content)
      if (text.trim() || attachments.length) {
        out.push({ id: `s${ev.seq}`, seq: ev.seq, role: 'user', text, time: ev.time || null, attachments })
      }
    } else if (ev.type === 'assistant/message') {
      if (Number.isFinite(ev.data?.turn) && ev.data.turn !== currentTurn) {
        currentTurn = ev.data.turn
        turnTokens = 0
      }
      const u = ev.data?.usage
      if (u && typeof u === 'object') {
        const inp = Number(u.inputTokens) || 0
        const outTok = Number(u.outputTokens) || 0
        const cRead = Number(u.cacheReadTokens) || 0
        const cWrite = Number(u.cacheWriteTokens) || 0
        turnTokens += Number(u.totalTokens) || (inp + outTok + cRead + cWrite)
      }
      const text = blocksText(ev.data?.message?.content, { onlyText: true })
      if (text.trim()) {
        out.push({
          id: `s${ev.seq}`,
          seq: ev.seq,
          role: 'assistant',
          text,
          time: ev.time || null,
          ...(turnTokens > 0 ? { usageTokens: turnTokens } : {}),
        })
      }
    }
  }
  return out
}

function extractSessionStats(page, contextWindow = 1_000_000) {
  const records = Array.isArray(page?.records) ? page.records : []
  let turnStartCount = 0
  const turnSet = new Set()
  let steps = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let totalTokens = 0
  let lastPromptTokens = 0
  let speedOutTokens = 0
  let speedDurationMs = 0

  for (const record of records) {
    const ev = record && record.event ? record.event : record
    if (!ev || !ev.type) continue
    if (ev.type === 'turn/start') {
      turnStartCount += 1
      if (Number.isFinite(ev.data?.turn)) turnSet.add(ev.data.turn)
    } else if (ev.type === 'assistant/message') {
      steps += 1
      if (Number.isFinite(ev.data?.turn)) turnSet.add(ev.data.turn)
      const u = ev.data?.usage
      if (u && typeof u === 'object') {
        const inp = Number(u.inputTokens) || 0
        const out = Number(u.outputTokens) || 0
        const cRead = Number(u.cacheReadTokens) || 0
        const cWrite = Number(u.cacheWriteTokens) || 0
        const tot = Number(u.totalTokens) || (inp + out + cRead + cWrite)
        inputTokens += inp
        outputTokens += out
        cacheReadTokens += cRead
        cacheWriteTokens += cWrite
        totalTokens += tot
        const prompt = inp + cRead + cWrite
        if (prompt > 0) lastPromptTokens = prompt

        const stream = Array.isArray(ev.data?.stream) ? ev.data.stream : null
        if (stream && out > 0) {
          let t0 = Infinity
          let t1 = 0
          for (const chunk of stream) {
            if (!chunk || typeof chunk !== 'object') continue
            if (typeof chunk.time === 'number') {
              if (chunk.time < t0) t0 = chunk.time
              if (chunk.time > t1) t1 = chunk.time
            }
            if (typeof chunk.time0 === 'number') {
              const dtSum = Array.isArray(chunk.dt)
                ? chunk.dt.reduce((acc, v) => acc + (Number(v) || 0), 0)
                : 0
              const end = chunk.time0 + dtSum
              if (chunk.time0 < t0) t0 = chunk.time0
              if (end > t1) t1 = end
            }
          }
          if (t1 > t0) {
            speedOutTokens += out
            speedDurationMs += (t1 - t0)
          }
        }
      }
    }
  }

  const turns = Math.max(turnStartCount, turnSet.size)
  const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRate = promptTotal > 0 ? Math.round((cacheReadTokens / promptTotal) * 100) : null
  const tokPerSec = speedDurationMs > 0 ? Math.round(speedOutTokens / (speedDurationMs / 1000)) : null
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 1_000_000
  const contextPercent = lastPromptTokens > 0
    ? Math.min(100, Math.round((lastPromptTokens / win) * 100))
    : null

  return {
    turns,
    steps,
    tokPerSec,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRate,
    contextTokens: lastPromptTokens,
    contextWindow: win,
    contextPercent,
  }
}

function mapAttachments(blocks) {
  const out = []
  if (!Array.isArray(blocks)) return out
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || !block.attachment) continue
    const a = block.attachment
    if (block.type === 'image') {
      out.push({
        kind: 'image',
        attachmentId: a.attachmentId,
        mediaType: a.mediaType || null,
        bytes: Number(a.bytes) || null,
        width: Number(a.width) || null,
        height: Number(a.height) || null,
        name: typeof a.name === 'string' ? a.name : null,
      })
    } else if (block.type === 'file') {
      out.push({
        kind: 'file',
        attachmentId: a.attachmentId,
        name: typeof a.name === 'string' ? a.name : 'file',
        bytes: Number(a.bytes) || null,
      })
    }
  }
  return out
}

async function getSessionList(force = false) {
  if (!force && listCache.items && Date.now() - listCache.at < 2000) return listCache.items
  const value = await dshRpc('session/list', { _request: { excludeArchived: true } })
  const items = Array.isArray(value?.items) ? value.items : []
  listCache = { at: Date.now(), items }
  return items
}

/* ---------- live assistant streaming ---------- */

function liveSnapshot(sessionId) {
  const live = liveStreams.get(sessionId)
  if (!live) return null
  return {
    active: live.active,
    attemptId: live.attemptId || null,
    text: live.text || '',
    reasoning: live.reasoning || '',
    tool: live.tool || null,
    tools: Array.isArray(live.tools) ? live.tools : [],
    startedAt: live.startedAt || null,
    updatedAt: live.updatedAt || null,
  }
}

function broadcastSession(sessionId, payload) {
  const clients = streamClients.get(sessionId)
  if (!clients || clients.size === 0) return
  const frame = `data: ${JSON.stringify(payload)}\n\n`
  for (const response of clients) {
    try { response.write(frame) } catch { /* connection is going away */ }
  }
}

function queueLiveBroadcast(sessionId) {
  if (liveBroadcastQueued.has(sessionId)) return
  liveBroadcastQueued.add(sessionId)
  setTimeout(() => {
    liveBroadcastQueued.delete(sessionId)
    broadcastSession(sessionId, { type: 'live', running: true, live: liveSnapshot(sessionId) })
  }, 60)
}

const LIVE_STREAM_TTL_MS = 30 * 60 * 1000

function pruneLiveStreams(now = Date.now()) {
  for (const [id, live] of liveStreams) {
    if (!live.active && now - (live.updatedAt || 0) > LIVE_STREAM_TTL_MS) {
      liveStreams.delete(id)
    }
  }
}

function resetLive(sessionId, attemptId, startedAt) {
  pruneLiveStreams()
  const live = {
    active: true,
    attemptId: attemptId || null,
    text: '',
    reasoning: '',
    tool: null,
    tools: [],
    startedAt: startedAt || Date.now(),
    updatedAt: Date.now(),
  }
  liveStreams.set(sessionId, live)
  return live
}

function registerLiveEvents(ctx) {
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const sessionId = agent?.session?.id
    if (!sessionId || !frame) return
    if (frame.type === 'start') {
      resetLive(sessionId, frame.attemptId)
      queueLiveBroadcast(sessionId)
      return
    }
    if (frame.type === 'chunk') {
      let live = liveStreams.get(sessionId)
      if (!live || live.attemptId !== frame.attemptId) live = resetLive(sessionId, frame.attemptId)
      const chunk = frame.chunk || {}
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') live.text += chunk.text
      else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') live.reasoning += chunk.text
      else if (chunk.type === 'tool-call-delta') {
        const toolName = typeof chunk.name === 'string' && chunk.name ? chunk.name : (live.tool || '工具')
        live.tool = toolName
        if (!Array.isArray(live.tools)) live.tools = []
        if (live.tools[live.tools.length - 1] !== toolName) {
          live.tools.push(toolName)
          if (live.tools.length > 30) live.tools.shift()
        }
      }
      live.updatedAt = Date.now()
      queueLiveBroadcast(sessionId)
      return
    }
    if (frame.type === 'end') {
      const live = liveStreams.get(sessionId)
      if (live && live.attemptId === frame.attemptId) {
        live.active = false
        live.updatedAt = Date.now()
        liveBroadcastQueued.delete(sessionId)
        broadcastSession(sessionId, { type: 'live', running: true, live: liveSnapshot(sessionId) })
      }
    }
  }, { global: true })

  ctx.on('agent/status', ({ agent, status }) => {
    const sessionId = agent?.session?.id
    if (!sessionId) return
    if (status !== 'running') {
      const live = liveStreams.get(sessionId)
      if (live && live.active) { live.active = false; live.updatedAt = Date.now() }
    }
    broadcastSession(sessionId, { type: 'status', running: status === 'running' })
  }, { global: true })

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    if (!sessionId || !event?.type) return
    if (event.type === 'assistant/message') liveStreams.delete(sessionId)
    if (event.type === 'assistant/message' || event.type === 'user/message' || event.type === 'turn/end') {
      broadcastSession(sessionId, { type: 'changed', seq: event.seq })
    }
  }, { global: true })
}

const DEFAULT_RELAY_URL = String(process.env.DSH_LINK_RELAY_URL || 'https://www.lxfzzw.com/relay').trim().replace(/\/+$/, '')

function loadRelayConfig({ autoCreate = true } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(relayFile, 'utf8'))
    if (raw?.disabled) return null
    const url = String(raw?.url || '').trim().replace(/\/+$/, '')
    const relayId = String(raw?.relayId || '').trim()
    const relaySecret = String(raw?.relaySecret || '').trim()
    if (/^https?:\/\//.test(url) && relayId && relaySecret.length >= 16) {
      return { url, relayId, relaySecret }
    }
  } catch { /* not configured yet */ }
  if (autoCreate && DEFAULT_RELAY_URL && /^https?:\/\//.test(DEFAULT_RELAY_URL)) {
    const created = {
      url: DEFAULT_RELAY_URL,
      relayId: crypto.randomBytes(9).toString('base64url'),
      relaySecret: crypto.randomBytes(24).toString('base64url'),
    }
    try { saveRelayConfig(created) } catch {}
    return created
  }
  return null
}

function saveRelayConfig(cfg) {
  ensureState()
  if (!cfg) {
    try { fs.rmSync(relayFile, { force: true }) } catch {}
    return
  }
  const tmp = `${relayFile}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, relayFile)
}

function relayPublicUrl(cfg = loadRelayConfig()) {
  if (!cfg) return null
  return `${cfg.url}/r/${cfg.relayId}`
}

async function handleRelayJob(cfg, job) {
  const addr = server && server.address()
  if (!addr?.port) return
  const localUrl = `http://127.0.0.1:${addr.port}${job.path}`
  const headers = { ...(job.headers || {}) }
  const reqBody = job.bodyBase64 ? Buffer.from(job.bodyBase64, 'base64') : undefined

  if (job.isStream) {
    const controller = new AbortController()
    try {
      const localRes = await fetch(localUrl, {
        method: job.method,
        headers,
        signal: controller.signal,
      })
      if (!localRes.ok || !localRes.body) {
        const text = await localRes.text()
        await fetch(`${cfg.url}/relay-internal/${cfg.relayId}/respond/${job.reqId}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-relay-secret': cfg.relaySecret },
          body: JSON.stringify({
            status: localRes.status,
            headers: { 'content-type': localRes.headers.get('content-type') || 'application/json' },
            bodyBase64: Buffer.from(text).toString('base64'),
          }),
        })
        return
      }
      await fetch(`${cfg.url}/relay-internal/${cfg.relayId}/stream-start/${job.reqId}`, {
        method: 'POST',
        headers: { 'x-relay-secret': cfg.relaySecret },
      })
      const reader = localRes.body.getReader()
      while (relayActive) {
        const { value, done } = await reader.read()
        if (done) break
        const pushRes = await fetch(`${cfg.url}/relay-internal/${cfg.relayId}/stream-chunk/${job.reqId}`, {
          method: 'POST',
          headers: { 'x-relay-secret': cfg.relaySecret, 'content-type': 'application/octet-stream' },
          body: value,
        })
        if (pushRes.status === 410) break
      }
      await fetch(`${cfg.url}/relay-internal/${cfg.relayId}/stream-end/${job.reqId}`, {
        method: 'POST',
        headers: { 'x-relay-secret': cfg.relaySecret },
      }).catch(() => {})
    } catch {
      await fetch(`${cfg.url}/relay-internal/${cfg.relayId}/stream-end/${job.reqId}`, {
        method: 'POST',
        headers: { 'x-relay-secret': cfg.relaySecret },
      }).catch(() => {})
    } finally {
      controller.abort()
    }
    return
  }

  try {
    const localRes = await fetch(localUrl, {
      method: job.method,
      headers,
      body: (job.method === 'GET' || job.method === 'HEAD') ? undefined : reqBody,
    })
    const buf = Buffer.from(await localRes.arrayBuffer())
    await fetch(`${cfg.url}/relay-internal/${cfg.relayId}/respond/${job.reqId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-secret': cfg.relaySecret },
      body: JSON.stringify({
        status: localRes.status,
        headers: {
          'content-type': localRes.headers.get('content-type') || 'application/json; charset=utf-8',
          'cache-control': localRes.headers.get('cache-control') || 'no-store',
        },
        bodyBase64: buf.toString('base64'),
      }),
    })
  } catch (err) {
    await fetch(`${cfg.url}/relay-internal/${cfg.relayId}/respond/${job.reqId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-secret': cfg.relaySecret },
      body: JSON.stringify({
        status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        bodyBase64: Buffer.from(JSON.stringify({ error: String(err?.message || err) })).toString('base64'),
      }),
    }).catch(() => {})
  }
}

function stopRelayClient() {
  relayActive = false
  for (const controller of relayAborts) {
    try { controller.abort() } catch {}
  }
  relayAborts.clear()
}

function startRelayClient() {
  stopRelayClient()
  const cfg = loadRelayConfig()
  if (!cfg) {
    relayStatus = { configured: false, connected: false, url: null, publicUrl: null, error: null }
    return
  }
  relayActive = true
  const pub = relayPublicUrl(cfg)
  relayStatus = { configured: true, connected: false, url: cfg.url, publicUrl: pub, error: null }
  const RELAY_POLL_CONCURRENCY = 2
  const runWorker = async () => {
    let backoff = 1500
    while (relayActive) {
      const controller = new AbortController()
      relayAborts.add(controller)
      let timedOut = false
      const pollTimer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, 35_000)
      try {
        const res = await fetch(`${cfg.url}/relay-internal/${cfg.relayId}/poll`, {
          headers: { 'x-relay-secret': cfg.relaySecret },
          signal: controller.signal,
        })
        if (res.status === 204) {
          relayStatus = { configured: true, connected: true, url: cfg.url, publicUrl: pub, error: null }
          backoff = 1500
          continue
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        relayStatus = { configured: true, connected: true, url: cfg.url, publicUrl: pub, error: null }
        backoff = 1500
        const body = await res.json()
        if (body?.job) {
          handleRelayJob(cfg, body.job).catch(() => {})
        }
      } catch (err) {
        if (!relayActive) break
        if (timedOut) {
          await new Promise((r) => setTimeout(r, 300))
          continue
        }
        relayStatus = { configured: true, connected: false, url: cfg.url, publicUrl: pub, error: String(err?.message || err) }
        await new Promise((r) => setTimeout(r, backoff))
        backoff = Math.min(backoff * 1.8, 30_000)
      } finally {
        clearTimeout(pollTimer)
        relayAborts.delete(controller)
      }
    }
  }
  for (let i = 0; i < RELAY_POLL_CONCURRENCY; i++) {
    runWorker()
  }
}

function readPublicUrl() {
  const relayUrl = relayPublicUrl()
  if (relayUrl) return relayUrl
  for (const file of [path.join(projectRoot, 'remote-url.txt'), path.join(stateDir, 'remote-url.txt')]) {
    try {
      const value = fs.readFileSync(file, 'utf8').trim()
      if (/^https?:\/\//.test(value)) return value
    } catch { /* next */ }
  }
  return null
}

async function refreshTunnelStatus() {
  const url = readPublicUrl()
  if (url !== tunnelStatus.url) tunnelStatus = { url, online: false, checkedAt: 0, error: null }
  if (!url || tunnelCheckInFlight || Date.now() - tunnelStatus.checkedAt < 8000) return
  tunnelCheckInFlight = true
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const response = await fetch(`${url}/health`, { signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const body = await response.json()
    if (body?.service !== 'dsh-link') throw new Error('unexpected health response')
    tunnelStatus = { url, online: true, checkedAt: Date.now(), error: null }
  } catch (error) {
    tunnelStatus = {
      url,
      online: false,
      checkedAt: Date.now(),
      error: error?.name === 'AbortError' ? 'timeout' : String(error?.message || error),
    }
  } finally {
    clearTimeout(timer)
    tunnelCheckInFlight = false
  }
}

function phoneInfoFrom(devices = loadDevices()) {
  const now = Date.now()
  const latest = devices.reduce((max, d) => Math.max(max, Number(d.lastSeenAt) || 0), 0) || null
  const connected = devices.length > 0
  return {
    state: connected ? 'connected' : 'disconnected',
    online: connected,
    lastSeenAt: latest,
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      createdAt: d.createdAt || null,
      lastSeenAt: d.lastSeenAt || null,
      active: Boolean(d.lastSeenAt && now - d.lastSeenAt < 30_000),
    })),
  }
}

function currentPairLink() {
  if (!pairing || pairing.expiresAt < Date.now()) return null
  const origin = readPublicUrl()
  if (!origin) return null
  return 'dshlink://pair?' + new URLSearchParams({ url: origin, code: pairing.code }).toString()
}

function listLanUrls(port = server && server.address() ? server.address().port : null) {
  if (!port) return []
  const urls = []
  try {
    const interfaces = os.networkInterfaces()
    for (const entries of Object.values(interfaces)) {
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (!entry || entry.internal) continue
        if (entry.family !== 'IPv4' && entry.family !== 4) continue
        if (!entry.address || entry.address.startsWith('169.254.')) continue
        const url = `http://${entry.address}:${port}`
        if (!urls.includes(url)) urls.push(url)
      }
    }
  } catch { /* ignore network interface lookup failures */ }
  return urls
}

function webInfo() {
  const active = pairing && pairing.expiresAt > Date.now()
  refreshTunnelStatus().catch(() => {})
  checkPluginUpdate(false).catch(() => {})
  const devices = loadDevices()
  const port = server && server.address() ? server.address().port : null
  const lanUrls = listLanUrls(port)
  const pairLink = active ? currentPairLink() : null
  const effectiveVersion = (updateStatus.needsRestart && updateStatus.updatedTo) ? updateStatus.updatedTo : VERSION
  return {
    service: 'dsh-link',
    version: effectiveVersion,
    runningVersion: VERSION,
    port,
    publicUrl: readPublicUrl(),
    lanUrls,
    pairLink,
    pairing: active ? { code: pairing.code, expiresAt: pairing.expiresAt } : null,
    devices: devices.length,
    deviceList: devices.map((d) => ({
      id: d.id,
      name: d.name,
      createdAt: d.createdAt || null,
      lastSeenAt: d.lastSeenAt || null,
    })),
    phone: phoneInfoFrom(devices),
    tunnel: {
      online: tunnelStatus.online,
      checking: tunnelCheckInFlight && !tunnelStatus.checkedAt,
      url: tunnelStatus.url || readPublicUrl(),
      checkedAt: tunnelStatus.checkedAt || null,
      error: tunnelStatus.error || null,
    },
    plugin: {
      state: 'running',
      version: VERSION,
      port,
    },
    balanceConfigured: Boolean(readBalanceApiKey()) || Boolean(lastBalanceSource),
    balanceSource: lastBalanceSource || (readBalanceApiKey() ? (String(process.env.DEEPSEEK_API_KEY || '').trim() ? 'env' : 'file') : null),
    lowBalanceThreshold: LOW_BALANCE_THRESHOLD,
    relay: relayStatus,
    update: { ...updateStatus },
    webRegistered,
  }
}

function compareSemver(a, b) {
  const parse = (v) => String(v || '').trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0
    const db = pb[i] || 0
    if (da > db) return 1
    if (da < db) return -1
  }
  return 0
}

async function fetchRemoteText(url, timeoutMs = 10_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { 'cache-control': 'no-cache', 'user-agent': `dsh-link-plugin/${VERSION}` },
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

async function fetchPluginFileFromMirrors(file, ref = UPDATE_BRANCH, timeoutMs = 6000) {
  const cacheBust = Date.now()
  const relayCfg = loadRelayConfig({ autoCreate: false })
  const urls = [
    ...(relayCfg?.url ? [`${relayCfg.url}/plugin-update/${encodeURIComponent(ref)}/${file}`] : []),
    `https://raw.githubusercontent.com/${UPDATE_REPO}/${encodeURIComponent(ref)}/${file}?t=${cacheBust}`,
    `https://cdn.jsdelivr.net/gh/${UPDATE_REPO}@${encodeURIComponent(ref)}/${file}`,
    `https://fastly.jsdelivr.net/gh/${UPDATE_REPO}@${encodeURIComponent(ref)}/${file}`,
  ]
  try {
    return await Promise.any(urls.map((u) => fetchRemoteText(u, timeoutMs)))
  } catch {
    const apiText = await fetchRemoteText(
      `https://api.github.com/repos/${UPDATE_REPO}/contents/${file}?ref=${encodeURIComponent(ref)}`,
      timeoutMs,
    )
    const apiJson = JSON.parse(apiText)
    if (apiJson?.content) {
      return Buffer.from(String(apiJson.content).replace(/\s+/g, ''), 'base64').toString('utf8')
    }
    throw new Error(`无法获取 ${file}`)
  }
}

async function checkPluginUpdate(force = false) {
  if (!UPDATE_REPO) return updateStatus
  if (updateStatus.needsRestart) return updateStatus
  if (!force && updateStatus.checkedAt && Date.now() - updateStatus.checkedAt < UPDATE_CHECK_TTL_MS) {
    return updateStatus
  }
  if (updateCheckInFlight) return updateStatus
  updateCheckInFlight = true
  try {
    const cacheBust = Date.now()
    const relayCfg = loadRelayConfig({ autoCreate: false })
    const candidates = [
      ...(relayCfg?.url ? [`${relayCfg.url}/plugin-update/${encodeURIComponent(UPDATE_BRANCH)}/package.json`] : []),
      `https://raw.githubusercontent.com/${UPDATE_REPO}/${UPDATE_BRANCH}/package.json?t=${cacheBust}`,
      `https://cdn.jsdelivr.net/gh/${UPDATE_REPO}@${UPDATE_BRANCH}/package.json`,
      `https://fastly.jsdelivr.net/gh/${UPDATE_REPO}@${UPDATE_BRANCH}/package.json`,
    ]
    const results = await Promise.allSettled(candidates.map((u) => fetchRemoteText(u, 5500)))
    let bestPkg = null
    for (const r of results) {
      if (r.status !== 'fulfilled' || !r.value) continue
      try {
        const parsed = JSON.parse(r.value)
        const v = typeof parsed?.version === 'string' ? parsed.version.trim() : ''
        if (!v) continue
        if (!bestPkg || compareSemver(v, bestPkg.version) > 0) {
          bestPkg = parsed
        }
      } catch { /* ignore malformed mirror response */ }
    }
    if (!bestPkg) {
      const apiText = await fetchRemoteText(
        `https://api.github.com/repos/${UPDATE_REPO}/contents/package.json?ref=${encodeURIComponent(UPDATE_BRANCH)}`,
        6000,
      )
      const apiJson = JSON.parse(apiText)
      if (apiJson?.content) {
        bestPkg = JSON.parse(Buffer.from(String(apiJson.content).replace(/\s+/g, ''), 'base64').toString('utf8'))
      }
    }
    const latestVersion = typeof bestPkg?.version === 'string' ? bestPkg.version.trim() : null
    const rawNotes = bestPkg?.releaseNotes
    const releaseNotes = Array.isArray(rawNotes)
      ? rawNotes.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 8)
      : (typeof rawNotes === 'string' && rawNotes.trim() ? [rawNotes.trim()] : [])
    const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, VERSION) > 0)
    updateStatus = {
      ...updateStatus,
      currentVersion: VERSION,
      latestVersion: latestVersion || updateStatus.latestVersion,
      releaseNotes: hasUpdate ? releaseNotes : [],
      hasUpdate,
      checkedAt: Date.now(),
      error: null,
    }
  } catch {
    // Silent on offline/network error: never show a bogus update prompt when offline.
    updateStatus = {
      ...updateStatus,
      checkedAt: Date.now(),
      hasUpdate: false,
    }
  } finally {
    updateCheckInFlight = false
  }
  return updateStatus
}

async function applyPluginUpdate() {
  if (updateStatus.updating) throw new Error('正在更新中，请稍候')
  await checkPluginUpdate(true)
  if (!updateStatus.hasUpdate || !updateStatus.latestVersion) {
    throw new Error('当前已是最新版本，无需更新')
  }
  const targetVersion = updateStatus.latestVersion
  updateStatus = { ...updateStatus, updating: true, error: null }
  try {
    const tagRef = `v${targetVersion.replace(/^v/i, '')}`
    const downloaded = []
    for (const file of UPDATE_FILES) {
      let content
      try {
        content = await fetchPluginFileFromMirrors(file, tagRef, 10_000)
      } catch {
        content = await fetchPluginFileFromMirrors(file, UPDATE_BRANCH, 10_000)
      }
      if (!content || content.trim().length === 0) {
        throw new Error(`下载 ${file} 失败（内容为空）`)
      }
      if (file === 'package.json') {
        const parsed = JSON.parse(content)
        if (parsed?.name !== 'dsh-link-plugin') {
          throw new Error('远端 package.json 校验失败')
        }
      }
      downloaded.push({ file, content })
    }
    for (const { file, content } of downloaded) {
      const dest = path.join(pluginDir, file)
      const tmp = `${dest}.${process.pid}.tmp`
      fs.writeFileSync(tmp, content, 'utf8')
      fs.renameSync(tmp, dest)
    }
    updateStatus = {
      currentVersion: VERSION,
      latestVersion: targetVersion,
      releaseNotes: updateStatus.releaseNotes || [],
      hasUpdate: false,
      checkedAt: Date.now(),
      updating: false,
      needsRestart: true,
      updatedTo: targetVersion,
      error: null,
    }
    return updateStatus
  } catch (error) {
    updateStatus = {
      ...updateStatus,
      updating: false,
      error: String(error?.message || error),
    }
    throw error
  }
}

function readBalanceApiKey() {
  const envKey = String(process.env.DEEPSEEK_API_KEY || '').trim()
  if (envKey) return envKey
  try {
    const fileKey = fs.readFileSync(balanceKeyFile, 'utf8').trim()
    if (fileKey) return fileKey
  } catch { /* not configured */ }
  return ''
}

function extractResolvedSecret(raw) {
  if (typeof raw === 'string') return raw.trim()
  if (raw && typeof raw === 'object') {
    for (const field of ['value', 'secret', 'apiKey', 'token']) {
      if (typeof raw[field] === 'string' && raw[field].trim()) return raw[field].trim()
    }
  }
  return ''
}

async function resolveBalanceApiKey(ctx = ctxRef) {
  // 1. Prefer manual file override if the user explicitly set one in DSH Link.
  try {
    const fileKey = fs.readFileSync(balanceKeyFile, 'utf8').trim()
    if (fileKey) return { key: fileKey, source: 'file' }
  } catch { /* not configured */ }

  // 2. Automatically read from DSH host's credentials service (e.g. deepseek-official).
  let creds = null
  try { creds = ctx?.credentials || null } catch { creds = null }
  if (!creds && typeof ctx?.get === 'function') {
    try { creds = ctx.get('credentials') || null } catch { creds = null }
  }
  if (creds) {
    const candidates = ['DEEPSEEK_API_KEY', 'deepseek-official', 'deepseek', 'deepseek-api']
    for (const methodName of ['resolve', 'get']) {
      if (typeof creds[methodName] !== 'function') continue
      for (const name of candidates) {
        try {
          const resolved = extractResolvedSecret(await creds[methodName](name))
          if (resolved) return { key: resolved, source: 'dsh' }
        } catch { /* try next candidate */ }
      }
    }
  }

  // 3. Fallback to environment variable.
  const envKey = String(process.env.DEEPSEEK_API_KEY || '').trim()
  if (envKey) return { key: envKey, source: 'env' }

  return { key: '', source: null }
}

function normalizeBalancePayload(raw, source = null, threshold = LOW_BALANCE_THRESHOLD) {
  const infos = Array.isArray(raw?.balance_infos) ? raw.balance_infos : []
  const balances = infos.map((info) => ({
    currency: String(info.currency || 'CNY'),
    totalBalance: String(info.total_balance ?? '0.00'),
    grantedBalance: info.granted_balance != null ? String(info.granted_balance) : null,
    toppedUpBalance: info.topped_up_balance != null ? String(info.topped_up_balance) : null,
  }))
  const lowBalance = balances.some((b) => {
    const val = Number(b.totalBalance)
    return Number.isFinite(val) && val < threshold
  })
  const payload = {
    ok: true,
    configured: true,
    available: Boolean(raw?.is_available),
    lowBalance,
    lowBalanceThreshold: threshold,
    balances,
    updatedAt: Date.now(),
  }
  if (source) payload.source = source
  return payload
}

async function fetchDeepSeekBalance(force = false) {
  const { key: apiKey, source } = await resolveBalanceApiKey()
  lastBalanceSource = source
  if (!apiKey) {
    balanceCache = { at: 0, value: null }
    return {
      ok: false,
      configured: false,
      error: '未检测到 DeepSeek API Key，请在 DSH 模型设置中配置或手动填写',
    }
  }
  if (!force && balanceCache.value && balanceCache.value.source === source && Date.now() - balanceCache.at < 30_000) {
    return balanceCache.value
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetch('https://api.deepseek.com/user/balance', {
      method: 'GET',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
      },
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`余额查询失败（HTTP ${response.status}）`)
    }
    const raw = await response.json()
    const normalized = normalizeBalancePayload(raw, source)
    balanceCache = { at: Date.now(), value: normalized }
    return normalized
  } finally {
    clearTimeout(timer)
  }
}

async function webHandler(req, res) {
  const target = new URL(req.url || '/', 'http://localhost')
  if (req.method === 'GET' && target.pathname === `${webPrefix}/info`) {
    json(res, 200, webInfo())
    return
  }
  if (req.method === 'GET' && target.pathname === `${webPrefix}/balance`) {
    const force = target.searchParams.get('force') === '1'
    try {
      const result = await fetchDeepSeekBalance(force)
      json(res, 200, result)
    } catch (error) {
      json(res, 200, {
        ok: false,
        configured: Boolean(lastBalanceSource),
        source: lastBalanceSource,
        error: error?.name === 'AbortError' ? '余额查询超时' : String(error?.message || error),
      })
    }
    return
  }
  if (req.method === 'POST' && target.pathname === `${webPrefix}/newpair`) {
    if (!readPublicUrl()) { json(res, 409, { error: '正在连接远程中转服务，请稍候几秒再试' }); return }
    pairing = { code: newPairCode(), expiresAt: Date.now() + PAIR_TTL_MS }
    json(res, 200, webInfo())
    return
  }
  if (req.method === 'POST' && target.pathname === `${webPrefix}/devices/revoke-all`) {
    saveDevices([])
    json(res, 200, webInfo())
    return
  }
  if (req.method === 'POST' && target.pathname === `${webPrefix}/devices/revoke`) {
    let body = {}
    try { body = await readJson(req) } catch { json(res, 400, { error: 'invalid JSON' }); return }
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!id) { json(res, 400, { error: 'device id is required' }); return }
    const devices = loadDevices()
    const next = devices.filter((d) => d.id !== id)
    if (next.length === devices.length) { json(res, 404, { error: 'device not found' }); return }
    saveDevices(next)
    json(res, 200, webInfo())
    return
  }
  if (req.method === 'DELETE' && target.pathname.startsWith(`${webPrefix}/devices/`)) {
    const id = decodeURIComponent(target.pathname.slice(`${webPrefix}/devices/`.length)).trim()
    if (!id) { json(res, 400, { error: 'device id is required' }); return }
    const devices = loadDevices()
    const next = devices.filter((d) => d.id !== id)
    if (next.length === devices.length) { json(res, 404, { error: 'device not found' }); return }
    saveDevices(next)
    json(res, 200, webInfo())
    return
  }
  if (req.method === 'POST' && target.pathname === `${webPrefix}/relay`) {
    let body = {}
    try { body = await readJson(req) } catch { json(res, 400, { error: 'invalid JSON' }); return }
    const url = typeof body.url === 'string' ? body.url.trim().replace(/\/+$/, '') : ''
    if (!url) {
      saveRelayConfig({ disabled: true })
      stopRelayClient()
      relayStatus = { configured: false, connected: false, url: null, publicUrl: null, error: null }
      json(res, 200, webInfo())
      return
    }
    if (!/^https?:\/\/.+/.test(url)) {
      json(res, 400, { error: '请填写以 http:// 或 https:// 开头的完整中转地址' })
      return
    }
    const existing = loadRelayConfig()
    const cfg = {
      url,
      relayId: existing?.relayId || crypto.randomBytes(9).toString('base64url'),
      relaySecret: existing?.relaySecret || crypto.randomBytes(24).toString('base64url'),
    }
    saveRelayConfig(cfg)
    startRelayClient()
    json(res, 200, webInfo())
    return
  }
  if (req.method === 'POST' && target.pathname === `${webPrefix}/balance-key`) {
    let body = {}
    try { body = await readJson(req) } catch { json(res, 400, { error: 'invalid JSON' }); return }
    const key = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
    if (!key) {
      try { fs.rmSync(balanceKeyFile, { force: true }) } catch {}
      balanceCache = { at: 0, value: null }
      await fetchDeepSeekBalance(true).catch(() => {})
      json(res, 200, webInfo())
      return
    }
    ensureState()
    fs.writeFileSync(balanceKeyFile, key + '\n', { mode: 0o600 })
    balanceCache = { at: 0, value: null }
    await fetchDeepSeekBalance(true).catch(() => {})
    json(res, 200, webInfo())
    return
  }
  if (req.method === 'GET' && target.pathname === `${webPrefix}/update/check`) {
    const force = target.searchParams.get('force') === '1'
    await checkPluginUpdate(force)
    json(res, 200, webInfo())
    return
  }
  if (req.method === 'POST' && target.pathname === `${webPrefix}/update/apply`) {
    try {
      await applyPluginUpdate()
      json(res, 200, webInfo())
    } catch (error) {
      json(res, 400, { error: String(error?.message || error), update: { ...updateStatus } })
    }
    return
  }
  if (req.method === 'GET' && target.pathname === `${webPrefix}/qr.png`) {
    const link = currentPairLink()
    if (!link) { json(res, 404, { error: '没有有效的配对码，请刷新生成' }); return }
    const png = await QRCode.toBuffer(link, { type: 'png', width: 420, margin: 2 })
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store' })
    res.end(png)
    return
  }
  json(res, 404, { error: 'not found' })
}

async function route(req, res) {
  const url = new URL(req.url || '/', 'http://localhost')
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)

  if (req.method === 'GET' && parts.length === 1 && parts[0] === 'health') {
    return json(res, 200, { ok: true, service: 'dsh-link', version: VERSION, webRegistered, port: server && server.address() ? server.address().port : null })
  }

  if (req.method === 'POST' && parts.length === 1 && parts[0] === 'pair') {
    const now = Date.now()
    const rateKey = clientRateKey(req)
    if (checkRateLimit(rateKey, now)) return json(res, 429, { error: 'too many attempts; wait a minute' })
    let body
    try { body = await readJson(req) } catch { return json(res, 400, { error: 'invalid JSON' }) }
    const code = String(body.code || '').trim()
    if (!pairing || pairing.expiresAt < now || !code || !safeEqual(code, pairing.code)) {
      recordRateFailure(rateKey, now)
      return json(res, 401, { error: 'invalid or expired pairing code' })
    }
    failureWindows.delete(rateKey)
    pairing = null
    const token = crypto.randomBytes(32).toString('base64url')
    const deviceName = String(body.name || 'iPhone').slice(0, 80)
    const current = [...loadDevices()]
    // Reuse an existing record with the same device name instead of creating
    // duplicate connection rows every time the same phone re-pairs.
    const existingIndex = current.findIndex((d) => d.name === deviceName)
    let device
    if (existingIndex >= 0) {
      device = {
        ...current[existingIndex],
        tokenHash: tokenHash(token),
        lastSeenAt: now,
      }
      current[existingIndex] = device
    } else {
      device = {
        id: crypto.randomUUID(),
        name: deviceName,
        tokenHash: tokenHash(token),
        createdAt: now,
        lastSeenAt: now,
      }
      current.push(device)
      while (current.length > 12) current.shift()
    }
    saveDevices(current)
    return json(res, 200, { ok: true, token, deviceId: device.id, deviceName: device.name })
  }

  if (req.method === 'POST' && parts.length === 2 && parts[0] === 'admin' && parts[1] === 'pair') {
    if (!safeEqual(req.headers['x-dsh-link-admin'], adminSecret)) return json(res, 403, { error: 'forbidden' })
    let body = {}
    try { body = await readJson(req) } catch { return json(res, 400, { error: 'invalid JSON' }) }
    const ttl = Math.max(30_000, Math.min(PAIR_TTL_MS, Number(body.ttlMs) || PAIR_TTL_MS))
    pairing = { code: newPairCode(), expiresAt: Date.now() + ttl }
    return json(res, 200, { code: pairing.code, expiresAt: pairing.expiresAt, ttlMs: ttl })
  }

  if (parts[0] !== 'api') return json(res, 404, { error: 'not found' })
  const token = bearer(req)
  const authDevice = token ? findDevice(token) : null
  if (!authDevice) return json(res, 401, { error: 'unauthorized' })
  touchDevice(authDevice)

  if (req.method === 'POST' && parts.length === 2 && parts[1] === 'disconnect') {
    const next = loadDevices().filter((d) => d.id !== authDevice.id)
    saveDevices(next)
    return json(res, 200, { ok: true })
  }

  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'me') {
    refreshTunnelStatus().catch(() => {})
    const port = server && server.address() ? server.address().port : null
    return json(res, 200, {
      ok: true,
      host: os.hostname(),
      version: VERSION,
      serverTime: Date.now(),
      device: { id: authDevice.id, name: authDevice.name },
      lanUrls: listLanUrls(port),
      tunnel: { online: tunnelStatus.online, url: tunnelStatus.url || readPublicUrl() },
    })
  }

  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'sessions') {
    const items = await getSessionList(true)
    const sessions = items
      .filter((s) => !s.archived && !s.projections?.values?.archived)
      .map(mapSummary)
      .filter((s) => !s.blank)
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return json(res, 200, { sessions, serverTime: Date.now() })
  }

  if (req.method === 'POST' && parts.length === 2 && parts[1] === 'sessions') {
    let body = {}
    try { body = await readJson(req) } catch { return json(res, 400, { error: 'invalid JSON' }) }
    const rawCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined
    let cwd = rawCwd
    if (cwd) {
      if (cwd === '~' || cwd.startsWith('~/')) {
        cwd = path.join(os.homedir(), cwd.slice(cwd === '~' ? 1 : 2))
      }
      cwd = path.resolve(cwd)
      if (!fs.existsSync(cwd)) {
        fs.mkdirSync(cwd, { recursive: true })
      }
    }
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : undefined
    const request = {}
    if (cwd) {
      let workspaceId = null
      try {
        const wsResult = await dshRpc('workspace/create', { request: { path: cwd } })
        workspaceId = wsResult?.workspace?.workspaceId || wsResult?.workspaceId || null
      } catch { /* fall back to standalone cwd if workspace/create is unavailable */ }
      if (workspaceId) {
        request.workspaceId = workspaceId
      } else {
        request.cwd = cwd
      }
    }
    const created = await dshRpc('session/create', { request })
    listCache = { at: 0, items: null }
    const rawSession = created?.session || created
    const sessionId = rawSession?.sessionId || created?.sessionId
    if (sessionId && title) {
      try { await dshRpc('session/rename', { request: { sessionId, title } }) } catch { /* optional */ }
    }
    let summary = null
    if (sessionId) {
      try {
        const items = await getSessionList(true)
        const found = items.find((item) => item.sessionId === sessionId)
        if (found) summary = mapSummary(found)
      } catch { /* fall back to minimal summary */ }
      if (!summary) {
        summary = {
          id: sessionId,
          title: title || '新对话',
          updatedAt: Date.now(),
          running: false,
          blank: true,
          cwd: cwd || rawSession?.cwd || null,
          project: projectNameFor(cwd || rawSession?.cwd || null),
          model: null,
          modelProvider: null,
          reasoningEffort: null,
        }
      }
    }
    if (!summary) return json(res, 502, { error: 'DSH did not return a session id' })
    return json(res, 200, { ok: true, session: summary })
  }

  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'models') {
    const catalog = await dshRpc('models/catalog', {})
    return json(res, 200, { ok: true, catalog })
  }

  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'balance') {
    const force = url.searchParams.get('force') === '1'
    try {
      const result = await fetchDeepSeekBalance(force)
      return json(res, 200, result)
    } catch (error) {
      return json(res, 200, {
        ok: false,
        configured: true,
        error: error?.name === 'AbortError' ? '余额查询超时' : String(error?.message || error),
      })
    }
  }

  // Server-sent events for live assistant text, status and durable-message changes.
  if (req.method === 'GET' && parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'stream') {
    const sessionId = parts[2]
    let running = false
    try {
      const items = await getSessionList(false)
      running = Boolean(items.find((item) => item.sessionId === sessionId)?.running)
    } catch { /* snapshot can still open without this */ }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('retry: 1500\n\n')
    res.write(`data: ${JSON.stringify({ type: 'snapshot', running, live: liveSnapshot(sessionId), serverTime: Date.now() })}\n\n`)
    let clients = streamClients.get(sessionId)
    if (!clients) { clients = new Set(); streamClients.set(sessionId, clients) }
    clients.add(res)
    const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 15000)
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearInterval(ping)
      const current = streamClients.get(sessionId)
      if (!current) return
      current.delete(res)
      if (current.size === 0) streamClients.delete(sessionId)
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
    return
  }

  // Stage one file for a prompt. Returns the opaque receipt that a later
  // session/prompt accepts inside a { type: 'file' } content part.
  if (req.method === 'POST' && parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'upload') {
    const sessionId = parts[2]
    const body = await readJson(req)
    const data = typeof body.data === 'string' ? body.data : ''
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 240) : 'file'
    if (!data) return json(res, 400, { error: 'file data is empty' })
    if (data.length > 40_000_000) return json(res, 413, { error: 'file is too large' })
    const value = await dshRpc('fileUploads/upload', { agentId: sessionId, request: { data, name } })
    return json(res, 200, { ok: true, receiptId: value?.receiptId || null, file: value?.file || null })
  }

  // Resolve a durable image attachment to base64 bytes for the phone.
  if (req.method === 'POST' && parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'attachment') {
    const sessionId = parts[2]
    const body = await readJson(req)
    if (!body.attachment || typeof body.attachment !== 'object') {
      return json(res, 400, { error: 'attachment is required' })
    }
    const value = await dshRpc('session/attachment', { request: { sessionId, attachment: body.attachment } })
    return json(res, 200, { ok: true, data: value?.data || null, attachment: value?.attachment || body.attachment })
  }

  // Switch the model and/or its reasoning/performance effort for this Session.
  if (req.method === 'POST' && parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'model') {
    const sessionId = parts[2]
    const body = await readJson(req)
    const provider = typeof body.provider === 'string' ? body.provider : ''
    const model = typeof body.model === 'string' ? body.model : ''
    if (!provider || !model) return json(res, 400, { error: 'provider and model are required' })
    const request = { sessionId, provider, model }
    if (typeof body.reasoningEffort === 'string' && body.reasoningEffort) {
      request.reasoningEffort = body.reasoningEffort
    }
    const value = await dshRpc('session/selectModel', { request })
    listCache = { at: 0, items: null }
    return json(res, 200, { ok: true, selection: value?.selected || { provider, model, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) } })
  }

  if (parts.length >= 4 && parts[1] === 'sessions' && parts[3] === 'messages') {
    const sessionId = parts[2]
    if (req.method === 'GET') {
      const beforeRaw = Number(url.searchParams.get('before'))
      const before = Number.isSafeInteger(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined
      const page = await dshRpc('session/page', {
        request: {
          address: { kind: 'session', sessionId },
          maxMessages: 1000,
          ...(before ? { beforeSeq: before } : {}),
        },
      })
      let running = false
      let summary = null
      try {
        const items = await getSessionList(false)
        summary = items.find((item) => item.sessionId === sessionId) || null
        running = Boolean(summary?.running)
      } catch { /* history still renders if the summary lookup fails */ }
      let oldestSeq = null
      for (const record of page?.records || []) {
        const ev = record && record.event ? record.event : record
        if (ev && Number.isFinite(ev.seq)) { oldestSeq = ev.seq; break }
      }
      return json(res, 200, {
        sessionId,
        messages: mapMessages(page),
        hasMore: Boolean(page?.hasMore),
        oldestSeq,
        cursor: page?.cursor ?? null,
        running,
        live: liveSnapshot(sessionId),
        modelSelection: summary ? modelSelectionForSession(summary) : null,
        stats: extractSessionStats(page),
      })
    }
    if (req.method === 'POST') {
      const body = await readJson(req)
      const text = typeof body.text === 'string' ? body.text : ''
      const images = Array.isArray(body.images) ? body.images : []
      const files = Array.isArray(body.files) ? body.files : []
      if (!text.trim() && images.length === 0 && files.length === 0) {
        return json(res, 400, { error: 'message is empty' })
      }
      if (text.length > 50_000) return json(res, 400, { error: 'text is too long' })
      const content = []
      if (text.trim()) content.push({ type: 'text', text })
      const allowedImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
      for (const image of images) {
        if (!image || typeof image.data !== 'string' || !image.data) {
          return json(res, 400, { error: 'image data is empty' })
        }
        if (!allowedImageTypes.has(image.mediaType)) {
          return json(res, 400, { error: 'unsupported image type' })
        }
        if (image.data.length > 28_000_000) return json(res, 413, { error: 'image is too large' })
        const part = { type: 'image', mediaType: image.mediaType, data: image.data }
        if (typeof image.name === 'string' && image.name.trim()) part.name = image.name.trim().slice(0, 240)
        content.push(part)
      }
      for (const file of files) {
        const receiptId = file && typeof file.receiptId === 'string' ? file.receiptId : ''
        if (!receiptId) return json(res, 400, { error: 'file receiptId is required' })
        content.push({ type: 'file', receiptId })
      }
      const clientTimeZone = typeof body.clientTimeZone === 'string' && body.clientTimeZone.trim()
        ? body.clientTimeZone.trim().slice(0, 64)
        : 'Asia/Shanghai'
      await dshRpc('session/prompt', {
        request: {
          requestId: crypto.randomUUID(),
          sessionId,
          mode: body.mode === 'steer' ? 'steer' : 'queue',
          content,
          clientTimeZone,
        },
      })
      return json(res, 200, { ok: true })
    }
  }

  if (req.method === 'POST' && parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'cancel') {
    await dshRpc('session/cancel', { request: { sessionId: parts[2] } })
    return json(res, 200, { ok: true })
  }

  if (req.method === 'POST' && parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'rename') {
    let body = {}
    try { body = await readJson(req) } catch { return json(res, 400, { error: 'invalid JSON' }) }
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : ''
    if (!title) return json(res, 400, { error: 'title is required' })
    await dshRpc('session/rename', { request: { sessionId: parts[2], title } })
    listCache = { at: 0, items: null }
    return json(res, 200, { ok: true, id: parts[2], title })
  }

  if (req.method === 'POST' && parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'archive') {
    let body = {}
    try { body = await readJson(req) } catch { body = {} }
    const archived = body.archived === undefined ? true : Boolean(body.archived)
    if (archived) {
      await dshRpc('workspace/archiveSession', { request: { sessionId: parts[2], stopActivity: true } })
    } else {
      await dshRpc('workspace/unarchiveSession', { request: { sessionId: parts[2] } })
    }
    listCache = { at: 0, items: null }
    return json(res, 200, { ok: true, id: parts[2], archived })
  }

  if (req.method === 'DELETE' && parts.length === 3 && parts[1] === 'sessions') {
    await dshRpc('workspace/archiveSession', { request: { sessionId: parts[2], stopActivity: true } })
    listCache = { at: 0, items: null }
    return json(res, 200, { ok: true, id: parts[2] })
  }

  if (req.method === 'POST' && parts.length === 4 && parts[1] === 'sessions' && parts[3] === 'fork') {
    const created = await dshRpc('session/fork', { request: { sessionId: parts[2] } })
    listCache = { at: 0, items: null }
    const rawSession = created?.session || created
    const newId = rawSession?.sessionId || created?.sessionId
    let summary = null
    if (newId) {
      try {
        const items = await getSessionList(true)
        const found = items.find((item) => item.sessionId === newId)
        if (found) summary = mapSummary(found)
      } catch {}
    }
    return json(res, 200, { ok: true, session: summary, sessionId: newId || null })
  }

  return json(res, 404, { error: 'not found' })
}

function handle(req, res) {
  Promise.resolve(route(req, res)).catch((error) => {
    if (!res.headersSent) json(res, 500, { error: error?.message || String(error) })
    else res.end()
  })
}

export function apply(ctx) {
  ctxRef = ctx
  ensureState()
  registerLiveEvents(ctx)
  refreshTunnelStatus().catch(() => {})
  fetchDeepSeekBalance().catch(() => {})
  checkPluginUpdate(false).catch(() => {})
  tunnelTimer = setInterval(() => { refreshTunnelStatus().catch(() => {}) }, 10000)
  server = http.createServer(handle)
  server.on('error', (error) => { console.error('dsh-link server error:', error.message) })
  const listenHost = process.env.DSH_LINK_LAN_DIRECT === '0' ? '127.0.0.1' : '0.0.0.0'
  server.listen(0, listenHost, () => {
    const addr = server.address()
    const payload = { port: addr.port, pid: process.pid, startedAt: Date.now() }
    try { fs.writeFileSync(portFile, JSON.stringify(payload) + '\n', { mode: 0o600 }) } catch {}
    startRelayClient()
  })
  ctx.effect(() => () => {
    stopRelayClient()
    if (tunnelTimer) clearInterval(tunnelTimer)
    tunnelTimer = null
    if (devicesFlushTimer) { clearTimeout(devicesFlushTimer); devicesFlushTimer = null }
    if (devicesDirty && devicesCache) {
      devicesDirty = false
      try { writeDevicesAtomic(devicesCache) } catch {}
    }
    for (const clients of streamClients.values()) {
      for (const response of clients) { try { response.end() } catch {} }
    }
    streamClients.clear()
    liveStreams.clear()
    try { server.close() } catch {}
    try { fs.rmSync(portFile, { force: true }) } catch {}
  }, 'dsh-link: private gateway')
  try {
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: webPrefix,
      auth: 'required',
      handler: async (req, res) => {
        try { await webHandler(req, res) }
        catch (error) {
          if (!res.headersSent) json(res, 500, { error: error?.message || String(error) })
          else res.end()
        }
      },
    }), 'dsh-link: settings UI api')
    webRegistered = true
  } catch (error) {
    console.error('dsh-link: settings route registration failed:', error?.message || error)
  }
}

export const _test = {
  safeEqual,
  projectNameFor,
  mapAttachments,
  mapMessages,
  extractSessionStats,
  compareSemver,
  normalizeBalancePayload,
  extractResolvedSecret,
  resolveBalanceApiKey,
  listLanUrls,
}
