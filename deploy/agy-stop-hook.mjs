#!/usr/bin/env node
// agy Stop hook 探针：回合结束时从 pi-session-bridge broker 取件。
// 有消息 → {"decision":"continue","reason":...} 把消息当系统消息注入并继续；
// 无消息 → {} 允许正常停止。
// 身份用 BRIDGE_AGENT_ID（无则 <host>/agy-<pid>）。
import os from 'node:os'

const URL_BASE = (process.env.BRIDGE_URL || 'http://127.0.0.1:3777').replace(/\/+$/, '')
const TOKEN = process.env.BRIDGE_TOKEN || ''
const MACHINE = (os.hostname().split('.')[0] || 'unknown').toLowerCase()
const AGENT = process.env.BRIDGE_AGENT_ID || `${MACHINE}/agy-${process.ppid}`

let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', c => { raw += c })
process.stdin.on('end', async () => {
  let ev = {}
  try { ev = JSON.parse(raw) } catch {}
  const out = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0) }
  // 只在完全空闲时取件，避免打断后台任务
  if (ev.fullyIdle === false) return out({})
  try {
    const res = await fetch(`${URL_BASE}/poll?agent=${encodeURIComponent(AGENT)}`, {
      headers: TOKEN ? { 'x-bridge-token': TOKEN } : {},
    })
    if (!res.ok) return out({})
    const { messages = [] } = await res.json()
    if (!messages.length) return out({})
    const text = messages
      .map(m => `from ${m.from}${m.fromMachine ? ` (${m.fromMachine})` : ''}${m.urgent ? ' [urgent]' : ''}:\n${m.message}`)
      .join('\n---\n')
    out({
      decision: 'continue',
      reason: `[跨机消息 / cross-machine message from pi-session-bridge]\n${text}\n\n（用 session_send 工具回信，to 为上方的 from）`,
    })
  } catch {
    out({})
  }
})
