# `pi-poke-style` 全模块深度审计与架构加固规格书

> **文档状态**：定稿（与本轮工程落地同步执行）  
> **审计覆盖**：`src/` 全部 46 个 TypeScript 模块（~21.2k 行）与 `scripts/wechat-suggest.mjs`  
> **运行基线**：Node.js `>= 22.19.0`（`--experimental-strip-types`），保持 `package.json` 全部公共导出（`.`、`./control`、`./bubbles`、`./punctuation`、`./envelope`、`./wechat-suggest`）及既有 217 项测试 100% 向后兼容。

---

## 1. 总览与根因归类

本次按 6 个职责模块（**A 核心扩展与控制面 / B 语感与文本管线 / C 代理与投递内核 / D Telegram / E OneBot & WeChat 桥接 / F WeChat Reply-Suggest**）进行逐行审计与实证复现，共定位 **13 项 P0 级严重缺陷**、**37 项 P1 级功能/不变量缺陷** 与 **若干高杠杆架构坏味道**。

这些缺陷并非孤立偶发，而是集中暴露出 5 类系统性根因：

| 根因类别 | 典型表现 | 架构级根治方向 |
| --- | --- | --- |
| **1. 共享可变闭包状态跨轮次/跨安装串扰** | `fetch-proxy`/`websocket-proxy` 重装无限递归；`lastTurnGroupId` 残留击穿隐私防火墙；`armed`/`turnActive` 跨轮次污染；`applyingInternalSwitch` 布尔锁竞态 | 改为不可变单次捕获（per-install `prev`）、单调代际号（`turnSeq` / `preemptionEpoch` / `internalSwitchDepth`）、每轮独立上下文对象与队列串行化 |
| **2. 解析器边界不严密** | `envelope.ts` 过早按 `:` 切分导致 `from-thread:` 死码与 `USER.md` 越权；`scanCodeSpans` 未闭合 `<code>` 吞到 EOF；`CQ_TAG_RE` 指数回溯 ReDoS；`richHtmlToPlainText` 非法码点崩溃；`LEADING_PREFIX_RE` 吞掉 `1.5倍速`/`3:30见` | 严格区分定界符优先级、消除 `$` 兜底吞尾、线性时间正则、单遍码点校验、UTF-16 代理对安全切分 |
| **3. 事务提交与副作用时序倒置** | `draftSuggestions` 拟稿期提前写主干并轮转 JSONL；`patchConfig` 写盘前先改内存；`flushPendingBurst` 发首条后抛错导致无限刷屏；`streamingBubbles` 单 `\n` 误提交 | 遵循 **先落盘/确认、后改内存/提交主干** 与 **严格单调前缀** 不变量，拟稿与提交彻底解耦 |
| **4. 跨模块/跨平台复制粘贴导致行为漂移** | Live vs Offline `patchPokeConfig` 行为分裂；Telegram/OneBot/WeChat 三套 `AckTracker` + 全局事件注册表 + 超时等待各自漂移；`OneBot` WS/HTTP 双通道漂移 | 抽取单一真源纯函数与共享原语（`applyPokeConfigPatch`、`atomicWriteFile`、`createGlobalEventRegistry`、`awaitWithTimeout`、`toOneBotNumericOrStringId`、`transformTelegramBody`） |
| **5. 异常兜底过宽或资源清理遗漏** | `Telegram handleFetch` 全局 `try/catch` 污染 `getUpdates` 并盲目重试；`OneBot uninstall()` 永久挂起 Pending Promise；`awaitSettled()` 每次泄漏 8s ref 定时器；`promptWithTimeout` 未等 `abort()` 结算 | 收窄 `try/catch` 作用范围、所有挂起 Promise 必有终态结算、所有定时器可取消或 `.unref()` |

---

## 2. 模块级规格与设计方案

### 2.1 Spec 1 — 信封解析、隐私防火墙与文本/语感管线（Module B）

涉及文件：`src/envelope.ts`、`src/markdown-spans.ts`、`src/bubbles.ts`、`src/punctuation.ts`、`src/lint.ts`、`src/analyze.ts`、`src/style.ts`、`src/display.ts`

#### 不变量与契约
1. **隐私防火墙单向严格（Fail-Closed）**
   - `parseWeChatEnvelopeRoute` 与 `parseWebEnvelopeRoute`：
     - 当属性段包含 `|` 或 `=` 时，仅按 `|`（及非键值段按 `[|;,]`）切分，**绝不对 `from-thread:...` 或 `key=value` 的 value 内部按 `:` 切分**；仅在无 `|`/`=` 的简写头（如 `[wechat:private:alice]`）中按 `:` 切分。
     - 先过滤 `/^from-thread:/i` 再消费裸 token，避免 `from-thread` 污染 `alias`/`threadId` 或其内部 `:owner`/`:private` 伪造主人身份。
     - 已识别为 `group` 的聊天**不可**被后续裸 `private` token 降级。
   - `parseOneBotEnvelopeRoute`：对 `v` 与裸 `token` 统一 `.toLowerCase()` 后再比对 `"group"` / `"private"`；一旦存在 `groupId`，强制 `chatType = "group"`。
   - `GROUP_OR_GUEST_TRAILER_RE`：仅在未通过头部明确声明 `private`/`owner` 时作为尾部元数据启发式生效，防止用户正文引用 `\n\n[group]` 误翻群聊状态。
2. **时间解析可靠且不可伪造**
   - `extractPromptTime` 全局匹配 `[time]` 块并取**最后一个**（或在最后一个 `FOLDED_CURRENT_RE` 之后），校验 `0 <= hour <= 23`、`0 <= minute <= 59`、公历年月日往返一致（拒绝 `2026-99-99`）以及 IANA 时区合法性。
3. **流式气泡前缀单调性 & 换行规范化**
   - `streamingBubbles`：仅当末尾存在真正空行（`lines.length - end >= 2`）时 `trailingBlank = true`，消除单个 `\n` 触发的过早提交。
   - `toBubbles` 与 `streamingBubbles` 统一在入口执行 `\r\n` → `\n` 规范化，确保两者输出逐字节一致。
   - `formatTerminalBubbles` 传入 `limit: Number.POSITIVE_INFINITY`，不再在 4096 处硬拆 6000 字以内的 TUI 内容；`hardSplit` 当 `overhead >= limit` 时退回纯文本安全切分；`display.ts` 对 `stripFencedCode(markdown)` 检测 Markdown 标题，避免代码块内 `# 注释` 误关气泡格式。
4. **代码/URL/HTML 保护与清洗零泄漏**
   - `scanCodeSpans`：HTML `<code>`/`<pre>` 使用 sticky 正则 `/<(pre|code)\b[^>]*>[\s\S]*?<\/\1\s*>/iy`，**强制要求闭合标签**，消除未闭合标签吞到 EOF 导致 `<think>`/`<scoped_memory>` 泄漏、Lint 失效与 $O(N^2)$ `slice`。
   - `sanitizeOutboundReply`：
     - 先剥离顶层（非围栏内）`<think>...</think>`（即使内部含未闭合 ` ``` ` / `<code>` 也不得吞噬 `</think>` 及后续正文）；
     - 新增 `UNCLOSED_MEMORY_DUMP_RE`，阻断流式未闭合 `<scoped_memory>`/`<chat_memory>` 泄出正文；
     - 在非代码区剥离孤立 `</think>` / `</thinking>` 闭合标签。
   - `protectCodeAndUrls`：
     - URL 正则排除 CJK 字符与中文标点，并剥离尾部孤立英文句末标点 `[.,!?;:]`；
     - HTML 标签正则限定单行合法标签语法 `/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^>\n\uE000\uE001]*)?\/?>/g`；
     - 占位符改用 `\uE000${n}_${idx}\uE001`，消除对 `convertMarks` 冒号规则的隐式耦合。
5. **中文标点与热路径合并**
   - `normalizeChinesePunctuation`：保护 Markdown 链接 `[text](url)` 的括号、有序列表行首 `1. `、路径/隐藏文件 `.env`/`./src` 与 `host:port`（`localhost:3000`）；`convertQuotes` 正确识别英文所有格 `users'` 并在弯引号/段落边界同步状态。
   - 新增单遍 `transformTelegramBody(method, body, { normalizePunctuation })`（解析并序列化 JSON 仅 1 次，同时识别 `\u003c` 转义的 `<`），供 Telegram 投递热路径调用，保留旧导出函数向后兼容。
6. **Lint、分析与 Emoji 准确性**
   - `EMOJI_SEQ_RE` 与 `isTrailingDecor` 补齐国旗（`\p{Regional_Indicator}{2}`）与键帽（`[0-9#*]\uFE0F?\u20E3`）。
   - `lintReply`：`casual_semicolon` 同时检测 ASCII `;` 与全角 `；`；`STALE_ROLEPLAY_NAWOZOU_RE` 支持多行/多气泡末尾 `(?:$|\n)`；`userCjk` 按片段用 `|` 分隔避免跨轮伪匹配；复用单遍 `scanCodeSpans` 结果。
   - `analyzeUserStyle`：基于 `stripAllCodeAndUrls` 计算拉丁/小写/长度，并对中文主导混排采用一致的 `isShort` 阈值。
   - `platformDeliveryNotes`：对所有 4 个平台统一尊重 `bubblesEnabled === false`。

---

### 2.2 Spec 2 — 核心扩展、配置、控制面、模型路由、人格与记忆（Module A）

涉及文件：`src/index.ts`、`src/config.ts`、`src/control.ts`、`src/models.ts`、`src/personas.ts`、`src/memory.ts`、`src/registry.ts`

#### 不变量与契约
1. **统一配置变更内核（Single Source of Truth）**
   - 在 `src/config.ts` 中抽取：
     - `atomicWriteFile(filePath, content, mode?)`（统一替代 4 处手写 tmp+rename）
     - `applyPokeConfigPatch(current, patch, targetScope?)`（Live `index.ts` 与 Offline `control.ts` 共用，显式忽略 `undefined` 全局字段，统一处理作用域合并/删除）
   - `resolveAgentDir` 使用 `path.resolve(...)` 规范化路径，保证跨调用缓存/写锁/注册表键一致。
   - `normalizeLoadedConfig` 与 `normalizeScopeOverride` 对顶层及作用域 `persona` 统一 trim、映射禁用词（`none`/`off`/`default`/`""` → `null`）并规范化小写 ID。
   - `loadConfigSync` 在 `catch` 分支写入缓存时补齐 `ino` 与 `ctimeMs`，消除配置文件损坏时的热路径 100% 缓存穿透。
   - `canPlatformBeActiveInAnyScope` 仅对 `*` 后缀执行前缀匹配，并通过 `resolveEffectivePokeConfig` 评估多级通配继承。
   - `hasRuntimeTransportConfigChanged` 仅比较 `scopes` 中与传输相关的布尔字段，修改无关作用域的 `persona`/`model` 不再触发运行时重载。
2. **`src/index.ts` 生命周期与命令加固**
   - `before_agent_start` 在任何早退（`!options` / `!turnConfig.enabled`）**之前**即计算并更新 `lastTurnGroupId`、`lastTurnPlatform`、`lastUserFeatures`，根除群聊 `USER.md` 防火墙击穿与跨平台 arm 泄漏；当 `!turnConfig.enabled` 时对称剥离 `event.systemPrompt`。
   - `moduleEntry.patchConfig` 先 `await saveConfigUnlocked(nextConfig, ...)` 成功后再覆盖内存 `config`；若 `activeBusyPlatform !== undefined`，仅置 `pendingRuntimeRefresh = true`，推迟至 `endAllTurns()` / `agent_settled` 执行（同时绝不在活跃轮次中覆盖 `activeTurnConfig`）。
   - 移除模块顶层无条件的 `onebotCtrl.install(); wechatCtrl.install();`，改为在非 `disableTransportInstall` / 非 `shadowMode` 首次加载配置后通过 `refreshConfigFromDisk()` → `refreshRuntime()` 按需安装。
   - 匿名工具调用改用单调递增 `++anonAckSeq`；每轮每步增加 `stepIntermediateHandled` 守卫，防止 `toolcall_start` 与 `message_end(toolUse)` 重复 `arm()` 或重复 `suppressIntermediate()`。
   - `/poke memory clear <target>` 严格白名单校验（仅允许 `""`/`all`/`user`/`memory`/`persona`），拒绝拼写错误以免误删全量记忆；修复 `/poke memory del` 的 `--persona`/`--user`/空查询解析与 `remember_chat_fact` 删除委托；统一 4 个平台开关命令（用 `Map`/`Object.hasOwn` 防原型链污染）；修复 `/poke progress --scope <k>` 翻转目标作用域有效值及 `extractFlagOption` 邻接 flag 解析。
3. **控制面与注册表修复（`control.ts`、`registry.ts`）**
   - `switchModel` 更新全局 `personaModels` 时不再传递 `scope: targetScope`，并在有 Live 实例时结合 Live 可用模型列表校验；`getControlSnapshot` 将 `"global"` 归一化为 `"local:default"`；`deletePersona` 在 `res.deleted` 时始终刷新所有模块人格作用域；`normalizeOfflineExternalModuleConfig` 保留未知配置字段；`coerceClampedIntField` 拒绝纯空白字符串与非标量。
   - `registerStyleModule` 注销时若清空了无作用域槽位，自动回填另一个存活的同 ID 作用域实例。
4. **模型路由器并发与状态机加固（`models.ts`）**
   - `resolveModelFromAvailable` 对精确字面 ID 匹配（如 `ollama/qwen3:max`）不附带从 ID 后缀拆出的虚假 `thinking`。
   - 用引用计数 `internalSwitchDepth` 替代单布尔 `applyingInternalSwitch`，并对 `switchGlobalModel` / `ensureTurnModel` 做异步串行排队。
   - `overrideActive === true` 期间执行无 `:thinking` 的 `switchGlobalModel` 时保留 `baseline.thinking` 而不将临时人格 thinking 写回 `settings.json`。
   - 引入 `baselinePendingApply` 标志，防止后续覆盖失败时丢弃已变更的磁盘/暂存全局基准；统一使用 `getCurrentModel(ctx)`。
5. **人格与记忆文件安全（`personas.ts`、`memory.ts`）**
   - `personas.ts`：前置元数据闭合匹配 `/\n---[ \t]*(?:\n|$)/`（兼容空 frontmatter，拒绝 `\n----`）；`resolvePersona` 优先按 `<id>.md` 直查避免全目录扫描；`upsertUserPersona` / `deleteUserPersona` 清理同 `id` 重复文件。
   - `memory.ts`：缓存校验加入 `(ino, ctimeMs, mtimeMs, size)`；写盘使用原子 `tmp + rename`；统一跳过 `/^#{1,6}\s+/` 多级标题；`TAG_SANITIZE_RE` 补全 `think`/`thinking`/`historical_evidence`/`transcript_data`。

---

### 2.3 Spec 3 — 安全全局代理与统一投递内核（Module C）

涉及文件：`src/proxies/fetch-proxy.ts`、`src/proxies/websocket-proxy.ts`、`src/delivery-core.ts`、`src/platforms/{types,telegram,onebot,wechat}.ts`

#### 不变量与契约
1. **代理重装零递归（Per-Install Immutable Chaining）**
   - `fetch-proxy.ts` 与 `websocket-proxy.ts` 在每次 `install()` 内将 `const capturedPrev = globalThis.fetch / WebSocket` 绑定为局部不可变常量，拦截条件收紧为 `active && proxyFn === fn`（或 `proxyCtor === ctor`）。非激活或已被后续安装取代时，严格回落到自身 `capturedPrev`（绝不读共享可变 `previousGlobal` 或 `globalThis`）。
   - 记录 `hadPreviousGlobal`，确保 `globalThis` 原本为 `undefined` 且传入 `customBase` 时 `uninstall()` 也能干净清理。
   - `unwrapInactiveWsChain` / `__pokeHasTarget` 改用 `Object.hasOwn` 判定，避免误剥离外部 `extends WebSocket` 子类。
   - `WebSocketProxy` 仅在存活（`isLive()`）时调用 `createSession(bridge)`；一旦创建了 `#hooks`，关闭时无论后续是否 `uninstall()` 均幂等触发一次 `onClose`；错误事件保留 `ErrorEvent` 的 `message` 与 `error`；钩子调用包裹 `try/catch` 防止吞掉原生事件分发。
2. **统一投递原语（`src/delivery-core.ts`）**
   - `deliverBubbles` 新增可选 `signal?: AbortSignal`、`pauseBeforeFirstMs?: number`、`sendMessage` 返回 `boolean | void`（返回 `false` 时立即熔断），默认等待定时器 `.unref?.()` 且响应 abort，并用 `try/catch` 包裹可选 `sink.showDraft` 防止草稿异常丢弃正式发送。
   - 抽取平台无关基础组件：
     - `createGlobalEventRegistry<T>(key)`（统一全局事件桥接注册表）
     - `awaitWithTimeout(promise, timeoutMs, sleepFn?)`（使用可取消且 `.unref?.()` 的定时器，在 `finally` 中 `clearTimeout`，彻底消除 `AckTracker.awaitSettled` 每次 8 秒定时器泄漏）
3. **直连适配器契约修复（`src/platforms/*.ts`）**
   - `platforms/telegram.ts`：`toTelegramChatId` 安全解析数字 ID（不破坏 `@username` 频道或带前缀 ID）；`createDirectTelegramPlatform` 与 `createDirectOneBotPlatform` 均检查 `res.ok` 并在非 2xx 时抛出带状态码的清晰错误。

---

### 2.4 Spec 4 — Telegram / OneBot / WeChat 平台投递控制器（Modules D & E）

涉及文件：`src/telegram/*`、`src/telegram-steer.ts`、`src/telegram-llblab.ts`、`src/onebot/*`、`src/wechat/delivery-controller.ts`

#### Telegram 加固要点
1. **流式终结零竞态**：`sendRichMessage` / `sendMessage` 在 `s` 存在且 `armed` 有效时，**先无条件** `await s.draftChain.catch(() => {})`，再读取 `st = s.draftStream` 并重新检查 `if (armed && st && st.committed.length > 0)`；`finishStreamed` 写入 `st.lastDraft = norm(expected)` 且返回真实 `firstResult`（而非恒定 `message_id: 0`）；空过滤气泡（如富文本 `---`）纳入 `st.committed` 对齐跟踪，避免全量重发。
2. **收窄错误处理范围**：移除 `handleFetch` 顶层全局 `try/catch` 的 `partial: true` 误判与盲目二次 `transportFetch` 重试，仅在 takeover 作用域内处理部分成功；将 takeover 绑定到本地 `armedRef`，非分块全文发送（`isFinal` / `text === expected`）使用 `swallowMode: "none"`。
3. **元数据与预览隔离**：`rememberPreview` 仅在 `messageId` 相同才合并 `meta`；`handleDraft` 文本分叉时替换 `st.meta`；`beginTurn`/`endTurn` 清理过期预览；`rewritePreviewIfReady` 优先限定 `activeChatId`；`suppressIntermediate` 按 `activeChatId` 清理 `draftStream`；`sessions` 增加 LRU 上限；`deliverPreparedPairs` 检查 `proxy.installed`。
4. **正确性与协议细节**：
   - `richHtmlToPlainText` 改为单遍实体解码并校验合法 Unicode 码点（`0..0x10FFFF` 非代理项），修复 `RangeError` 与 `&amp;` 双重反转义。
   - `prepareBubblePairs` / `animateBeforeSingleBubble` 尊重 `features.normalizePunctuation`。
   - `BOT_API_RE` 支持查询参数（含 `?offset=-1`），`parseBody` 校验纯对象，`telegramChunks` 改用 `splitUtf16Safe`，`asChatId` 统一用于 `telegram-llblab.ts` / `telegram-steer.ts`（同时保持 `"stop"` 跳过契约与 `test/telegram-steer.test.js` 一致），`AckTracker` 修复跨聊天子串误归属与 `splice(0, idx+1)` 误删其他聊天入队消息，并串行化 `scheduleAck`。

#### OneBot 加固要点
1. **生命周期与防僵尸会话**：`onServerFrame` / `onClientFrame` 入口检查 `if (session.closed) return "pass";`；`uninstall()` 遍历 `s.pendingActions` 全部 resolve 为 `{ status: "failed", retcode: -1, data: null }` 后再清理；`sendWsActionAndWait` 超时返回失败而非伪造 OK。
2. **`OneBotAckTracker` 跨聊天隔离**：当 `routeHint` 指定了会话路由但队列中无匹配项时，禁止回落 `shift()` 挪用其他聊天消息；匹配命中时仅删除单条 `splice(idx, 1)`；`scheduleAck` 串行衔接已有 `ackSending`；`awaitSettled` 使用无泄漏超时。
3. **安全与协议准确**：
   - `CQ_TAG_RE` 改为线性时间 `/\[CQ:([a-zA-Z0-9_.-]+)((?:,[^,\]]+=[^\]]*)?)\]/g`，根除 ReDoS。
   - `runWsTakeover` 与 `handleHttpFetch` 绑定本地 `sentCount` 与 `claimed = armed` 引用，记录 `takeoverFailed` 防止流水线 Chunk 2 误发 OK，非长文部分失败清理 `armed`。
   - `handleHttpFetch` 校验 `res.ok`，在 `httpBasesByOrigin` 中保留 `?access_token=` 并释放 ACK 响应体。
   - `extractActionRoute` 忽略 `group_id: 0` / `user_id: 0`；`sendAckOverTransport` 复用 `toOneBotNumericOrStringId`；可拆分非 `auto_escape` 字符串气泡统一转义 CQ 文本；延迟发送的 WS 帧通过每会话 FIFO 链保序且捕获异常。

#### WeChat 桥接控制器加固要点
1. `resolveActiveChat()` 优先使用 `endpoint.getActiveTurnTarget()?.chat`（权威真实会话名），仅在缺失时回退到 `activeChatAlias`。
2. 引入单调 `turnSeq`、每轮 `turnHeld` 熔断标志与 `turnArrivedAt`：
   - `enqueueAuxiliarySend` 校验 `turnActive && turnSeq === seq && !turnHeld`，尊重 `sendBridgeText` 返回值（非 `"sent"` 即置 `turnHeld = true` 停止后续辅助气泡），并按 `bubblePauseMs` 间隔发送；
   - `deliverIntermediateProgress` 在 `!features.bubbles` 时也走 `chunkPlainSingleMessage`（改用 `splitUtf16Safe`）；
   - `deliverer` 用 `awaitWithTimeout(inFlightAuxiliary, ackWaitCapMs)` 防挂死，并在每次 `sleepFn` 后检查 `!unregisterDeliverer`；
   - `configure({ progressBubbles: true })` 取消挂起 `ackTimer`，定时器回调复查 `!features.progressBubbles`，延迟按 `turnArrivedAt + ackDelayMs - now` 计算。

---

### 2.5 Spec 5 — WeChat Reply-Suggest 事务型 DAG 与健壮守护进程（Module F）

涉及文件：`src/wechat-suggest/{runner,session-pool,drafter-ext,state,transport,runtime-loader,config}.ts`、`scripts/wechat-suggest.mjs`

#### 不变量与契约
1. **DAG 事务化（Draft Ephemeral, Commit Once）**
   - `WeChatSuggestRunner` 调用 `pool.draftSuggestions` 时固定传 `ephemeralOnly: true`（保证拟稿绝对不推进 `canonical_trunk`、不触发 JSONL 轮转；直接调用 `pool.draftSuggestions` 的既有 API 默认语义保持兼容）。
   - 仅在实际提交点（首条 `i === 0` 发出、跳过低信号/不可读图片、或重试耗尽终态）通过一次 `commitPeerMessagesToTrunk(..., { imageSummary })` 将本批来信写入主干并按需轮转。
   - `restoreCanonicalTrunk` 仅在 `opts.trunkLeafId === null` 时重置到根；非空 ID 因轮转失效时保留当前已轮转主干，绝不清空历史。
2. **单调抢答代际（`preemptionEpoch`）**
   - `WeChatSuggestRunner` 维护单调 `preemptionEpoch`，凡 `ingestIncomingMessages` 因主人 `self` 回复抢答清空 `pendingBurst` 时自增。
   - 拟稿后检查与 `withDeliveryLock` 发送前检查均校验 `preemptionEpoch === draftPreemptionEpoch` 及本批消息键仍在 `pendingKeys` 中；若已抢答，立即中止且**不**回滚主干，彻底避免「同批次 `[self, newPeer]` 绕过抢答守卫并抹除主人回复」。
   - `coalescePass` 每轮顶部刷新 `baseTrunkLeafId = this.state.trunkLeafId`。
3. **防无限刷屏与 UTF-16 安全截断**
   - `withDeliveryLock` 内用 `try/catch` 包裹 `this.client.sendText`：`i === 0` 可重试异常走有界 `firstMessageRetryableFailure`（受 `MAX_FLUSH_RETRIES` 限制）；非重试异常或 `i > 0` 异常立即中止并执行后置状态提交 + `consumeDeliveredBurstPrefix`，杜绝死循环刷屏。
   - `formatIncomingSummary` 与 `cleanImageSummary` 改用 `sliceUtf16Safe`，彻底避免高代理截断触发 `invalid_text`。
   - `stopRequested` 导致的中止在 `catch` 顶部安静返回，不计入 `burstFlushRetries` 也不丢弃未处理批次。
4. **游标与冷启动准确**
   - `MultiSourceSuggestRunner.start()` 与 `pollOnce()`（非 `dryRun`）在首轮轮询前先 `await this.ensureSharedCursors()`，失败时重置 `this.cursorStorePromise = null` 以便自愈。
   - `mergeReadOnlyCursorSnapshot` 读取 `raw?.targets ?? raw?.chats`，修复 `status` 命令。
   - `bootstrapLatest()` 优先使用 `client.readLatestMessages()`（仅当客户端无此方法时回退分页），且绝不在 `hasMore === true` 时错误置 `bootstrapped = true`。
5. **拟稿与修复质量修复**
   - 修复轮次（`attempt >= 2`）保留原批次 `[wechat|...]` 信封上下文，且 `createSuggestDrafterExtension` 显式接收 `sourceTarget`（不再回退 `"default"`），确保人格、`<scoped_memory>`、平台规则与用户特征完整一致。
   - 对齐 `resolveEffectiveSourcePersona` 与 `pokeStyleExtension` 的人格优先级（`wechat-suggest.json` 显式配置的 source/style 人格一致生效）。
   - `promptWithTimeout` 超时后 `await Promise.race([session.abort().catch(() => {}).then(() => promptPromise.catch(() => {})), delay(2000)])` 再释放 `entry.lock` 与回滚分支。
   - `LEADING_PREFIX_RE` 禁止剥离后接数字的 `.`/`-`/`:`/`、`（保护 `1.5倍速`、`3:30见`、`2-3天`、`1:1复刻`）。
   - `parseSingleReplyFromRawOutput` 仅在整段文本以 `{`/`[` 开头且平衡 JSON 覆盖全串时按 JSON 解析，不再误伤含 JSON 片段的普通口语。
   - 跨 3 个独立槽位通过 `turnHints.antiRepeatHooks` 向后续槽位注入已生成候选提示，零额外 LLM 调用引导表达多样化。
6. **传输、配置与可移植性修复**
   - `WeChatAgentClient`：`ensureInner` 失败时清空缓存 Promise；`close()` 先置空再 await；补齐 `res.on("close")` 截断保护。
   - `session-pool.ts`：尊重自定义 `llm.apiKey` 覆盖，移除 `8192` 强制下限。
   - `fetchSingleImageWithRetry`：当 `expectedBytes > maxImageBytes` 时不再多余重试，直接复用 `fallbackThumb`；当 `expectedBytes === 0` 且缩略图 `< 32 KiB` 时允许重试拉取原图。
   - `runtime-loader.ts` 移除开发者本机绝对路径 `import(...)` 类型；`drafter-ext.ts` 对 `amrRepoDir` / `PI_AMR_REPO_DIR` 展开 `~/`。

---

## 3. 分阶段实施与验证矩阵

| 阶段 | 目标文件 | 核心回归测试 |
| --- | --- | --- |
| **Phase 1（Module B）** | `envelope.ts`, `markdown-spans.ts`, `bubbles.ts`, `punctuation.ts`, `lint.ts`, `analyze.ts`, `style.ts`, `display.ts` | 防火墙绕过（`from-thread:owner`、`[onebot:GROUP:123]`）、单 `\n` 不提交、未闭合 `<code>` 不泄 `<think>`、Markdown 链接/有序列表/路径/端口标点保护、`[time]` 取尾与非法日期拦截、ASCII `;` 与国旗 Emoji |
| **Phase 2（Module A）** | `config.ts`, `control.ts`, `models.ts`, `personas.ts`, `memory.ts`, `registry.ts`, `index.ts` | 禁用作用域下群聊不穿透 `USER.md`、作用域变更不破坏在途轮次、`/poke memory clear typo` 拒绝、全局 `personaModels` 绑定不丢、模型字面 ID `:max`、并发 `setModel` 与 `baselinePendingApply`、frontmatter 边界与原子写 |
| **Phase 3（Module C）** | `proxies/fetch-proxy.ts`, `proxies/websocket-proxy.ts`, `delivery-core.ts`, `platforms/*.ts` | 外层包装下代理重装零栈溢出、`ErrorEvent` 透传、非激活 WS 不泄漏、`deliverBubbles` abort & `showDraft` 容错、`awaitWithTimeout` 无定时器泄漏、直连 `res.ok` 与 `@channel` |
| **Phase 4（Modules D & E）** | `telegram/*`, `telegram-*.ts`, `onebot/*`, `wechat/delivery-controller.ts` | Telegram 流式终结无空指针/重复气泡、`getUpdates` 错误不返 `partial: true`、非法 HTML 实体不抛 `RangeError`、UTF-16 切分安全；OneBot 重装无僵尸 WS、`CQ_TAG_RE` 线性性能、跨聊天 ACK 隔离、`group_id: 0`；WeChat 权威聊天名与 `held` 辅助熔断 |
| **Phase 5（Module F）** | `wechat-suggest/*` | 拟稿不提前改主干/轮转、`[self, newPeer]` 同批抢答不发过期候选、首条后抛错不死循环刷屏、代理对安全截断、`MultiSourceSuggestRunner` 启动先载入游标、`mergeReadOnlyCursorSnapshot` 读 `targets`、修复轮保留信封/人格、`LEADING_PREFIX_RE` 保护 `1.5倍速`/`3:30见` |

**验收标准**：
1. 全部既有 217 项测试 + 新增全量回归测试 100% 通过（`npm test`）。
2. `scripts/harness-extension.mjs` 与 `scripts/harness-load-order.mjs` 通过。
3. 自检全量 `git diff`，确认无遗留回归、无未处理边界、无误改用户原有未提交变更。
