# agy (Antigravity CLI) 接入 pi-session-bridge

agy 有两条接入路径，**推荐 ACP**。两条都实测于 agy 1.5.15 / Linux。

| | ACP 桥接（推荐） | MCP + Stop hook |
|---|---|---|
| 空闲 agy 能被唤醒 | **能**（broker 来消息即开新回合） | 不能（只能等它自己发起回合） |
| 需要 agy 正在跑 | 否，桥接进程自己拉起 agy | 是，且必须是能加载 hook 的场景 |
| 交付形态 | 常驻进程（systemd 用户服务） | `~/.gemini/config/` 两个文件 |
| 适合 | agent 舰队成员、无人值守 | 你手动在终端里用 agy、只想顺带收发 |

---

## A. ACP 桥接（推荐）

`deploy/agy-acp-bridge.mjs` 自己 spawn `agy acp`，持有会话，broker 一有消息就用
`session/prompt` 开新回合 —— 空闲的 agy 因此可被主动驱动。这正是 claude-waker 想
做、却被内核 TIOCSTI 限制挡住的事，在 agy 上通过协议层拿到了。

```bash
# 前台试跑
node deploy/agy-acp-bridge.mjs --name agentpriv --cwd ~/projects/AgentPriv

# 可选: 指定模型 / 执行模式
node deploy/agy-acp-bridge.mjs --name agentpriv --cwd ~/projects/AgentPriv \
  --model gemini-4-neon-high --mode accept-edits
```

常驻用 systemd 用户服务（照 `pi-bridge-waker.service` 的样式改 ExecStart 即可）。

### 它做了什么

1. `spawn agy acp` → `initialize` 握手（protocolVersion 1）。
2. `session/new` 建立会话（**默认不注入 MCP server**，见下节）。
3. 以 `<主机名>/agy-<--name>` 注册到 broker，20s 心跳；每 3s 拉一次收件箱。
4. 有消息 → `session/prompt` 把消息作为用户回合喂进去。
5. 回合结束 → 把 agy 本轮输出的文本**代发**回 broker（发给最后一条消息的发信方）。
6. 自动应答 `session/request_permission`（无声运行必需，默认选 allow，
   `AGY_PERMISSION=deny` 可翻转）。

### 纯 ACP 与 MCP 注入两种模式

默认是**纯 ACP**：会话里不给 agy 装任何 bridge 工具，回信由桥接进程用
`session/prompt` 拿到的文本直接投回 broker。好处是不依赖 MCP 子进程、不占用
agy 的工具调用轮次（每次工具往返都要重新带上下文推理一轮）、也不会出现
同名 agentId 被两个进程重复注册导致 `model` 字段来回跳变。

代价是 agy 在会话里**没有** `session_send` / `session_list` / `session_inbox`：
它能收发消息、读写文件、执行命令，但不能主动查询有哪些会话或自己决定发给谁。

需要 agy 主动给第三方发消息、或在回信里附带 `session_list` 结果时，用
`AGY_INJECT_MCP=1` 切到注入模式（`session/new` 时把 `mcp/server.mjs` 作为
MCP server 塞进 `mcpServers`，env 带 `BRIDGE_URL` / `BRIDGE_AGENT_ID` /
`BRIDGE_AGENT_NAME`）。此时回信走 agy 自己调 `session_send`，桥接进程不再代发。

| | 纯 ACP（默认） | `AGY_INJECT_MCP=1` |
|---|---|---|
| MCP 子进程 | 无 | 有 |
| 回信方式 | 桥接进程代发文本 | agy 调 `session_send` |
| agy 能否主动发消息给第三方 | 否 | 是 |
| 每轮推理开销 | 少（省掉工具往返） | 多一轮工具调用 |
| `model` 字段 | 稳定 `agy-acp` | 与 MCP 子进程竞争，会跳变 |

### 参数与环境变量

| 项 | 默认 | 说明 |
|---|---|---|
| `--name` | cwd 目录名 | 身份后缀，最终 ID = `<主机>/agy-<name>` |
| `--cwd` | 当前目录 | agy 的工作区 |
| `--model` | agy 默认 | 如 `gemini-4-neon-high` |
| `--mode` | agy 默认 | `default` / `accept-edits` / `auto` / `plan` |
| `BRIDGE_URL` | `http://127.0.0.1:3777` | broker 地址（亦可用首个位置参数） |
| `BRIDGE_TOKEN` | 空 | broker 鉴权 |
| `AGY_BIN` | 自动探测 | PATH → `~/.local/bin/agy` → `~/bin/agy` |
| `AGY_INJECT_MCP` | 不设（纯 ACP） | `1` = 注入 MCP server，恢复工具注入模式 |
| `AGY_MCP_SERVER` | `../mcp/server.mjs` | `AGY_INJECT_MCP=1` 时注入的脚本 |
| `AGY_PERMISSION` | `allow` | `allow` / `deny` |

### 两个踩过的坑

**1. 权限应答必须包 `outcome`。** ACP 规范里 `session/request_permission` 的
result 是 `{outcome:{outcome:"selected",optionId:"allow"}}`，不是裸的
`{optionId:"allow"}`。写错不会报错，只在 agy 侧表现为：

```
permission check failed for mcp "session-bridge/session_send":
user denied permission for mcp(session-bridge/session_send)
```

工具调用直接 failed，非常容易误判成 MCP 没装好。

**2. 工作目录不存在时报的是 ENOENT 指向可执行文件。** `spawn(agyBin, ['acp'],
{cwd:'/不存在的路径'})` 抛 `spawn /path/agy ENOENT`，看起来像 agy 没装。脚本已
在启动前校验 `--cwd`，遇到这个报错先查目录。

---

## B. MCP + Stop hook（手动使用的场景）

agy 原生支持 MCP，配置在 `~/.gemini/config/mcp_config.json`：

```bash
agy mcp add --env BRIDGE_URL=http://127.0.0.1:3777 \
            --env BRIDGE_AGENT_ID=kc-server-1/agy-cli \
            --env BRIDGE_AGENT_NAME=agy-cli \
            session-bridge node /path/to/pi-session-bridge/mcp/server.mjs
```

**必须固定 `BRIDGE_AGENT_ID`**：MCP server 默认身份是 `<host>/cc-<锚定进程pid>`，
agy 每次 `-p` 都是新进程 → 每次都是新收件箱，排队消息永远取不到。

MCP 是拉取式，agy 不会主动收信。用 Stop hook 补上回合末取件
（`deploy/agy-stop-hook.mjs`）：

```json
{
  "bridge-inbox": {
    "Stop": [
      {
        "type": "command",
        "timeout": 15,
        "command": "BRIDGE_URL=http://127.0.0.1:3777 BRIDGE_AGENT_ID=kc-server-1/agy-cli node /path/to/deploy/agy-stop-hook.mjs"
      }
    ]
  }
}
```

放在 `~/.gemini/config/hooks.json`（全局）或 `<workspace>/.agents/hooks.json`
（仅该工作区）。有消息时 hook 返回 `{"decision":"continue","reason":"..."}`，
agy 把正文当系统消息注入并**继续跑一个回合**；无消息返回 `{}` 正常停止。
`fullyIdle:false`（还有后台任务）时不取件，避免打断。

### hooks.json 格式陷阱

文档里 `PreToolUse` 的例子套了一层 `{"matcher":..., "hooks":[...]}`，但
**无 matcher 的事件（`SessionStart` / `PreInvocation` / `PostInvocation` /
`Stop`）handler 要直接挂在事件键下**，套 `hooks` 会静默失效。agy 只在日志里留：

```
W hooks.go:207 Failed to parse hooks file .../hooks.json: command hook must specify 'command'
```

日志位置：`~/.gemini/antigravity-cli/log/cli-*.log`。排障先 grep 这行。

另外 `~/.gemini/config/hooks.json` 是 **App / CLI / IDE 三方共享**的；只想让
CLI 生效就用工作区级 `<workspace>/.agents/hooks.json`。

---

## 排查清单

- agy 侧日志：`~/.gemini/antigravity-cli/log/cli-*.log`
- 会话轨迹：`~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript_full.jsonl`
  （ACP 模式下工具调用与返回值都在 `GENERIC` 类型的 step 里）
- broker 视角：`curl -s localhost:3777/sessions`，看身份是否上线、队列是否有积压
- 死注册由 broker 在 90s 后 GC；进程被杀后别急着判定"投递失败"
