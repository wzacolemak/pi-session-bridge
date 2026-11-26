#!/usr/bin/env node
// pi-session-bridge × agy (Antigravity CLI) ACP 桥接 —— 让 agy 成为 bridge 上
// 可被主动推送唤醒的一等公民，而不是只能等它自己发起回合的 MCP 客户端。
//
// 为什么需要这一层（对比 MCP 方案）：
//   MCP 是拉取式，agy 只在「自己的回合结束时」经 Stop hook 取件 → 空闲的
//   agy 永远收不到消息，必须有人在它的终端里敲一下才行。ACP 则是推送式：
//   本进程持有 agy 的会话，broker 一有消息就 session/prompt 一个新回合，
//   完全空闲的 agy 也能被立刻驱动 —— 与 claude-waker 想干但受限于 TIOCSTI
//   做不到的事，在 agy 上通过协议层拿到了。
//
// 架构：
//   broker(:3777) ←── poll/send ──→ 本适配器 ←── ACP stdio JSON-RPC ──→ agy acp
//
//   1. spawn `agy acp`，initialize 握手
//   2. session/new 时把 mcp/server.mjs 作为 MCP server 注入 → agy 得到
//      session_send / session_list / session_inbox 三个工具（回信走这条路）
//   3. 把该会话以 <主机名>/agy-<名字> 身份注册到 broker，周期心跳
//   4. broker 有消息 → session/prompt 一个新回合把消息喂进去（推送唤醒）
//   5. 自动应答 session/request_permission（无人值守必需，默认 allow）
//
// 用法：
//   node agy-acp-bridge.mjs --name agentpriv --cwd /path/to/project [--model ...]
//
// 环境变量：
//   BRIDGE_URL / PI_BRIDGE_URL      broker 地址（默认 http://127.0.0.1:3777）
//   BRIDGE_TOKEN / PI_BRIDGE_TOKEN  可选鉴权
//   AGY_BIN                         agy 可执行文件（默认自动探测 PATH / ~/.local/bin）
//   AGY_INJECT_MCP                  1 = 向会话注入 MCP server（旧行为）；默认纯 ACP
//   AGY_MCP_SERVER                  AGY_INJECT_MCP=1 时注入的 MCP 脚本（默认 ../mcp/server.mjs）
//   AGY_PERMISSION                  allow(默认) | deny  —— 权限自动应答策略
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const log = (...a) => process.stderr.write(`[agy-acp-bridge] ${a.join(' ')}\n`)

// ---- 参数 ----
function parseArgs (argv) {
  const out = { name: '', cwd: process.cwd(), model: '', mode: '', args: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--name') out.name = argv[++i] ?? ''
    else if (a === '--cwd') out.cwd = argv[++i] ?? out.cwd
    else if (a === '--model') out.model = argv[++i] ?? ''
    else if (a === '--mode') out.mode = argv[++i] ?? ''
    else out.args.push(a)
  }
  return out
}
const ARGS = parseArgs(process.argv.slice(2))

const BRIDGE_URL = String(
  ARGS.args[0] || process.env.BRIDGE_URL || process.env.PI_BRIDGE_URL || 'http://127.0.0.1:3777',
).replace(/\/+$/, '')
const TOKEN = process.env.BRIDGE_TOKEN || process.env.PI_BRIDGE_TOKEN || ''
/** agy 可执行文件：显式 AGY_BIN > PATH 里的 agy > ~/.local/bin/agy > ~/bin/agy。
 *  最后几档是必要的：agy 官方安装脚本装到 ~/.local/bin，而这个目录不在
 *  非交互 shell 的 PATH 里（bash -lc、cron、systemd 都拿不到），只写 'agy'
 *  会在这些场景直接 ENOENT。 */
function resolveAgyBin () {
  if (process.env.AGY_BIN) return process.env.AGY_BIN
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const p = path.join(dir, 'agy' + ext)
      try { if (fs.statSync(p).isFile()) return p } catch {}
    }
  }
  for (const dir of [path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), 'bin')]) {
    for (const ext of exts) {
      const p = path.join(dir, 'agy' + ext)
      try { if (fs.statSync(p).isFile()) return p } catch {}
    }
  }
  return 'agy'
}
const AGY_BIN = resolveAgyBin()
const MCP_SERVER = process.env.AGY_MCP_SERVER || path.join(HERE, '..', 'mcp', 'server.mjs')
const PERMISSION = (process.env.AGY_PERMISSION || 'allow').toLowerCase()

const MACHINE = (os.hostname().split('.')[0] || 'unknown').toLowerCase()
const CWD = path.resolve(ARGS.cwd)
// cwd 不存在时 spawn 报的是 ENOENT(指向可执行文件), 极易误判成 agy 没装 —— 先查
if (!fs.existsSync(CWD) || !fs.statSync(CWD).isDirectory()) {
  log(`工作目录不存在或不是目录: ${CWD}（用 --cwd 指定）`)
  process.exit(1)
}
// 显示名前缀: 有 --name 用用户给的, 否则用目录名
const LABEL = ARGS.name || path.basename(CWD) || 'agy'
const AGENT_ID = `${MACHINE}/agy-${LABEL}`
// session/prompt 正文上限。broker 单条已经限到 20000 字符，这里只需兜住
// 「一次 poll 拿到多条消息拼起来」的膨胀，取与 broker 同量级即可。
// （早期版本误把这里写成 150，导致长任务被截成半句，agy 收到的指令不完整。）
const CARD = 20000
const POLL_MS = 3000
const HEARTBEAT_MS = 20000

// ---- broker 客户端 ----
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

// ---- ACP 子进程 ----
class Acp {
  constructor () {
    this.seq = 0
    this.pending = new Map()
    this.handlers = new Map() // id -> fn(msg)
    this.buf = ''
    this.child = spawn(AGY_BIN, ['acp'], {
      cwd: CWD,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (c) => this.onData(c))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (c) => {
      const s = String(c).trim()
      if (s) log(`agy stderr: ${s.slice(0, 400)}`)
    })
    this.child.on('exit', (code, sig) => {
      log(`agy acp 退出 code=${code} sig=${sig}`)
      process.exit(0)
    })
    // spawn 同步失败(ENOENT/EACCES)不会走 exit，必须单独接，否则整进程崩栈
    this.child.on('error', (e) => {
      log(`无法启动 ${AGY_BIN}: ${e.message}（用 AGY_BIN 指定 agy 可执行文件）`)
      process.exit(1)
    })
  }

  onData (chunk) {
    this.buf += chunk
    let i
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      this.dispatch(msg)
    }
  }

  dispatch (msg) {
    // 应答
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id)
      if (p) {
        this.pending.delete(msg.id)
        msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result)
      }
      return
    }
    // 请求 / 通知
    const fn = this.handlers.get(msg.method)
    if (fn) fn(msg)
    else if (msg.id !== undefined) {
      // 未知请求按 ACP 惯例回 method not found，避免对端挂起
      this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } })
    }
  }

  write (o) { this.child.stdin.write(JSON.stringify(o) + '\n') }

  request (method, params) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  on (method, fn) { this.handlers.set(method, fn) }
}

// ---- 主流程 ----
const acp = new Acp()
let sessionId = null
let busy = false // 一个 session/prompt 未结束时不再叠新的
let lastText = ''

acp.on('session/update', (msg) => {
  const u = msg?.params?.update
  if (!u) return
  if (u.sessionUpdate === 'agent_message_chunk') {
    const t = u.content?.type === 'text' ? u.content.text : ''
    if (t) lastText += t
  } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
    // 纯 ACP 模式下 agy 没有 session_send 工具，回信由本进程在回合结束时发；
    // 这里只记录失败，不打断。
    if (u.status === 'failed') log(`工具失败: ${u.title || u.toolCallId}: ${String(u.rawOutput ?? '').slice(0, 200)}`)
  }
})

// 无人值守必需的权限自动应答。ACP 规范: result 外层是 outcome。
acp.on('session/request_permission', (msg) => {
  const opts = msg.params?.options || []
  const want = PERMISSION === 'deny' ? /deny/i : /allow/i
  const pick = opts.find((o) => want.test(String(o.optionId || o.name || ''))) || opts[0]
  const ok = Boolean(pick)
  log(`权限请求 ${msg.params?.toolCall?.name ?? '?'} → ${ok ? pick.optionId : 'cancel'}`)
  acp.write({
    jsonrpc: '2.0',
    id: msg.id,
    result: ok
      ? { outcome: { outcome: 'selected', optionId: pick.optionId } }
      : { outcome: { outcome: 'cancelled' } },
  })
})

// 纯 ACP 模式：不向会话注入 MCP server。agy 因此没有 session_send 工具，
// 回信由本进程在回合结束后用 ACP 拿到的文本直接发回 broker。
// 好处: 不依赖 MCP 子进程、不产生同名 agentId 的重复注册(显示字段不再跳变)、
// 也不占用 agy 的工具调用轮次(省掉每轮工具往返的推理开销)。
// 需要 agy 主动调工具回信的场景，用 AGY_INJECT_MCP=1 恢复旧行为。
const INJECT_MCP = process.env.AGY_INJECT_MCP === '1'
const mcpServers = INJECT_MCP && fs.existsSync(MCP_SERVER)
  ? [{
      name: 'session-bridge',
      command: process.execPath,
      args: [MCP_SERVER],
      env: [
        { name: 'BRIDGE_URL', value: BRIDGE_URL },
        ...(TOKEN ? [{ name: 'BRIDGE_TOKEN', value: TOKEN }] : []),
        { name: 'BRIDGE_AGENT_ID', value: AGENT_ID },
        { name: 'BRIDGE_AGENT_NAME', value: `agy-${LABEL}` },
      ],
    }]
  : []
if (INJECT_MCP && !mcpServers.length) log(`警告: AGY_INJECT_MCP=1 但未找到 MCP server (${MCP_SERVER})`)
log(INJECT_MCP ? '模式: ACP + MCP 工具注入（agy 可自行调用 session_send）' : '模式: 纯 ACP（回信由桥接进程代发）')

async function boot () {
  const init = await acp.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'pi-session-bridge-agy', version: '0.1.0' },
  })
  log(`agy ${init?.agentInfo?.version ?? '?'} 就绪`)

  const sess = await acp.request('session/new', { cwd: CWD, mcpServers })
  sessionId = sess.sessionId
  log(`session ${sessionId} model=${sess.models?.currentModelId ?? '?'} mode=${sess.modes?.currentModeId ?? '?'}`)

  // 可选: 切模型 / 模式。注意 session/set_mode 成功返回空对象 {} —— 别用返回值判断成败,
  // 失败是抛 error 而不是返回 falsy。切完再打印一次, 否则日志里仍是切换前的旧值。
  if (ARGS.model) {
    await acp.request('session/set_model', { sessionId, modelId: ARGS.model })
      .then(() => log(`模型切换为 ${ARGS.model}`))
      .catch((e) => log(`set_model 失败: ${e.message}`))
  }
  if (ARGS.mode) {
    await acp.request('session/set_mode', { sessionId, modeId: ARGS.mode })
      .then(() => log(`模式切换为 ${ARGS.mode}`))
      .catch((e) => log(`set_mode 失败: ${e.message}（可选: default/accept-edits/auto/plan）`))
  }

  await register()
  setInterval(() => { void register() }, HEARTBEAT_MS)
  setInterval(() => { void tick() }, POLL_MS)
  void tick()
  log(`已接入 broker ${BRIDGE_URL} 身份=${AGENT_ID}`)
}

// herdr 终端地址: 跑在 herdr 里时 herdr 注入 HC_TERMINAL_ID(裸 id, 如 t21)。
// 身份与命名完全不变, 只把「我在哪块屏上」作为附加属性上报, 别的 agent 便能
// 用 herdr_send / herdr_read 直接驱动这块屏, 而不必等本进程取件。
// 注意 HC_SESSION 是用户自己设的, 不能用来判断是否在 herdr 里。
const HERDR = String(process.env.HC_TERMINAL_ID || '').trim()
const HERDR_PROBE_DONE = true

async function register () {
  try {
    await api('/register', {
      method: 'POST',
      body: JSON.stringify({
        agentId: AGENT_ID,
        machine: MACHINE,
        session: sessionId ?? '',
        cwd: CWD,
        name: `agy-${LABEL}`,
        model: 'agy-acp',
        ...(HERDR ? { herdr: { host: MACHINE, terminal: HERDR } } : {}),
      }),
    })
  } catch { /* broker 未起时静默重试 */ }
}

async function tick () {
  if (busy || !sessionId) return
  busy = true
  try {
    const inbox = await api(`/poll?agent=${encodeURIComponent(AGENT_ID)}`).catch(() => null)
    const messages = inbox?.messages ?? []
    if (!messages.length) return
    const text = messages
      .map((m) => `${m.urgent ? '[urgent] ' : ''}from ${m.from}${m.fromMachine ? ` (${m.fromMachine})` : ''}:\n${m.message}`)
      .join('\n---\n')
      .slice(0, CARD)
    const tail = messages.length > 1 ? `（另有 ${messages.length - 1} 条合并）` : ''
    log(`收到 ${messages.length} 条消息，驱动新回合${tail}`)
    lastText = ''
    const r = await acp.request('session/prompt', {
      sessionId,
      prompt: [{
        type: 'text',
        text: `[跨机消息 / cross-machine message via pi-session-bridge]\n${text}\n\n` +
          (INJECT_MCP
            ? '（用 session_send 工具回信，to 为上方的 from；处理完简要说明即可。）'
            : '（直接回答即可，你的回答会自动转达给发信方。）'),
      }],
    })
    log(`回合结束 stopReason=${r?.stopReason ?? '?'}`)

    // 纯 ACP 模式: 把本轮 agent 文本作为回信投回 broker。
    // 合并消息时只回给最后一条的发信方（避免多条消息各回一遍造成刷屏）；
    // 若所有消息同源则正常单发。空回复（例如只调了工具没输出）不投递。
    if (!INJECT_MCP) {
      const reply = lastText.trim()
      const sender = messages[messages.length - 1]?.from
      if (reply && sender && sender !== AGENT_ID) {
        await api('/send', {
          method: 'POST',
          body: JSON.stringify({ to: sender, from: AGENT_ID, message: reply.slice(0, CARD) }),
        }).then((res) => {
          log(`已回信给 ${sender}（${res.delivered?.length ?? 0} 个目标，${reply.length} 字符）`)
        }).catch((e) => log(`回信失败: ${e?.message || e}`))
      } else if (!reply) {
        log('本轮无文本输出，跳过回信')
      }
    }
  } catch (e) {
    log(`tick 失败: ${e?.message || e}`)
  } finally {
    busy = false
  }
}

process.on('SIGINT', () => { try { acp.child.kill() } catch {} ; process.exit(0) })
process.on('SIGTERM', () => { try { acp.child.kill() } catch {} ; process.exit(0) })

boot().catch((e) => { log(`启动失败: ${e?.stack || e}`); process.exit(1) })
