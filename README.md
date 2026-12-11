# pi-poke-style

给 [Pi coding agent](https://github.com/earendil-works/pi) 加上接近 [Poke](https://poke.com) 的短信聊天语气：风格注入、跟随用户写法、客服腔检查、终端气泡显示；在**不修改**原版 Telegram 桥接的前提下，尽量把助手最终回复拆成多条气泡。

> 这不是 Poke 官方产品，也不是泄露提示词的原文照搬。风格说明按公开分析与社区复刻思路**自行改写**，身份仍是 Pi 编程助手。

## 兼容性（必读）

| 要求 | 说明 |
| --- | --- |
| Pi | `@earendil-works/pi-coding-agent` **1.9.1+**（依赖 `before_agent_start` 的 `systemPromptOptions.sections` / `forceSystemPrompt` 语义） |
| Telegram | 可选。官方/原版 [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram) **原样安装即可**，**不要**再装本仓库的旧 fork |
| Node | `>= 22.19` |

本扩展与 `pi-telegram` **加载顺序无关**：若对方用 `forceSystemPrompt` 整段替换系统提示，本扩展会把风格块追加进那段强制提示；若尚未强制，则写入 `sections.poke_style`。`/poke off` 在两种顺序下都会去掉风格注入。

## 安装

```bash
pi install /绝对路径/pi-poke-style

# Telegram（可选，装原版，不要替换）
pi install git:github.com/badlogic/pi-telegram
```

单次试用：

```bash
pi -e /绝对路径/pi-poke-style/src/index.ts
```

配置：`~/.pi/agent/poke-style.json`（可用 `pi --agent-dir` 改目录）。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/poke on` | 开启语气层 |
| `/poke off` | 关闭 |
| `/poke status` | 查看状态 |
| `/poke bubbles` | 终端拆气泡 + 启用 Telegram fetch 包装（多气泡） |
| `/poke bubbles off` | 关闭上述二者，并卸掉 fetch 包装 |

## 机制

1. **静态风格** `poke-style.md` + `examples/few-shots.md`（体积已控制，避免每轮塞进过大上下文）
2. **每轮动态**：分析用户最近消息（大小写、emoji、长短、中英文；中文按字计「词」），写入 `sections.poke_style`；若已有 `forceSystemPrompt` 则追加 `<poke_style>…</poke_style>`
3. **回复后 lint**：客服腔、破折号（— / – / ---）、抢先 emoji、长度不匹配等；问题带到下一轮
4. **终端**：`registerMarkdownTransformer` 用 `····` 做视觉分隔（不改会话记录）
5. **Telegram 多气泡（尽力）**：在本扩展内包装 `globalThis.fetch`，只处理发往 `api.telegram.org/bot*/` 且与本轮助手终稿文本一致的 `sendMessage` / `editMessageText`；其余请求原样透传。异常时回退为原请求，避免弄坏 `pi-telegram`

### Telegram 多气泡依赖的原版行为

- **draft 可用**：流式用 `sendMessageDraft`；结束时一次 `sendMessage` 发全文 → 我们把这次 `sendMessage` 拆成多条
- **draft 不可用**：流式 `sendMessage` + `editMessageText`；结束时预览即终稿 → 我们在**终稿文本**那次 `editMessageText` 把预览改成第一条气泡，再补发其余
- **>4096**：原版清预览后分段 `sendMessage` → 我们在匹配到终稿时改写，并吞掉后续残留分段（启发式）

风险：依赖上述调用形态；若上游改发送流程，多气泡可能失效（语气与终端气泡仍可用）。命令回复、错误提示、附件走不同文本/ multipart，不会被拆。无法在本环境用真实 Bot Token 联调。

## 和旧版 integrations/pi-telegram-poke 的关系

0.1.0 曾附带替换用的 `pi-telegram` fork。**0.1.1 起已移除**：请只用原版 `pi-telegram` + 本扩展。fork 仍留在 git 历史中，不再随包发布。

## 本地检查

```bash
cd pi-poke-style
npm test
npm run eval
npm run harness
node --experimental-strip-types scripts/harness-load-order.mjs
```

`eval` 只跑离线 lint 样例，**不能**证明真实模型语气。没有模型 API key / Bot Token 时，无法做真实对话或真实 Telegram 验收。

## 已知限制

- 语气最终仍依赖模型；lint 是下一轮反馈，默认不二次改写
- 终端气泡只是视觉分隔，没有短信延迟
- Telegram 多气泡是 fetch 层尽力而为，不是官方钩子；`/poke bubbles off` 或卸载扩展会恢复原 `fetch`
