# pi-poke-style

给 Pi coding agent 加上原汁原味的 Poke 短信聊天风格、**可插拔外置人格系统**与**统一实时控制面**：基础风格层与角色人格彻底解耦，自带佩丽卡（Perlica）外置人格，支持随时切换自定义人格、按会话作用域（Scope）路由不同模型或切回纯 Poke 模式；在**不修改**上游桥接源码的前提下，同时支持 **Telegram**、**OneBot v11** 与 **Web Studio（`pi-poke-web`）**，提供多气泡拆分、打字草稿揭示、慢轮次应答、进行中插话、KV 提示词缓存稳态优化与中文标点整理。

## 架构概览

```text
src/
├── index.ts                      # Pi 扩展入口：多平台路由、/poke 命令、模型切换守卫与外部记忆握手
├── control.ts                    # Slim v2 统一控制门面（配置/人设/模型/词库原子热更新 API）
├── config.ts                     # Telegram / OneBot / Web 独立开关、作用域覆盖（scopes）与平滑迁移
├── models.ts                     # 会话级模型路由器（scope > persona > baseline 自动切模与基线恢复）
├── registry.ts                   # 跨扩展运行时模块注册表与 ExternalMemoryProvider 记忆委派协议
├── memory.ts                     # 内置轻量文件记忆（挂载 pi-scoped-memory 时自动礼让）
├── envelope.ts                   # 跨平台信封（[telegram] / [onebot] / [qq] / [napcat] / [web]）解析、折叠历史剥离与时间提取
├── markdown-spans.ts             # CommonMark 围栏/多反引号行内代码扫描、UTF-16 代理对安全切分、Emoji 规范化
├── style.ts                      # 外置人格 + 纯 Poke 基础层 + 小时级稳态时间桶 + 平台投递提示拼装
├── personas.ts                   # 外置人格发现、YAML frontmatter（含 model/thinking）解析与同名覆盖
├── analyze.ts                    # 用户消息风格特征提取（离散长度档位、语言、具体 Emoji）
├── lint.ts                       # 回复后规则检查（客服套话、Emoji 先发/复用、短消息失衡、句式自重复检测）
├── bubbles.ts                    # 围栏感知的气泡切分、流式稳定段落识别与出站内部标签净化
├── delivery-core.ts              # 平台无关气泡发送编排核心（停顿、草稿揭示/正在输入、逐条发送）
├── punctuation.ts                # 出站中文标点改写与句末句号剥离（保护代码块、HTML、CQ 码与链接）
├── display.ts                    # 终端 TUI 气泡视觉分隔渲染器
├── proxies/                      # 支持链式安装/任意顺序卸载的 fetch 与 WebSocket 代理
├── platforms/                    # 统一平台传输控制器接口与直连适配器
├── telegram/                     # Telegram Bot API 多气泡投递、慢轮次应答与元数据透传
└── onebot/                       # OneBot v11 正向 WebSocket / HTTP 多气泡投递、群聊 @ 守卫与同发送者插话
```

## 核心特性

### 1. 纯净 Poke 基础层与可插拔人格
- **纯净基础层（`poke-style.md`）**：统一第一人称实体表达，零客服套话、零铺垫收尾；严格镜像用户句长与 Emoji 习惯（用户未发 Emoji 时不主动先发，不复用刚出现过的同一表情）。
- **可切换外置人格（`personas/*.md` 与 `$PI_CODING_AGENT_DIR/personas/*.md`）**：支持可选 YAML frontmatter（`name`、`displayName`、`description`、`pronouns`、`model`、`thinking`），修改后下一轮自动按 `mtime` 热生效；设为 `none` 即切回纯 Poke 模式。
- **KV Prompt Cache 稳态优化**：本地时间注入采用小时桶（`YYYY-MM-DD HH:00–HH:59`），消息长度归并为离散档位，近轮句式防重复提示仅在触发 `self_repeat` 时按需挂载，最大化多轮连续对话的 KV 缓存命中率。

### 2. 跨平台信封与 `[web|...]` 统一作用域

`src/envelope.ts` 对 Telegram、OneBot 与 Web 会话采用统一作用域键（`scopeKey`），与 `pi-scoped-memory`、`pi-memewiki`、`pi-moegirl` 保持一致：

| 信封头示例 | 解析 `scopeKey` | 群组 / 访客隐私边界 |
| --- | --- | --- |
| `[telegram] 你好` | `telegram:default` | 私聊（可访问主人 `USER.md`） |
| `[onebot\|group=888001\|user=10001] 嗨` | `onebot:group:888001` | 群聊隔离（屏蔽主人 `USER.md`） |
| `[web] 你好` | `web:default` | Web 默认私聊 |
| `[web\|thread=alpha] 你好` | `web:alpha` | Web 指定私聊线程 |
| `[web\|group=room1] 你好` | `web:group:room1` | Web 群聊沙盒（屏蔽主人 `USER.md`） |
| `[web\|guest=bob\|thread=t1] 你好` | `web:guest:bob:t1` | Web 访客隔离（屏蔽主人 `USER.md`） |

### 3. `pi-scoped-memory` 双端记忆自动握手

当同一 `agentDir` 同时挂载 `pi-scoped-memory` 时，`pi-poke-style` 会通过 `ExternalMemoryProvider` 自动完成双向握手（与加载顺序无关）：
- 自动让出内置文件记忆提示词注入与 `remember_chat_fact` 工具注册，避免双份记忆重复注入。
- `/poke memory` 系列命令自动透明委派至 `pi-scoped-memory` 的 AMR Git 仓库与 SQLite FTS5 归档层。

## 配置（`$PI_CODING_AGENT_DIR/poke-style.json`）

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
	},
	"web": {
		"bubbles": true,
		"steer": true,
		"slowAck": true,
		"normalizePunctuation": true
	},
	"personaModels": {
		"perlica": "magpie/opencode-go/step-5:high"
	},
	"scopes": {
		"web:group:*": {
			"persona": null,
			"steer": false
		}
	}
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 扩展总开关 |
| `persona` | `"perlica"` | 全局默认外置人格 ID；`null` 表示纯 Poke 模式 |
| `terminalBubbles` | `true` | 终端 TUI 回复段落间的 `····` 视觉分隔 |
| `telegram.*` | `true` | Telegram 多气泡（`bubbles`）、中途插话（`steer`）、慢工具应答（`slowAck`）、中文标点整理（`normalizePunctuation`） |
| `onebot.*` | `true` | OneBot v11 多气泡、中途插话、慢工具应答、中文标点整理，以及 `groupRequireAt`、`allowedUsers`、`allowedGroups` |
| `web.*` | `true` | Web Studio（`pi-poke-web`）流式多气泡、中途插话、慢工具应答与中文标点整理 |
| `personaModels` | `{}` | 为内置或自定义人格绑定专属偏好模型（如 `"provider/model:high"`） |
| `scopes` | `{}` | 按精确 `scopeKey` 或通配前缀（如 `web:*`、`onebot:group:*`）覆盖 `enabled`、`persona`、`model`、`bubbles`、`steer`、`slowAck`、`normalizePunctuation` |

## 命令（`/poke`）

| 命令 | 作用 |
| --- | --- |
| `/poke` 或 `/poke status` | 查看总开关、当前人格、模型路由、作用域数、记忆条数以及 Telegram / OneBot / Web 子功能状态 |
| `/poke on` / `/poke off` | 开启或关闭整个扩展 |
| `/poke persona [list\|<name>\|none] [--scope <k>]` | 列出或切换全局/指定作用域人格 |
| `/poke model [list\|<spec>\|clear] [--scope <k>\|--persona <id>]` | 查看或切换宿主模型、按作用域或按人格绑定偏好模型 |
| `/poke scope [list\|set <k> <field=val>...\|clear [k\|all]]` | 管理会话作用域覆盖规则 |
| `/poke memory [show\|user <fact>\|persona <fact>\|add <fact>\|del <q>\|clear [user\|persona]]` | 查看或增删共享/角色专属记忆（挂载 `pi-scoped-memory` 时自动委派至分域 AMR 仓库） |
| `/poke tui [on\|off]` | 单独开关终端 TUI `····` 气泡分隔 |
| `/poke bubbles [on\|off]` | 同时开关终端 TUI、Telegram、OneBot 与 Web 的多气泡拆分 |
| `/poke telegram <on\|off\|bubbles\|steer\|ack\|punct> [on\|off]` | 开关全部或单项 Telegram 特性 |
| `/poke onebot <on\|off\|bubbles\|steer\|ack\|punct\|at\|allow-user\|allow-group>` | 开关 OneBot 特性或维护用户/群组白名单 |
| `/poke web <on\|off\|bubbles\|steer\|ack\|punct> [on\|off]` | 开关全部或单项 Web 端流式气泡与标点特性 |

## 模块导出与实时控制 API

`package.json` 提供多子路径导出，供命令行 `poke-ctl` 与 `pi-poke-web` 控制面直接进程内复用：

- `pi-poke-style`：Pi 扩展主入口
- `pi-poke-style/control`：`getControlSnapshot`、`patchPokeConfig`、`patchModuleConfig`、`clearPokeScope`、`switchPersona`、`upsertPersona`、`deletePersona`、`listModels`、`switchModel`
- `pi-poke-style/bubbles`：`toBubbles`、`streamingBubbles`、`sanitizeOutboundReply`、`cleanSanitizedOutboundText`
- `pi-poke-style/punctuation`：`normalizeChinesePunctuation`、`stripTrailingChatPeriod`
- `pi-poke-style/envelope`：`detectEnvelopePlatform`、`extractConversationScopeKey`、`parseWebEnvelopeRoute`、`stripChatEnvelope`、`extractPromptTime`

命令行快捷管理：

```bash
node --experimental-strip-types scripts/poke-ctl.mjs status --agent-dir ~/.pi-lacus
node --experimental-strip-types scripts/poke-ctl.mjs persona perlica --scope "web:main"
node --experimental-strip-types scripts/poke-ctl.mjs model magpie/auto/glm-5.3-flash:medium --scope "web:group:*"
```

如需可视化网页工作台与流式多气泡网页聊天，可配合 `~/.pi/packages/pi-poke-web`（`poke-web-ctl start`）使用。

## 本地测试

```bash
node --experimental-strip-types --test test/*.test.js
node --experimental-strip-types scripts/eval-style.mjs
node --experimental-strip-types scripts/harness-extension.mjs
```
