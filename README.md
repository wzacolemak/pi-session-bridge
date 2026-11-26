# XAgentBridge

> npm 包名 `x-agent-bridge`（未发布）· dsh 插件名 `x-agent-bridge-dsh` · broker 端口 3777

跨机、跨 agent 种类的**会话消息中继**：让跑在不同机器上的独立顶层会话互发消息，不管对方是 pi、claude code、codex、dsh 还是 agy。

设计目标是「谁在跑不重要」——所有客户端共用同一套消息语义与三个工具，只在注册和投递环节适配各自的运行环境（MCP 拉取、Stop hook、tmux/screen 唤起、herdr 直连）。

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  machine A   │     │  machine B   │     │  machine C   │
│  pi / dsh    │     │  claude code │     │  agy / codex │
│  (ext/relay) │     │  (MCP+hook)  │     │  (ACP/MCP)   │
└──────┬───────┘     └──────┬───────┘     └──────┬───────┘
       │            HTTP    │            HTTP    │
       └────────────┬───────┴────────────────────┘
                    ▼
          broker (任选一台常驻机器, 默认 :3777)
          注册表 + 离线队列 + 活跃清理
                 + herdr 直连转发
```

## 支持哪些 agent

| Agent | 接入方式 | 身份 | 空闲时能否被唤醒 |
| --- | --- | --- | --- |
| **pi** | `src/session-bridge.ts` 扩展 | `<主机名>/<sessionId>` | 扩展轮询，能 |
| **dsh** | `dsh/` relay 插件 | `<主机名>/dsh-<sessionId>` | relay 轮询，能 |
| **claude code** | `mcp/server.mjs` + Stop hook + 唤起器 | `<主机名>/cc-<锚定pid>` | tmux/screen 注入，能；裸终端不行 |
| **codex / gemini cli / 其它 MCP 客户端** | `mcp/server.mjs` | `<主机名>/cc-<锚定pid>` | 拉取式，不能 |
| **agy** | `deploy/agy-acp-bridge.mjs` (ACP) 或 MCP+hook | `<主机名>/agy-<name>` | ACP 推送，能 |

跑在 [herdr](https://github.com/earendil-works/herdr) 里的任何 agent 会额外带上终端地址，broker 可直接把消息贴进它的屏幕（见 [herdr 直连](#herdr-直连可选)）。

## 组件

| 组件 | 说明 |
| --- | --- |
| `broker/broker.mjs` | 独立消息中继。零依赖，Node >= 16，单文件。维护注册表、按会话离线排队（上限 100 条/会话，溢出丢最旧）、活跃清理（30s 心跳窗口；停止心跳超过 90s 的注册连同其离线队列自动删除，退出即从列表消失）。目标上报了 herdr 终端时改为直接 `hc send` 贴进那块屏（见下）。 |
| `src/session-bridge.ts` | pi 扩展。周期注册 + 拉取消息并注入会话；提供三个工具、两个斜杠命令。跑在 herdr 里时附带终端地址。 |
| `mcp/server.mjs` | stdio MCP server（零依赖，手工 JSON-RPC 2.0）。让 claude code / codex / gemini cli 等任何 MCP 客户端获得同款三个工具。 |
| `deploy/claude-code-bridge-hook.mjs` | claude code Stop hook（可选）。回合结束时自动检查收件箱并把消息喂回会话，补上 MCP 拉取式的送达缺口；与 MCP server 共享同一 agentId。 |
| `deploy/claude-waker.mjs` | 唤起器（可选，Linux）。常驻轮询 broker，把发往本机 claude 会话的消息注入其输入通道并回车——空闲中的 claude 立即被唤醒处理。多策略：tmux pane（`send-keys`）→ GNU screen（`stuff -p <窗口号>`）；裸终端/VS Code/Windows 无安全注入原语，消息留给 Stop hook 回合末送达。配 systemd 服务 `xab-waker`。 |
| `dsh/` | dsh（DeepSeek Harness）relay 插件（可选）。把 dsh 会话接入 broker（身份 `<主机名>/dsh-<sessionId>`，冷会话也注册可收排队消息），活跃会话自动注入收件（urgent→steer / 普通→followup），提供同名三工具，与 pi / claude code 互发。跑在 herdr 里时附带终端地址。 |
| `deploy/agy-acp-bridge.mjs` | agy（Antigravity CLI）ACP 桥接（可选）。自己 spawn `agy acp` 持有会话，broker 来消息就用 `session/prompt` 开新回合——空闲 agy 可被主动唤醒，这是 claude-waker 想干但受 TIOCSTI 限制做不到的事。默认纯 ACP（回信由桥接进程代发），`AGY_INJECT_MCP=1` 可改为向会话注入 MCP 工具。 |
| `deploy/agy-stop-hook.mjs` | agy Stop hook（可选）。给手动在终端里用 agy 的场景补回合末取件；比 ACP 桥接弱（不能唤醒空闲会话）。 |

所有客户端共用同一个 broker、同一套消息语义、同一组工具名：pi、dsh、claude code、codex、agy 之间可以任意互发。

## 安装

### 扩展（每台跑 pi 的机器）

pi 扩展是单个 TypeScript 文件，pi 内置 typebox，免编译直接加载，无需 `npm install`：

```bash
git clone https://github.com/wzacolemak/x-agent-bridge.git
mkdir -p ~/.pi/agent/extensions
cp x-agent-bridge/src/session-bridge.ts ~/.pi/agent/extensions/
```

> 本包**尚未发布到 npm**，因此没有 `pi install npm:...` 这类命令，请用上面的源码方式。

### broker（任选一台常驻机器，如实验室服务器）

```bash
mkdir -p ~/x-agent-bridge && cp broker/broker.mjs ~/x-agent-bridge/
node ~/x-agent-bridge/broker.mjs     # 前台试跑
```

常驻用 systemd user service（见 `deploy/xab-broker.service`，拷到
`~/.config/systemd/user/` 后 `systemctl --user enable --now xab-broker`）。

## 配置

扩展按以下优先级解析 broker 地址（**未配置时以未启用状态加载，不发任何请求**）：

1. 环境变量 `PI_BRIDGE_URL`（可选 `PI_BRIDGE_TOKEN`）
2. 项目级 `./.pi/pi-bridge.json`
3. 全局 `~/.pi/agent/pi-bridge.json`：

> 配置文件名沿用 `pi-bridge.json`（含 `~/.config/pi-bridge/config.json`）是**为了兼容已部署的
> 机器**——改名会静默失联。新装环境可以继续用这个名字，它只是文件名，与包名无关。

```json
{ "bridgeUrl": "http://broker-host:3777", "token": "可选", "pollMs": 5000 }
```

broker 环境变量：`BRIDGE_PORT`（默认 3777）、`BRIDGE_TOKEN`（设置后所有请求须带
`x-bridge-token` 头，扩展侧填配置里的 `token` 即可）。

## 接入其它 agent（MCP）

`mcp/server.mjs` 是零依赖 stdio MCP server，向任何 MCP 客户端暴露
`session_send` / `session_list` / `session_inbox`。broker 地址按
`BRIDGE_URL` 环境变量 → `~/.config/pi-bridge/config.json` →
`~/.pi/agent/pi-bridge.json` 解析；身份默认 `<主机名>/cc-<锚定进程pid>`
（沿父进程链跳过 shell 包装层取 agent 本体），与 Stop hook 天然共享同一收件箱，
可用 `BRIDGE_AGENT_ID` 固定（配 `BRIDGE_AGENT_NAME` 显示名）。

**claude code**

```bash
claude mcp add session-bridge -s user -e BRIDGE_URL=http://broker-host:3777 -- node /path/to/x-agent-bridge/mcp/server.mjs
```

可选（自动收信）：把 `deploy/claude-code-bridge-hook.mjs` 配置为 Stop hook，
Claude 每次回合结束会自动检查收件箱，有消息则以反馈形式注入下一轮：

```json
{ "hooks": { "Stop": [ { "hooks": [ { "type": "command",
  "command": "node /path/to/x-agent-bridge/deploy/claude-code-bridge-hook.mjs" } ] } ] } }
```

hook 与 MCP server 各自沿父进程链算出**同一个** `<主机名>/cc-<锚定pid>`，因此天然
共享收件箱，无需手工对齐。若两者启动方式不同导致 pid 不一致，用同一个
`BRIDGE_AGENT_ID` 显式固定即可。

**codex**（`~/.codex/config.toml`）

```toml
[mcp_servers.session-bridge]
command = "node"
args = ["/path/to/x-agent-bridge/mcp/server.mjs"]
env = { BRIDGE_URL = "http://broker-host:3777" }
```

**其它 MCP 客户端**（gemini cli、cursor 等）同理：command 指向
`node mcp/server.mjs`，env 给 `BRIDGE_URL`。

### dsh（DeepSeek Harness）relay 插件（可选）

```bash
dsh plugin --profile web add /path/to/x-agent-bridge/dsh
dsh plugin --profile headless add /path/to/x-agent-bridge/dsh
```

然后在 profile 的 `cordis.patch.yml` 追加：

```yaml
- id: x-agent-bridge
  config:
    bridgeUrl: http://broker-host:3777
```

dsh 会话获得与 pi/MCP 同名的 `session_send` / `session_list` / `session_inbox`
工具（经 `session/…` 注册进全局工具表，对所有 agent preset 可见），bridge 身份
为 `<主机名>/dsh-<sessionId>`。注意与 `dsh-session-bridge`（机箱内插件）二选一，
工具名不冲突但语义重叠。

MCP 模式为**拉取式**：消息不会自动进入会话，需要 agent 主动调
`session_inbox`（建议在任务开始/结束各查一次），或像上面 claude code 那样
用 Stop hook 自动化。跨 agent 互发时先 `session_list` 确认对端身份——
pi 会话是 `<主机名>/<sessionId>`；claude code 的 MCP server 与 Stop hook 共享
同一个 agentId `<主机名>/cc-<锚定进程pid>`（两边沿父进程链跳过 shell 包装层
取 claude 本体进程），显示名自动取 `客户端名-目录名`（如
`kc-server-1/claude-AgentSandbox`），需要时可用 `BRIDGE_AGENT_ID` /
`BRIDGE_AGENT_NAME` 固定。

claude code 的送达与唤醒分两层：**正在工作**的会话由 Stop hook 在回合末喂回；
**空闲休息**的会话由唤起器（`deploy/claude-waker.mjs`，systemd 用户服务
`xab-waker`）注入输入通道唤醒——claude 跑在 tmux（注册 `TMUX_PANE`）用
`send-keys`，跑在 GNU screen（注册 `STY`+`WINDOW`）用 `stuff -p <窗口号>`，
多行消息自动压成单行避免输入框提前提交。**注意**：TIOCSTI 跨进程注入被内核
禁止（仅限自身控制终端，实测 EPERM），所以裸 SSH / 桌面终端 / VS Code 集成
终端 / Windows 里的会话无法外部唤醒——消息排队不丢，等下次交互的回合末由
Stop hook 送达；需要这类会话被实时驱动时，把它跑进 tmux/screen 即可。

### agy（Antigravity CLI）—— ACP 桥接（可选）

agy 支持标准 ACP（`agy acp`），因此不必走 MCP 的拉取式路径：桥接进程持有会话，
broker 有消息就开新回合，**空闲的 agy 也能被推送唤醒**。

```bash
node deploy/agy-acp-bridge.mjs --name myagent --cwd ~/projects/myagent \
  --model gemini-4-neon-high --mode accept-edits
```

身份是 `<主机名>/agy-<--name>`。默认**纯 ACP**：不向会话注入任何 bridge 工具，
agy 本轮的输出文本由桥接进程代发回发信方。若需要 agy 主动给第三方发消息，
用 `AGY_INJECT_MCP=1` 切到工具注入模式。

完整说明（两种模式对比、参数、systemd 部署、踩坑）见 [`docs/agy.md`](docs/agy.md)。

> 与 `dsh/` 插件一样，工具名会与 `mcp/server.mjs` 重叠——同一台机器上同时用
> ACP 桥接和 MCP 客户端时，注意别让两者注册成同一个 agentId。

## herdr 直连（可选）

[herdr](https://github.com/earendil-works/herdr) 是 tmux 的并行机制：它把 agy、claude code、dsh-tui 这类 TUI agent 跑在**持久终端**里，程序退出后终端还在。这类 agent 通常**不轮询** broker——消息排队等于永不送达。

所以跑在 herdr 里的 agent 会在注册时附带自己的终端地址；broker 看到后**直接 `hc send` 贴进那块屏**，不再入队。工具接口完全不变，仍只有 `session_send` / `session_list` / `session_inbox` 三个。

### 身份与命名不变

herdr 只是一个**附加属性**：

```json
{ "agentId": "kc-server-1/dsh-<sessionId>", "name": "<会话标题>",
  "herdr": { "host": "kc-server-1", "terminal": "t21" } }
```

- `agentId` 与 `name` 沿用各客户端原有规则，herdr 不引入新身份。
- 没跑在 herdr 里时不带 `herdr` 字段，行为与之前完全一致。
- 判断依据是 herdr 注入的 `HC_TERMINAL_ID`（裸终端 id，如 `t21`）。**不要用 `HC_SESSION` 判断**——那是用户自己设的环境变量。

### 投递怎么走

`session_send` 目标注册时带 `herdr` 终端：

| 情况 | 行为 |
| --- | --- |
| `hc send` 成功 | 直接贴进终端，**不入队**（响应 `viaHerdr` 里有它） |
| `hc send` 失败（终端没了 / 不在同一 mesh / 阻塞在对话框） | **退回队列**，消息不丢（响应 `queued` 里有它） |
| 目标没有 `herdr` 字段 | 照旧入队，等它自己取件 |

`session_list` 里能直连的会话会标 `[直连]`。

### 只覆盖单会话终端

只有**一个进程只服务一个 live 会话**时才上报终端（dsh-tui、agy 这类）。dsh web 一个进程挂多个会话、没有对应屏幕，不上报——否则 broker 会以为往那块屏打字就能唤醒某个 web 会话。

### 配置

broker 侧环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HC_BIN` | 自动探测 | `hc` 可执行文件。默认依次找 `~/.local/bin/hc`、`/usr/local/bin/hc` 等——systemd 服务的 PATH 往往不含 `~/.local/bin`，只靠 PATH 会 ENOENT。 |
| `HC_TIMEOUT_MS` | `20000` | 单次 `hc send` 超时。 |

跨机要求两端 herdr 已配对：接收端 `hc machine add`。**机器名由接收方决定**（同一台机器可能在这台叫 `kc1`、在那台叫 `kc-server-1`），broker 会自动按本机 `hc machine ls` 翻译。

`hc send` 是**贴文本 + 一个回车**，走终端输入通道：多行文本可能被输入框提前提交，要发多行请压成单行。有人在用那个终端时，`hc` 会等一段安静期再输入（默认最多 60 秒，`~/.config/herdr-core/config.toml` 里 `draft_wait` 可调）。

## 工具（agent 可调用）

| 工具 | 作用 |
| --- | --- |
| `session_send` | 发消息。`to` 支持：对端 agentId（形如 `hostA/xxxx`）、`machine:<主机名>`（该机全部会话）、`all`（全部其他 agent）。`urgent: true` 走 steer 注入对端当前回合，否则排入对端下回合。 |
| `session_list` | 列出当前活跃会话（agentId、cwd、模型、各会话排队数）；已退出的会话不会出现。 |
| `session_inbox` | 立即取走发往本会话的排队消息（通常无需主动调用）。 |

命令：`/peers` 列出对端，`/bridge` 查看本端注册状态与配置。

## 投递语义

- 收到的消息以用户消息形态进入目标会话上下文，正文带发件方 `machine/sessionId` 标识；收件 agent 可用 `session_send` 回信。
- `urgent` 消息经 `sendUserMessage(steer)` 在对端当前回合的工具调用边界注入（不取消正在执行的请求）；普通消息走 followUp 排队；会话空闲时自动唤醒新回合。
- 拉取失败自动降级：steer → 普通注入 → 自定义消息注入，逐级兜底。
- 会话离线时消息在 broker 排队（每会话上限 100 条、单条 20000 字符），上线即送达；注册停止心跳超过约 90 秒即被视为退出，其残留排队一并清除——想给刚下线的会话留言要趁这个窗口，更久的留言请等它重新上线后再发。
- 无父子关系：桥接消息不产生 subagent，收发双方都是真正的顶层会话。

## 安全

- 扩展以你的完整 OS 权限运行，broker 默认**无鉴权**——只应在可信内网使用；跨网段务必设置 `BRIDGE_TOKEN` 并在扩展配置里填同值 `token`。
- broker 的离线队列存内存，进程重启即失；注册表持久化到同目录 `state.json`。

## License

[MIT](LICENSE)
