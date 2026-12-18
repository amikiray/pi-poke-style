# WeChat Reply-Suggest v2（单一真源统一架构）设计与协议规格书

> **定位**：彻底终结「私聊 Pi 主栈」与「微信候选建议独立 HTTP 栈」双套实现并行的割裂状态。通过在独立轻量守护进程内直接嵌入 `@earendil-works/pi-coding-agent` 原生 `AgentSession` + `SessionManager` DAG 会话树，并统一复用 `pi-wechat` 传输/游标层与 `pi-poke-style` / `pi-memewiki` / `pi-moegirl` 扩展管线，实现「监听指定私聊联系人来信 → 以 100% 同源 Poke 冷面熟人语感生成 3 条建议回复 → 拆分为 4 条投递至『消息候选』微信群」。
> **运行基线**：Node.js `>= 22.19.0`（`--experimental-strip-types`），进程内复用 `@earendil-works/pi-coding-agent` SDK、`pi-wechat` v0.2+、本机 `wechat-agent` v2（`127.0.0.1:8765`）与 `~/.pi-lacus` 既有模型/扩展配置。

---

## 1. 背景诊断与架构选型

### 1.1 v1 双栈并行的 6 个根因缺陷

v1 在 `src/wechat-suggest/` 中另起炉灶维护了约 1,900 行自定义 LLM 客户端、上下文拼装器与 `wechat-agent` HTTP 客户端，导致维护成本翻倍且回复语感显著落后于私聊主栈：

1. **采样与推理链路分叉**：私聊主栈经 Pi `openai-completions` 原生管线调用 `auto/deepseek-v4.1-flash`（不强锁 `temperature`，采用模型原生 `1.0` 采样 + `thinking: enabled` + `reasoning_effort: "max"`）；v1 自写 HTTP 请求强锁 `temperature: 0.65`，压平了冷面接梗的灵气与措辞多样性。
2. **扁平伪造上下文 vs 原生多轮消息树**：私聊主栈使用 `SessionManager` 维护原生 `user` ↔ `assistant` 多轮消息数组；v1 把历史对话压扁成单段文本塞进单条 `user` Prompt，模型极易在长对话中混淆「我」与「对方」的话轮立场。
3. **JSON Schema 与分类标签税**：私聊直接流式吐出自然口语纯文本；v1 强迫模型输出 `{"candidates":[{"angle":"warm"|"wit"|"direct"}]}`，大量注意力消耗在 JSON 转义与迎合生硬标签上，产出浓重的「三段式填空客服味」。
4. **梗百科与二次元知识扩展断层**：私聊自动挂载 `pi-memewiki`（`<0.5ms` Aho-Corasick 热词扫描注入 `<meme_wiki>`）与 `pi-moegirl`（4.6 万词条 ACG 图谱注入 `<moegirl_wiki>`）及只读检索工具；v1 裸 HTTP 调用完全脱离 Pi 扩展生态，遇到新梗只能硬接或瞎猜。
5. **人设去角色化时误删中文冷面灵魂**：私聊 `personas/perlica.md` 同时包含 `<identity>`（角色扮演设定）与 `<character>`（中文熟人平视感、冷面顺杆留白、拒绝「先铺垫再升华」段子手腔、时间餐点错位感知）；v1 设 `persona: null` 在剥离虚构设定的同时一并丢掉了 `<character>` 的全部中文语感标尺。
6. **传输层重复造轮子与临时端口耗尽**：v1 重复实现了一套每次请求强制 `Connection: close` 的 HTTP 客户端，多监听源高频轮询下触发 macOS 临时端口耗尽（`EADDRNOTAVAIL 127.0.0.1:8765`）。

### 1.2 三种统一架构方案对比

| 维度 | 方案 A：仅抽公共 Prompt/Lint 函数 | 方案 B：直接塞进 `pi-telegram-lacus` 主进程 | 方案 C（选定）：独立守护进程 + 嵌入式 Pi SDK 影子 `AgentSession` + DAG 分支 |
| --- | --- | --- | --- |
| **风格与扩展同源度** | 低（仍无法复用 Pi 原生采样、多轮树与 `memewiki`/`moegirl` 扩展） | 高 | **100% 同源**（同一 `AgentSession`、`ModelRegistry`、扩展钩子与 `poke-style.md`） |
| **主私聊隔离性** | 高 | 差（单会话串行队列，25s `max` 推理会卡死主私聊，且存在跨平台投递器串扰风险） | **物理隔离**（独立 `launchd` 进程与独立会话目录，绝不阻塞主私聊） |
| **未选候选防污染** | 手工截断数组 | 极难（3 条候选会污染主会话与 L2 SQLite 记忆账本） | **原生 DAG 树解耦**（真实对话走主干，3 候选走即用即弃旁路分支） |
| **外发误触安全性** | 代码级约束 | 需复杂锁隔离 `wechat_send` / `telegram` | **结构级沙箱**（不加载外发扩展 + `noTools: "builtin"` + 工具白名单） |
| **代码维护负担** | 高（继续维护双套 LLM/HTTP/Context） | 中（主进程复杂度激增） | **最低**（直接删除自研 LLM 客户端、上下文引擎与重复微信客户端） |

**结论**：采用 **方案 C**——保留 `poke-wechat-suggest` 独立常驻进程边界，内部彻底废除自建 LLM/Context/HTTP 栈，直接嵌入 Pi SDK 影子 `AgentSession` 并复用 `pi-wechat` 基础库。

---

## 2. 安全不变量与单向隔离边界（Non-Negotiable）

| 不变量 | 架构级保障机制 |
| --- | --- |
| **严格单向信息流（防误发私聊）** | 监听源在 `wechat-agent` 仅授予 `modes: ["read"]`，投递群 `msg_candidates` 仅授予 `modes: ["send"]`；`wechat-suggest` 配置加载阶段强校验 `source.target !== sinkTarget`（fail-closed）；影子 `AgentSession` 物理卸载 `pi-wechat` 扩展工具（无 `wechat_send`），仅外层 `Runner` 持有指向 `sinkTarget` 的投递句柄。 |
| **外发 `held` 绝对零重试** | 复用 `pi-wechat/client` `WeChatAgentClient.sendText`：凡返回 `status: "held"` 或连接建立后超时/断连（`uncertainDelivery: true`），**严禁重试**，立即中止该轮剩余条数并推进游标，杜绝候选群重复刷屏。 |
| **仅对确认未发出的繁忙退避** | 仅对 HTTP `503 busy`、`pre_connect` 瞬态失败或 `status: "rejected"` 且 `reason ∈ {"idle_active", "idle_unavailable", "ui_busy"}` 执行有界退避重试。 |
| **私密主档案零越界泄露** | 影子会话**不加载** `users/<owner>.md`（隔离财务、账号、基础设施等主人私密档案），仅只读挂载 `scopes/<namespace>/USER.md`（公开聊天语气与接梗审美）与当前联系人专属 `scopes/<namespace>/wechat-private-<target>/MEMORY.md`。 |
| **L2 记忆库零候选污染** | 影子会话不挂载 `pi-scoped-memory` 的 `message_end` 写入钩子，防止未采纳的 3 条候选被当成真实历史写入 SQLite 记忆账本。 |
| **主人微信抢答自动消抖并入干** | 防抖窗口内若检测到 `sender_role === "self"`，立即取消待生成批次，并将主人真实回复作为权威 `assistant` 节点写入会话树主干。 |
| **纯视觉不可读零盲猜熔断** | 纯图片批次若所有图片解密/转码均失败（加载成功数为 `0`），直接跳过生成并记录 `burst_skipped_unreadable_image`，绝不凭空编造看图回复。 |
| **原子落盘与隐私脱敏日志** | 会话树 JSONL、游标文件与轻量状态文件统一 `0o600`（目录 `0o700`）原子持久化；日志严禁打印 Bearer Token、API Key、`wxid_*` 或原始私聊正文。 |

---

## 3. v2 统一系统架构

```mermaid
flowchart TB
    WX["WeChat 4.x (SQLCipher DB + WAL + WXGF/DAT)"] -->|只读解密同步| WXA["wechat-agent v2\n127.0.0.1:8765 (HTTP/1.1 Keep-Alive)"]

    subgraph Daemon["poke-wechat-suggest 独立守护进程"]
        Client["pi-wechat/client + cursors\n共享 Keep-Alive Agent (maxSockets=2)\n0o600 WeChatCursorStore"]
        Runner["runner.ts\n串行只读轮询 + 防抖聚合 + 抢答消抖 + FIFO 成组投递锁"]
        Drafter["session-pool.ts\n影子 AgentSession 池 + DAG 主干/分支管理"]

        subgraph PiSDK["@earendil-works/pi-coding-agent (In-Process Shadow Session)"]
            RL["DefaultResourceLoader (精准裁剪扩展集)\n✓ pi-poke-style (poke-style.md + poke-friend 人设)\n✓ pi-memewiki (<meme_wiki> Aho-Corasick)\n✓ pi-moegirl (<moegirl_wiki> ACG 图谱)\n✓ pi-web-access (只读检索)\n✓ inline suggest-drafter-ext (只读审美记忆 + === 契约)\n✗ pi-telegram / pi-wechat 外发扩展 / builtin bash-write"]
            DAG["SessionManager JSONL DAG\n真值主干 (peer=user, self=assistant)\n└── 瞬态拟稿旁路分支 (用完即回切主干)"]
        end
    end

    WXA -->|"POST /v1/messages/read & /media"| Client
    Client <--> Runner
    Runner -->|"真实 self 回复入干 / peer 突发批次拟稿"| Drafter
    Drafter <--> RL
    Drafter <--> DAG
    PiSDK <-->|"原生 openai-completions (thinking=max, temp=native)"| LLM["模型网关 (复用 models.json)\n127.0.0.1:8317/v1"]
    Drafter -->|"=== 解析 + Poke Lint + 单次同分支修复"| Runner
    Runner -->|"1 条摘要 + 3 条零装饰候选 (FIFO 锁)"| Client
    Client -->|"POST /v1/messages/send (sink=msg_candidates)"| WXA
```

### 3.1 重构后模块布局（精简 >60% 重复基建）

```text
pi-poke-style/
├── docs/
│   └── wechat-reply-suggest-spec.md     # 本规格书 (v2 单一真源版)
├── personas/
│   ├── perlica.md                       # 私聊角色人设
│   └── poke-friend.md                   # [新增] 第一人称现实熟人冷面代笔基座（同源 <character>）
├── src/wechat-suggest/
│   ├── index.ts                         # 模块导出入口
│   ├── config.ts                        # 闭集配置校验（兼容 v1 配置，默认复用 agentDir 模型与凭据）
│   ├── runtime-loader.ts                # 零 node_modules 动态解析 Pi SDK 与 pi-wechat 运行时模块
│   ├── transport.ts                     # 封装 pi-wechat WeChatAgentClient + HTTP/1.1 Keep-Alive 连接池
│   ├── session-pool.ts                  # 每监听源嵌入式 Pi AgentSession 与 DAG 真值主干/拟稿分支管理
│   ├── drafter-ext.ts                   # 内联只读扩展（安全记忆切片注入 + 纯文本 === 三候选契约 + 候选解析/Lint）
│   ├── state.ts                         # 极简 0o600 状态存储（trunkLeafId、近轮已投递候选环、运行指标；游标委托 WeChatCursorStore）
│   └── runner.ts                        # 多源错峰串行轮询、突发连发防抖、抢答入干、非盲猜媒体拉取与 4 条拆分投递
├── scripts/
│   └── wechat-suggest.mjs               # CLI 入口（run / status / once / dry-run / reset-cursor）
└── test/
    └── wechat-suggest.test.js           # 覆盖 DAG 分支回切、零候选污染、扩展沙箱、=== 解析修复与投递状态机测试
```

> **直接删除的冗余模块**：
> - 删除 `src/wechat-suggest/wechat-client.ts`（统一由 `pi-wechat/client` 承接）；
> - 删除 `src/wechat-suggest/context.ts`（统一由 Pi `SessionManager` 原生多轮消息树承接）；
> - 删除 `src/wechat-suggest/generator.ts` 中的裸 HTTP `/v1/chat/completions` 客户端与 JSON Schema 拼装器。

---

## 4. 五大核心统一机制详述

### 4.1 进程内影子 `AgentSession` 与结构级扩展/工具沙箱

每个监听源共享同一个只读 `ModelRegistry` 与 `SettingsManager`（指向 `agentDir`，默认 `~/.pi-lacus`），按需惰性创建隔离的 `AgentSession`：

1. **`DefaultResourceLoader` 精准扩展白名单**：
   - 使用 `extensionsOverride` 过滤 `agentDir/settings.json` 已安装的扩展包，**仅保留**：
     - `pi-poke-style`（注入 `<poke_style>`、`poke-style.md`、人设块、本地时间桶、用户消息风格特征分析）；
     - `pi-memewiki`（`before_agent_start` 自动执行 `<0.5ms` 热词扫描注入 `<meme_wiki>`，并提供 `search_meme_wiki`）；
     - `pi-moegirl`（自动扫描注入 `<moegirl_wiki>`，并提供 `search_moegirl` / `fetch_acg_live`）；
     - `pi-web-access`（可选只读 `web_search` / `fetch_content`，受配置开关 `drafter.allowWebSearch` 控制，默认开启）。
   - **硬性拦截卸载**：`@llblab/pi-telegram`、`pi-wechat`（避免启动第二个微信轮询器或暴露 `wechat_send`）、`pi-scoped-memory`（避免把未采纳候选写入 SQLite 归档）。
   - 注：`pi-poke-style` 内部的 `WeChatBubbleController` 仅在 `globalThis.__piWeChatBridgeRegistry__` 注册了 `pi-wechat` 活跃 Endpoint 时才会触发投递；影子进程未加载 `pi-wechat` 扩展入口，因此该控制器天然处于静默空转态，零外发副作用。
2. **工具级物理沙箱**：
   ```ts
   await createAgentSession({
     cwd: agentDir,
     agentDir,
     sessionManager,
     settingsManager,
     resourceLoader,
     noTools: "builtin",
     tools: allowWebSearch
       ? ["search_meme_wiki", "search_moegirl", "fetch_acg_live", "web_search", "fetch_content"]
       : ["search_meme_wiki", "search_moegirl", "fetch_acg_live"],
     excludeTools: [
       "wechat_send",
       "wechat_read",
       "wechat_media",
       "wechat_status",
       "remember_fact",
       "remember_chat_fact",
       "recall_memory",
     ],
   });
   ```
   - `noTools: "builtin"` 从根源卸载 `bash`、`read`、`write`、`edit`；
   - 模型在遇到生僻梗、新番黑话或实时赛事/新闻时，可像私聊一样自主静默调用 1 次 `search_meme_wiki` / `search_moegirl` / `web_search` 查准后再接话，彻底告别外行硬接。

### 4.2 `SessionManager` DAG「真值主干 + 瞬态拟稿分支」协议

候选建议系统与自动回复机器人的本质区别在于：**模型每轮产出 3 条候选，但主人最终只会在微信里发出其中 1 条（或自己手打另一句）**。利用 Pi `SessionManager` 原生 append-only DAG 树（`id` / `parentId`、`branch(entryId)`、`resetLeaf()`、`appendMessage()`），可彻底消除上下文幻觉：

```text
[真值主干 Canonical Trunk]
  U1 (alice: "今晚吃啥")
   └── A1 (我真实发出: "刚下班，想吃潮汕牛肉")
        └── U2 (alice: "[引用: 想吃潮汕牛肉] 那家排队巨猛，要不我去取号")   <-- trunkLeafId 停在此处！
             ├── [旁路死分支 Draft#1] A_draft_2 ("行啊... === 你这算盘... === 可以...")  [用完即弃，不入主干]
             └── A2 (我随后在微信真实发出: "行，你先排着我二十分钟到")          <-- 下次轮询检测到 self，从 U2 分支续接主干！
                  └── U3 (alice: "OK 拿了小桌 A18")
                       └── [旁路死分支 Draft#2] toolCall(search_meme_wiki) -> A_draft_3
```

**精确状态转移算法**：

1. **冷启动主干种子化（Seed Trunk on Cold Start）**：
   - 当某监听源 `<target>` 尚无会话文件 `<agentDir>/sessions/wechat-suggest/<target>.jsonl` 时，`readLatestMessages({ chat: target, limit: contextWindowMessages })` 拉取最近真实双向记录（默认 `16` 条）。
   - 相邻同角色且间隔 `< 3min` 的连发消息按原始换行合并后，依次写入主干：
     - `peer` 消息：使用 `pi-wechat/poller` 同款 `buildWeChatEnvelopePrompt` 包装为 `[wechat|chat=<target>|type=private|sender=<slug>|owner=0] <body>\n\n[time] <YYYY-MM-DD HH:MM TZ>`，以 `role: "user"` 追加；
     - `self` 消息：以纯净原文作为 `role: "assistant"` 追加；
   - 记录末尾节点为 `trunkLeafId`。由此，模型看到的历史 `assistant` 回复 **100% 是主人本人在微信里的真实原话**，天然完成原生多轮声纹对齐。
2. **主人真实回复入干（Canonical Self Commit）**：
   - 轮询捕获到 `sender_role === "self"` 新消息时：
     - 若存在待生成的 `pendingBurst`，立即取消防抖定时器并清空该批次（主人已亲自回复）；
     - 定位回真值主干（`if (trunkLeafId) sessionManager.branch(trunkLeafId); else sessionManager.resetLeaf()`）；
     - 调用 `trunkLeafId = sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: selfText }], ... })` 并执行 `session.refreshContext()`。
3. **突发来信拟稿与分支回切（Ephemeral Draft & Rewind）**：
   - 防抖窗口收口触发生成时：
     1. 先将 `sessionManager` 游标切回 `trunkLeafId`（若 `trunkLeafId === null` 则 `resetLeaf()`），同步 `session.refreshContext()`；
     2. 组装标准微信信封文本 `burstEnvelope` 与已解密多模态图片数组 `images: ImageContent[]`（`{ type: "image", data: base64, mimeType }`）；
     3. 调用 `await session.prompt(burstEnvelope, { images, expandPromptTemplates: false })`；
     4. 从 `sessionManager.getBranch()` 中定位刚刚挂在旧 `trunkLeafId` 之下的新建真实用户节点 `U_burst`（其 `parentId === prevTrunkLeafId`）；
     5. 提取 `session.getLastAssistantText()` 解析 3 条候选并运行 Poke Lint；若不足 3 条且允许修复，**留在当前拟稿分支**直接追加一次 `await session.prompt(repairInstruction, { expandPromptTemplates: false })` 完成同上下文定向修复；
     6. **关键回切**：无论生成成功或修复结束，立即将 `trunkLeafId` 更新为 `U_burst.id`（若本轮含图片且模型产出了客观视觉摘要，也可通过 `appendContextEdit` 为无文本纯图 `U_burst` 补齐轻量视觉锚点），随后调用 `sessionManager.branch(U_burst.id)` + `session.refreshContext()`！
   - **效果**：真实来信 `U_burst` 永久留在主干；而 3 条未选候选、工具调用中间态与修复提示词全部被隔离在旁路死分支上，下一轮 `buildSessionContext()` 沿父指针回溯时**零残留、零污染**。
4. **会话树体积有界滚动**：
   - 当单源 JSONL 总条目数 `sessionManager.getEntryCount() > maxSessionEntries`（默认 `400`）时，提取主干最近 `24` 条真实 `user`/`assistant` 消息无缝重建新会话树并原子替换旧文件，确保长期常驻内存与磁盘恒定有界。

### 4.3 第一人称熟人冷面人设（`personas/poke-friend.md`）与隐私安全记忆切片

1. **内置 `poke-friend` 代笔人设（解耦角色设定与中文冷面语感）**：
   - 新增 `personas/poke-friend.md` 作为 `wechat-suggest` 默认激活人设（可通过 `style.persona` 或 `poke-style.json` 的 `scopes["wechat:private:<target>"].persona` 按联系人覆盖）：
     - `<identity>`：明确当前是以**现实微信私聊中的「我」本人**第一人称给熟人朋友回消息——零 AI 助手身份、零虚构世界观名词（严禁出现帝江号、终末地、管理员、黎博利等角色设定词）、严禁替「我」凭空揽活或编造不存在的共同经历，完全继承主干历史中「我」已表达的立场与口吻。
     - `<character>`：与私聊主栈**同源共享**全部中文冷面留白准则——熟人平视的「你」、冷面顺杆接话点到即止、拒绝「第一句复述铺垫 + 第二句抖包袱升华」的 AI 段子手模板、看到搞笑截图/离谱转述绝不带书名号解释笑点、日常琐事接短大白话不硬凹金句、半夜不催睡不当爹味家长、精准感知时间与餐点错位、聊吃喝只说普通名字绝不写美食点评文案。
2. **只读安全记忆切片（`drafter-ext.ts`）**：
   - 内联扩展在 `before_agent_start` 中通过 `pi-scoped-memory` 同款 `<scoped_memory>` 结构只读注入两项安全数据：
     - `<amrRepoDir>/scopes/<namespace>/USER.md`：主人定义的聊天回复审美、接梗尺度与句长偏好（物理跳过 `users/<owner>.md` 私密档案）；
     - `<amrRepoDir>/scopes/<namespace>/wechat-private-<target>/MEMORY.md`：该联系人的持久关系背景与相处默契（若存在）。

### 4.4 零 JSON 税的纯文本 `===` 三候选协议

彻底废除 JSON 输出格式与 `warm` / `wit` / `direct` 显式标签字段。内联扩展 `drafter-ext.ts` 在 System Prompt 末尾注入轻量 `<wechat_suggest_contract>`：

- **输出形态**：像真人在微信输入框里直接打字一样，连续给出 **3 条不同切入点**的候选回复，条与条之间仅用单独一行 `===` 分隔，绝不输出 JSON、绝不加编号/前缀/引号/Markdown/解释文字：
  ```text
  行啊，你几点能到，我想吃点热乎的
  ===
  你这算盘我在十公里外都听见了，说吧想蹭啥
  ===
  可以，七点左右？你有想吃的店吗
  ```
- **隐式三维张力（不输出标签名，仅体现在字里行间）**：
  1. **顺接生活实感**：顺着对方话头自然接半句实话、默契吐槽或给个台阶；
  2. **冷面顺杆调侃**：点到即止的冷幽默、反讽或顺杆往上捧半句，不解释笑点；
  3. **干脆表态推进**：利落给结论、明确立场或把具体安排往前推半步，不连环追问。
- **解析、净化与同分支单次修复**：
  - 按 `/^\s*={3,}\s*$/m` 切分（若模型偶发漏写 `===` 但按空行产出了恰好 3 段独立单行短句，支持安全回退切分）；
  - 逐条经过 `cleanSanitizedOutboundText` → 前缀/外层引号剥离 → `richMarkdownToPlainText` → `normalizeChinesePunctuation` + `stripTrailingChatPeriod`；
  - 逐条执行 `lintReply`（拦截客服腔 `bot_*`、敬语 `formal_nin`、破折号、直角引号、未经先发的 Emoji、复用对方 Emoji、短消息长回及跨轮句式自复读 `self_repeat`）与候选间二元组重叠度去重（Jaccard `< 0.72` 且无 `findRepeatedPhrases` 撞车）；
  - 若合格候选不足 3 条，在同一拟稿旁路分支上发送 1 条极简口语修复提示（点明具体违规项，保留已合格候选），重写后立即回切 `trunkLeafId`。

### 4.5 `pi-wechat` Keep-Alive 传输复用与多模态防盲猜管线

1. **统一 `WeChatAgentClient` + 受控 Keep-Alive 连接池（根治 `EADDRNOTAVAIL`）**：
   - `wechat-agent` 服务端原生为 `HTTP/1.1` Keep-Alive（默认 `max_concurrent_requests = 32`、`header_timeout_s = 10.0`）。
   - `src/wechat-suggest/transport.ts` 直接实例化 `pi-wechat/client` 的 `WeChatAgentClient`，注入基于共享 `http.Agent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 1, keepAliveMsecs: 8_000 })` 的 `HttpTransportFn`：
     - 将 4 监听源每小时 ~3,600 次短连接三次握手/TIME_WAIT 降为 **1 条复用长连接**，彻底消除 macOS 临时端口耗尽；
     - `maxSockets: 2` + `maxFreeSockets: 1` 确保最多仅占用 `wechat-agent` 32 个并发连接槽位中的 1–2 个，绝不阻塞主进程 `pi-wechat` 请求；
     - 守护进程退出（`SIGINT` / `SIGTERM`）时显式调用 `agent.destroy()` 释放套接字。
2. **统一 `WeChatCursorStore`**：
   - 直接复用 `pi-wechat/cursors` 的 `WeChatCursorStore`（独立文件路径 `~/.pi-lacus/state/wechat-suggest-cursors.json`，`0o600` 原子写 + 256 容量 `recentKeys` 去重环；启动时若旧 `wechat-suggest-state.json` 含游标而新游标文件尚未创建，自动无损迁移一次）。
3. **多模态图片直通 Pi `ImageContent`**：
   - 遇到 `kind === "image"` 来信时，经串行读锁调用 `WeChatAgentClient.fetchMedia({ chat, key, variant: "auto" })`（支持 CDN 落盘延迟 `fresh: true` 退避重试、超 `maxImageBytes` 自动降级 `variant: "thumb"`、`wechat-agent` 侧 WXGF/HEVC 自动转码 JPEG/PNG）；
   - 解密字节直接编码为 Pi SDK 原生 `ImageContent`（`{ type: "image", data: buf.toString("base64"), mimeType: media.mime }`）传入 `session.prompt(burstEnvelope, { images })`，无需自行拼接 OpenAI `image_url` 协议结构。

---

## 5. 配置模型与平滑升级契约

默认路径 `$PI_CODING_AGENT_DIR/wechat-suggest.json`（如 `~/.pi-lacus/wechat-suggest.json`，权限 `0o600`），**100% 向后兼容现有配置文件**，同时大幅简化必填项（自动继承 `agentDir` 下的 `settings.json`、`models.json` 与 `poke-style.json`）：

```json
{
  "enabled": true,
  "agentDir": "~/.pi-lacus",
  "wechat": {
    "agentUrl": "127.0.0.1:8765",
    "tokenFile": "~/.pi-lacus/wx_lan.json",
    "sources": [
      { "target": "alice", "displayName": "alice" },
      { "target": "bob", "displayName": "Bob" }
    ],
    "sinkTarget": "msg_candidates",
    "fetchImages": true,
    "maxImagesPerBurst": 3,
    "maxImageBytes": 4194304,
    "readTimeoutMs": 60000
  },
  "llm": {
    "provider": "magpie",
    "model": "auto/deepseek-v4.1-flash",
    "reasoningEffort": "max",
    "timeoutMs": 90000
  },
  "style": {
    "persona": "poke-friend",
    "allowWebSearch": true,
    "normalizePunctuation": true,
    "stripTrailingPeriod": true,
    "candidateCount": 3,
    "maxRepairAttempts": 1,
    "timeZone": "Asia/Shanghai"
  },
  "polling": {
    "bootstrap": "latest",
    "pollIntervalMs": 4000,
    "maxBackoffMs": 30000,
    "debounceMs": 8000,
    "maxDebounceMs": 20000,
    "skipLowSignalAck": true,
    "readLimit": 50,
    "fresh": false,
    "contextWindowMessages": 16,
    "maxSessionEntries": 400,
    "recentCandidatesLimit": 12
  },
  "delivery": {
    "sendGapMs": 700,
    "maxBusyRetries": 4,
    "busyRetryDelayMs": 2000,
    "summaryMaxChars": 220
  },
  "stateFile": "~/.pi-lacus/state/wechat-suggest-state.json",
  "cursorFile": "~/.pi-lacus/state/wechat-suggest-cursors.json",
  "sessionDir": "~/.pi-lacus/sessions/wechat-suggest"
}
```

### 兼容性与优先级规则

1. **旧字段无感兼容**：v1 配置中的 `llm.modelsJsonPath`、`llm.temperature`、`llm.maxTokens`、`llm.visionMaxTokens`、`polling.sessionGapMinutes`、`polling.contextMaxChars`、`delivery.includeAngleHintInSummary` 在解析器中标记为兼容可选字段（不报 `unknown_key` 错误），升级无需手工改配置文件即可直接重启生效。
2. **人设解析优先级**：
   - `poke-style.json` 中针对 `wechat:private:<target>` 显式配置的 `scopes["wechat:private:<target>"].persona` 优先级最高（支持通过 `poke-ctl` 实时热切某位好友的代笔人设）；
   - 其次为 `wechat-suggest.json` 中单源 `sources[i].persona` 或全局 `style.persona`（当 `style.persona` 为 `null` 或未填时，默认映射至内置 `"poke-friend"`，确保中文冷面 `<character>` 永远在线；若用户显式填 `"none"` 则回退至纯 `poke-style.md`）。
3. **模型与推理挡位优先级**：
   - 默认使用 `llm.provider` + `llm.model`（未配置时继承 `agentDir/settings.json` 的 `defaultProvider` / `defaultModel`）与 `llm.reasoningEffort`（映射至 Pi `ThinkingLevel`，`"max"` 对应 `"xhigh"` / `"max"` 满血思考挡位）。

---

## 6. 投递协议、CLI 与运维体验（保持零破坏兼容）

### 6.1 「消息候选」群 4 条拆分投递格式

每轮有效来信在全局 FIFO 投递锁保护下，向 `sinkTarget`（`msg_candidates`）成组顺序发送 4 条纯文本消息（条间间隔 `sendGapMs`，多源并发时绝不交错穿插）：

1. **第 1 条（来信摘要头）**：
   ```text
   alice · 15:42
   来信：晚上要不要一起吃点啥，我快下班了
   ↓ 3 条 Poke 建议
   ```
2. **第 2–4 条（3 条可直接长按复制的纯文本候选）**：
   ```text
   行啊，你几点能到，我想吃点热乎的
   ```
   ```text
   你这算盘我在十公里外都听见了，说吧想蹭啥
   ```
   ```text
   可以，七点左右？你有想吃的店吗
   ```

### 6.2 CLI 子命令（`scripts/wechat-suggest.mjs`）

| 命令 | 行为定义 |
| --- | --- |
| `run [--config <path>]` | 启动常驻守护进程（初始化 Keep-Alive 传输池与按源影子 `AgentSession` 池，响应 `SIGINT` / `SIGTERM` 优雅销毁会话与套接字） |
| `status [--config <path>]` | 检查 `wechat-agent` `/v1/health` & `/v1/status`、展示已加载的 Pi 模型/思考挡位/活跃扩展清单及各源游标与 DAG 主干节点状态 |
| `once [--config <path>] [--dry-run]` | 单次轮询增量消息并走完整影子 `AgentSession` 拟稿（`--dry-run` 仅在终端输出 4 条结果与分支回切状态，不发微信、不推进外发状态） |
| `dry-run <text> [--source <alias>] [--config <path>]` | 在内存临时分支上用真实影子 `AgentSession`（含 `poke-friend`、`memewiki`、`moegirl`）现场生成 3 条候选并打印 Lint 报告，结束立即回切分支，零微信与会话污染 |
| `reset-cursor [--source <alias>] [--config <path>]` | 重置指定源或全部源的 `WeChatCursorStore` 游标与影子会话树，下次启动重新执行 `latest` 冷启动对齐与最近历史主干种子化 |

---

## 7. 分步落地与验收矩阵

### 7.1 实施步骤清单

1. **运行时动态加载与内置人设**：
   - 新增 `src/wechat-suggest/runtime-loader.ts`，保持仓库零 `node_modules` 依赖，在运行时按环境变量与本机全局路径动态解析 `@earendil-works/pi-coding-agent` 与 `pi-wechat`（`client` / `cursors` / `poller`）；
   - 新增 `personas/poke-friend.md`，提炼第一人称现实熟人 `<identity>` 与完整同源中文冷面 `<character>`。
2. **Keep-Alive 传输层与游标迁移（`transport.ts` + `state.ts`）**：
   - 基于 `http.Agent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 1, keepAliveMsecs: 8000 })` 封装 `WeChatAgentClient`；
   - 接入 `WeChatCursorStore` 并实现 v1 `state.json` 游标自动单次无损迁移，彻底移除 `src/wechat-suggest/wechat-client.ts`。
3. **影子 `AgentSession` 池与内联扩展（`drafter-ext.ts` + `session-pool.ts`）**：
   - 实现 `DefaultResourceLoader` 扩展白名单裁剪、工具沙箱、只读安全 `<scoped_memory>` 切片注入与 `<wechat_suggest_contract>`（`===` 纯文本三候选契约）；
   - 实现 `SessionManager` DAG 冷启动种子化、`self` 真实回复入干、`peer` 拟稿后 `trunkLeafId` 回切与 400 条目滚动重建，彻底移除 `src/wechat-suggest/context.ts` 与旧 `generator.ts`。
4. **Runner 衔接与热重启验收**：
   - `runner.ts` 对接 `session-pool.ts`，保留防抖聚合、`self` 抢答消抖、低信号收尾跳过、多模态防盲猜熔断与 `held` 零重试 FIFO 成组投递；
   - 跑通全套离线测试与 `dry-run` 实测后热重载 `launchd` 服务。

### 7.2 必过测试与验收矩阵

1. **DAG 主干纯洁性测试**：连续模拟 3 轮「`peer` 来信 → 生成 3 条候选（含 1 次自动修复）→ `self` 真实只回 1 句 → 下一轮 `peer` 追问」，断言第 2、3 轮 `sessionManager.buildSessionContext().messages` 中 **100% 只包含真实 `peer`（`user`）与真实 `self`（`assistant`）消息**，零未选候选残留、零修复指令残留。
2. **扩展与工具沙箱测试**：断言影子 `AgentSession` 已激活 `pi-poke-style`、`pi-memewiki`、`pi-moegirl` 的 `before_agent_start` 钩子，且 `session.getActiveToolNames()` **严禁包含** `bash`、`write`、`edit`、`read`、`wechat_send`、`telegram_*`、`remember_*`。
3. **隐私边界测试**：在临时 `agentDir` 放置含敏感标记的 `users/owner.md` 与安全审美的 `scopes/lacus/USER.md`，断言影子会话组装出的 System Prompt 包含 `scopes/lacus/USER.md` 且**绝对不包含** `users/owner.md` 的任何字符，且 `scoped-memory` SQLite 目录零写入。
4. **`===` 解析、Poke Lint 与同分支修复测试**：覆盖标准 `===` 切分、空行回退、编号/引号/Markdown 剥离、客服腔与候选雷同触发单次同分支修复，且修复后 `trunkLeafId` 仍精确回切至 `U_burst`。
5. **Keep-Alive 套接字复用与 `held` 禁重试测试**：本地模拟 `wechat-agent` HTTP/1.1 服务端，断言连续 20 次多源轮询复用同一底层 TCP 连接（连接计数 `<= 2`），且投递返回 `status: "held"` 或连接中断时立即停止后续条数、零重试推进游标。
