// x-agent-bridge broker — 跨机跨 agent 会话消息中继（零依赖，Node >= 16）
// 部署在任选一台常驻机器: <目录>/broker.mjs, 端口 3777
// 端点:
//   POST /register {agentId, machine, session, cwd, name, model, herdr?:{host,terminal}}
//   POST /send     {to, from, message, urgent}   to = agentId | "machine:<host>" | "all"
//                  目标注册时带 herdr 终端 → 直接 hc send 贴进那块屏(不排队);
//                  否则照旧入队等它取件。响应里 viaHerdr/queued 区分两种投递。
//   GET  /poll?agent=<agentId>                   取走并清空该 agent 的队列(顺带心跳)
//   GET  /sessions                               当前活跃 agent(死亡注册定期 GC)
//   GET  /health
// 可选: BRIDGE_TOKEN 环境变量 → 请求须带 x-bridge-token 头
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const PORT = Number(process.env.BRIDGE_PORT || 3777);
const TOKEN = process.env.BRIDGE_TOKEN || "";
const STATE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "state.json");
const QUEUE_CAP = 100;        // 每 agent 离线排队上限(对齐 dsh maxPendingPerSession)
const MSG_CAP = 20000;        // 单条正文上限(对齐 dsh maxMessageChars)
const ONLINE_MS = 30 * 1000;  // lastSeen 超过此值视为 offline
const STALE_MS = 90 * 1000;   // lastSeen 超过此值的注册视为已退出: 连同其离线队列一并清除
const HC_TIMEOUT = Number(process.env.HC_TIMEOUT_MS || 20000); // 单次 hc send 上限
const LOCAL_HOST = (os.hostname().split(".")[0] || "unknown").toLowerCase();

// 定位 hc: 显式 HC_BIN > PATH > 常见安装位置。
// 后面几条是必需的——systemd 服务的 PATH 往往不含 ~/.local/bin, 而 herdr 就装在那里,
// 只靠 PATH 会在服务里 ENOENT(实测)。
function findHc() {
  if (process.env.HC_BIN) return process.env.HC_BIN;
  const home = os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "hc"),
    path.join(home, ".local", "bin", "herdr-core"),
    "/usr/local/bin/hc",
    path.join(home, "AppData", "Local", "Programs", "herdr-core", "hc.exe"),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return "hc"; // 退回 PATH
}
const HC_BIN = findHc();

const state = { agents: {}, queues: {} };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) }; } catch {}
state.agents ??= {}; state.queues ??= {};

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch {}
  }, 300);
}

// 活跃清理: 心跳停更超过 STALE_MS 的注册(已退出的会话进程)连同其离线队列一并删除;
// /sessions 与 /send 前也会即时扫一遍。想给暂时离线的会话留言, 须在其下线后的
// STALE_MS 窗口内发送, 否则目标会被当作未知 agent。
function gc() {
  const now = Date.now();
  let dirty = false;
  for (const [id, a] of Object.entries(state.agents)) {
    if (now - (a.lastSeen || 0) > STALE_MS) {
      delete state.agents[id];
      delete state.queues[id];
      dirty = true;
    }
  }
  if (dirty) save();
}

// ---- herdr 转发 ----
// 有些 agent（agy / claude code / dsh-tui 等 TUI）跑在 herdr 的持久终端里,
// 它们在注册时附带 { herdr: { host, terminal } }。往这类 agent 发消息时,
// broker 直接把正文贴进那块屏（hc send），而不是塞进离线队列等它自己取件——
// TUI agent 通常不轮询，排队等于永不送达。失败则退回队列，不丢消息。
//
// 地址语义: 终端在自己的 core 里叫裸 id(t21); 跨机时 <machine>/t21, 且 machine 名
// 由**接收方**的 hc machine add 决定(同一台机器可能在这叫 kc1、在那叫 kc-server-1)。
// 所以这里把上报的主机名翻译成本机认得的 machine 名。

function runHc(args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(HC_BIN, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      resolve({ ok: false, out: "", err: String(e?.message || e) });
      return;
    }
    let out = "", err = "", done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, out, err: err + " [timeout]" });
    }, HC_TIMEOUT);
    child.stdout?.on("data", (c) => { out += c; });
    child.stderr?.on("data", (c) => { err += c; });
    child.on("error", (e) => finish({ ok: false, out, err: err + String(e?.message || e) }));
    child.on("close", (code) => finish({ ok: code === 0, out, err }));
  });
}

/** 把 (裸终端 id, 上报主机名) 翻译成本机 hc 能用的地址。 */
async function herdrAddress(terminal, host) {
  const bare = String(terminal || "").trim();
  if (!bare) return "";
  if (bare.includes("/")) return bare;
  const target = String(host || "").trim().toLowerCase().split(".")[0];
  if (!target || target === LOCAL_HOST) return bare;
  // 缓存 machine 索引 30s, 避免每条消息都跑一次 hc machine ls
  const now = Date.now();
  if (!herdrAddress.cache || now - herdrAddress.cache.at > 30000) {
    const r = await runHc(["machine", "ls", "--json"]);
    const idx = new Map();
    try {
      const parsed = JSON.parse(r.out);
      for (const m of parsed?.machines || []) {
        const name = String(m?.name || "").trim();
        if (!name) continue;
        for (const c of [m?.host, m?.target, m?.name]) {
          const h = String(c || "").trim().toLowerCase().split(".")[0];
          if (h && !idx.has(h)) idx.set(h, name);
        }
      }
    } catch {}
    herdrAddress.cache = { at: now, idx };
  }
  return `${herdrAddress.cache.idx.get(target) || target}/${bare}`;
}

// 多行压单行: TUI 输入框把 \r/\n 当提交键，直接贴进去会被截成多条命令。
// 与 deploy/claude-waker.mjs 的 flatten 同一约定(\n → " / ")，保持各通道行为一致。
const flatten = (t) => String(t).replace(/\s*[\r\n]+\s*/g, " / ");

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on("data", (c) => { n += c.length; if (n > 1e6) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}
const auth = (req) => !TOKEN || req.headers["x-bridge-token"] === TOKEN;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (!auth(req)) return json(res, 403, { error: "bad token" });

    if (req.method === "POST" && url.pathname === "/register") {
      const b = await readBody(req);
      if (!b.agentId) return json(res, 400, { error: "agentId required" });
      state.agents[b.agentId] = { ...state.agents[b.agentId], ...b, lastSeen: Date.now() };
      save();
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/send") {
      gc(); // "all"/"machine:" 广播前清掉死注册, 避免投给尸体
      const b = await readBody(req);
      const message = String(b.message ?? "").slice(0, MSG_CAP);
      if (!b.to || !message) return json(res, 400, { error: "to/message required" });
      let targets = [];
      if (b.to === "all") targets = Object.keys(state.agents).filter((a) => a !== b.from);
      else if (b.to.startsWith("machine:")) {
        const m = b.to.slice(8).toLowerCase();
        targets = Object.keys(state.agents).filter((a) => a.toLowerCase().startsWith(m + "/") && a !== b.from);
      } else targets = [b.to];
      const delivered = [], unknown = [], viaHerdr = [], queued = [];
      for (const t of targets) {
        if (!state.agents[t] && b.to === t) { unknown.push(t); continue; }
        state.agents[t] ??= { agentId: t, machine: t.split("/")[0], lastSeen: 0 };
        // 目标上报了 herdr 终端: 直接贴进那块屏, 不等它取件。
        // 失败(终端没了 / 不在同一 mesh / 阻塞在对话框)则退回队列, 消息不丢。
        //
        // 但 dsh 会话永不走这条路: 它的终端是 dsh-tui 的**共享输入框**, 不是会话的
        // 专属屏幕。往那里贴文本会被 dsh-tui 当作用户输入, 落到它当时选中的会话,
        // 而不是我们想投递的那个会话——实测会串台(甚至把 "/quit" 之类当指令执行)。
        // 这里加一道防线, 不依赖上报方自觉: model==='dsh' 一律入队。
        const targetAgent = state.agents[t];
        const h = targetAgent.herdr;
        const herdrAllowed = h && h.terminal && String(targetAgent.model || '').toLowerCase() !== 'dsh';
        if (herdrAllowed) {
          const addr = await herdrAddress(h.terminal, h.host || state.agents[t].machine);
          const sent = await runHc(["send", addr, flatten(message), "--json"]);
          if (sent.ok) { delivered.push(t); viaHerdr.push(t); continue; }
        }
        state.queues[t] ??= [];
        state.queues[t].push({ from: b.from, fromMachine: String(b.from || "").split("/")[0], message, urgent: !!b.urgent, ts: Date.now() });
        if (state.queues[t].length > QUEUE_CAP) state.queues[t].shift();
        delivered.push(t);
        queued.push(t);
      }
      save();
      return json(res, 200, { ok: true, delivered, unknown, viaHerdr, queued });
    }

    if (req.method === "GET" && url.pathname === "/poll") {
      const agent = url.searchParams.get("agent");
      if (!agent) return json(res, 400, { error: "agent required" });
      if (state.agents[agent]) state.agents[agent].lastSeen = Date.now();
      const messages = state.queues[agent] ?? [];
      delete state.queues[agent];
      save();
      return json(res, 200, { messages });
    }

    if (req.method === "GET" && url.pathname === "/sessions") {
      gc();
      const now = Date.now();
      // 只返回活跃会话; 30~90s 未心跳的暂时隐藏(队列仍保留), 超过 STALE_MS 的已被 gc 删除
      const agents = Object.entries(state.agents)
        .filter(([, a]) => now - (a.lastSeen || 0) < ONLINE_MS)
        .map(([agentId, a]) => ({ ...a, online: true }))
        .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
      const queues = Object.fromEntries(Object.entries(state.queues).map(([k, v]) => [k, v.length]));
      return json(res, 200, { agents, queues });
    }

    if (req.method === "GET" && url.pathname === "/health")
      return json(res, 200, { ok: true, uptime: process.uptime() });

    json(res, 404, { error: "not found" });
  } catch (e) {
    json(res, 500, { error: String((e && e.message) || e) });
  }
});

server.listen(PORT, "0.0.0.0", () => console.log(`[xab] listening on :${PORT}`));
gc();
setInterval(gc, 30 * 1000); // 周期清理死亡注册
