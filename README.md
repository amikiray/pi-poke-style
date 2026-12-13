# pi-poke-style

给 Pi coding agent 加上原汁原味的 Poke 短信聊天风格与**可插拔外置人格系统**：基础风格层与角色人格彻底解耦，自带《明日方舟：终末地》佩丽卡（Perlica）外置人格，支持随时切换自定义人格或切回纯 Poke 模式；在**不修改**上游 Telegram 或 OneBot v11 桥接扩展源码的前提下，同时兼容 **Telegram**（Bot API `fetch`）与 **OneBot v11**（正向 WebSocket `ws://` / `wss://` 及 HTTP Action），提供多气泡拆分、打字草稿揭示、慢轮次应答、进行中插话与中文标点整理。

## 架构概览

```text
src/
├── index.ts                      # Pi 扩展入口：多平台路由、/poke 命令、防碰撞提示词合并
├── config.ts                     # Telegram / OneBot 独立开关、群聊 @ 与白名单配置及旧版平滑迁移
├── envelope.ts                   # 跨平台提示词信封（[telegram] / [onebot] / [qq] / [napcat]）识别、剥离与墙钟时间提取
├── markdown-spans.ts             # CommonMark 围栏/多反引号行内代码扫描、UTF-16 代理对安全切分、Emoji 规范化
├── style.ts                      # 外置人格层 + 纯 Poke 基础层 + 平台投递提示拼装（带 mtime 缓存）
├── personas.ts                   # 外置人格发现、YAML frontmatter 解析与用户目录同名覆盖
├── analyze.ts                    # 用户消息风格特征提取（长度、大小写、语言、具体 Emoji）
├── lint.ts                       # 回复后 Poke 原生规则检查（客服套话、Emoji 先发/复用、短消息长度失衡）
├── bubbles.ts                    # 围栏感知的气泡切分与流式稳定段落识别
├── delivery-core.ts              # 平台无关气泡发送编排核心（停顿、可选打字动画/正在输入、逐条发送）
├── punctuation.ts                # 出站中文标点改写与句末句号剥离（保护代码块、HTML、CQ 码与网址）
├── display.ts                    # 终端 TUI 气泡视觉分隔渲染器
├── proxies/
│   ├── fetch-proxy.ts            # 支持多控制器链式安装/任意顺序卸载的 globalThis.fetch 代理
│   └── websocket-proxy.ts        # 非破坏性 globalThis.WebSocket 代理（自动识别 OneBot 帧，零入侵透传其他连接）
├── platforms/
│   ├── types.ts                  # 统一平台传输控制器与直连适配器接口
│   ├── telegram.ts               # Telegram 消息 Sink 与直连适配器
│   └── onebot.ts                 # OneBot v11 私聊/群聊消息 Sink 与直连适配器
├── telegram/
│   ├── delivery-controller.ts    # 按 chatId 会话隔离的 Telegram Bot API 投递控制器
│   ├── ack-tracker.ts            # Telegram 慢轮次应答状态机
│   ├── metadata.ts               # 话题 message_thread_id / 引用 reply_parameters / 键盘元数据透传
│   ├── rich-to-plain.ts          # llblab rich_message (Markdown/HTML) 转普通文本
│   └── chunks.ts                 # 上游超长分段重放识别与预览匹配
└── onebot/
    ├── delivery-controller.ts    # OneBot v11 正向 WebSocket（单连接及 /event+/api 双连接）与 HTTP 多气泡控制器
    ├── ack-tracker.ts            # 按 private:<user_id> / group:<group_id> 隔离的慢轮次应答状态机
    ├── segments.ts               # OneBot 消息段数组与 CQ 码双向解析、引用/@首泡保留及标点整理
    ├── steer.ts                  # 私聊与群聊（默认 @机器人 触发、白名单、同发送者守卫）进行中插话
    └── registry.ts               # 全局 OneBot 事件钩子注册表（__piOneBotEventHandlerRegistry__）
```

## 风格层与外置人格

### 1. 纯净 Poke 基础层（`poke-style.md`）

`poke-style.md` 仅包含原汁原味的 Poke 对话与短信语气准则，不含任何特定角色背景：

- **统一实体**：把所有工具操作表述为自己直接采取的行动，绝不向用户暴露工具名、代理或内部流程；出错时站在用户视角交代问题并改进。
- **自然温度与冷幽默**：像享受聊天的朋友，不谄媚，克制抖机灵（不强行讲段子、不连发笑话、不讲老梗、不堆砌 `lol`）。
- **简洁与短信节奏**：零铺垫、零收尾；闲聊时不主动推销帮忙，不追问“还需要什么/想了解什么”，不复读用户的请求；禁用客服套话。
- **风格镜像**：跟随用户的大小写与句长；用户没发 Emoji 时绝不先发，用户发了也只用常见 Emoji 且不复用刚出现过的同一个。

### 2. 可切换外置人格（`personas/*.md` 与 `~/.pi/agent/poke-personas/*.md`）

每个 `.md` 文件即一个独立人格，支持可选 YAML frontmatter（无 frontmatter 的纯 Markdown 同样可用），文件修改后下一轮对话自动热更新：

```markdown
---
name: perlica
displayName: Perlica (佩丽卡)
description: 终末地工业监督佩丽卡，将用户视为管理员
pronouns: she/她
---
<identity>
...
</identity>
```

- **内置人格**：仓库自带 `personas/perlica.md`（默认激活）。
- **自定义与覆写**：将 `.md` 放入 `~/.pi/agent/poke-personas/`（遵循 `PI_CODING_AGENT_DIR`）。同名文件会自动覆盖内置人格。
- **纯 Poke 模式**：将人格设为 `none`（`/poke persona none`）即可完全关闭角色设定，仅使用纯 Poke 基础层。

## 配置（`~/.pi/agent/poke-style.json`）

旧版配置文件会在加载时自动平滑迁移：

```json
{
	"enabled": true,
	"persona": "perlica",
	"terminalBubbles": true,
	"telegram": {
		"bubbles": true,
		"steer": true,
		"slowAck": true,
		"normalizePunctuation": true
	},
	"onebot": {
		"bubbles": true,
		"steer": true,
		"slowAck": true,
		"normalizePunctuation": true,
		"groupRequireAt": true,
		"allowedUsers": [],
		"allowedGroups": []
	}
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 扩展总开关 |
| `persona` | `"perlica"` | 当前外置人格 ID；`null` 表示纯 Poke 模式 |
| `terminalBubbles` | `true` | 仅控制终端 TUI 回复段落间的 `····` 视觉分隔 |
| `telegram.bubbles` | `true` | Telegram 多气泡拆分、流式分段提前提交与草稿逐字揭示 |
| `telegram.steer` | `true` | Telegram 轮次进行中同私聊纯文本经 `deliverAs: "steer"` 插入当前轮次 |
| `telegram.slowAck` | `true` | Telegram 轮次已调工具且约 10 秒无可见回复时先发一条「等我一下」/“Give me a sec” |
| `telegram.normalizePunctuation` | `true` | Telegram 出站中文消息自动转中文标点并去掉气泡末尾单个句号 |
| `onebot.bubbles` | `true` | OneBot v11 私聊/群聊多气泡拆分与 450ms 节奏停顿 |
| `onebot.steer` | `true` | OneBot 轮次进行中同会话同发送者纯文本经 `deliverAs: "steer"` 插入当前轮次并拦截重复入队 |
| `onebot.slowAck` | `true` | OneBot 轮次已调工具且约 10 秒无可见回复时向当前私聊或群聊发一条短应答 |
| `onebot.normalizePunctuation` | `true` | OneBot 出站文本段自动转中文标点并去掉末句句号（保护 CQ 码与代码块） |
| `onebot.groupRequireAt` | `true` | 群聊默认仅在 `@机器人`（不含 `@全体成员`）时触发慢轮次应答与进行中插话 |
| `onebot.allowedUsers` | `[]` | OneBot 允许的 `user_id` 白名单；空数组表示不额外过滤（跟随上游桥接策略） |
| `onebot.allowedGroups` | `[]` | OneBot 允许的 `group_id` 白名单；空数组表示不额外过滤（跟随上游桥接策略） |

## 命令

| 命令 | 作用 |
| --- | --- |
| `/poke` 或 `/poke status` | 查看总开关、当前人格、TUI 气泡、Telegram 与 OneBot 各子功能及白名单状态 |
| `/poke on` / `/poke off` | 开启或关闭整个扩展 |
| `/poke persona` 或 `/poke persona list` | 列出所有内置与用户自定义人格、绑定模型及作用域覆盖 |
| `/poke persona <name>` 或 `/poke use <name>` | 切换全局或指定作用域人格（支持 `--scope <scopeKey>`） |
| `/poke persona none` | 卸载外置人格，切回纯 Poke 模式（支持 `--scope <scopeKey>`） |
| `/poke model [list\|<spec>\|clear]` | 查看或切换宿主 Pi 模型（支持 `--scope <scopeKey>` 或 `--persona <id>` 绑定偏好模型，语法 `provider/id[:thinking]`） |
| `/poke scope [list\|set <k> <field=val>...\|clear [k\|all]]` | 按会话或通配前缀（如 `onebot:group:*`）覆盖 `persona`、`model`、`enabled`、`bubbles` 等配置 |
| `/poke memory [show\|user <fact>\|add <fact>\|del <q>\|clear]` | 查看或管理跨会话文件记忆（`USER.md` / `MEMORY.md`） |
| `/poke tui [on\|off]` | 单独开关终端 TUI `····` 气泡分隔 |
| `/poke bubbles [on\|off]` | 同时开关终端 TUI、Telegram 与 OneBot 的多气泡拆分 |
| `/poke telegram <on\|off>` | 一键开关全部 Telegram 增强特性 |
| `/poke telegram <bubbles\|steer\|ack\|punct> [on\|off]` | 单独开关某项 Telegram 子特性 |
| `/poke onebot <on\|off>` | 一键开关全部 OneBot 增强特性 |
| `/poke onebot <bubbles\|steer\|ack\|punct\|at> [on\|off]` | 单独开关某项 OneBot 子特性（`at` 对应群聊需 `@机器人` 触发） |
| `/poke onebot allow-user [list\|clear\|add <id...>\|remove <id...>\|<id...>]` | 查看或增删 OneBot 用户白名单 |
| `/poke onebot allow-group [list\|clear\|add <id...>\|remove <id...>\|<id...>]` | 查看或增删 OneBot 群聊白名单 |

## 实时控制 API（`pi-poke-style/control` 与 `poke-ctl`）

无需启动额外 HTTP/Socket 守护进程：进程内调用时直接驱动扩展运行时与宿主 `pi.setModel()`；跨进程或离线调用时通过 `tmp + rename` 原子落盘，运行中的 Pi 进程会在下一轮回合入口通过 `statSync`（约 `0.015ms`）零重启热生效，并在切换人格时联动清理已注册词库扩展（`globalThis.__piStyleModules__`）的会话状态。

```ts
import {
	getControlSnapshot,
	patchModuleConfig,
	patchPokeConfig,
	switchModel,
	switchPersona,
	upsertPersona,
} from "pi-poke-style/control";

// 1. 切换全局或指定会话 scope 的人格
await switchPersona("perlica");
await switchPersona(null, { scope: "onebot:group:*" });

// 2. 统一控制门面：切换宿主默认模型，或按 scope / 按人格绑定偏好模型（回合前自动切模并恢复基线）
await switchModel("gateway/step-model:high");
await switchModel("gateway/flash-model:low", { scope: "onebot:group:*" });
await switchModel("gateway/pro-model:high", { persona: "perlica" });

// 3. 动态新增/更新自定义人格并立即激活
await upsertPersona(
	{
		id: "strategist",
		displayName: "Strategist",
		model: "gateway/pro-model",
		thinking: "medium",
		body: "保持冷静、简洁、直接。",
	},
	{ activate: true },
);

// 4. 修改风格开关或联动词库模块（poke / memewiki / moegirl）
await patchPokeConfig({ bubbles: false }, { scope: "onebot:group:10001" });
await patchModuleConfig("memewiki", { maxInject: 3 }, { scope: "onebot:group:*" });

const snapshot = getControlSnapshot({ scope: "onebot:group:10001" });
```

也可直接通过命令行工具 `poke-ctl`（或 `npm run ctl --`）操作指定 `agentDir`：

```bash
node --experimental-strip-types scripts/poke-ctl.mjs status --agent-dir ~/.pi/agent
node --experimental-strip-types scripts/poke-ctl.mjs persona perlica
node --experimental-strip-types scripts/poke-ctl.mjs model gateway/flash-model:low --scope "onebot:group:*"
```

## 平台传输要点

### Telegram
- **兼容上游桥接**：同时支持 `@llblab/pi-telegram`（含默认 `rich` 模式转纯文本气泡）与原版 `badlogic/pi-telegram`，无需修改上游源码，且与扩展加载顺序无关。
- **元数据完整保留**：拆分为多条气泡时自动保留 `message_thread_id`、`business_connection_id`、`link_preview_options`、`disable_notification`；`reply_parameters` 仅挂在首条气泡，`reply_markup` 仅挂在末条气泡。

### OneBot v11（正向 WebSocket）
- **无侵入帧级拦截**：通过 `globalThis.WebSocket` 安全代理自动识别 OneBot v11 事件与 Action 帧（兼容单连接 Universal WS、同源 `/event` + `/api` 双连接以及混合 HTTP Action 调用），对非 OneBot WebSocket 连接零干扰透传。
- **协议与格式保真**：同时支持消息段数组（`[{ type, data }]`）与 CQ 码字符串；群聊引用（`reply`）与艾特（`at`）前缀仅保留在首条气泡，后续气泡以纯净文本发送；内部子气泡使用独立 `echo` 并在完成后向上游桥接回传对齐原 `echo` 的响应帧。
- **群聊安全边界**：自动从生命周期事件、消息事件或 `get_login_info` 识别机器人 `self_id`；群聊默认要求明确 `@机器人` 且支持用户/群组白名单，进行中插话严格校验同一群组且同一发起人，避免群友发言串台劫持当前轮次。

## 本地测试

```bash
node --experimental-strip-types --test test/*.test.js
node --experimental-strip-types scripts/eval-style.mjs
node --experimental-strip-types scripts/harness-extension.mjs
```
