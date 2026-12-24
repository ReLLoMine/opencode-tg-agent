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
  parameters?: { retry_after?: number };
}

export class TelegramError extends Error {
  code: number;
  retryAfter?: number;
  constructor(method: string, res: TgResponse) {
    super(`${method}: ${res.error_code ?? "?"} ${res.description ?? "Telegram error"}`);
    this.code = res.error_code ?? 0;
    this.retryAfter = res.parameters?.retry_after;
  }
}

export interface SendOptions {
  replyTo?: number;
  keyboard?: InlineKeyboard;
  parseMode?: "HTML";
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
        allowed_updates: allowed ?? ["message", "edited_message", "callback_query", "my_chat_member", "message_reaction"],
      },
      signal,
    );
  }

  sendMessage(chatId: number, text: string, opts: SendOptions = {}) {
    return this.call<TgMessage>("sendMessage", {
      chat_id: chatId,
      text,
      ...(opts.parseMode ? { parse_mode: opts.parseMode } : {}),
      ...(opts.replyTo ? { reply_to_message_id: opts.replyTo, allow_sending_without_reply: true } : {}),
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
    form.set(field, new Blob([bytes as any]), filename);
    const res = await this.fetchImpl(this.url(method), { method: "POST", body: form });
    const body = (await res.json()) as TgResponse<T>;
    if (!body.ok) throw new TelegramError(method, body);
    return body.result as T;
  }

  sendPhoto(chatId: number, filename: string, bytes: Uint8Array, caption?: string) {
    return this.callMultipart<TgMessage>("sendPhoto", "photo", filename, bytes, {
      chat_id: String(chatId),
      ...(caption ? { caption, parse_mode: "HTML" } : {}),
    });
  }

  sendDocument(chatId: number, filename: string, bytes: Uint8Array, caption?: string) {
    return this.callMultipart<TgMessage>("sendDocument", "document", filename, bytes, {
      chat_id: String(chatId),
      ...(caption ? { caption, parse_mode: "HTML" } : {}),
    });
  }

  async editMessageText(chatId: number, messageId: number, text: string, keyboard?: InlineKeyboard): Promise<void> {
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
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

  sendChatAction(chatId: number, action = "typing") {
    return this.call("sendChatAction", { chat_id: chatId, action }).catch(() => undefined);
  }

  setReaction(chatId: number, messageId: number, emoji: string) {
    return this.call("setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: emoji ? [{ type: "emoji", emoji }] : [],
    }).catch(() => undefined);
  }
}
