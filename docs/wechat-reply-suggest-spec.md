# WeChat Reply-Suggest（alice → 消息候选）架构与协议规格书

> **定位**：基于 `pi-poke-style` 单一风格真源与 `wechat-agent` v2 本地只读/发送双通道，实现「监听私聊联系人 `alice` 来信 → 生成 3 条纯正 Poke 风格建议回复 → 拆条投递至「消息候选」微信群」的轻量、自包含、可长期常驻守护服务。
> **运行基线**：Node.js `>= 22.19.0`（原生 `--experimental-strip-types`，零外部运行时依赖），复用本机 `wechat-agent` v2（`127.0.0.1:8765`）与本地 OpenAI-compatible 网关（如 `gateway` `127.0.0.1:18080/v1`）。

---

## 1. 设计目标与安全不变量

### 1.1 核心目标

1. **严格单向信息流（结构级防误发）**：
   - `alice` 仅配置 `modes: ["read"]`，守护进程只调用读取/媒体接口，**绝不**向 `alice` 触发任何发送动作。
   - `消息候选`（别名 `suggest_sink`）仅配置 `modes: ["send"]`，是守护进程唯一允许投递的目标。
   - 配置加载阶段强校验 `sourceTarget !== sinkTarget`（fail-closed）。
2. **复用 `pi-poke-style` 单一风格真源**：
   - 直接复用仓内 `poke-style.md`、`src/analyze.ts`、`src/lint.ts`、`src/punctuation.ts`、`src/bubbles.ts`、`src/style.ts`，不另起炉灶复制提示词或规则。
   - 默认采用**纯 Poke 基础层**（`persona: null`，不强套角色扮演人设），生成像主人本人发出的自然熟人短句；保留可选 `persona` 字段按需扩展。
3. **长按即复制的 4 条拆分投递**：
   - 每轮有效来信按顺序拆分发送 4 条消息至「消息候选」群：
     1. **第 1 条（来信摘要）**：时间 + 来信紧凑摘要（含媒体占位）+ 引导提示；
     2. **第 2–4 条（3 条纯文本候选）**：零编号、零「方案一：」前缀、零引号包裹、零 Markdown，方便微信内直接长按单条复制粘贴。
4. **独立守护进程、零主会话污染**：
   - 作为 `pi-poke-style` 内的独立子系统（`src/wechat-suggest/` + `scripts/wechat-suggest.mjs`）由 macOS `launchd` 常驻托管，不侵占 `pi-telegram` 的 Perlica 会话上下文、记忆库或 RPC 串行队列。
5. **平滑等待 SQLCipher `keystore.json` 就绪**：
   - 当本机尚未放置 `~/Library/Application Support/wechat-agent/keystore.json` 时，服务不崩溃、不刷屏报错，按有界退避静默等待；一旦密钥就位且 `contact.db` 解析 `alice` 成功，自动完成冷启动水位对齐并进入实时监听。

### 1.2 不可妥协的安全不变量（Non-Negotiable）

| 不变量 | 约束说明 |
| --- | --- |
| **外发 `held` 绝对禁重试** | 对 `POST /v1/messages/send`，凡返回 `status: "held"` 或请求发出后出现套接字超时/断连/解析失败（`uncertainDelivery: true`），**严禁自动重试**；立即中止该轮后续投递并推进游标，防止重复刷屏。 |
| **仅对确认未发出的瞬态繁忙退避** | 仅允许对 HTTP `503 {"error":{"code":"busy","retryable":true}}` 及单目标 `status: "rejected"` 且 `reason ∈ {"idle_active", "idle_unavailable", "ui_busy"}` 执行有界退避重试。 |
| **冷启动零历史回放** | 默认 `bootstrap: "latest"`：首次拉取自动快进游标至最新 `sort_seq` 并预热近 12 条上下文，绝不对历史聊天批量轰炸候选群。 |
| **主人已抢答自动消抖** | 在来信聚合防抖窗口内若检测到 `sender_role === "self"` 新消息，说明主人已亲自回复，立即取消待生成批次并把主人回复写入上下文窗口。 |
| **原子状态与 `0o600` 权限** | 游标、去重环与上下文状态统一经临时文件 + `chmod 0o600` + `rename` 原子落盘，默认不保存任何 token/apiKey 明文。 |
| **隐私脱敏日志** | 运行日志绝不输出 Bearer Token、API Key、`wxid_*` 或原始私聊正文（仅记录消息 `key`、条数、耗时、lint 告警码、投递状态）。 |

---

## 2. 系统架构与数据流

```mermaid
flowchart LR
    WX["WeChat 4.x (SQLCipher DB + WAL)"] -->|只读解密同步| WXA["wechat-agent v2\n127.0.0.1:8765"]
    WXA -->|"POST /v1/messages/read\n(chat=alice, modes=[read])"| Poll["runner.ts\n单飞轮询 + 防抖聚合"]
    WXA -.->|"POST /v1/messages/media\n(可选图片多模态)"| Poll
    Poll <--> State["state.ts\n0o600 原子游标 / 去重环 / 上下文"]
    Poll --> Gen["generator.ts\n3 方案生成 + Poke Lint + 差异校验"]
    Gen --> Style["pi-poke-style 核心模块\npoke-style.md / analyze / lint / punctuation"]
    Gen <-->|"POST /v1/chat/completions"| LLM["本地 LLM 网关\n127.0.0.1:18080/v1"]
    Gen -->|"1 条摘要 + 3 条纯文本候选"| Send["wechat-client.ts\n严格 held 禁重试投递"]
    Send -->|"POST /v1/messages/send\n(chat=suggest_sink, modes=[send])"| WXA
    WXA -->|AXUIElement + CGEvent| Group["微信群「消息候选」"]
```

### 模块布局

```text
pi-poke-style/
├── docs/
│   └── wechat-reply-suggest-spec.md     # 本规格书
├── src/wechat-suggest/
│   ├── index.ts                         # 模块导出入口
│   ├── config.ts                        # 闭集配置校验与凭据文件引用解析
│   ├── context.ts                       # 会话边界感知上下文引擎（活跃对话 / 早期背景分段、同发言人合并与预算裁剪）
│   ├── wechat-client.ts                 # 原生 node:http wechat-agent v2 客户端与 held 状态机
│   ├── state.ts                         # 0o600 原子持久化（游标、256 去重环、近轮上下文与近轮候选）
│   ├── generator.ts                     # Poke-style 3 方案 Prompt 编排、JSON 解析、Lint/去重与单次自动修复
│   └── runner.ts                        # 单飞轮询器、突发连发防抖聚合、4 条拆分投递与优雅退出
├── scripts/
│   └── wechat-suggest.mjs               # CLI 入口（run / status / once / dry-run / reset-cursor）
└── test/
    └── wechat-suggest.test.js           # 离线全路径单元测试与本地模拟 HTTP 集成测试
```

---

## 3. 配置模型与 `wechat-agent` 接入

### 3.1 `wechat-agent/config.json` 目标增量配置

在 `/path/to/wechat-agent/config.json` 的 `targets` 中保留已有 `test_group`，新增两个能力严格隔离的目标：

```json
{
  "targets": {
    "test_group": {
      "name": "测试研报群",
      "kind": "group",
      "modes": ["send"]
    },
    "alice": {
      "name": "alice",
      "kind": "private",
      "modes": ["read"],
      "read_id": "auto"
    },
    "bob": {
      "name": "Bob",
      "kind": "private",
      "modes": ["read"],
      "read_id": "auto"
    },
    "suggest_sink": {
      "name": "消息候选",
      "kind": "group",
      "modes": ["send"]
    }
  }
}
```

- `alice.read_id = "auto"`：由 `wechat-agent` 在解密后的 `contact.db` 中执行 fail-closed 精确匹配（`remark || nick_name == "alice"` 且非 `@chatroom`，重名即拒绝）。若希望显式锁定 `wxid`，可在放置 `keystore.json` 后运行：
  ```bash
  /path/to/wechat-agent/.venv/bin/python -m wechat_agent /path/to/wechat-agent/config.json --resolve-contact alice
  ```
  并将返回的 `username` 填入 `targets.alice.read_id`。

### 3.2 `wechat-suggest.json` 守护进程配置

默认存放于 `$PI_CODING_AGENT_DIR/wechat-suggest.json`（本机部署路径 `~/.pi/agent/wechat-suggest.json`，权限 `0o600`）：

```json
{
  "enabled": true,
  "wechat": {
    "agentUrl": "http://127.0.0.1:8765",
    "tokenFile": "~/.pi/agent/wechat-token.json",
    "sources": [
      { "target": "alice", "displayName": "alice" },
      { "target": "bob", "displayName": "Bob" }
    ],
    "sinkTarget": "suggest_sink",
    "fetchImages": true,
    "maxImageBytes": 4194304,
    "readTimeoutMs": 60000
  },
  "llm": {
    "modelsJsonPath": "~/.pi/agent/models.json",
    "provider": "gateway",
    "model": "auto/deepseek-v4.1-flash",
    "timeoutMs": 60000,
    "temperature": 0.75,
    "maxTokens": 1600
  },
  "style": {
    "persona": null,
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
    "debounceMs": 3500,
    "maxDebounceMs": 12000,
    "readLimit": 50,
    "fresh": false,
    "contextWindowMessages": 16,
    "sessionGapMinutes": 90,
    "contextMaxChars": 2400,
    "recentCandidatesLimit": 12
  },
  "delivery": {
    "sendGapMs": 700,
    "maxBusyRetries": 4,
    "busyRetryDelayMs": 2000,
    "summaryMaxChars": 220,
    "includeAngleHintInSummary": false
  },
  "stateFile": "~/.pi/agent/state/wechat-suggest-state.json"
}
```

> **凭据零重复设计**：
> - `wechat.token` 与 `wechat.tokenFile` 二选一；`tokenFile` 自动兼容 `wechat-token.json`（`token` / `base_url`）与 `wechat-agent/config.json`（`server.token` / `server.bind` + `server.port`）。
> - `llm.baseUrl` + `llm.apiKey` 可直接填写，也可通过 `llm.modelsJsonPath` + `llm.provider` 自动读取 Pi 的 `models.json`（支持 `gateway`、`cpa` 等任意 OpenAI-compatible provider）。

---

## 4. 轮询、防抖与状态机设计

```mermaid
stateDiagram-v2
    [*] --> bootstrap: stateFile 不存在或 afterSeq == 0
    [*] --> polling: 已有持久化 cursor
    bootstrap --> waiting_read: read_failed / keystore 未就绪
    waiting_read --> bootstrap: 退避重试成功
    bootstrap --> polling: 快进至 tail + 预热上下文 (零投递)
    polling --> waiting_read: read_failed / 网络中断
    waiting_read --> polling: 读通道恢复
    polling --> debouncing: 收到新 peer 消息
    debouncing --> debouncing: 窗口内再收 peer 消息 (受 maxDebounceMs 上限约束)
    debouncing --> polling: 窗口内检测到 self 消息 (主人已亲自回复，取消本轮)
    debouncing --> generating: 静默满 debounceMs 或触及 maxDebounceMs
    generating --> delivering: 生成并校验通过 3 条 Poke 候选
    generating --> polling: 生成失败 (记错、推进游标或等待重试视错误类型而定)
    delivering --> polling: 4 条全部 sent 或遇到 held/永久失败后安全收口
```

### 4.1 关键细节

1. **多源并发协调（`MultiSourceSuggestRunner`）**：每个监听源独立维护游标、防抖定时器与会话上下文（`state.json` v2 按源隔离，兼容无损迁移 v1），同时共享**串行只读队列 + 错峰启动偏移**（避免多源同毫秒争抢 `wechat-agent` 的 `read_rwlock`）与 **FIFO 投递锁**（确保不同源的 4 条拆分消息成组落地、永不交错）。
2. **多消息去重**：
   - 使用 `after_seq = state.afterSeq` 请求增量页；
   - 本地维护容量 256 的 FIFO `seenKeys` 集合（键为 `item.key`，即 `svr:<id>` 或 `loc:<shard>:<id>`），二次拦截跨分片或 WAL 回滚边缘的重复消息。
3. **角色分流**：
   - `sender_role === "peer"`：追加到 `recentMessages` 与 `pendingBurst`；
   - `sender_role === "self"`：追加到 `recentMessages`；若当前存在未投递的 `pendingBurst`，立即清空 `pendingBurst`（因为主人已经在微信里亲自回过了），并提交已消费游标；
   - `sender_role === "system"`：忽略，仅推进游标。
4. **突发连发聚合（Burst Coalescing）**：
   - 朋友私聊常在 3–8 秒内连发多条短句（如「在吗」「晚上有空不」「一起吃个饭」）。
   - 首条 `peer` 消息入队记下 `firstAt`，每次新 `peer` 消息刷新 `lastAt`；当 `now - lastAt >= debounceMs` 或 `now - firstAt >= maxDebounceMs` 时合并触发一轮生成。
   - **游标提交时机**：在 `pendingBurst` 完成投递（或安全终止）后持久化 `afterSeq` 与 `seenKeys`，防止进程在防抖等待期间被重启导致漏消息。
5. **非文本与图片多模态识别支持**：
   - `text` / `quote`：提取 `item.text`；
   - `image`：
     - **`wechat-agent` 层定位与解密**：优先解析 WeChat 4.x `packed_info_data` 中的磁盘 `.dat` 文件名 stem（兼容回退 XML `md5` / `cdnthumbmd5`），结合 `hardlink.db`（`image_hardlink_info_v4` 文件名与 `dir2id` 映射 `Img/` 目录）定位 `_h.dat` → `.dat` → `_c.dat` → `_t.dat`；除明文、V1/V2 AES+XOR、V3 XOR 外，原生支持将未点开原图的 **WXGF（HEVC）** 容器经 `ffmpeg` 实时转码为高清 PNG/JPEG。
     - **守护进程层防竞态拉取**：当 `wechat.fetchImages === true` 时，串行经 `withReadLock` 调用 `POST /v1/messages/media`（单轮最多 `maxImagesPerBurst` 张，默认 `3`）；若新图后台 CDN 尚未落盘返回 `media_not_found` / `media_decrypt_failed`，自动带 `fresh: true` 退避重试（默认最多 `2` 次）；若高清原图超出 `maxImageBytes`，自动降级拉取 `variant: "thumb"`。
     - **单次调用视觉理解与跨轮视觉记忆**：带图请求自动切换至 `llm.visionModel ?? llm.model` 并扩容输出上限至 `llm.visionMaxTokens`（默认 `>= 3200`），在同一 JSON 响应中同时产出客观 `image_summary`（10–36 字核心画面与关键 OCR 文字）与 3 条自然反应的 Poke 候选（拒绝看图说话式复述画面）；`image_summary` 同时嵌入第 1 条来信摘要（`来信：[图片：...]`）并持久化至 `state.recentMessages`，让后续纯文本追问继续保有完整视觉上下文而无需重发历史 Base64。
   - `voice` / `video` / `emoji` / `app` / `file` / `other`：支持 WeChat 4.x 64 位复合 `local_type`（`(subtype << 32) | 49`）及表情 `desc` 属性，规范化渲染为紧凑占位（如 `[语音]`、`[表情: 偷笑]`、`[文件: notes.pdf]`），与同批次文本一起进入摘要与生成提示词。

---

## 5. Poke-Style 3 候选生成与质量门禁

### 5.1 提示词编排（复用 `pi-poke-style`）

System Prompt 由以下稳定区块组成：
1. **角色定位**：你正在帮主人拟写回复微信私聊好友的消息候选；你就是主人本人的发消息口吻（默认纯 Poke 风格，非客服、非机器人、非旁白解说）。
2. **纯净 Poke 风格基座**：直接加载 `loadStyleGuide()`（`poke-style.md`）；若显式配置 `style.persona`，叠加 `formatPersonaBlock(resolvePersona(...))`。
3. **当前本地时间桶**：由 `formatLocalTimeContext()` 生成（用于常识判断时段，如深夜 vs 白天）。
4. **3 方案差异化契约**：
   - 必须返回严格 JSON：`{"candidates": [{"angle": "warm", "text": "..."}, {"angle": "wit", "text": "..."}, {"angle": "direct", "text": "..."}]}`。
   - 3 条方案全部严格遵守 Poke 风格，同时覆盖 3 个自然可切换的角度：
     - `warm`（自然稳妥）：像熟人顺着接话，松弛真诚，零客套；
     - `wit`（冷面轻幽默）：留白、轻调侃或顺杆接梗，点到即止，不硬抖包袱；
     - `direct`（简短直球）：利落表态或轻轻把话题/安排往前推半步，不连环追问。
   - 严禁任何编号、引号包裹、Markdown、冒号起手、括号舞台指示或多余解释。

User Prompt 包含：
1. **对方来信风格分析**：直接调用 `analyzeUserStyle(burstText)` + `formatStyleHints(features)`，强制镜像对方的语言、长度档位、大小写及 Emoji 约束（纯媒体或纯标点来信自动从活跃对话上下文继承语种提示）。
2. **会话边界感知上下文（`src/wechat-suggest/context.ts`）**：
   - 按 `sessionGapMinutes`（默认 90 分钟）自动切分为**当前进行中对话（Active Thread，优先保留 75% 字符预算，最多 10 轮）**与**间隔前的早期背景（Earlier Background，最多 4 轮且不超过 72 小时，显式标注间隔时长与“仅作背景、不续旧话题”）**；
   - 跨天消息自动补全 `MM-DD HH:MM` 日期前缀，120 秒内同发言人连发气泡自动合并为紧凑轮次；
   - 优先提取 `[我]` 真实发出的近轮回复与近期候选共同注入防重复钩子（`lintReply` `self_repeat`）与口吻镜像。
3. **本轮最新来信**：标注时间与合并后的最新 `peer` 消息内容（若含解密图片则附带多模态 `image_url` 内容块）。

### 5.2 清洗、Lint 与差异化门禁

对模型返回的每条候选依次执行：
1. **文本净化**：
   - 去除 `<think>...</think>` 与内部标签（`cleanSanitizedOutboundText`）；
   - 剥离误带的编号/标签前缀（如 `1. `、`① `、`方案1：`、`候选1：`）与外层引号；
   - 剥离误带的 Markdown 标记（`**`、`` ` ``、`# `）；
   - 若 `normalizePunctuation` 开启，运行 `normalizeChinesePunctuation`；若 `stripTrailingPeriod` 开启，运行 `stripTrailingChatPeriod`。
2. **Poke 规则审查（`lintReply`）**：
   - 复用 `src/lint.ts` 检测客服腔（`bot_*`）、敬语「您」（`formal_nin`）、书面破折号（`literary_dash`）、直角引号（`corner_quotes`）、公文词（`written_prose`）、未经对方先发的 Emoji（`emoji_unprompted`）、复用对方 Emoji（`emoji_reused`）、短消息回复过长（`too_long_for_short_user`）及跨轮句式自重复（`self_repeat`）。
3. **候选间去重与差异检查**：
   - 归一化后完全重复、或相互触发 `findRepeatedPhrases()` / 高重叠（二元组 Jaccard `>= 0.72`）视为雷同。
4. **最多 1 次自动定向修复（Auto-Repair）**：
   - 若有效无瑕候选不足 3 条，将失败原因精确拼装为修复指令追加到对话中请求模型一次性重写；
   - 修复后仍不足 3 条时，优先采用通过清洗的候选去重补足（宁缺毋滥，绝不输出空消息或错误堆栈）。

---

## 6. 「消息候选」群 4 条拆分投递格式

每轮有效来信向 `suggest_sink`（「消息候选」群）严格按顺序发送 4 条纯文本消息，条间间隔 `delivery.sendGapMs`（默认 `700ms`）：

1. **第 1 条 — 来信摘要**（不可复制模板，纯信息头）：
   ```text
   alice · 15:42
   来信：晚上要不要一起吃点啥，我快下班了
   ↓ 3 条 Poke 建议
   ```
   - 聚合多条来信时按行或 ` / ` 紧凑拼接，超长截断至 `summaryMaxChars`（默认 220 字）并加 `…`。
2. **第 2 条 — 候选 1**（纯文本，零装饰）：
   ```text
   行啊，你几点能到，我想吃点热乎的
   ```
3. **第 3 条 — 候选 2**（纯文本，零装饰）：
   ```text
   你这算盘我在十公里外都听见了，说吧想蹭啥
   ```
4. **第 4 条 — 候选 3**（纯文本，零装饰）：
   ```text
   可以，七点左右？你有想吃的店吗
   ```

### 投递异常处理规则

| 场景 | 处理策略 |
| --- | --- |
| 单条返回 `status: "sent"` | 等待 `sendGapMs` 后发送下一条。 |
| HTTP `503 busy` 或 `rejected` (`idle_active`/`idle_unavailable`/`ui_busy`) | 确认为未发送，按 `busyRetryDelayMs`（线性/退避）最多重试 `maxBusyRetries` 次。 |
| 任一条返回 `status: "held"` 或 `uncertainDelivery: true` | **禁止重试**；立即停止该轮剩余条数，推进游标避免重放，记录 `warn` 日志。 |
| 第 1 条遇到永久拒绝（如 `draft_occupied`、`desktop_unavailable`、`target_not_found`） | 不发第 2–4 条；若为 `draft_occupied` / `desktop_unavailable`，保留在内存/退避后仅允许单轮有限重投（不跨越发送边界）。 |

---

## 7. CLI 与 macOS `launchd` 部署方案

### 7.1 CLI 命令（`scripts/wechat-suggest.mjs`）

| 命令 | 作用 |
| --- | --- |
| `run [--config <path>]` | 前台运行常驻监听守护进程（处理 `SIGINT` / `SIGTERM` 优雅收口） |
| `status [--config <path>]` | 探活 `wechat-agent` `/v1/health` + `/v1/status`、检查配置/凭据与游标状态 |
| `once [--config <path>] [--dry-run]` | 执行一次增量拉取与生成（`--dry-run` 仅打印 4 条拟投递文本，不发微信） |
| `dry-run <text> [--config <path>]` | 用真实本地 LLM 对给定测试来信现场生成 3 条 Poke 候选并展示 Lint 结果，不触碰微信 UI |
| `reset-cursor [--config <path>]` | 重置本地游标，下次启动重新执行 `latest` 冷启动对齐 |

### 7.2 本机部署清单

1. **更新 `wechat-agent` 配置并热重载**：
   - 在 `/path/to/wechat-agent/config.json` 中注册 `alice`（`modes: ["read"], read_id: "auto"`）与 `suggest_sink`（`modes: ["send"], name: "消息候选"`）；
   - 通过 `touch ~/Library/Application Support/wechat-agent/reload` 或 `launchctl kickstart -k` 平滑重载 `local.wechat-agent`。
2. **落盘守护配置**：
   - `~/.pi/agent/wechat-suggest.json`（`0o600`），引用 `wechat-token.json` 与 `models.json`，零明文凭据复制。
3. **注册并启动 LaunchAgent**：
   - `~/Library/LaunchAgents/local.pi-poke-wechat-suggest.plist`（`RunAtLoad: true`, `KeepAlive: true`, `LimitLoadToSessionType: Aqua`）；
   - 日志输出至 `~/.pi/agent/logs/wechat-suggest.out` 与 `wechat-suggest.err`。
4. **密钥激活闭环（用户侧一步完成）**：
   - 将 SQLCipher 密钥文件放置到 `~/Library/Application Support/wechat-agent/keystore.json` 并确保 `chmod 600`；
   - 可选运行 `--resolve-contact alice` 验证 `contact.db` 唯一命中；
   - `local.pi-poke-wechat-suggest` 将在 30 秒内自动从等待态切换为实时监听并完成冷启动游标对齐，无需手工重启。

---

## 8. 验收与测试矩阵

- **配置与安全**：拒绝 `sourceTarget === sinkTarget`、拒绝无效 URL/缺失凭据、支持 `tokenFile`（`wechat-token.json` & `wechat-agent/config.json`）与 `modelsJsonPath` 自动解析。
- **`wechat-agent` 客户端状态机**：覆盖 `200 sent`、`503 busy` 退避重试、`rejected(idle_active)` 重试、`status: "held"` 绝对零重试、套接字断连/超时 `uncertainDelivery: true` 零重试、token 脱敏、显式 `Content-Length`。
- **原子状态存储**：`0o600` 权限验证、`after_seq` 推进、256 容量 `seenKeys` 去重环截断、上下文窗口截断。
- **Poke 候选生成与门禁**：JSON 与围栏 JSON 解析、编号/引号/Markdown 剥离、中文标点规范化、Lint 违规（客服腔/敬语/未先发 Emoji/候选互雷同）触发定向修复、修复后通过。
- **端到端模拟闭环**：本地 mock `wechat-agent` + mock OpenAI 网关实跑：冷启动 `latest` 零回放 → `alice` 连发 2 条防抖聚合 → 向 `suggest_sink` 依次发送 1 条摘要 + 3 条纯文本候选 → 窗口内 `self` 抢答自动取消 → `keystore` 未就绪退避恢复 → `held` 中止后续投递且不重发。
