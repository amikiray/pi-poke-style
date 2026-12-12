# pi-poke-style

给 [Pi coding agent](https://github.com/earendil-works/pi) 加上接近 [Poke](https://poke.com) 的短信聊天语气：风格注入、跟随用户写法、客服腔检查、终端气泡显示；在**不修改**原版 Telegram 桥接的前提下，尽量把助手最终回复拆成多条气泡。

> 这不是 Poke 官方产品，也不是泄露提示词的原文照搬。风格说明按公开分析与社区复刻思路**自行改写**，身份仍是 Pi 编程助手。
>
> 0.1.6 起人设名为 Perlica，语气规则按 Poke 泄露提示词的结构重新组织（身份、对话规则、语气、格式），文字为自行撰写，未收录原文；Poke 的产品资料、价格、集成和 Apple Messages 专属规则不适用于 Pi，未包含。
>
> 0.1.7 起按《明日方舟：终末地》佩丽卡（Perlica）的角色设定重写人设：身份、性格、说话方式都换成佩丽卡，用户视为管理员；分气泡、纯文本、长度匹配等聊天格式规则保持不变。
>
> 0.1.8 按用户要求调整：保留 0.1.6 的 Poke 风格语气和格式规则，把原版中 Poke 的公司介绍、产品资料那类部分换成佩丽卡（Perlica）的角色设定（身份、性格、工作与世界观），用户视为管理员。原版里放宽拒绝标准的安全规则仍未收录。
>
> 慢轮次先应一声改为：距用户消息到达约 10 秒、模型已经开始调用工具、聊天里还看不到回复文字时，才发一条短气泡。短句改成不声称正在查找的「等我一下」「稍等我一下」（英文用 Give me a sec、One sec）。闲聊里模型顺手读一下说明、随后很快接话的情况，不再先冒出「我查一下」。
>
> 0.1.12 Telegram 慢轮次先应一声：如果这一轮来自 Telegram、模型已经开始调用工具、距用户消息到达已约 3 秒，而聊天里还看不到任何回复文字，就先发一条很短的真实气泡，例如「我去看看」「我查一下」「稍等，我看看」（英文消息用英文短句），每轮最多一条，不提工具。回复来得快、模型没有调用工具、模型已经先显示了文字、这一轮已结束或被中止（包括用户发 stop）、非 Telegram 轮次、`/poke off` 或 `/poke bubbles off` 时都不发。之后仍按 0.1.11 的方式发送各个气泡；应一声本身是普通消息，不发送任何草稿。
>
> 0.1.11 Telegram 草稿模式：去掉了每个气泡前内容为「...」的文字草稿。Telegram 默认的「正在输入」已经有三个动态小点，再加上「...」草稿看起来就是 6 个点。现在每个气泡发出前只等待 0.45 秒（期间不发送任何草稿，也不发空白草稿），然后在草稿里分几步显示这句话的开头，最后发出这条消息；下一个气泡重复这个过程。空白草稿仍会被丢弃，用户发消息时仍不发送任何内容；消息模式不变。
>
> 0.1.10 Telegram 草稿模式：不再发送或转发空白草稿（空白草稿会显示成「Thinking…」占位气泡，0.1.9 里它会一直留在最前面），用户发消息时也不再显示任何气泡。每个气泡发出前，先用普通的文字草稿短暂显示「...」，再在同一个草稿里分几步显示这句话的开头，然后发出这条消息，草稿随之被替换；下一个气泡重复这个过程。生成过程中不再逐字显示草稿。回复结束后开头、气泡之间和结尾都不会留下三个点。不支持草稿的消息模式仍使用原来的「正在输入」提示。
>
> 0.1.9 Telegram 草稿模式：用户消息一到就显示「Thinking…」占位气泡（空白草稿），生成过程中草稿保持这个占位而不逐字显示；每发出一个气泡后，下一个气泡之前再显示一次占位，模拟人工输入前的停顿；回复全部发完后，原版 pi-telegram 用来清空草稿的空白草稿会被丢弃，最后不再留下占位气泡。

> 0.1.16：llblab 默认用 rich 格式（`sendRichMessage` / `sendRichMessageDraft`）发回复。现在扩展拦下这类 rich 出站后，改用普通文字发出：气泡走 `sendMessage`，逐字输入的草稿走 `sendMessageDraft`，和接入 llblab 之前（0.1.11–0.1.12，badlogic/pi-telegram）的发送方式一致。之前那条路用 `sendMessage` 发送且不带 `parse_mode`，文字原样显示。rich 渲染会隐藏 markdown 标记，直接把 markdown 原文交给普通 `sendMessage` 则会把标记显示出来，所以转换时去掉 rich 会渲染掉的格式标记、保留文字：标题、加粗、斜体、删除线、行内代码、链接（显示为「文字 (网址)」）、引用符号，以及代码块前后的围栏行（代码内容保持原样）。列表符号保留。代码块和行内代码里的内容不改写。rich HTML 内容会去掉标签、还原实体。分气泡、每个气泡前 450 ms 停顿再逐字显示、不发空草稿或三点草稿等行为不变。用 blocks 构造的 rich 消息（例如工具活动）和带媒体的 rich 消息不改。不改 llblab 的 `assistant.rendering` 配置，也不改任一桥的源码。

> 0.1.15：从根本上接住 llblab 默认的 rich 投递。`sendRichMessage` / `sendRichMessageDraft` 与 `sendMessage` 一样被拦截：取出 markdown，按武装回复拆成气泡，经共用 `deliverBubbles()` 发出，每条前停 450 ms；气泡本身仍用 `sendRichMessage`，保留用户本会看到的格式。rich 出站也计入慢轮次可见回复并锁定当前 chat。`agent_end` 只清 busy（避免空闲 steer 开出无投递上下文的新轮次），`endTurn` 推迟到 `agent_settled`，以免出站窗口丢掉 active chat。未改渲染配置，也未改任一桥源码。

> 0.1.14：深度 review 修复。中途插话只有在成功 `steer` 之后才 `consume`/neuter，避免“吃掉消息却没交给模型”；`agent_end` 即清除 busy，防止空闲时 steer 开出没有 Telegram 投递上下文的新轮次；编辑消息不再插话；若 getUpdates 绕过 fetch，则从出站 typing/`sendMessage` 锁定当前 chat。`deliverBubbles()` 真正驱动 Telegram 的多气泡发送（草稿揭示仍为可选增强）。未改任一桥源码。

> 0.1.13 起：聊天投递改成**平台无关核心**（`delivery-core.ts`：分气泡、每条前停 450 ms、慢查询短应答）+ **Telegram 适配器**（`platforms/telegram.ts` + `telegram-bubbles-fetch.ts`）。基线是「简单 HTTP 推一条发一条」——不依赖正在输入，也不依赖草稿；Telegram 的草稿逐字显示只是可选增强。兼容主流桥 [@llblab/pi-telegram](https://github.com/llblab/pi-telegram)，并保留对 badlogic/pi-telegram 的 fetch 包装。进行中的同聊天纯文本经 Pi `deliverAs: "steer"` 插入当前对话（**不添加任何 reaction/emoji**）；getUpdates 里标成 bot 消息，或在 llblab update handler 里 `consume`，避免进默认队列重复回答。llblab 官方 Steer 车道仍只由用户 🔥 或菜单选择；扩展侧没有把新消息直接标成 Steer 的公开 API。应答 `sendMessage` 有超时。

## 兼容性（必读）

| 要求 | 说明 |
| --- | --- |
| Pi | `@earendil-works/pi-coding-agent` **1.9.1+**（依赖 `before_agent_start` 的 `systemPromptOptions.sections` / `forceSystemPrompt` 语义） |
| Telegram | 可选。推荐主流维护版 [@llblab/pi-telegram](https://github.com/llblab/pi-telegram)；亦兼容原版 [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram)。都不要改它们的源码 |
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


## 投递核心与平台适配器

| 层 | 路径 | 职责 |
| --- | --- | --- |
| 核心 | `src/delivery-core.ts` | 分气泡、`BUBBLE_PAUSE_MS`（450）、慢轮次应答文案、`deliverBubbles()`（按条 HTTP 发送） |
| 适配边界 | `src/platforms/types.ts` | `ChatPlatformAdapter`：能力声明（drafts / typing）+ `createSink` |
| Telegram | `src/platforms/telegram.ts` + `src/telegram-bubbles-fetch.ts` | 在不修改桥接源码的前提下包装 Bot API；草稿揭示为可选增强 |
| 中途插话 | `src/telegram-steer.ts` + `src/telegram-llblab.ts` | 后台 steer / consume，无 emoji |

以后若接只有 HTTP 推送的聊天软件：实现一个新的 `ChatPlatformAdapter`（`drafts: false`），直接调用 `deliverBubbles` 即可，不必经过 Telegram fetch 包装。

## 机制

1. **静态风格** `poke-style.md` + `examples/few-shots.md`（体积已控制，避免每轮塞进过大上下文）
2. **每轮动态**：分析用户最近消息（大小写、emoji、长短、中英文；中文按字计「词」），写入 `sections.poke_style`；若已有 `forceSystemPrompt` 则追加 `<poke_style>…</poke_style>`
3. **回复后 lint**：客服腔、破折号（— / – / ---）、抢先 emoji、长度不匹配等；问题带到下一轮
4. **终端**：`registerMarkdownTransformer` 用 `····` 做视觉分隔（不改会话记录）
5. **Telegram 慢轮次应答**：通过同一个 fetch 包装观察 `getUpdates` 返回的用户消息（记录聊天和到达时间），在 `before_agent_start` 判断是否为 `[telegram]` 轮次，在 `tool_execution_start` 记录已开始调用工具；满足条件时用底层 fetch 直接 `sendMessage` 一条短气泡，因此不会被当成 pi-telegram 的最终回复或被拆分。pi-telegram 发出的预览、气泡，或本扩展发出的已完成段落和气泡前动画，都视为「已有可见回复」并取消应答；0.1.11 不转发的流式草稿不算可见。`agent_end`、`agent_settled`、出错或中止时取消待发的应答
6. **Telegram 多气泡（尽力）**：在本扩展内包装 `globalThis.fetch`，观察原版 `pi-telegram` 的 Bot API 调用；在合适的时机把终稿改写成 `toBubbles()` 多条发送。异常且尚未发出任何气泡时回退为原请求；一旦已发出气泡，不再回退重发全文

### Telegram 多气泡：哪些情况能拆

对照原版 `pi-telegram` 的发送路径（draft / message 预览 + `agent_end` 收尾）：

| 场景 | 能否拆 | 做法 |
| --- | --- | --- |
| **draft 可用**，终稿 ≤4096 | 能 | 拦截收尾的那次 `sendMessage(全文)`，改写成多条 |
| **draft 不可用**，收尾时还有一次 `editMessageText(全文)` | 能 | 把预览改成第一条气泡，再补发其余 |
| **draft 不可用**，最后一次流式预览已经等于终稿，`finalize` 不再发请求 | 能 | 始终跟踪 message 模式预览；`arm` 时若预览已是终稿则立刻改写；若终稿预览请求在 `arm` 之后才完成，则在其成功返回后改写 |
| **>4096**，draft 模式 | 能 | 按原版 `chunkParagraphs` 的规则预先算出分段，首段 `sendMessage` 与算出的第一段一致时改发气泡，后续分段按顺序逐段吞掉 |
| **>4096**，message 模式，预览已显示终稿前 4096 字（原版 `clearPreview` 不删预览） | 能 | `arm` 时把残留预览改成第一条气泡并补发其余，同时按顺序吞掉分段 `sendMessage`，避免「预览 + 分段」重复 |
| **>4096**，message 模式，预览只显示了部分内容 | 部分 | 首段到达时改发气泡并吞掉后续分段，但那条部分预览会留在气泡上方（无法可靠区分它和之前已送达的消息，因此不删除） |
| 工具调用中间的助手消息 | 能 | 每条助手 `message_end` 都会 `arm`；下一条 `message_start` 触发的中间 `finalize` 按同样规则拆 |
| 单气泡（拆不开） | 不改写 | 原样透传 |
| 错误提示、命令回复、附件 multipart | 不拆 | 文本与终稿不一致或非 JSON `sendMessage`，原样透传 |

### 仍然拆不了 / 依赖上游的地方

- 超过 4096 的分段识别依赖复刻原版 `chunkParagraphs` 的分段规则；原版若改了分段算法，超长回复会退回原版分段（不拆，但不会重复）。终稿含三个及以上连续换行时同样能识别，因为匹配按顺序比对算出的分段，而不依赖子串关系
- 接管超长回复后，只有同一聊天中与「下一段预期分段」完全一致的 `sendMessage` 会被吞掉；命令回复、错误提示等其他消息原样透传。若某条无关消息恰好与下一段分段文本完全相同，理论上会被吞掉
- 依赖原版 `pi-telegram` 上述调用形态；若上游改发送流程，多气泡可能失效（**语气与终端气泡仍可用**）
- 无法在无 Bot Token 的环境做真实 Telegram 联调；本仓库用 mock 复现原版调用序列
- `/poke bubbles off` 或卸载扩展会恢复原 `fetch`

## 和旧版 integrations/pi-telegram-poke 的关系

0.1.0 曾附带替换用的 `pi-telegram` fork。**0.1.1 起已移除**：请只用原版 `pi-telegram` + 本扩展。fork 仍留在 git 历史中，不再随包发布。0.1.2 起补强 message 模式「预览已是终稿」、超长分段与部分发送失败等路径。0.1.3 修复超长回复含连续三个及以上换行时分段无法识别、消息模式下气泡后重复出现原版分段的问题。0.1.4 修复段落超过 8 段且总长不超过 4096 字符的回复被重新合并成一条消息的问题：现在每个段落都单独成一个气泡，只有单段超过长度上限时才会继续拆分。0.1.5 改进草稿模式的流式显示：一段写完、下一段开始后，这一段就作为正式气泡发出，草稿里只显示正在写的那一段，因此回复结束时不会再出现“整段草稿消失、再拆成多个气泡”的跳变。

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
