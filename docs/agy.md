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

### 身份：默认自动生成

默认不用管，MCP server 会自己取一个唯一身份，同机多个 agy 也能区分。

只有一种情况需要手动固定 `BRIDGE_AGENT_ID`：

|场景 | 要不要固定 |
|---|---|
|交互式 TUI 里长期开着的 agy | **不要**。硬编码会让同机多个会话塔缩成一个身份 |
|`agy -p` 一次性调用 + Stop hook | **要**。固定 ID 才能跨进程共享同一个收件箱 |

交互式场景这样装（只给 URL）：

```bash
agy mcp add --env BRIDGE_URL=http://127.0.0.1:3777 \
            session-bridge node /path/to/pi-session-bridge/mcp/server.mjs
```

一次性调用才固定：

```bash
agy mcp add --env BRIDGE_URL=http://127.0.0.1:3777 \
            --env BRIDGE_AGENT_ID=kc-server-1/agy-once \
            --env BRIDGE_AGENT_NAME=agy-once \
            session-bridge node /path/to/pi-session-bridge/mcp/server.mjs
```

> 注意：agy 同时读**全局**和**插件自带**的 `mcp_config.json`（插件在
> `~/.gemini/config/plugins/<plugin>/`）。两处都定义同名 server 时，每个 agy 进程会
> 起 2 个 MCP server。改配置时两处都要改。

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

---

## C. 交互式 agy 接入（tmux 唤醒）

前面 A/B 两节针对的是"桥接自己拉起的 agy"。如果你想让**正在交互式会话里
（TUI）用的 agy** 也能收发消息，用这套：

| 组件 | 作用 |
|---|---|
| `agy-plugin/` | agy 插件：MCP server（三工具）+ Stop hook（回合末取件） |
| `deploy/agy-waker.mjs` | 常驻轮询 broker，把消息 `tmux send-keys` 注入空闲 agy 的输入框 |

### 安装

```bash
# 1. 插件（agy 自带安装器，会自动放到 ~/.gemini/config/plugins/）
agy plugin install /path/to/pi-session-bridge/agy-plugin

# 2. waker 服务
cp deploy/pi-bridge-agy-waker.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now pi-bridge-agy-waker

# 3. 重启 agy 让插件生效（交互式会话里 /exit 后再 agy --conversation=<id>）
```

### 注入安全：只往真空闲的地方打字

`agy-waker` 不像 `claude-waker` 那样盲注入。它先 `capture-pane` 判状态，
**只有同时满足**才注入：

1. 底部有 `? for shortcuts`（agy 空闲状态栏）
2. 没有 `esc to cancel` / `Generating...` / `Loading...` / spinner（回合进行中）
3. 输入框为空——注意 agy 空输入框会显示模式提示占位符
   `> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)`，
   这**不算**用户输入，检测里已排除

任一不满足 → 不注入，消息留在 broker 队列（下个 tick 重试，Stop hook 兜底），
不会丢、也不会覆盖你正在敲的字。

### 为什么不能对裸终端用同样的办法

实测 TIOCSTI 在普通权限下对他人终端返回 `EPERM`，**root 权限可以绕过**
（内核检查是 `capable(CAP_SYS_ADMIN)`），工程上确实能注入。但：

- 需要 root 密码或 `NOPASSWD`，等于任何能跑该脚本的人可以往任何终端打字
- 是**盲注入**：不知道对方是否在运行、输入框有没有你写了一半的内容
- 回车注入可能误确认权限对话框

tmux 方案天然规避这些：tmux 自己持有 pty 主端，`send-keys` 走的是合法路径，
且能用 `capture-pane` 先判状态。**所以裸终端的 agy 只享受 Stop hook 的回合末
送达，没有主动唤醒**——这是有意的取舍，不是缺陷。

### 权限提示：MCP 工具首次调用要授权

交互式 agy 首次调用 `session_send` 会弹权限确认。选 **3**
（`Yes, and always allow tool ... (Persist to settings.json)`）持久化，
之后不再询问。否则每回合都卡在弹窗上，waker 注入的消息也没法被回复。

---

## D. 外部会话能否发起新的 ACP 会话

**不能。** 外部会话（dsh / claude code / 其它机器）只能**看到**已有会话并**给它们发消息**，
无法让 broker 拉起一个新的 ACP 会话。

### 能做什么

|想做的事 | 能否 | 怎么做 |
|---|---|---|
|列出有哪些 ACP 会话 | 能 | `session_list` |
|给存在的 ACP 会话发消息 | 能 | `session_send(to="<主机>/agy-<名字>")` |
|唤醒空闲的 ACP 会话 | 能 | 同上；ACP 是推送式，收到消息即开新回合 |
|**新建** ACP 会话 | **不能** | broker 无此能力 |
|指定新会话的工作目录 / 模型 | 不能 | 只能在启动命令里给 |
|销毁 / 重启 ACP 会话 | 不能 | 只能 kill 进程 |

### 要新会话怎么办

在目标机器上启一个 bridge，它会自己注册成 `<host>/agy-<名字>`：

```bash
cd ~/pi-bridge/deploy
nohup node agy-acp-bridge.mjs --name mytask --cwd /path/to/project \
  --model gemini-4-neon-high --mode accept-edits \
  > ~/tmp/mytask.log 2>&1 &
```

之后就能像对待其它会话一样给它发消息。

若 agent 本身能 ssh 到目标机，也可以远程起（这是 ssh 在生效，不是 bridge）：

```bash
ssh kc1 'cd ~/pi-bridge/deploy && nohup node agy-acp-bridge.mjs \
  --name mytask --cwd /path/to/project > ~/tmp/mytask.log 2>&1 &'
```

固定会话建议用 systemd，崩了会自动拉起（照 `deploy/pi-bridge-agy-acp.service` 改 `--name` / `--cwd`）。

### 给 agent 的速查

想跟 agy 协同时，**不要试着创建**，直接查现有的：

```
session_list
session_send(to="<主机>/agy-neon", message="...")
```

查不到需要的会话，就说明得有人先在目标机上把 bridge 起来。
