# pi-poke-style

给 [Pi coding agent](https://github.com/earendil-works/pi) 加上接近 [Poke](https://poke.com) 的短信聊天语气：风格注入、跟随用户写法、客服腔检查、终端气泡显示；可选 Telegram 多气泡发送。

> 这不是 Poke 官方产品，也不是泄露提示词的原文照搬。风格说明是按公开分析与社区复刻思路**自行改写**的，身份仍是 Pi 编程助手。

## 装什么

| 包 | 作用 |
| --- | --- |
| 本包 `pi-poke-style` | 语气层：提示词注入、lint 反馈、`/poke` 开关、终端视觉拆气泡 |
| `integrations/pi-telegram-poke` | Telegram 发送层：在 [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram) 上改成真正的多条气泡发送 |

## 安装

需要已安装 Pi（`@earendil-works/pi-coding-agent`）。

```bash
# 语气扩展（推荐用本地路径）
pi install /绝对路径/pi-poke-style

# 若要 Telegram 多气泡，装配套桥接，并**不要同时**装原版 pi-telegram
pi install /绝对路径/pi-poke-style/integrations/pi-telegram-poke
```

单次试用：

```bash
pi -e /绝对路径/pi-poke-style/src/index.ts
```

配置会写到 `~/.pi/agent/poke-style.json`（可用 `pi --agent-dir` 改目录）。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/poke on` | 开启语气层 |
| `/poke off` | 关闭 |
| `/poke status` | 查看状态 |
| `/poke bubbles` | 终端显示拆气泡 |
| `/poke bubbles off` | 关闭终端拆气泡 |

Telegram 配套桥接沿用原版命令：`/telegram-setup`、`/telegram-connect`、`/telegram-disconnect`、`/telegram-status`。

## 机制（不只是一段提示词）

1. **静态风格** `poke-style.md` + `examples/few-shots.md`
2. **每轮动态**：用代码分析用户最近消息（小写、emoji、长短、中英文），写入 `systemPromptOptions.sections.poke_style`
3. **回复后 lint**：客服腔、破折号、抢先 emoji、长度不匹配、短回复里的标题/加粗；问题带到下一轮提醒模型改正
4. **终端**：`registerMarkdownTransformer` 把空行段落显示成气泡分隔（只改显示，不改会话记录）
5. **Telegram**：配套桥接按空行切段、代码块保持完整、逐条 `sendMessage`，中间插入 typing

## 和 “pi telegram” 怎么配合

社区里叫 “pi telegram” 的桥接有多个。本包以 **Pi 作者维护的** [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram) 为主目标（命令是 `/telegram-*`，配置在 `~/.pi/agent/telegram.json`）。

其他常见桥接：

- [@jetmiky/pigram](https://github.com/jetmiky/pigram) — npm 上较完整的会话内桥接，流式预览后通常收成**一条**消息
- [@artyomspace/pi-telegram-connect](https://github.com/artyom-ivanov/pi-telegram-connect) — 用 `editMessageText` 流式编辑**同一条**消息
- [pi-braid-telegram](https://pi.dev/packages/pi-braid-telegram) — 工具型 `telegram_send`，偏 braid 工作流

**限制：** 原版 `pi-telegram` / pigram / pi-telegram-connect **没有**给第三方扩展的“发送前拆气泡”钩子；短回复一般是一条消息（或流式编辑同一条）。所以：

- 只装 `pi-poke-style`：任意 Telegram 桥接都能吃到语气与 lint；模型仍会被要求用空行分段，但桥接未必拆开发
- 要**真的连发多条气泡**：安装本仓库的 `integrations/pi-telegram-poke`，**替代**原版 `pi-telegram`（二者不要一起开）

## 本地检查

```bash
cd pi-poke-style
npm test
npm run eval
```

没有模型 API key 时，无法用 `pi -p` 做真实对话验收；单元测试覆盖分析、lint、拆气泡、mock Telegram 发送。

## 已知限制

- 语气最终仍依赖模型听话程度；lint 是下一轮反馈，不是硬拦截（默认不二次改写）
- 终端拆气泡只是视觉分隔符 `····`，不能模拟短信延迟
- `pi-telegram-poke` 基于 `badlogic/pi-telegram` 的 delivery 补丁，上游大改时可能要重合
- 不要向真实 Telegram 账号做自动化发送测试（本仓库测试全部用 mock）

## 参考实现

- [byigitt/poke-in-discord](https://github.com/byigitt/poke-in-discord) 的分段发送
- Pi 扩展：`before_agent_start` sections、`message_end`、`registerMarkdownTransformer`
- 社区 tone 扩展思路：homie / mumble / pi-legible（本包默认不做二次模型改写）
