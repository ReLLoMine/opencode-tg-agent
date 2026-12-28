export interface InlineButton {
  text: string;
  callback_data: string;
}

export type InlineKeyboard = InlineButton[][];

export interface TgResponse<T = any> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

/** Return the new supergroup chat id when an error is a group->supergroup migration error. */
export function telegramMigrationTarget(e: unknown): number | undefined {
  if (!(e instanceof TelegramError)) return undefined;
  const id = e.migrateToChatId;
  if (typeof id !== "number" || !Number.isFinite(id) || id === 0) return undefined;
  if (!/upgraded to a supergroup|migrated to a supergroup/i.test(e.message)) return undefined;
  return id;
}

export class TelegramError extends Error {
  code: number;
  description?: string;
  retryAfter?: number;
  migrateToChatId?: number;
  constructor(method: string, res: TgResponse) {
    super(`${method}: ${res.error_code ?? "?"} ${res.description ?? "Telegram error"}`);
    this.code = res.error_code ?? 0;
    this.description = res.description;
    this.retryAfter = res.parameters?.retry_after;
    this.migrateToChatId = res.parameters?.migrate_to_chat_id;
  }
}

export interface SendOptions {
  replyTo?: number;
  keyboard?: InlineKeyboard;
  parseMode?: "HTML";
  threadId?: number;
  quote?: string;
}

export interface TgMessage {
  message_id: number;
}

/** Minimal Telegram Bot API client over fetch (no dependencies). */
export class TelegramApi {
  private readonly base: string;
  constructor(
    apiBase: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.base = apiBase.replace(/\/+$/, "");
  }

  private url(method: string): string {
    return `${this.base}/bot${this.token}/${method}`;
  }

  async call<T = any>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const res = await this.fetchImpl(this.url(method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal,
    });
    let body: TgResponse<T>;
    try {
      body = (await res.json()) as TgResponse<T>;
    } catch {
      throw new TelegramError(method, { ok: false, error_code: res.status, description: "non-JSON response" });
    }
    if (!body.ok) throw new TelegramError(method, body);
    return body.result as T;
  }

  getMe(signal?: AbortSignal) {
    return this.call<{ id: number; username?: string }>("getMe", {}, signal);
  }

  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal, allowed?: string[]) {
    return this.call<any[]>(
      "getUpdates",
      {
        offset,
        timeout: timeoutSec,
        allowed_updates: allowed ?? [
          "message",
          "edited_message",
          "channel_post",
          "edited_channel_post",
          "callback_query",
          "my_chat_member",
          "message_reaction",
          "poll_answer",
        ],
      },
      signal,
    );
  }

  sendMessage(chatId: number, text: string, opts: SendOptions = {}) {
    return this.call<TgMessage>("sendMessage", {
      chat_id: chatId,
      text,
      ...(opts.parseMode ? { parse_mode: opts.parseMode } : {}),
      ...(opts.threadId ? { message_thread_id: opts.threadId } : {}),
      ...(opts.replyTo
        ? opts.quote
          ? { reply_parameters: { message_id: opts.replyTo, quote: opts.quote.slice(0, 1024), allow_sending_without_reply: true } }
          : { reply_to_message_id: opts.replyTo, allow_sending_without_reply: true }
        : {}),
      ...(opts.keyboard ? { reply_markup: { inline_keyboard: opts.keyboard } } : {}),
    });
  }

  getFile(fileId: string) {
    return this.call<{ file_id: string; file_unique_id?: string; file_path?: string; file_size?: number }>("getFile", {
      file_id: fileId,
    });
  }

  async downloadFile(filePath: string, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.fetchImpl(`${this.base}/file/bot${this.token}/${filePath}`, { signal });
    if (!res.ok) throw new Error(`downloadFile: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  private async callMultipart<T = any>(
    method: string,
    field: string,
    filename: string,
    bytes: Uint8Array,
    params: Record<string, string>,
  ): Promise<T> {
    const form = new FormData();
    form.set("chat_id", params.chat_id);
    if (params.caption) form.set("caption", params.caption);
    if (params.parse_mode) form.set("parse_mode", params.parse_mode);
    if (params.message_thread_id) form.set("message_thread_id", params.message_thread_id);
    if (params.reply_to_message_id) form.set("reply_to_message_id", params.reply_to_message_id);
    if (params.allow_sending_without_reply) form.set("allow_sending_without_reply", params.allow_sending_without_reply);
    form.set(field, new Blob([bytes as any]), filename);
    const res = await this.fetchImpl(this.url(method), { method: "POST", body: form });
    const body = (await res.json()) as TgResponse<T>;
    if (!body.ok) throw new TelegramError(method, body);
    return body.result as T;
  }

  sendPhoto(chatId: number, filename: string, bytes: Uint8Array, caption?: string, threadId?: number, replyTo?: number) {
    return this.callMultipart<TgMessage>("sendPhoto", "photo", filename, bytes, {
      chat_id: String(chatId),
      ...(caption ? { caption, parse_mode: "HTML" } : {}),
      ...(threadId ? { message_thread_id: String(threadId) } : {}),
      ...(replyTo ? { reply_to_message_id: String(replyTo) } : {}),
    });
  }

  sendDocument(chatId: number, filename: string, bytes: Uint8Array, caption?: string, threadId?: number, replyTo?: number) {
    return this.callMultipart<TgMessage>("sendDocument", "document", filename, bytes, {
      chat_id: String(chatId),
      ...(caption ? { caption, parse_mode: "HTML" } : {}),
      ...(threadId ? { message_thread_id: String(threadId) } : {}),
      ...(replyTo ? { reply_to_message_id: String(replyTo) } : {}),
    });
  }

  sendVoice(chatId: number, filename: string, bytes: Uint8Array, caption?: string, threadId?: number, replyTo?: number) {
    return this.callMultipart<TgMessage>("sendVoice", "voice", filename, bytes, {
      chat_id: String(chatId),
      ...(caption ? { caption, parse_mode: "HTML" } : {}),
      ...(threadId ? { message_thread_id: String(threadId) } : {}),
      ...(replyTo ? { reply_to_message_id: String(replyTo) } : {}),
    });
  }

  /** Send a sticker by file_id (from a sticker pack) or upload a local .webp/.tgs/.webm sticker file. */
  sendSticker(
    chatId: number,
    spec: { fileId: string } | { filename: string; bytes: Uint8Array },
    threadId?: number,
    replyTo?: number,
  ) {
    if ("fileId" in spec) {
      return this.call<TgMessage>("sendSticker", {
        chat_id: chatId,
        sticker: spec.fileId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        ...(replyTo ? { reply_to_message_id: replyTo, allow_sending_without_reply: true } : {}),
      });
    }
    return this.callMultipart<TgMessage>("sendSticker", "sticker", spec.filename, spec.bytes, {
      chat_id: String(chatId),
      ...(threadId ? { message_thread_id: String(threadId) } : {}),
      ...(replyTo
        ? { reply_to_message_id: String(replyTo), allow_sending_without_reply: "true" }
        : {}),
    });
  }

  /** Send 2-10 photos/videos/documents as one Telegram album (sendMediaGroup). */
  async sendMediaGroup(
    chatId: number,
    items: Array<{ kind: "photo" | "video" | "document" | "audio"; filename: string; bytes: Uint8Array; caption?: string }>,
    threadId?: number,
  ): Promise<TgMessage[]> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (threadId) form.set("message_thread_id", String(threadId));
    const media = items.map((it, i) => {
      const field = `file${i}`;
      form.set(field, new Blob([it.bytes as any]), it.filename);
      return {
        type: it.kind,
        media: `attach://${field}`,
        ...(it.caption ? { caption: it.caption, parse_mode: "HTML" } : {}),
      };
    });
    form.set("media", JSON.stringify(media));
    const res = await this.fetchImpl(this.url("sendMediaGroup"), { method: "POST", body: form });
    const body = (await res.json()) as TgResponse<TgMessage[]>;
    if (!body.ok) throw new TelegramError("sendMediaGroup", body);
    return body.result as TgMessage[];
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    keyboard?: InlineKeyboard,
    parseMode?: "HTML",
  ): Promise<void> {
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      });
    } catch (e) {
      if (e instanceof TelegramError && /message is not modified/i.test(e.message)) return;
      throw e;
    }
  }

  deleteMessage(chatId: number, messageId: number) {
    return this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
  }

  answerCallbackQuery(id: string, text?: string) {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) });
  }

  sendChatAction(chatId: number, action = "typing", threadId?: number) {
    return this.call("sendChatAction", {
      chat_id: chatId,
      action,
      ...(threadId ? { message_thread_id: threadId } : {}),
    }).catch(() => undefined);
  }

  /** Set/clear a reaction; logs Telegram failures instead of swallowing them and returns success. */
  async setReaction(chatId: number, messageId: number, emoji: string): Promise<boolean> {
    try {
      await this.call("setMessageReaction", {
        chat_id: chatId,
        message_id: messageId,
        reaction: emoji ? [{ type: "emoji", emoji }] : [],
      });
      return true;
    } catch (e) {
      // Let the controller migrate and retry when the group was upgraded to a supergroup.
      if (telegramMigrationTarget(e)) throw e;
      const detail = e instanceof Error ? e.message : String(e);
      console.warn(`[tg-agent] setMessageReaction failed for ${chatId}:${messageId} (${emoji || "clear"}): ${detail}`);
      return false;
    }
  }
}
