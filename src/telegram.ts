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

/** Redact a Telegram bot token (and token-like strings) from error/log text. */
export function redactToken(text: string, token?: string): string {
  let out = String(text ?? "");
  if (token) out = out.split(token).join("***");
  out = out.replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g, "***");
  return out;
}

/** Return the new supergroup chat id when an error is a group->supergroup migration error. */
export function telegramMigrationTarget(e: unknown): number | undefined {
  if (!(e instanceof TelegramError)) return undefined;
  const id = e.migrateToChatId;
  if (typeof id !== "number" || !Number.isFinite(id) || id === 0) return undefined;
  if (!/upgraded to a supergroup|migrated to a supergroup/i.test(e.message)) return undefined;
  return id;
}

export function telegramErrorHint(
  code: number,
  _description?: string,
  retryAfter?: number,
  migrateToChatId?: number,
): string {
  let base: string;
  if (code === 401) {
    base = "Неверный или отсутствующий токен бота (token): проверьте TG_AGENT_BOT_TOKEN / tokenFile.";
  } else if (code === 429) {
    base =
      retryAfter !== undefined
        ? `Слишком много запросов: повторите через ${retryAfter} с (retry_after=${retryAfter}).`
        : "Слишком много запросов: повторите позже (используйте retry_after / Retry-After).";
  } else if (code === 403) {
    base = "Нет прав: бот не администратор чата или не имеет нужного права (проверьте права администратора/бота).";
  } else if (code === 400) {
    base = "Проверьте параметры запроса (chat_id, message_id, права/тип чата, текст/данные).";
  } else if (code === 409) {
    base = "Конфликт: возможно, установлен webhook или другой poller использует этот токен.";
  } else {
    base = "Ошибка Telegram Bot API; проверьте описание и повторите при необходимости.";
  }
  if (migrateToChatId !== undefined) {
    base += ` Чат мигрирован в супергруппу: новый chat_id=${migrateToChatId}.`;
  }
  return base;
}

function formatTelegramErrorParts(
  method: string,
  code: number,
  description: string,
  retryAfter: number | undefined,
  migrateToChatId: number | undefined,
  hint: string,
): string {
  const lines = [`${method}: ${code} ${description}`, `code: ${code}`, `description: ${description}`];
  if (retryAfter !== undefined) lines.push(`retry_after: ${retryAfter}`);
  if (migrateToChatId !== undefined) lines.push(`migrate_to_chat_id: ${migrateToChatId}`);
  lines.push(`hint: ${hint}`);
  return lines.join("\n");
}

export class TelegramError extends Error {
  method: string;
  code: number;
  description: string;
  retryAfter?: number;
  migrateToChatId?: number;
  hint: string;
  constructor(method: string, res: TgResponse) {
    const code = res.error_code ?? 0;
    const description = res.description ?? "Telegram error";
    let retryAfter = res.parameters?.retry_after;
    if (typeof retryAfter !== "number" || !Number.isFinite(retryAfter)) {
      const fromDesc = description.match(/retry after\s+(\d+(?:\.\d+)?)/i);
      retryAfter = fromDesc ? Number(fromDesc[1]) : undefined;
    }
    const migrateToChatId = res.parameters?.migrate_to_chat_id;
    const hint = telegramErrorHint(code, description, retryAfter, migrateToChatId);
    super(formatTelegramErrorParts(method, code, description, retryAfter, migrateToChatId, hint));
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
    this.migrateToChatId = migrateToChatId;
    this.hint = hint;
  }
}

/** Unified readable Telegram error contract (code, description, retry_after, migrate_to_chat_id, hint). */
export function formatTelegramError(e: TelegramError): string {
  return formatTelegramErrorParts(
    e.method,
    e.code,
    e.description,
    e.retryAfter,
    e.migrateToChatId,
    e.hint,
  );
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

export interface RateLimitOptions {
  enabled?: boolean;
  /** Global paced requests per second (default 30). */
  globalPerSec?: number;
  /** Messages per second to one chat/private dialog (default 1). */
  chatPerSec?: number;
  /** Messages per minute to one group/supergroup/channel (default 20). */
  groupPerMin?: number;
}

export interface TelegramApiOptions {
  /** Total attempts including the first one (default 4). */
  maxAttempts?: number;
  /** Upper bound for any single retry wait (default 30000 ms). */
  maxRetryWaitMs?: number;
  /** Base backoff for 5xx/network errors (default 500 ms), doubled per attempt. */
  retryBackoffMs?: number;
  rateLimit?: RateLimitOptions | false;
  /** Injectable clock/sleep for tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      return reject(err);
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

interface Bucket {
  tokens: number;
  last: number;
  ratePerMs: number;
}

/** Simple token-bucket pacer (capacity 1 per bucket: strict spacing, no bursts). */
export class TelegramPacer {
  private readonly buckets = new Map<string, Bucket>();
  private readonly chatQueues = new Map<string, Promise<void>>();
  private globalQueue: Promise<void> = Promise.resolve();
  private readonly enabled: boolean;
  private readonly globalRate: number;
  private readonly chatRate: number;
  private readonly groupRate: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(opts: RateLimitOptions | false = {}, now: () => number = Date.now, sleep = defaultSleep) {
    this.now = now;
    this.sleep = sleep;
    if (opts === false || opts.enabled === false) {
      this.enabled = false;
      this.globalRate = this.chatRate = this.groupRate = 1;
      return;
    }
    this.enabled = true;
    const globalPerSec = Number(opts.globalPerSec) > 0 ? Number(opts.globalPerSec) : 30;
    const chatPerSec = Number(opts.chatPerSec) > 0 ? Number(opts.chatPerSec) : 1;
    const groupPerMin = Number(opts.groupPerMin) > 0 ? Number(opts.groupPerMin) : 20;
    this.globalRate = globalPerSec / 1000;
    this.chatRate = chatPerSec / 1000;
    this.groupRate = groupPerMin / 60_000;
  }

  private bucket(key: string, ratePerMs: number, now: number): Bucket {
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: 1, last: now, ratePerMs };
      this.buckets.set(key, b);
    }
    const dt = Math.max(0, now - b.last);
    if (dt > 0) {
      b.tokens = Math.min(1, b.tokens + dt * b.ratePerMs);
      b.last = now;
    }
    return b;
  }

  private tryConsume(targets: Array<[string, number]>): boolean {
    const now = this.now();
    let waitMs = 0;
    for (const [key, rate] of targets) {
      const b = this.bucket(key, rate, now);
      if (b.tokens < 1) waitMs = Math.max(waitMs, (1 - b.tokens) / b.ratePerMs);
    }
    if (waitMs > 0.5) return false;
    const t = this.now();
    for (const [key, rate] of targets) {
      const b = this.bucket(key, rate, t);
      b.tokens = Math.max(0, b.tokens - 1);
    }
    return true;
  }

  private async waitTargets(targets: Array<[string, number]>, signal?: AbortSignal): Promise<void> {
    while (!this.tryConsume(targets)) {
      const now = this.now();
      let waitMs = 0;
      for (const [key, rate] of targets) {
        const b = this.bucket(key, rate, now);
        if (b.tokens < 1) waitMs = Math.max(waitMs, (1 - b.tokens) / b.ratePerMs);
      }
      await this.sleep(Math.max(1, Math.ceil(waitMs)), signal);
    }
  }

  private trackChat(key: string, task: Promise<void>): Promise<void> {
    const tail = task.then(
      () => undefined,
      () => undefined,
    );
    this.chatQueues.set(key, tail);
    tail.then(() => {
      if (this.chatQueues.get(key) === tail) this.chatQueues.delete(key);
    });
    return task;
  }

  private enqueueChat(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.chatQueues.get(key) ?? Promise.resolve();
    const task = prev.then(fn, fn);
    return this.trackChat(key, task);
  }

  private enqueueGlobal(fn: () => Promise<void>): Promise<void> {
    const prev = this.globalQueue;
    const task = prev.then(fn, fn);
    this.globalQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /**
   * Wait until global + per-chat (+ per-group for negative chat ids) buckets have a token, then consume.
   * Chat waits are serialized per chat only; the shared global queue handles just global pacing, so a
   * chat waiting ~1s does not block unrelated chats.
   */
  acquire(chatId: number | undefined, signal?: AbortSignal): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    const globalTarget: Array<[string, number]> = [["global", this.globalRate]];
    if (chatId === undefined) return this.enqueueGlobal(() => this.waitTargets(globalTarget, signal));
    const key = `chat:${chatId}`;
    const chatTargets: Array<[string, number]> = [[key, this.chatRate]];
    if (chatId < 0) chatTargets.push([`group:${chatId}`, this.groupRate]);
    if (!this.chatQueues.has(key) && this.tryConsume(chatTargets)) {
      return this.trackChat(
        key,
        this.enqueueGlobal(() => this.waitTargets(globalTarget, signal)),
      );
    }
    return this.enqueueChat(key, async () => {
      await this.waitTargets(chatTargets, signal);
      await this.enqueueGlobal(() => this.waitTargets(globalTarget, signal));
    });
  }

}

function outboundPacingChatId(method: string, params: Record<string, unknown>): number | undefined {
  if ((!/^send[A-Z]/.test(method) && method !== "forwardMessage") || method === "sendChatAction") return undefined;
  const raw = params.chat_id;
  if (raw === undefined || raw === null) return undefined;
  const chatId = Number(raw);
  return Number.isFinite(chatId) ? chatId : undefined;
}

/** Write = anything except get* Bot API methods (timeouts on writes must not be retried). */
export function isWriteApiMethod(method: string): boolean {
  return !/^get[A-Z]/.test(method);
}

function isTimeoutError(e: any): boolean {
  const name = String(e?.name ?? "");
  const code = String(e?.code ?? e?.cause?.code ?? "");
  const msg = String(e?.message ?? "");
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    code === "ETIMEDOUT" ||
    code === "ESOCKETTIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    /timed?\s*out|timeout/i.test(msg)
  );
}

function parseRetryAfter(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const num = Number(value.trim());
  if (Number.isFinite(num)) return Math.max(0, num);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, (date - Date.now()) / 1000);
  return undefined;
}

function responseRetryAfter(res: any, body: TgResponse | undefined): number | undefined {
  const fromBody = body?.parameters?.retry_after;
  if (typeof fromBody === "number" && Number.isFinite(fromBody)) return Math.max(0, fromBody);
  const header = typeof res?.headers?.get === "function" ? res.headers.get("retry-after") : undefined;
  const parsed = parseRetryAfter(header);
  if (parsed !== undefined) return parsed;
  const desc = String(body?.description ?? "");
  const m = desc.match(/retry after\s+(\d+(?:\.\d+)?)/i);
  return m ? Number(m[1]) : undefined;
}

/** Minimal Telegram Bot API client over fetch (no dependencies). */
export class TelegramApi {
  private readonly base: string;
  private readonly pacer: TelegramPacer;
  private readonly maxAttempts: number;
  private readonly maxRetryWaitMs: number;
  private readonly retryBackoffMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    apiBase: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    options: TelegramApiOptions = {},
  ) {
    this.base = apiBase.replace(/\/+$/, "");
    this.maxAttempts = Math.max(1, Math.floor(Number(options.maxAttempts) || 4));
    this.maxRetryWaitMs = Math.max(0, Number(options.maxRetryWaitMs ?? 30_000));
    this.retryBackoffMs = Math.max(0, Number(options.retryBackoffMs ?? 500));
    this.sleep = options.sleep ?? defaultSleep;
    this.pacer = new TelegramPacer(options.rateLimit ?? {}, options.now ?? Date.now, this.sleep);
  }

  private url(method: string): string {
    return `${this.base}/bot${this.token}/${method}`;
  }

  private backoffMs(attempt: number): number {
    return Math.min(this.maxRetryWaitMs, this.retryBackoffMs * 2 ** (attempt - 1));
  }

  /** Shared retry/429/5xx/safe-JSON path for JSON and multipart Bot API requests. */
  private async request<T>(
    method: string,
    opts: {
      paceChatId?: number;
      write: boolean;
      makeInit: () => RequestInit;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const { paceChatId, write, makeInit, signal } = opts;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (paceChatId !== undefined) await this.pacer.acquire(paceChatId, signal);
      let res: Response;
      try {
        res = await this.fetchImpl(this.url(method), makeInit());
      } catch (e) {
        if (signal?.aborted) throw e;
        const timeout = isTimeoutError(e);
        const retry = attempt < this.maxAttempts && !(timeout && write);
        if (!retry) {
          if (e instanceof Error) e.message = redactToken(e.message, this.token);
          throw e;
        }
        await this.sleep(this.backoffMs(attempt), signal);
        continue;
      }
      let body: TgResponse<T> | undefined;
      try {
        body = (await res.json()) as TgResponse<T>;
      } catch {
        body = undefined;
      }
      if (body?.ok) return body.result as T;
      const status = typeof body?.error_code === "number" ? body.error_code : res.status;
      const retryableStatus = status === 429 || (status >= 500 && status <= 599);
      if (retryableStatus && attempt < this.maxAttempts) {
        if (status === 429) {
          const retryAfter = responseRetryAfter(res, body);
          const waitMs =
            retryAfter !== undefined
              ? Math.min(this.maxRetryWaitMs, Math.max(0, Math.ceil(retryAfter * 1000)))
              : this.backoffMs(attempt);
          if (waitMs > 0) await this.sleep(waitMs, signal);
        } else {
          await this.sleep(this.backoffMs(attempt), signal);
        }
        continue;
      }
      const finalBody: TgResponse<T> =
        body ?? {
          ok: false,
          error_code: res.status,
          description: (res as any).statusText ? `${(res as any).statusText} (non-JSON response)` : "non-JSON response",
        };
      if (typeof finalBody.description === "string") {
        finalBody.description = redactToken(finalBody.description, this.token);
      }
      throw new TelegramError(method, finalBody);
    }
    // Unreachable: loop either returns or throws.
    throw new TelegramError(method, { ok: false, description: "retry loop exhausted" });
  }

  async call<T = any>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const paceChatId = outboundPacingChatId(method, params);
    const write = isWriteApiMethod(method);
    return this.request<T>(method, {
      paceChatId,
      write,
      signal,
      makeInit: () => ({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal,
      }),
    });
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
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/file/bot${this.token}/${filePath}`, { signal });
    } catch (e) {
      if (e instanceof Error) e.message = redactToken(e.message, this.token);
      throw e;
    }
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
    const paceChatId = Number(params.chat_id);
    const write = isWriteApiMethod(method);
    return this.request<T>(method, {
      paceChatId: Number.isFinite(paceChatId) ? paceChatId : undefined,
      write,
      makeInit: () => {
        const form = new FormData();
        form.set("chat_id", params.chat_id);
        if (params.caption) form.set("caption", params.caption);
        if (params.parse_mode) form.set("parse_mode", params.parse_mode);
        if (params.message_thread_id) form.set("message_thread_id", params.message_thread_id);
        if (params.reply_to_message_id) form.set("reply_to_message_id", params.reply_to_message_id);
        if (params.allow_sending_without_reply) form.set("allow_sending_without_reply", params.allow_sending_without_reply);
        form.set(field, new Blob([bytes as any]), filename);
        return { method: "POST", body: form };
      },
    });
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
  sendMediaGroup(
    chatId: number,
    items: Array<{ kind: "photo" | "video" | "document" | "audio"; filename: string; bytes: Uint8Array; caption?: string }>,
    threadId?: number,
  ): Promise<TgMessage[]> {
    const paceChatId = Number(chatId);
    return this.request<TgMessage[]>("sendMediaGroup", {
      paceChatId: Number.isFinite(paceChatId) ? paceChatId : undefined,
      write: true,
      makeInit: () => {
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
        return { method: "POST", body: form };
      },
    });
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
  pinChatMessage(chatId: number, messageId: number, silent = false) {
    return this.call<boolean>("pinChatMessage", {
      chat_id: chatId,
      message_id: messageId,
      ...(silent ? { disable_notification: true } : {}),
    });
  }

  unpinChatMessage(chatId: number, messageId?: number) {
    return this.call<boolean>("unpinChatMessage", {
      chat_id: chatId,
      ...(messageId ? { message_id: messageId } : {}),
    });
  }

  forwardMessage(toChatId: number, fromChatId: number, messageId: number, threadId?: number) {
    return this.call<TgMessage>("forwardMessage", {
      chat_id: toChatId,
      from_chat_id: fromChatId,
      message_id: messageId,
      ...(threadId ? { message_thread_id: threadId } : {}),
    });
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
      const detail = redactToken(
        e instanceof TelegramError ? formatTelegramError(e) : e instanceof Error ? e.message : String(e),
        this.token,
      );
      console.warn(`[tg-agent] setMessageReaction failed for ${chatId}:${messageId} (${emoji || "clear"}): ${detail}`);
      return false;
    }
  }
}
