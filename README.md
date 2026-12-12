# pi-poke-style

给 [Pi coding agent](https://github.com/earendil-works/pi) 加上接近 [Poke](https://poke.com) 的短信聊天语气：风格注入、跟随用户写法、客服腔检查、终端气泡显示；在**不修改** Telegram 桥接源码的前提下，尽量把助手最终回复拆成多条气泡，并在发出前整理中文标点。

> 这不是 Poke 官方产品，也不是泄露提示词的原文照搬。语气规则借用 Poke 的结构思路（身份、对话规则、语气、格式），文字自行撰写，未收录原文。
>
> 对话中的人设是《明日方舟：终末地》的佩丽卡（Perlica），用户视为管理员（Endministrator）。她通过 Pi 工作，仍用 Pi 的工具读写和修改代码，但用户面对的是佩丽卡。

**版本说明**：`package.json` 仍是 `0.1.16`。0.1.16 之后又有若干提交（用户视为管理员、专有名词保留拉丁字母、中文回复用中文标点、发出前改写中文标点、保留 `...` 省略号、慢轮次应答改为约 10 秒和「等我一下」），之后还有中文气泡末尾去掉句号、HTML 模式下保护标签和代码内容，以及进行中的轮次不再把斜杠命令当成插话。下文「当前行为」描述的是包含这些改动在内的现状；文末「历史变更」只作记录，与现状冲突时以「当前行为」为准。

## 当前行为

### 人设与语气

- 人设文本在 `poke-style.md`：佩丽卡的身份、性格、工作与世界观；用户是管理员，用户问自己是谁时回答管理员，描述工作时说的是为用户做的工作。
- 语气：像聪明的朋友发短信，简洁、直接、略带俏皮；跟随用户的大小写、语气和 emoji；不用客服腔，不用「not just X, but Y」，不用破折号 — / –。
- 中文回复用中文标点：，。？！：；、“”‘’（）。代码、命令、路径、网址、版本号和英文句子里的英文标点保留。
- 中文回复里，专有名词按提示中的写法保留拉丁字母，例如 Endfield、Endfield Industries（不要写成「恩菲尔德」「恩菲尔德工业」）；Dijiang 可以写「帝江号」。本来就是中文的名字，如佩丽卡、帝江号、管理员，保持中文。
- 闲聊用纯文本；代码、命令、路径、diff、报错保持原样。闲聊时用空行分隔短想法，每个空行分隔的块之后可能成为一条气泡。
- 以上都是写给模型的要求，最终是否照做取决于模型。只有中文标点和末尾句号会在 Telegram 发出前由扩展再处理一次（见「发出前的文字整理」）。

### 每轮注入与回复后检查

1. **静态风格**：`poke-style.md` + `examples/few-shots.md`。
2. **每轮动态**：在 `before_agent_start` 分析用户最近一条消息（大小写、emoji、长短、中英文；中文按字计「词」；会先去掉 `[telegram]` 前缀），把提示写进 `sections.poke_style`；如果已有 `forceSystemPrompt`，则把同样内容以 `<poke_style>…</poke_style>` 追加到那段强制提示末尾（已有的旧块会先去掉，不会重复）。
3. **Telegram 轮次附加说明**：用户消息以 `[telegram]` 开头时，再附加几条投递说明（用空行分气泡、代码块和列表保持完整、闲聊优先纯文本）。
4. **回复后 lint**：在 `message_end` 检查客服腔（中英文）、拍马屁、破折号（— / – / ---）、用户没用 emoji 时回复先用了 emoji、markdown 标题、短回复里的加粗、用户很短但回复很长等。问题只通过状态栏提示（`poke lint N`），并带到**下一轮**的风格块里反馈给模型；扩展本身不改写回复。代码块里的内容不检查。

### 加载顺序

本扩展与 `pi-telegram` **加载顺序无关**：若对方用 `forceSystemPrompt` 整段替换系统提示（badlogic/pi-telegram 的做法），本扩展会把风格块追加进那段强制提示；若对方只写 `sections`（llblab 0.63.2 默认写 `sections.telegram`）或尚未强制，则写入 `sections.poke_style`。`/poke off` 在两种顺序下都会去掉风格注入。

### 终端显示

`registerMarkdownTransformer` 在 Pi 终端里把助手回复的各段之间插入 `····` 作为视觉分隔，不改会话记录，也没有发送延迟。生成过程中、超过 6000 字符、或含标题且超过 40 行的回复不做分隔。

### 配置

路径：`~/.pi/agent/poke-style.json`。`pi --agent-dir` 或环境变量 `PI_CODING_AGENT_DIR` 改了 agent 目录时，文件在那个目录下。

| 键 | 默认值 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 语气层总开关。`false` 时不注入风格、不做 lint、终端不分隔、卸掉 Telegram fetch 包装（多气泡、慢轮次应答、中途插话、发出前标点整理都随之停用） |
| `terminalBubbles` | `true` | 名字沿用旧版，实际同时控制**终端气泡分隔和 Telegram fetch 包装**。`false` 时这两者都关闭，语气注入仍保留 |
| `rewriteOnSevere` | `false` | 预留字段，目前代码不读取，改成 `true` 也没有效果 |

只在 `session_start` 时读取配置；`/poke` 命令会把改动写回这个文件（以 Tab 缩进的 JSON）。文件不存在或无法解析时使用默认值。

### 命令

| 命令 | 作用 |
| --- | --- |
| `/poke` 或 `/poke status` | 显示语气层开关、气泡开关（终端 + Telegram fetch）和待反馈的 lint 问题数 |
| `/poke on` | 开启语气层（按当前 `terminalBubbles` 决定是否装回 fetch 包装） |
| `/poke off` | 关闭语气层，同时关闭终端分隔和 Telegram fetch 包装 |
| `/poke bubbles` 或 `/poke bubbles on` | 开启终端气泡分隔 + Telegram fetch 包装 |
| `/poke bubbles off` | 关闭上述二者，并卸掉 fetch 包装、恢复原来的 `fetch` |
| 其他参数 | 提示用法：`/poke on\|off\|status\|bubbles\|bubbles off` |

这些命令由扩展注册给 Pi。它们是 Pi 命令，不是 Telegram 桥接自带的命令。

## Telegram 投递（当前行为）

扩展包装 `globalThis.fetch`，观察桥接发出的 Bot API 请求，在不改桥接源码的前提下改写投递。包装只在 `enabled` 和 `terminalBubbles` 都为真时装上。

### 投递核心与平台适配器

| 层 | 路径 | 职责 |
| --- | --- | --- |
| 核心 | `src/delivery-core.ts` | 分气泡、`BUBBLE_PAUSE_MS`（450）、慢轮次应答文案、`deliverBubbles()`（按条 HTTP 发送） |
| 适配边界 | `src/platforms/types.ts` | `ChatPlatformAdapter`：能力声明（drafts / typing）+ `createSink` |
| Telegram | `src/platforms/telegram.ts` + `src/telegram-bubbles-fetch.ts` | 在不修改桥接源码的前提下包装 Bot API；草稿揭示为可选增强 |
| 发出前整理 | `src/punctuation.ts` | 中文标点改写、去掉中文气泡末尾句号 |
| 中途插话 | `src/telegram-steer.ts` + `src/telegram-llblab.ts` | 后台 steer / consume，无 emoji |

### 分气泡

- 按空行分段，每个段落单独成为一个气泡，段落再多也不合并回去。只有单段超过长度上限（Telegram 普通消息 4096，按 UTF-16 计）时才继续拆；超长代码块拆开后每段重新补上同样的围栏和语言标记。
- 代码块整体保留，即使里面有空行。列表项即使中间隔了空行也留在同一个气泡里。
- 拆分结果只有一个气泡时不改写成多条，按原方式发送；草稿模式下仍会先停顿、逐字显示，文字整理照常进行。

**草稿模式**（桥接用 `sendMessageDraft` 或 llblab 的 `sendRichMessageDraft` 显示草稿，llblab 默认 `draftPreviews: true`）：

- 桥接的流式草稿不转发给 Telegram，正在写的那一段不会逐字显示。
- 草稿模式下，一段写完、下一段开始后，这一段就作为正式气泡发出；代码块未闭合、或列表后面的内容还可能是列表项时，不提前发出。
- 每个气泡发出前：先等 450 ms（这期间不发任何草稿，只看得到 Telegram 默认的「正在输入」动画点），再在草稿里分最多 3 步显示这条气泡的开头（每步间隔 110 ms），然后用 `sendMessage` 发出这条气泡。下一个气泡重复这个过程。
- 单气泡回复同样先等 450 ms，再逐字显示，然后发出。
- 从不发送或转发空白草稿（会显示成「Thinking…」占位），也不发送内容为「...」或「…」的草稿。用户消息到达时不发送任何内容，回复结束后也不会留下占位。

**消息模式**（没有草稿，用消息预览）：

- 多气泡时，第一条气泡通过编辑已有预览显示，其余气泡经共用核心发出：每条前等 450 ms，并发送「正在输入」动作，不用草稿。
- 从没出现过草稿的聊天里，单气泡回复直接原样发出，不等待，也不做动画。

### llblab 的 rich 投递改为普通文字

llblab 默认 `assistant.rendering: "rich"`，用 `sendRichMessage` / `sendRichMessageDraft` 发回复。扩展拦下这类 rich 出站后改用普通文字：气泡走 `sendMessage`，逐字显示的草稿走 `sendMessageDraft`，都不带 `parse_mode`。

- 转换时去掉 rich 渲染本来会隐藏的格式标记，保留文字：标题、加粗、斜体、删除线、行内代码的反引号、链接（显示为「文字 (网址)」）、引用符号，以及代码块前后的围栏行（代码内容保持原样）。列表符号保留。代码块和行内代码里的内容不改写。
- rich HTML 内容会去掉标签、还原实体。
- 其他字段（话题、回复参数、键盘、链接预览）保留。
- 用 blocks 构造的 rich 消息（例如工具活动）不改，原样转发。
- 不改 llblab 的 `assistant.rendering` 配置。

### 发出前的文字整理

只要 fetch 包装装着，所有经 `globalThis.fetch` 发出的 JSON 文本请求都会经过整理，不只是拆出来的气泡。桥接如果改用绕过 `fetch` 的传输，这些请求不会被整理。

**中文标点改写**（作用于 `sendMessage`、`sendMessageDraft`、`editMessageText`）：

- 只处理含汉字的文字；纯英文不改。
- `,` → `，`，`.` → `。`，`?` → `？`，`!` → `！`，`:` → `：`，`;` → `；`，`(` `)` → `（` `）`；直引号 `"` 交替换成 `“` `”`，`'` 换成 `‘` `’`（英文单词中间的撇号如 `don't` 保留）。
- 不改：代码块、行内代码、`http(s)://` 和 `www.` 网址、HTML 标签和实体，以及 `<code>`、`<pre>` 里的内容；数字之间的 `.` `,` `:`（小数、千分位、时间）；ASCII 字母或数字之间的 `.`（文件名、域名）。
- 用点写的省略号 `...`（以及更多连续的点）保持原样，不换成 `。`。

**去掉中文气泡末尾的句号**（作用于已完成的 `sendMessage`、`editMessageText`）：

- 含汉字的文字，如果末尾是一个 `。` 或 ASCII `.`，去掉这一个句号。
- 句号后面跟着收尾引号或括号（如 `”` `’` `」` `』` `）` `)` `]` `】` `》` `〉`）或 emoji 时，也会去掉这个句号，例如「他说：“笑吧。”」→「他说：“笑吧”」，「笑吧。😊」→「笑吧😊」。
- 保留末尾的 `？` `！` `...` `……`。句号前面也是 `。` 或 `.` 时不删。
- 气泡中间分隔句子的句号保留，例如「反正菜单我已经记下了。这笔账晚点算。」→「反正菜单我已经记下了。这笔账晚点算」。
- 纯英文不处理；行内代码里的句号、整条都是代码块的消息不处理。
- 草稿是气泡的前缀，草稿末尾的句号可能其实在气泡中间，所以 `sendMessageDraft` 本身不去句号。逐字显示的草稿取自已经去掉句号的气泡，因此动画里也不会先露出这个句号。
- 顺序：先做 rich 转普通文字（如适用），再改写中文标点，最后去末尾句号。

### 慢轮次先应一声

Telegram 轮次同时满足以下条件时，发一条很短的真实消息：

- 这一轮来自 Telegram（用户消息以 `[telegram]` 开头）；
- 模型已经开始调用工具；
- 距用户消息到达（在 `getUpdates` 返回中被看到的时间）已约 **10 秒**；
- 聊天里还看不到任何回复文字。

短句是表示稍等、不声称正在查找的「**等我一下**」「**稍等我一下**」；用户消息只有拉丁字母、没有汉字时用 “Give me a sec”、“One sec”。连续两次不会用同一句。每轮最多一条，不提工具。这是普通消息，不是草稿。

以下情况不发：回复来得快；模型没有调用工具；已经显示了回复文字（桥接的预览或消息、本扩展提前发出的段落、气泡前的动画）；这一轮已结束或被中止，或助手消息出错/被中止；用户发了 stop；非 Telegram 轮次；`/poke off` 或 `/poke bubbles off`。之后各气泡仍按上面的方式发送。

应答的 `sendMessage` 最多等 8 秒；如果应答还在发送中，后续回复最多等它 8 秒，保证顺序。

如果这一轮开始时没在 `getUpdates` 里看到用户消息（例如桥接的轮询绕过了 `fetch`），就无法知道消息到达时间和用户原文，这一轮不发应答。

### 中途插话

Telegram 轮次进行中，同一私聊里新来的纯文本消息，会通过 Pi 的 `sendUserMessage(..., { deliverAs: "steer" })` 插入当前对话，**不加任何 reaction 或 emoji**。

- 经 `getUpdates` 看到的消息：插入成功后，把这条消息标成 bot 发出，桥接就不会再排队重复回答。
- llblab 的 update handler：插入成功后返回 `consume`，避免进入 llblab 默认队列。llblab 用绕过 `fetch` 的传输轮询时，这条路也能处理插话。
- 只有插入成功才会拦截原消息；插入失败或当前没有进行中的 Telegram 轮次时，消息留给桥接按原方式处理。
- 不插话：编辑过的消息、带媒体的消息、其他聊天或群聊的消息、`stop`，以及所有以 `/` 开头的消息（包括 `/new`、`/continue` 和带 `@机器人名` 的命令）。`getUpdates` 和 llblab 的 update handler 都这样处理。
- `agent_end` 之后不再插话，之后到的消息交回桥接排队。
- llblab 自己的 Steer 车道仍只由用户 🔥 或菜单选择；这里的插话不经过那条车道。

### badlogic/pi-telegram 的发送路径：哪些情况能拆

下表对照 badlogic/pi-telegram 0.1.0 的发送方式（draft / message 预览 + `agent_end` 收尾）。llblab 默认走上面的 rich 路径。

| 场景 | 能否拆 | 做法 |
| --- | --- | --- |
| **draft 可用**，终稿 ≤4096 | 能 | 拦截收尾的那次 `sendMessage(全文)`，改写成多条 |
| **draft 不可用**，收尾时还有一次 `editMessageText(全文)` | 能 | 把预览改成第一条气泡，再补发其余 |
| **draft 不可用**，最后一次流式预览已经等于终稿，`finalize` 不再发请求 | 能 | 始终跟踪 message 模式预览；`arm` 时若预览已是终稿则立刻改写；若终稿预览请求在 `arm` 之后才完成，则在其成功返回后改写 |
| **>4096**，draft 模式 | 能 | 按 badlogic `chunkParagraphs` 的规则预先算出分段，首段 `sendMessage` 与算出的第一段一致时改发气泡，后续分段按顺序逐段吞掉 |
| **>4096**，message 模式，预览已显示终稿前 4096 字（`clearPreview` 不删预览） | 能 | `arm` 时把残留预览改成第一条气泡并补发其余，同时按顺序吞掉分段 `sendMessage`，避免「预览 + 分段」重复 |
| **>4096**，message 模式，预览只显示了部分内容 | 部分 | 首段到达时改发气泡并吞掉后续分段，但那条部分预览会留在气泡上方（无法可靠区分它和之前已送达的消息，因此不删除） |
| 工具调用中间的助手消息 | 能 | 每条助手 `message_end` 都会 `arm`；下一条 `message_start` 触发的中间 `finalize` 按同样规则拆 |
| 单气泡（拆不开） | 不拆 | 不改写成多条。草稿模式下仍先停顿、逐字显示，再发出；消息模式直接发出 |
| 错误提示、命令回复、附件 multipart | 不拆 | 文本与终稿不一致或非 JSON `sendMessage`，原样透传 |

异常且尚未发出任何气泡时回退为原请求；一旦已发出气泡，不再回退重发全文。

## 兼容性（必读）

| 要求 | 说明 |
| --- | --- |
| Pi | `@earendil-works/pi-coding-agent` **1.9.1+**（依赖 `before_agent_start` 的 `systemPromptOptions.sections` / `forceSystemPrompt` 语义） |
| Telegram | 可选。推荐主流维护版 [@llblab/pi-telegram](https://github.com/llblab/pi-telegram)（当前线上使用 0.63.2）；亦兼容原版 [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram)。都不要改它们的源码 |
| Node | `>= 22.19` |

## 安装

```bash
pi install /绝对路径/pi-poke-style

# Telegram（可选，推荐 llblab，装原版，不要替换）
pi install npm:@llblab/pi-telegram
# 或：pi install git:github.com/llblab/pi-telegram

# 也可以用 badlogic 原版
# pi install git:github.com/badlogic/pi-telegram
```

单次试用：

```bash
pi -e /绝对路径/pi-poke-style/src/index.ts
```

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

- 语气、中文标点和专有名词写法最终仍依赖模型；发出前的标点整理只作用于经 `fetch` 发出的 Telegram 文本，终端里看到的回复不会被整理。lint 是下一轮反馈，不二次改写。
- 中文标点改写会跳过 HTML 标签、属性、实体，以及 `<code>`、`<pre>` 里的内容，所以 `assistant.rendering` 为 `"html"` 时不会改坏标签。句末句号若在收尾标签之前，例如「笑吧。</b>」，也会去掉。
- 终端气泡只是视觉分隔，没有短信延迟。
- Telegram 多气泡是 fetch 层尽力而为，不是官方钩子；`/poke bubbles off`、`/poke off` 或卸载扩展会恢复原 `fetch`。
- 超过 4096 的分段识别依赖复刻 badlogic `chunkParagraphs` 的分段规则；上游若改了分段算法，超长回复会退回原版分段（不拆，但不会重复）。终稿含三个及以上连续换行时同样能识别，因为匹配按顺序比对算出的分段，而不依赖子串关系。llblab rich 模式的超长回复以 32768 字符为界，后续分段按「是终稿的子串」判断是否吞掉。
- 接管超长回复后，只有同一聊天中与「下一段预期分段」完全一致的 `sendMessage` 会被吞掉；命令回复、错误提示等其他消息原样透传。若某条无关消息恰好与下一段分段文本完全相同，理论上会被吞掉。
- 依赖桥接的调用形态；若上游改发送流程，多气泡可能失效（**语气与终端气泡仍可用**）。
- 无法在无 Bot Token 的环境做真实 Telegram 联调；本仓库用 mock 复现调用序列。

## 和旧版 integrations/pi-telegram-poke 的关系

0.1.0 曾附带替换用的 `pi-telegram` fork。**0.1.1 起已移除**：请只用原版桥接 + 本扩展。fork 仍留在 git 历史中，不再随包发布。

## 历史变更（仅作记录）

以下按版本记录当时的改动。其中草稿样式、慢轮次应答的等待时间和短句已被后来的版本取代，**当前行为见上文**。

- **0.1.2** 补强 message 模式「预览已是终稿」、超长分段与部分发送失败等路径。
- **0.1.3** 修复超长回复含连续三个及以上换行时分段无法识别、消息模式下气泡后重复出现原版分段的问题。
- **0.1.4** 修复段落超过 8 段且总长不超过 4096 字符的回复被重新合并成一条消息的问题：现在每个段落都单独成一个气泡，只有单段超过长度上限时才会继续拆分。
- **0.1.5**（草稿里显示正在写的那一段，这一点后来已改为不转发流式草稿）改进草稿模式的流式显示：一段写完、下一段开始后，这一段就作为正式气泡发出，草稿里只显示正在写的那一段，因此回复结束时不会再出现“整段草稿消失、再拆成多个气泡”的跳变。
- **0.1.6** 人设名为 Perlica，语气规则按 Poke 泄露提示词的结构重新组织，文字为自行撰写，未收录原文；Poke 的产品资料、价格、集成和 Apple Messages 专属规则不适用于 Pi，未包含。
- **0.1.7** 按《明日方舟：终末地》佩丽卡（Perlica）的角色设定重写人设，用户视为管理员。
- **0.1.8** 保留 0.1.6 的 Poke 风格语气和格式规则，把原版中 Poke 的公司介绍、产品资料那类部分换成佩丽卡的角色设定，用户视为管理员。原版里放宽拒绝标准的安全规则仍未收录。
- **0.1.9**（已被取代）草稿模式：用户消息一到就显示「Thinking…」占位气泡（空白草稿），每个气泡之前再显示一次占位；回复发完后丢弃清空用的空白草稿。
- **0.1.10**（已被取代）草稿模式：不再发送或转发空白草稿；每个气泡发出前先短暂显示「...」文字草稿，再逐字显示开头。
- **0.1.11** 去掉内容为「...」的文字草稿（和默认动画点叠在一起像 6 个点）。现在每个气泡发出前只等待 0.45 秒，然后在草稿里分几步显示这句话的开头，最后发出这条消息。
- **0.1.12**（等待时间和短句已被取代）Telegram 慢轮次先应一声：当时是距用户消息到达约 3 秒、模型已调用工具且没有可见回复时，发「我去看看」「我查一下」「稍等，我看看」之类的短句。现在的条件、等待时间和短句见「慢轮次先应一声」。
- **0.1.13** 聊天投递改成平台无关核心（`delivery-core.ts`）+ Telegram 适配器。兼容 llblab，并保留对 badlogic/pi-telegram 的 fetch 包装。进行中的同聊天纯文本经 Pi `deliverAs: "steer"` 插入当前对话，不添加 reaction/emoji。应答 `sendMessage` 有超时。
- **0.1.14** 中途插话只有在成功 `steer` 之后才拦截原消息；`agent_end` 即清除 busy；编辑消息不再插话；若 `getUpdates` 绕过 fetch，则从出站 typing/`sendMessage` 锁定当前 chat。`deliverBubbles()` 真正驱动 Telegram 的多气泡发送。
- **0.1.15** 开始拦截 llblab 的 `sendRichMessage` / `sendRichMessageDraft` 并拆成气泡；当时气泡仍用 `sendRichMessage` 发出，保留格式。`agent_end` 只清 busy，投递状态到 `agent_settled` 才结束。
- **0.1.16** llblab 的 rich 出站改为普通文字发出（`sendMessage` / `sendMessageDraft`），并去掉 rich 会渲染掉的格式标记。
- **0.1.16 之后（未升版本号）** 用户视为管理员；专有名词如 Endfield 保留拉丁字母；提示中要求中文回复用中文标点；发出前把中文文字里的英文标点改成中文标点，`...` 省略号保持原样；慢轮次应答改为约 10 秒，短句改为「等我一下」「稍等我一下」。
- **0.1.16 之后（续）** 中文气泡末尾去掉一个句号；HTML 模式下不改写标签、属性和 `<code>`、`<pre>` 里的内容；进行中的轮次经 `getUpdates` 看到的斜杠命令不再当成插话。
