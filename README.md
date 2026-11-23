# pi-session-bridge

跨机 [pi coding agent](https://github.com/earendil-works/pi) 会话通信插件：让不同机器、相互独立的 pi 顶层会话互发消息。语义参考 [dsh-session-bridge](https://github.com/)（DSH 会话桥），针对 pi 的多机部署现实重新设计为 **broker + extension** 两件套。

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  machine A   │     │  machine B   │     │  machine C   │
│  pi (ext) ───┼─────┼─ pi (ext) ───┼─────┼─ pi (ext)    │
└──────┬───────┘     └──────┬───────┘     └──────┬───────┘
       │            HTTP    │            HTTP    │
       └────────────┬───────┴────────────────────┘
                    ▼
          broker (任选一台常驻机器, 默认 :3777)
          注册表 + 离线队列 + 活跃清理
```

## 组件

| 组件 | 说明 |
| --- | --- |
| `broker/broker.mjs` | 独立消息中继。零依赖，Node >= 16，单文件。维护注册表、按会话离线排队（上限 100 条/会话，溢出丢最旧）、活跃清理（30s 心跳窗口；停止心跳超过 90s 的注册连同其离线队列自动删除，退出即从列表消失）。 |
| `src/session-bridge.ts` | pi 扩展。周期注册 + 拉取消息并注入会话；提供三个工具、两个斜杠命令。 |
| `mcp/server.mjs` | stdio MCP server（零依赖，手工 JSON-RPC 2.0）。让 claude code / codex / gemini cli 等任何 MCP 客户端获得同款三个工具。 |
| `deploy/claude-code-bridge-hook.mjs` | claude code Stop hook（可选）。回合结束时自动检查收件箱并把消息喂回会话，补上 MCP 拉取式的送达缺口；与 MCP server 共享同一 agentId。 |
| `deploy/claude-waker.mjs` | 唤起器（可选，Linux）。常驻轮询 broker，把发往本机 claude 会话的消息注入其输入通道并回车——空闲中的 claude 立即被唤醒处理。多策略：tmux pane（`send-keys`）→ GNU screen（`stuff -p <窗口号>`）；裸终端/VS Code/Windows 无安全注入原语，消息留给 Stop hook 回合末送达。配 systemd 服务 `pi-bridge-waker`。 |
| `dsh/` | dsh（DeepSeek Harness）relay 插件（可选）。把 dsh 会话接入 broker（身份 `<主机名>/dsh-<sessionId>`，冷会话也注册可收排队消息），活跃会话自动注入收件（urgent→steer / 普通→followup），提供同名三工具，与 pi / claude code 互发。 |
| `deploy/agy-acp-bridge.mjs` | agy（Antigravity CLI）ACP 桥接（可选）。自己 spawn `agy acp` 持有会话，broker 来消息就用 `session/prompt` 开新回合——空闲 agy 可被主动唤醒，这是 claude-waker 想干但受 TIOCSTI 限制做不到的事。默认纯 ACP（回信由桥接进程代发），`AGY_INJECT_MCP=1` 可改为向会话注入 MCP 工具。 |
| `deploy/agy-stop-hook.mjs` | agy Stop hook（可选）。给手动在终端里用 agy 的场景补回合末取件；比 ACP 桥接弱（不能唤醒空闲会话）。 |

所有客户端共用同一个 broker 与消息语义：pi 会话、claude code、codex 之间可以互发消息。

## 安装

### 扩展（每台跑 pi 的机器）

**方式一：npm 包（pi >= 0.84 推荐）**

```bash
pi install npm:pi-session-bridge
```

**方式二：源码**

```bash
git clone https://github.com/wzacolemak/pi-session-bridge.git
mkdir -p ~/.pi/agent/extensions
cp pi-session-bridge/src/session-bridge.ts ~/.pi/agent/extensions/
```

方式二无需 `npm install`：pi 内置 typebox，扩展免编译直接加载。

### broker（任选一台常驻机器，如实验室服务器）

```bash
mkdir -p ~/pi-bridge && cp broker/broker.mjs ~/pi-bridge/
node ~/pi-bridge/broker.mjs          # 前台试跑
```

常驻用 systemd user service（见 `deploy/pi-bridge-broker.service`，拷到
`~/.config/systemd/user/` 后 `systemctl --user enable --now pi-bridge-broker`）。

## 配置

扩展按以下优先级解析 broker 地址（**未配置时以未启用状态加载，不发任何请求**）：

1. 环境变量 `PI_BRIDGE_URL`（可选 `PI_BRIDGE_TOKEN`）
2. 项目级 `./.pi/pi-bridge.json`
3. 全局 `~/.pi/agent/pi-bridge.json`：

```json
{ "bridgeUrl": "http://broker-host:3777", "token": "可选", "pollMs": 5000 }
```

broker 环境变量：`BRIDGE_PORT`（默认 3777）、`BRIDGE_TOKEN`（设置后所有请求须带
`x-bridge-token` 头，扩展侧填配置里的 `token` 即可）。

## 接入其它 agent（MCP）

`mcp/server.mjs` 是零依赖 stdio MCP server，向任何 MCP 客户端暴露
`session_send` / `session_list` / `session_inbox`。broker 地址按
`BRIDGE_URL` 环境变量 → `~/.config/pi-bridge/config.json` →
`~/.pi/agent/pi-bridge.json` 解析；身份默认 `<主机名>/mcp-<pid>-<rand>`，
可用 `BRIDGE_AGENT_ID` 固定（配 `BRIDGE_AGENT_NAME` 显示名）。

**claude code**

```bash
claude mcp add session-bridge -s user -e BRIDGE_URL=http://broker-host:3777 -- node /path/to/pi-session-bridge/mcp/server.mjs
```

可选（自动收信）：把 `deploy/claude-code-bridge-hook.mjs` 配置为 Stop hook，
Claude 每次回合结束会自动检查收件箱，有消息则以反馈形式注入下一轮：

```json
{ "hooks": { "Stop": [ { "hooks": [ { "type": "command",
  "command": "node /path/to/pi-session-bridge/deploy/claude-code-bridge-hook.mjs" } ] } ] } }
```

hook 身份是 `<主机名>/cc-<session_id>`；想让它与 MCP server 共享同一收件箱，
给 MCP server 配 `BRIDGE_AGENT_ID` 与 hook 相同即可（hook 侧请固定
`BRIDGE_AGENT_ID`，不能用含 session_id 的默认值）。

**codex**（`~/.codex/config.toml`）

```toml
[mcp_servers.session-bridge]
command = "node"
args = ["/path/to/pi-session-bridge/mcp/server.mjs"]
env = { BRIDGE_URL = "http://broker-host:3777" }
```

**其它 MCP 客户端**（gemini cli、cursor 等）同理：command 指向
`node mcp/server.mjs`，env 给 `BRIDGE_URL`。

### dsh（DeepSeek Harness）relay 插件（可选）

```bash
dsh plugin --profile web add /path/to/pi-session-bridge/dsh
dsh plugin --profile headless add /path/to/pi-session-bridge/dsh
```

然后在 profile 的 `cordis.patch.yml` 追加：

```yaml
- id: pi-session-bridge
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
`pi-bridge-waker`）注入输入通道唤醒——claude 跑在 tmux（注册 `TMUX_PANE`）用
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
