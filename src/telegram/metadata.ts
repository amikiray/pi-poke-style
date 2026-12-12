export interface TelegramRouteMetadata {
  shared: Record<string, unknown>;
  firstOnly: Record<string, unknown>;
  lastOnly: Record<string, unknown>;
  draft: Record<string, unknown>;
}

const SHARED_KEYS = [
  "message_thread_id",
  "business_connection_id",
  "disable_notification",
  "protect_content",
  "link_preview_options",
  "allow_sending_without_reply",
] as const;

const FIRST_KEYS = ["reply_parameters", "reply_to_message_id"] as const;
const LAST_KEYS = ["reply_markup"] as const;
const DRAFT_KEYS = ["message_thread_id", "business_connection_id"] as const;

export function extractRouteMetadata(
  body: Record<string, unknown> | null | undefined,
): TelegramRouteMetadata {
  const shared: Record<string, unknown> = {};
  const firstOnly: Record<string, unknown> = {};
  const lastOnly: Record<string, unknown> = {};
  const draft: Record<string, unknown> = {};

  if (!body) return { shared, firstOnly, lastOnly, draft };

  for (const k of SHARED_KEYS) {
    if (body[k] !== undefined) shared[k] = body[k];
  }
  for (const k of FIRST_KEYS) {
    if (body[k] !== undefined) firstOnly[k] = body[k];
  }
  for (const k of LAST_KEYS) {
    if (body[k] !== undefined) lastOnly[k] = body[k];
  }
  for (const k of DRAFT_KEYS) {
    if (body[k] !== undefined) draft[k] = body[k];
  }

  return { shared, firstOnly, lastOnly, draft };
}

export function mergeRouteMetadata(
  base: TelegramRouteMetadata | undefined,
  incoming: TelegramRouteMetadata | undefined,
): TelegramRouteMetadata {
  return {
    shared: { ...base?.shared, ...incoming?.shared },
    firstOnly: { ...base?.firstOnly, ...incoming?.firstOnly },
    lastOnly: { ...base?.lastOnly, ...incoming?.lastOnly },
    draft: { ...base?.draft, ...incoming?.draft },
  };
}

export function buildBubbleSendBody(
  chatId: number,
  text: string,
  index: number,
  total: number,
  meta?: TelegramRouteMetadata,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...meta?.shared,
    ...(index === 0 ? meta?.firstOnly : undefined),
    ...(index === total - 1 ? meta?.lastOnly : undefined),
    chat_id: chatId,
    text,
  };
  return out;
}

export function buildBubbleEditBody(
  chatId: number,
  messageId: number,
  text: string,
  isLast: boolean,
  meta?: TelegramRouteMetadata,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...(meta?.shared.business_connection_id !== undefined
      ? { business_connection_id: meta.shared.business_connection_id }
      : undefined),
    ...(meta?.shared.link_preview_options !== undefined
      ? { link_preview_options: meta.shared.link_preview_options }
      : undefined),
    ...(isLast ? meta?.lastOnly : undefined),
    chat_id: chatId,
    message_id: messageId,
    text,
  };
  return out;
}

export function buildDraftBody(
  chatId: number,
  draftId: number,
  text: string,
  meta?: TelegramRouteMetadata,
): Record<string, unknown> {
  return {
    ...meta?.draft,
    chat_id: chatId,
    draft_id: draftId || 1,
    text,
  };
}

export function buildChatActionBody(
  chatId: number,
  meta?: TelegramRouteMetadata,
): Record<string, unknown> {
  return {
    ...meta?.draft,
    chat_id: chatId,
    action: "typing",
  };
}
