#!/usr/bin/env node
// x-agent-bridge agy waker —— 唤醒空闲的交互式 agy（Antigravity CLI）会话。
//
// 为什么单独一个 waker 而不是复用 claude-waker：
//   1. agy 的 TUI 比 claude 更"满屏"，注入必须在它真正空闲时进行，
//      否则会打乱正在执行的回合或覆盖用户正在输入的内容；
//   2. agy 的会话身份是 <host>/agy-<name>（由 agy-bridge 或 MCP 的
//      BRIDGE_AGENT_ID 指定），不是 claude 的 cc-<pid>，过滤规则不同；
//   3. agy 的输入框状态可以用 capture-pane 精确判定（见 detectIdle），
//      安全度比盲注入高得多。
//
// 注入前探测（detectIdle）：只有同时满足以下条件才注入
//   - 屏幕底部出现空闲提示（"? for shortcuts" / "for shortcuts"）
//   - 没有 "esc to cancel" / "Generating" / "Loading" 等运行中标记
//   - 输入框当前为空（"  >" 后只有空白）
// 任一不满足 → 不注入，消息留在 broker 队列，等下个 tick 或 Stop hook 兜底。
//
// 辅以 Stop hook 兜底：agy 回合结束时若收到消息，hook 会把正文作为
// decision:"continue" 注入，无需 waker 也能送达（见 deploy/agy-stop-hook.mjs）。
//
// 用法：node agy-waker.mjs [--dry-run]
// 环境变量：BRIDGE_URL / BRIDGE_TOKEN / AGY_IDLE_WAIT_MS
import child_process from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const log = (...a) => process.stderr.write(`[agy-waker] ${a.join(' ')}\n`)

function loadConfig () {
  const out = {}
  for (const p of [
    path.join(os.homedir(), '.config', 'pi-bridge', 'config.json'),
    path.join(os.homedir(), '.pi', 'agent', 'pi-bridge.json'),
  ]) {
    try { Object.assign(out, JSON.parse(fs.readFileSync(p, 'utf8'))); break } catch {}
  }
  if (process.env.BRIDGE_URL || process.env.PI_BRIDGE_URL) out.bridgeUrl = process.env.BRIDGE_URL || process.env.PI_BRIDGE_URL
  if (process.env.BRIDGE_TOKEN || process.env.PI_BRIDGE_TOKEN) out.token = process.env.BRIDGE_TOKEN || process.env.PI_BRIDGE_TOKEN
  return out
}

const CFG = loadConfig()
const BRIDGE_URL = String(CFG.bridgeUrl || '').replace(/\/+$/, '')
const TOKEN = CFG.token || ''
const MACHINE = (os.hostname().split('.')[0] || 'unknown').toLowerCase()
const POLL_MS = Number(CFG.pollMs) > 0 ? Number(CFG.pollMs) : 3000
const INJECT_CAP = 4000
const DRY_RUN = process.argv.includes('--dry-run')

// 只处理本机的 agy 会话；dsh / pi / claude 各有自己的收信路径，这里不代收
const AGY_RE = new RegExp(`^${MACHINE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/agy-([\\w.@-]+)$`)

if (!BRIDGE_URL) log('BRIDGE_URL 未配置，waker 不工作')

const run = (cmd, args) => {
  try {
    const r = child_process.spawnSync(cmd, args, { encoding: 'utf8', timeout: 8000 })
    return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }
  } catch (e) {
    return { ok: false, out: '', err: String(e) }
  }
}

const flat = (t) => String(t).replace(/\s*[\r\n]+\s*/g, ' / ').slice(0, INJECT_CAP)

/** 抓 pane 最后 N 行，用于状态判定。 */
function paneTail (pane, lines = 12) {
  const r = run('tmux', ['capture-pane', '-p', '-t', pane, '-S', `-${lines}`])
  return r.ok ? r.out : ''
}

/**
 * 判断 pane 里的 agy 是否处于「可以安全注入」的空闲状态。
 * 返回 { idle: boolean, reason: string }
 *
 * 关键点：agy 的滚动历史里会留下大量 "> <历史输入>" 行，不能把它们当成
 * 当前输入框。当前输入框永远紧邻底部状态栏（"? for shortcuts"）。
 * 所以判定顺序是：
 *   1. 从底部往上找到状态栏行 → 它的上方就是当前输入框区域
 *   2. 只在那个很小的窗口里找 ">" 行并检查是否为空
 *   3. 运行中标记也只看底部若干行（历史里的 "Thought for" 是过去时，不算）
 */
function detectIdle (pane) {
  const raw = paneTail(pane, 20)
  if (!raw) return { idle: false, reason: 'capture-pane 失败' }
  // 保留每行原始形态：输入框可能就是单独一个 ">"（无尾部空格），
  // 分隔线是连续 box-drawing 字符，靠长度判定。
  const lines = raw.split('\n')
  const isSep = (s) => /^[─━═─-]{20,}$/.test(s.trim())
  const n = lines.length

  // 1. 底部状态栏
  let hintIdx = -1
  for (let i = n - 1; i >= Math.max(0, n - 6); i--) {
    if (/for shortcuts/i.test(lines[i])) { hintIdx = i; break }
  }
  if (hintIdx < 0) return { idle: false, reason: '未见空闲提示（可能运行中）' }

  // 2. 输入框 = 状态栏上方、最近一条分隔线之后的内容。
  //    agy 布局:  ─────  /  > [输入]  /  ─────  /  ? for shortcuts
  let bottomSep = -1
  for (let i = hintIdx - 1; i >= Math.max(0, hintIdx - 4); i--) {
    if (isSep(lines[i])) { bottomSep = i; break }
  }
  if (bottomSep < 0) return { idle: false, reason: '未找到输入框下边框' }
  let topSep = -1
  for (let i = bottomSep - 1; i >= Math.max(0, bottomSep - 6); i--) {
    if (isSep(lines[i])) { topSep = i; break }
  }
  if (topSep < 0) return { idle: false, reason: '未找到输入框上边框' }

  // 3. 输入框内容
  const boxText = lines.slice(topSep + 1, bottomSep).join('\n')
  const typed = boxText.replace(/^\s*>\s?/, '').trim()

  // 4. 运行中标记：看上边框附近的几行（当前回合状态行就悬在输入框上方）
  const near = lines.slice(Math.max(0, topSep - 3), bottomSep + 1).join('\n')
  if (/esc to cancel|Generating\.\.\.|Loading\.\.\.|^\s*[⣾⣽⣻⢿⡿⣟⣯⣷]\s/mis.test(near)) {
    return { idle: false, reason: 'agy 运行中' }
  }

  // 5. 空输入框时 agy 会显示模式提示行作为占位符（不是用户输入），要排除：
  //      > Auto mode: edits & safe commands auto-approved (shift+tab to cycle)
  //      > Plan mode / Default mode 等同类提示
  if (/^(auto|plan|default|accept.edits)\s+mode[:\s]/i.test(typed)) {
    return { idle: true, reason: 'ok(模式提示占位)' }
  }

  if (typed) return { idle: false, reason: `输入框非空(${typed.slice(0, 20)})` }
  return { idle: true, reason: 'ok' }
}

/** 向 tmux pane 注入一行并提交。 */
function inject (pane, text) {
  const alive = run('tmux', ['display-message', '-p', '-t', pane, '#{pane_id}'])
  if (!alive.ok) return false
  const a = run('tmux', ['send-keys', '-t', pane, '-l', text])
  const b = run('tmux', ['send-keys', '-t', pane, 'Enter'])
  return a.ok && b.ok
}

async function api (p, init) {
  const res = await fetch(BRIDGE_URL + p, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(TOKEN ? { 'x-bridge-token': TOKEN } : {}),
      ...(init?.headers || {}),
    },
  })
  if (!res.ok) throw new Error(`bridge ${res.status}`)
  return res.json()
}

/** 把失败的消息塞回队列尾部（消息已被 poll 取走，不还回去就丢了）。 */
async function requeue (agentId, m) {
  await api('/send', {
    method: 'POST',
    body: JSON.stringify({ to: agentId, from: m.from, message: m.message, urgent: !!m.urgent }),
  }).catch(() => log(`回队失败(${agentId})`))
}

let busy = false
async function tick () {
  if (busy || !BRIDGE_URL) return
  busy = true
  try {
    const s = await api('/sessions')
    const mine = (s.agents || []).filter((a) => AGY_RE.test(a.agentId))
    for (const a of mine) {
      // 没有 pane 元数据的 agy（例如 ACP 模式或裸终端）不代收，交给 Stop hook
      if (!a.pane) continue

      const state = detectIdle(a.pane)
      if (!state.idle) {
        // 不空闲：不动队列，下个 tick 再看（消息仍在 broker 排队，不会丢）
        continue
      }

      const inbox = await api(`/poll?agent=${encodeURIComponent(a.agentId)}`).catch(() => null)
      const msgs = (inbox && inbox.messages) || []
      if (!msgs.length) continue

      for (const m of msgs) {
        const text = `[session-bridge] 来自 ${m.from}（${m.fromMachine || ''}）${m.urgent ? '【urgent】' : ''}：${m.message}`
        const one = flat(text)
        if (DRY_RUN) {
          log(`[dry-run] 将注入 ${a.agentId} pane=${a.pane}: ${one.slice(0, 80)}`)
          await requeue(a.agentId, m)
          continue
        }
        // 注入前再确认一次（poll 期间 agy 可能被打断或用户开始输入）
        const recheck = detectIdle(a.pane)
        if (!recheck.idle) {
          log(`注入前状态变化(${recheck.reason})，消息回队 ${a.agentId}`)
          await requeue(a.agentId, m)
          continue
        }
        if (inject(a.pane, one)) {
          log(`已注入 ${a.agentId} pane=${a.pane}: 来自 ${m.from}, ${one.length} 字符`)
        } else {
          log(`注入失败(${a.agentId}), 消息回队`)
          await requeue(a.agentId, m)
        }
      }
    }
  } catch (e) {
    log('tick 失败:', (e && e.message) || e)
  } finally {
    busy = false
  }
}

log(`启动: broker=${BRIDGE_URL || '(未配置)'} 轮询=${POLL_MS}ms 本机=${MACHINE}${DRY_RUN ? ' [dry-run]' : ''}`)
tick()
const timer = setInterval(tick, POLL_MS)
timer.unref?.()
setInterval(() => {}, 1 << 30)
