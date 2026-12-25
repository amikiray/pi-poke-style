import type { ChatCapabilities, EnhancedMessageSink } from "../delivery-core.ts";

export type ChatPlatformId = "telegram" | "onebot" | "wechat";

export interface PlatformFeatureConfig {
  bubbles: boolean;
  steer: boolean;
  slowAck: boolean;
  progressBubbles: boolean;
  normalizePunctuation: boolean;
}

export interface OneBotFeatureConfig extends PlatformFeatureConfig {
  groupRequireAt: boolean;
  allowedUsers: string[];
  allowedGroups: string[];
}

export interface ChatPlatformAdapter {
  readonly id: string;
  readonly capabilities: ChatCapabilities;
  createSink(conversationId: string): EnhancedMessageSink;
}

export interface PlatformTransportController {
  readonly platform: ChatPlatformId;
  readonly installed: boolean;
  install(): void;
  uninstall(): void;
  arm(text: string): void;
  disarm(): void;
  suppressIntermediate(text: string): void;
  sendProgressBubble(text: string): void;
  beginTurn(promptHint?: string): void;
  beginOtherTurn(): void;
  noteToolStart(): void;
  noteToolEnd(): void;
  endTurn(): void;
  noteSteered(key: string): void;
  wasSteered(key: string): boolean;
}
