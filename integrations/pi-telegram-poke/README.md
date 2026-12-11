# pi-telegram-poke

基于 [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram) 的 **Poke 式多气泡发送**配套桥接。

## 和原版的差别

原版在回复 ≤4096 字时，会把流式预览**定稿成一条**消息；超长才按段落打包切分。

本 fork：

1. 丢弃单条预览定稿
2. 用 `toBubbles` 按空行切分（代码围栏不拆）
3. 逐条 `sendMessage`，中间 `sendChatAction(typing)` + 短延迟

命令与配置路径与原版相同：`~/.pi/agent/telegram.json`。

## 安装

```bash
# 先装语气层
pi install /绝对路径/pi-poke-style

# 再装本桥接；若已装 pi-telegram / pigram 等，请先 remove，避免重复发消息
pi remove git:github.com/badlogic/pi-telegram   # 若曾安装
pi install /绝对路径/pi-poke-style/integrations/pi-telegram-poke
```

然后在 Pi 里：

```
/telegram-setup
/telegram-connect
```

在 Bot 私聊发 `/start` 完成配对。

## 依赖

Peer：`@earendil-works/pi-*`（以及兼容旧名 `@mariozechner/pi-*`）、`typebox`。
气泡切分逻辑在同目录 `bubbles.ts`（从主包 vendored）。
