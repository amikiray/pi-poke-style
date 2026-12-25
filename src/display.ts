import { formatTerminalBubbles } from "./bubbles.ts";
import { stripFencedCode } from "./markdown-spans.ts";

/**
 * Display-only transformer: visually separate blank-line bubbles in the TUI.
 * Does not change session history or model context.
 */
export function terminalBubbleTransform(
  markdown: string,
  ctx: { messageType: string; isStreaming: boolean },
): string {
  if (ctx.isStreaming) return markdown;
  if (ctx.messageType !== "assistant") return markdown;
  // Skip if it looks like a heavy structured dump (many headings / huge)
  if (markdown.length > 6000) return markdown;
  if (/^#{1,3}\s/m.test(stripFencedCode(markdown)) && markdown.split("\n").length > 40) {
    return markdown;
  }
  return formatTerminalBubbles(markdown);
}
