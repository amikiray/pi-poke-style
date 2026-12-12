# pi-poke-style

给 Pi coding agent 加上原汁原味的 Poke 短信聊天风格与**可插拔外置人格系统**：基础风格层与角色人格彻底解耦，自带《明日方舟：终末地》佩丽卡（Perlica）外置人格，支持随时切换自定义人格或切回纯 Poke 模式；在**不修改**上游 Telegram 桥接源码的前提下，提供多气泡拆分、打字草稿揭示、慢轮次应答、进行中插话与中文标点整理。

## 架构概览

```text
src/
├── index.ts                      # Pi 扩展入口：钩子绑定、/poke 命令路由、防碰撞提示词合并
├── config.ts                     # 正交化配置读写与旧版配置平滑迁移
├── markdown-spans.ts             # CommonMark 围栏/多反引号行内代码扫描、UTF-16 代理对安全切分、Emoji 规范化
├── style.ts                      # 外置人格层 + 纯 Poke 基础层 + 动态用户风格提示拼装（带 mtime 缓存）
├── personas.ts                   # 外置人格发现、YAML frontmatter 解析与用户目录同名覆盖
├── analyze.ts                    # 用户消息风格特征提取（长度、大小写、语言、具体 Emoji）
├── lint.ts                       # 回复后 Poke 原生规则检查（客服套话、Emoji 先发/复用、短消息长度失衡）
├── bubbles.ts                    # 围栏感知的气泡切分与流式稳定段落识别
├── delivery-core.ts              # 平台无关气泡发送编排核心（停顿、可选打字动画/正在输入、逐条发送）
├── punctuation.ts                # 出站中文标点改写与句末句号剥离（保护未闭合草稿代码块、HTML 与网址）
├── display.ts                    # 终端 TUI 气泡视觉分隔渲染器
├── platforms/
│   ├── types.ts                  # 聊天平台适配器接口
│   └── telegram.ts               # Telegram 消息 Sink 与直连适配器
└── telegram/
    ├── delivery-controller.ts    # 按 chatId 会话隔离的 Bot API 投递控制器
    ├── fetch-proxy.ts            # 非破坏性 globalThis.fetch 代理（卸载时不破坏其他扩展的包装链）
    ├── ack-tracker.ts            # 慢轮次应答状态机（防斜杠命令/编辑消息/跨会话污染）
    ├── metadata.ts               # 话题 message_thread_id / 引用 reply_parameters / 键盘等元数据透传
    ├── rich-to-plain.ts          # llblab rich_message (Markdown/HTML) 转普通文本
    └── chunks.ts                 # 上游超长分段重放识别与预览匹配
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

## 命令

| 命令 | 作用 |
| --- | --- |
| `/poke` 或 `/poke status` | 查看总开关、当前人格、TUI 气泡、Telegram 各子功能状态与待反馈 lint 数 |
| `/poke on` / `/poke off` | 开启或关闭整个扩展 |
| `/poke persona` 或 `/poke persona list` | 列出所有内置与用户自定义人格及目录路径 |
| `/poke persona <name>` 或 `/poke use <name>` | 切换到指定外置人格（例如 `/poke use perlica`） |
| `/poke persona none` | 卸载外置人格，切回纯 Poke 模式 |
| `/poke tui [on\|off]` | 单独开关终端 TUI `····` 气泡分隔（不影响 Telegram） |
| `/poke telegram <on\|off>` | 一键开关全部 Telegram 增强特性 |
| `/poke telegram <bubbles\|steer\|ack\|punct> [on\|off]` | 单独开关某项 Telegram 子特性 |
| `/poke bubbles [on\|off]` | 同时开关终端 TUI 气泡与 Telegram 多气泡拆分（不影响插话、慢轮次应答与标点整理） |

## Telegram 投递要点

- **兼容上游桥接**：同时支持 `@llblab/pi-telegram`（含默认 `rich` 模式转纯文本气泡）与原版 `badlogic/pi-telegram`，无需修改上游源码，且与扩展加载顺序无关。
- **元数据完整保留**：拆分为多条气泡时自动保留 `message_thread_id`、`business_connection_id`、`link_preview_options`、`disable_notification`；`reply_parameters` 仅挂在首条气泡，`reply_markup` 仅挂在末条气泡。
- **围栏与编码安全**：识别 CommonMark 嵌套反引号围栏、`~~~` 围栏、多反引号行内代码与流式未闭合代码块；超长文本切分保证不截断 UTF-16 代理对（Emoji / 扩展汉字）。
- **精确插话与防串台**：按 `(chatId, message_id / update_id)` 跨钩子去重，既不双发同一条更新，也不会吞掉用户连续发送的「继续」「好」等重复短消息；慢轮次应答自动忽略斜杠命令、编辑消息与未匹配的跨会话消息。

## 本地测试

```bash
node --experimental-strip-types --test test/*.test.js
node --experimental-strip-types scripts/eval-style.mjs
node --experimental-strip-types scripts/harness-extension.mjs
```
