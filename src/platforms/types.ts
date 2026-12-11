/**
 * Boundary for chat platform adapters.
 *
 * A future WeChat / Discord / plain webhook adapter implements ChatPlatformAdapter
 * and reuses delivery-core for splitting, pacing, and acknowledgements. Only the
 * transport (how one message is pushed) and optional capabilities differ.
 */

import type { ChatCapabilities, EnhancedMessageSink } from "../delivery-core.ts";

export interface ChatPlatformAdapter {
  readonly id: string;
  readonly capabilities: ChatCapabilities;
  /**
   * Build a sink bound to one conversation. The core calls sendMessage once per
   * bubble; drafts/typing are optional and must be no-ops when unsupported.
   */
  createSink(conversationId: string): EnhancedMessageSink;
}
