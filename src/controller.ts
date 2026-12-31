import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expandHome, type AgentConfig } from "./config.ts";
import { MessageArchive } from "./archive.ts";
import {
  TelegramApi,
  TelegramError,
  formatTelegramError,
  redactToken,
  telegramMigrationTarget,
  type InlineKeyboard,
} from "./telegram.ts";
import {
  ALLOWED_REACTION_EMOJIS,
  API_RESULT_MAX_CHARS,
  CHAT_ACTIONS,
  BOT_COMMANDS,
  HELP_TEXT_MD,
  PLUGIN_VERSION,
  READ_ONLY_API_METHODS,
  approvePending,
  buildPromptText,
  canonicalAllowedReaction,
  formatChatsMd,
  formatNoPreviousSessionMd,
  formatPendingMd,
  formatSessionAlreadyCurrentMd,
  formatSessionAmbiguousMd,
  formatSessionNotFoundMd,
  formatSessionsMd,
  formatSessionSwitchedMd,
  mdSafeText,
  chatKind,
  describeFormFields,
  formatExecutionError,
  formatHistoryLine,
  joinLinesTruncated,
  markdownToHtml,
  parseArchiveDateBound,
  parseFormAnswer,
  parseTgMessage,
  parseTgReaction,
  resolveSessionArg,
  shortenForCard,
  splitText,
  uniqueAlias,
  type InboundMessage,
} from "./pure.ts";
import {
  SESSION_HISTORY_LIMIT,
  defaultOpenCodeDbPath,
  isSessionDescendantOf,
  mergeSessionLists,
  normalizeSessionHistory,
  normalizeTs,
  parseDelegatedSessionsRegistry,
  readSessionContextFromDb,
  readSessionParentsFromDb,
  readSessionsFromDb,
  type SessionContext,
} from "./sessions.ts";
import {
  listPendingPermissionsHttp,
  readServiceInfo,
  replyPermissionHttp,
  type PendingPermissionItem,
} from "./opencode-service.ts";
import type {
  Access,
  ArchivedMsg,
  CardRef,
  FileRef,
  FormField,
  Origin,
  PendingAccess,
  PendingForm,
  PermissionCard,
  QueueItem,
  SessionRecord,
  Turn,
} from "./types.ts";

const K_ACCESS = "tg.access";
const K_PENDING = "tg.pending";
const K_OFFSET = "tg.offset";
const K_SESSION = "tg.session";
const K_SINCE = "tg.since";
const K_SESSIONS = "tg.sessions";
const K_LEASE = "tg.lease";
const K_OWNER = "tg.owner";
const LEASE_TTL_MS = 90_000;
const DOWNLOADABLE_MEDIA = new Set(["photo", "document", "video", "video_note", "voice", "audio", "sticker", "animation"]);
const STICKER_CACHE_TTL_MS = 3_600_000;
const STICKER_EXT_RE = /\.(webp|tgs|webm)$/i;
const PERMISSION_CARD_MAX = 50;
const POLL_META_MAX = 500;
const STICKER_SETS_MAX = 40;
const STICKER_PREVIEW_CACHE_MAX = 500;
const CURRENT_REACTION_MAX = 1_000;
const AGENT_REACTION_KEYS_MAX = 1_000;
const SESSION_PARENT_CACHE_TTL_MS = 30_000;
const PERMISSION_RECONCILE_MS = 5 * 60_000;
const LOG_MAX_BYTES = 512 * 1024;
const LOG_DUP_WINDOW_MS = 5_000;

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const first = map.keys().next().value as K | undefined;
    if (first === undefined) break;
    map.delete(first);
  }
}

function lruAdd(set: Set<string>, key: string, max: number): void {
  set.delete(key);
  set.add(key);
  while (set.size > max) {
    const first = set.values().next().value as string | undefined;
    if (first === undefined) break;
    set.delete(first);
  }
}

function dirStats(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const walk = (d: string): void => {
    let entries: Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>;
    try {
      entries = readdirSync(d, { withFileTypes: true }) as any;
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(d, e.name);
      try {
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) {
          files++;
          bytes += statSync(full).size;
        }
      } catch {
        // ignore unreadable entries
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 Б";
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} МБ`;
  return `${(n / 1073741824).toFixed(2)} ГБ`;
}

function emojiBase(e: string): string {
  return e.replace(/\uFE0F/g, "").trim();
}


function callbackUserName(from: any): string {
  if (!from) return "unknown";
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ").trim() || from.username || `id=${from.id ?? "?"}`;
  return from.username ? `${name} (@${from.username})` : name;
}

interface PendingAsk {
  token: string;
  chatId: number;
  messageId: number;
  threadId?: number;
  text: string;
  options: string[];
  multiple: boolean;
  selected: Set<number>;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (result: string) => void;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}

function shortToken(n = 6): string {
  return randomBytes(8).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, n).padEnd(n, "x");
}

function describeError(e: unknown): string {
  let text: string;
  if (e instanceof TelegramError) text = formatTelegramError(e);
  else if (e instanceof Error) text = e.message;
  else {
    try {
      text = JSON.stringify(e).slice(0, 500);
    } catch {
      text = String(e);
    }
  }
  return redactToken(text);
}

export class TgAgent {
  readonly ownerId = randomUUID();
  private readonly aborter = new AbortController();
  private access: Record<string, Access> = {};
  private pending: Record<string, PendingAccess> = {};
  private offset = 0;
  private sessionID?: string;
  private sessions: SessionRecord[] = [];
  private ownerChatId?: number;
  private botId?: number;
  private botUsername?: string;
  private leaseHeld = false;
  private pollerBeatAt = 0;
  private startedAt = Date.now();
  private turns = new Map<string, Turn>();
  private queues = new Map<string, QueueItem[]>();
  private permissionCards = new Map<string, PermissionCard>();
  private permByRequest = new Map<string, string>();
  private permissionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private forms = new Map<string, PendingForm>();
  private pendingAsks = new Map<string, PendingAsk>();
  private mediaGroups = new Map<string, { msgs: InboundMessage[]; timer: ReturnType<typeof setTimeout> }>();
  private messageDebounce = new Map<string, { msgs: InboundMessage[]; timer: ReturnType<typeof setTimeout> }>();
  private pollMeta = new Map<string, { chatId: number; messageId: number }>();
  private stickerSets = new Map<
    string,
    { name: string; title: string; sticker_type: string; stickers: any[]; fetchedAt: number }
  >();
  private stickerPreviewCache = new Map<
    string,
    { path: string; ext: string; framePath?: string; kind: "static" | "animated" | "video" }
  >();
  private reactionTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; token: number }>();
  /** Manually requested chat actions (telegram_typing): keep-alive timers keyed "chatId:threadId:action". */
  private manualTyping = new Map<
    string,
    { interval: ReturnType<typeof setInterval>; deadline: ReturnType<typeof setTimeout> }
  >();
  private currentReaction = new Map<string, string>();
  private agentReactionKeys = new Set<string>();
  private reactionToken = 0;
  private timers: Array<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>> = [];
  private stopped = false;
  private sessionLock: Promise<void> = Promise.resolve();
  /** Short-lived cache of session_v2 id -> parent_id for permission/form session filtering. */
  private sessionParentsCache?: {
    at: number;
    parents: Map<string, string | null>;
    error?: string;
  };
  private reconcileInFlight = false;
  private lastWarnFile?: { text: string; at: number };
  /** mtime/size cache of the delegated-sessions registry written by opencode-sessions-plugin. */
  private delegatedSessionsCache?: {
    path: string;
    mtimeMs: number;
    size: number;
    sessions: Map<string, number>;
    error?: string;
  };

  constructor(
    private readonly ctx: any,
    private readonly cfg: AgentConfig,
    private readonly api: TelegramApi,
    private readonly archive: MessageArchive,
  ) {}

  private redactArgs(args: unknown[]): unknown[] {
    return args.map((a) => {
      if (typeof a === "string") return redactToken(a, this.cfg.token);
      if (a instanceof Error) {
        if (this.cfg.token) a.message = redactToken(a.message, this.cfg.token);
        return a;
      }
      return a;
    });
  }

  log(...args: unknown[]): void {
    console.log("[tg-agent]", ...this.redactArgs(args));
  }

  warn(...args: unknown[]): void {
    const redacted = this.redactArgs(args);
    console.warn("[tg-agent]", ...redacted);
    this.writeWarnFile(redacted);
  }

  /** Append warns to <project>/.tg-agent/tg-agent.log with size rotation and duplicate throttling. */
  private writeWarnFile(redacted: unknown[]): void {
    try {
      const file = this.cfg.logFile;
      if (!file) return;
      const line = redacted
        .map((a) => {
          if (typeof a === "string") return a;
          if (a instanceof Error) return a.message;
          try {
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        })
        .join(" ");
      const now = Date.now();
      if (this.lastWarnFile && this.lastWarnFile.text === line && now - this.lastWarnFile.at < LOG_DUP_WINDOW_MS) return;
      this.lastWarnFile = { text: line, at: now };
      mkdirSync(dirname(file), { recursive: true });
      try {
        const st = statSync(file);
        if (st.size >= LOG_MAX_BYTES) {
          const rotated = `${file}.1`;
          try {
            if (existsSync(rotated)) unlinkSync(rotated);
          } catch {
            // ignore
          }
          renameSync(file, rotated);
        }
      } catch {
        // file does not exist yet
      }
      appendFileSync(file, `${new Date(now).toISOString()} [tg-agent] ${line}\n`, "utf8");
    } catch {
      // never let diagnostics logging break the agent
    }
  }

  private get ctxSession() {
    return this.ctx.session;
  }

  private kk(base: string): string {
    return this.cfg.namespace ? `${this.cfg.namespace}:${base}` : base;
  }

  async start(): Promise<void> {
    const kv = this.ctx.storage;
    this.access = ((await kv.get(this.kk(K_ACCESS)).catch(() => undefined)) as Record<string, Access>) ?? {};
    this.pending = ((await kv.get(this.kk(K_PENDING)).catch(() => undefined)) as Record<string, PendingAccess>) ?? {};
    this.offset = Number(await kv.get(this.kk(K_OFFSET)).catch(() => 0)) || 0;
    const stored = await kv.get(this.kk(K_SESSION)).catch(() => undefined);
    if (typeof stored === "string" && stored) this.sessionID = stored;
    const storedSessions = await kv.get(this.kk(K_SESSIONS)).catch(() => undefined);
    this.sessions = normalizeSessionHistory(storedSessions);
    const storedOwner = await kv.get(this.kk(K_OWNER)).catch(() => undefined);
    if (typeof storedOwner === "number" && Number.isFinite(storedOwner)) this.ownerChatId = storedOwner;

    let changed = false;
    // Upgrade legacy bootstrap entries written by older versions without the bootstrap flag.
    for (const [key, entry] of Object.entries(this.access)) {
      if (entry && entry.title === "bootstrap" && !entry.bootstrap) {
        entry.bootstrap = true;
        entry.kind = entry.chatId < 0 ? "group" : "private";
        entry.alias = uniqueAlias(undefined, entry.chatId, Object.fromEntries(Object.entries(this.access).filter(([k]) => k !== key)));
        changed = true;
      }
    }
    for (const id of this.cfg.chatIDs) {
      const key = String(id);
      if (!this.access[key]) {
        this.access[key] = {
          chatId: id,
          kind: id < 0 ? "group" : "private",
          title: "bootstrap",
          alias: uniqueAlias(undefined, id, this.access),
          approvedAt: Date.now(),
          lastUsed: Date.now(),
          bootstrap: true,
        };
        changed = true;
      }
    }
    if (changed) await this.saveAccess();

    void this.eventLoop();
    void this.pollLoop();
    this.scheduleKeepAlive();
    const reconcileIv = setInterval(() => {
      if (this.leaseHeld && !this.stopped) void this.reconcilePendingPermissions();
    }, PERMISSION_RECONCILE_MS);
    reconcileIv.unref?.();
    this.timers.push(reconcileIv);
    void this.setupBotInfo();
  }

  /** getMe + register the bot command menu (setMyCommands); failures never break startup. */
  async setupBotInfo(): Promise<void> {
    try {
      const me = await this.api.getMe(this.aborter.signal);
      this.botId = me.id;
      this.botUsername = me.username;
      this.log(`started as @${me.username ?? me.id}, chats=${Object.keys(this.access).length}`);
    } catch (e) {
      this.warn(`getMe failed: ${describeError(e)}`);
      return;
    }
    try {
      await this.api.call("setMyCommands", { commands: BOT_COMMANDS.map((c) => ({ ...c })) });
    } catch (e) {
      this.warn(`setMyCommands failed: ${describeError(e)}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.aborter.abort();
    for (const t of this.timers) {
      clearTimeout(t as any);
      clearInterval(t as any);
    }
    this.timers = [];
    for (const g of this.mediaGroups.values()) clearTimeout(g.timer);
    this.mediaGroups.clear();
    for (const b of this.messageDebounce.values()) clearTimeout(b.timer);
    this.messageDebounce.clear();
    for (const r of this.reactionTimers.values()) clearTimeout(r.timer);
    this.reactionTimers.clear();
    for (const t of this.manualTyping.values()) {
      clearInterval(t.interval);
      clearTimeout(t.deadline);
    }
    this.manualTyping.clear();
    const askJobs: Array<Promise<unknown>> = [];
    for (const ask of this.pendingAsks.values()) {
      if (ask.timer) clearTimeout(ask.timer);
      if (!ask.settled) {
        ask.settled = true;
        const summary = "Плагин остановлен — ответ на вопрос не получен.";
        ask.resolve(summary);
        if (ask.messageId > 0) askJobs.push(this.editAskFinal(ask, summary).catch(() => undefined));
      }
    }
    this.pendingAsks.clear();
    for (const t of this.permissionTimers.values()) clearTimeout(t);
    this.permissionTimers.clear();
    // Best-effort cleanup before hot reload: clear in-flight/queued status reactions and remove
    // system cards that cannot survive a reload (their in-memory routing maps are lost).
    await this.cleanupOnStop();
    if (askJobs.length > 0) {
      let askTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(askJobs),
        new Promise<void>((resolve) => {
          askTimer = setTimeout(resolve, 1000);
          askTimer.unref?.();
        }),
      ]).catch(() => undefined);
      if (askTimer) clearTimeout(askTimer);
    }
    this.turns.clear();
    this.queues.clear();
    this.permissionCards.clear();
    this.permByRequest.clear();
    this.forms.clear();
    this.currentReaction.clear();
    this.agentReactionKeys.clear();
    this.pollMeta.clear();
    this.stickerSets.clear();
    this.stickerPreviewCache.clear();
    // Release the poller lease immediately so a reloaded instance takes over without waiting for TTL.
    if (this.leaseHeld) {
      this.leaseHeld = false;
      const cur = (await this.ctx.storage.get(this.kk(K_LEASE)).catch(() => undefined)) as { owner?: string } | undefined;
      if (cur?.owner === this.ownerId) {
        await this.ctx.storage.set(this.kk(K_LEASE), { owner: this.ownerId, at: 0 }).catch(() => undefined);
      }
    }
  }

  private async cleanupOnStop(): Promise<void> {
    const jobs: Array<Promise<unknown>> = [];
    const seenReactions = new Set<string>();
    const seenCards = new Set<string>();
    const clearReaction = (chatId: number, messageId: number) => {
      const key = `${chatId}:${messageId}`;
      if (seenReactions.has(key)) return;
      seenReactions.add(key);
      jobs.push(this.api.setReaction(chatId, messageId, "").catch(() => undefined));
    };
    const deleteCard = (chatId: number, messageId: number) => {
      const key = `${chatId}:${messageId}`;
      if (seenCards.has(key)) return;
      seenCards.add(key);
      jobs.push(this.api.deleteMessage(chatId, messageId).catch(() => undefined));
    };
    for (const [key, emoji] of this.currentReaction) {
      if (!emoji) continue;
      if (this.agentReactionKeys.has(key)) continue; // agent-chosen reaction survives reload
      const [cid, mid] = key.split(":");
      const chatId = Number(cid);
      const messageId = Number(mid);
      if (Number.isFinite(chatId) && Number.isFinite(messageId)) clearReaction(chatId, messageId);
    }
    for (const turn of this.turns.values()) {
      this.stopTyping(turn);
      for (const r of turn.reactionMessages) clearReaction(r.chatId, r.messageId);
    }
    for (const queue of this.queues.values()) {
      for (const item of queue) clearReaction(item.origin.chatId, item.origin.messageId);
    }
    for (const card of this.permissionCards.values()) {
      if (card.settled) continue;
      for (const c of card.cards) deleteCard(c.chatId, c.messageId);
    }
    for (const form of this.forms.values()) {
      for (const c of form.cards) deleteCard(c.chatId, c.messageId);
    }
    if (jobs.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(jobs),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2000);
        timer.unref?.();
      }),
    ]).catch(() => undefined);
    if (timer) clearTimeout(timer);
  }

  /** Re-read shared KV state (several location instances may share one plugin storage). */
  private async refreshState(): Promise<void> {
    try {
      const [a, p] = await Promise.all([
        this.ctx.storage.get(this.kk(K_ACCESS)),
        this.ctx.storage.get(this.kk(K_PENDING)),
      ]);
      this.access = ((a as Record<string, Access>) ?? this.access) || {};
      this.pending = ((p as Record<string, PendingAccess>) ?? this.pending) || {};
    } catch {
      // keep in-memory state
    }
  }

  private async saveAccess(): Promise<void> {
    await this.ctx.storage.set(this.kk(K_ACCESS), this.access).catch((e: unknown) => this.warn("save access", e));
  }

  private async savePending(): Promise<void> {
    await this.ctx.storage.set(this.kk(K_PENDING), this.pending).catch((e: unknown) => this.warn("save pending", e));
  }

  private async saveOffset(): Promise<void> {
    await this.ctx.storage.set(this.kk(K_OFFSET), this.offset).catch((e: unknown) => this.warn("save offset", e));
  }

  /** Move an approved access entry / pending request from an old group id to the upgraded supergroup id. */
  private async migrateChat(
    oldChatId: number,
    newChatId: number,
    opts: { title?: string; reason?: string } = {},
  ): Promise<Access | undefined> {
    if (
      !Number.isFinite(oldChatId) ||
      !Number.isFinite(newChatId) ||
      oldChatId === newChatId
    ) {
      return undefined;
    }
    const oldKey = String(oldChatId);
    const newKey = String(newChatId);
    const old = this.access[oldKey];
    const existing = this.access[newKey];
    let changed = false;
    let migrated: Access | undefined;

    if (old) {
      old.chatId = newChatId;
      if (old.bootstrap) {
        delete old.bootstrap;
        old.kind = "supergroup";
      }
      if (old.kind === "group") old.kind = "supergroup";
      if (!old.title && opts.title) old.title = opts.title;
      if (existing) {
        // The new supergroup may already have an approved entry (e.g. duplicate old record):
        // keep the existing entry but ensure alias/title are preserved and drop the stale one.
        const merged: Access = {
          ...old,
          ...existing,
          chatId: newChatId,
          kind: existing.kind === "group" ? "supergroup" : existing.kind,
          alias: existing.alias || old.alias,
          title: existing.title ?? old.title ?? opts.title,
        };
        this.access[newKey] = merged;
        migrated = merged;
      } else {
        this.access[newKey] = old;
        migrated = old;
      }
      delete this.access[oldKey];
      // Update in-flight origins so subsequent replies/cleanup target the new supergroup id.
      for (const turn of this.turns.values()) {
        if (turn.origin.chatId === oldChatId) turn.origin.chatId = newChatId;
      }
      for (const queue of this.queues.values()) {
        for (const item of queue) if (item.origin.chatId === oldChatId) item.origin.chatId = newChatId;
      }
      changed = true;
      this.log(
        `chat migrated: ${oldChatId} -> ${newChatId} (alias=${migrated.alias}, title=${migrated.title ?? "—"})` +
          `${existing ? " [merged with existing]" : ""}${opts.reason ? `, reason=${opts.reason}` : ""}`,
      );
    }

    const oldPending = this.pending[oldKey];
    if (oldPending) {
      delete this.pending[oldKey];
      changed = true;
      if (oldPending.cards?.length) await this.deleteCards(oldPending.cards);
      this.log(`pending migrated/cleaned: ${oldChatId} -> ${newChatId} (code=${oldPending.code})`);
    }

    if (changed) {
      await this.saveAccess();
      if (oldPending) await this.savePending();
    }
    if (oldPending && !this.access[newKey] && !this.pending[newKey]) {
      await this.requestAccess({ id: newChatId, type: "supergroup", title: opts.title ?? oldPending.title });
    }
    return migrated;
  }

  /** Run a chat-scoped Bot API call; on "upgraded to a supergroup" migrate access and retry on the new id. */
  private async withChatMigration<T>(
    chatId: number,
    call: (chatId: number) => Promise<T>,
  ): Promise<{ result: T; chatId: number }> {
    try {
      return { result: await call(chatId), chatId };
    } catch (e) {
      const newChatId = telegramMigrationTarget(e);
      if (newChatId === undefined || newChatId === chatId) throw e;
      await this.migrateChat(chatId, newChatId, { reason: "send error: upgraded to supergroup" });
      return { result: await call(newChatId), chatId: newChatId };
    }
  }

  private async loadSessionHistory(): Promise<SessionRecord[]> {
    const raw = await this.ctx.storage.get(this.kk(K_SESSIONS)).catch(() => undefined);
    if (raw === undefined) return this.sessions;
    this.sessions = normalizeSessionHistory(raw);
    return this.sessions;
  }

  private async saveSessionHistory(list: SessionRecord[]): Promise<void> {
    const trimmed = list.slice(0, SESSION_HISTORY_LIMIT);
    this.sessions = trimmed;
    await this.ctx.storage
      .set(this.kk(K_SESSIONS), trimmed)
      .catch((e: unknown) => this.warn("save sessions", e));
  }

  /** Upsert a session into the bot's KV history (newest first, capped). */
  private async rememberSession(
    id: string,
    meta: { createdAt?: number; title?: string; label?: string; lastUsedAt?: number } = {},
  ): Promise<void> {
    if (!id) return;
    const now = Date.now();
    const list = await this.loadSessionHistory();
    const prev = list.find((s) => s.id === id);
    const rest = list.filter((s) => s.id !== id);
    const createdAt = normalizeTs(meta.createdAt) ?? prev?.createdAt;
    const lastUsedAt = normalizeTs(meta.lastUsedAt) ?? now;
    const title = meta.title?.trim() || prev?.title;
    const label = meta.label?.trim() || prev?.label;
    const rec: SessionRecord = {
      id,
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
      ...(title ? { title } : {}),
      ...(label ? { label } : {}),
    };
    await this.saveSessionHistory([rec, ...rest]);
  }

  private async touchSession(id: string): Promise<void> {
    if (!id) return;
    try {
      await this.rememberSession(id);
    } catch {
      // history is best-effort
    }
  }

  /** Live OpenCode sessions from the real DB (`session_v2`), with plugin API fallback. */
  private async fetchOpenCodeSessions(): Promise<SessionRecord[]> {
    const directory =
      typeof this.ctx.location?.directory === "string" && this.ctx.location.directory
        ? this.ctx.location.directory
        : undefined;
    const title = this.cfg.sessionTitle;
    const dbPath = this.cfg.sessionsDb || defaultOpenCodeDbPath();
    const fromDb = await readSessionsFromDb(dbPath, { directory, title }).catch(() => []);
    if (fromDb.length > 0) return fromDb;
    if (typeof this.ctx.session?.list === "function") {
      try {
        const res = await this.ctx.session.list({ limit: 50, order: "desc" });
        const rows: any[] = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
        const out: SessionRecord[] = [];
        for (const s of rows) {
          if (!s || s.parentID) continue;
          const dirOk = directory && typeof s.directory === "string" && s.directory === directory;
          const titleOk = title && typeof s.title === "string" && s.title === title;
          if (!dirOk && !titleOk) continue;
          const id = typeof s.id === "string" ? s.id : "";
          if (!id) continue;
          const rec: SessionRecord = { id };
          const createdAt = normalizeTs(s.time?.created ?? s.time_created ?? s.created);
          const lastUsedAt = normalizeTs(s.time?.updated ?? s.time_updated ?? s.updated);
          if (createdAt !== undefined) rec.createdAt = createdAt;
          if (lastUsedAt !== undefined) rec.lastUsedAt = lastUsedAt;
          if (typeof s.title === "string" && s.title.trim()) rec.title = s.title.trim();
          out.push(rec);
        }
        if (out.length > 0) return out;
      } catch (e) {
        this.warn("session.list failed:", describeError(e));
      }
    }
    return [];
  }

  private async saveSession(
    id: string,
    meta: { createdAt?: number; title?: string; label?: string } = {},
  ): Promise<void> {
    this.sessionID = id;
    await this.ctx.storage.set(this.kk(K_SESSION), id).catch((e: unknown) => this.warn("save session", e));
    await this.rememberSession(id, meta);
  }

  // ------------------------------------------------------------------ lease

  private async renewLease(): Promise<boolean> {
    const kv = this.ctx.storage;
    const now = Date.now();
    const cur = (await kv.get(this.kk(K_LEASE)).catch(() => undefined)) as { owner?: string; at?: number } | undefined;
    const wasHeld = this.leaseHeld;
    if (!cur || cur.owner === this.ownerId || now - (cur.at ?? 0) > LEASE_TTL_MS) {
      await kv.set(this.kk(K_LEASE), { owner: this.ownerId, at: now }).catch(() => undefined);
      this.leaseHeld = true;
      this.pollerBeatAt = now;
      if (!wasHeld && !this.stopped) void this.reconcilePendingPermissions();
      return true;
    }
    this.leaseHeld = false;
    return false;
  }

  // ------------------------------------------------------------------- poll

  private async pollLoop(): Promise<void> {
    let backoff = 1000;
    while (!this.aborter.signal.aborted && !this.stopped) {
      if (!(await this.renewLease())) {
        await sleep(10_000, this.aborter.signal);
        continue;
      }
      try {
        const updates = await this.api.getUpdates(this.offset, this.cfg.pollTimeoutSec, this.aborter.signal);
        backoff = 1000;
        if (Array.isArray(updates) && updates.length > 0) {
          for (const u of updates) {
            if (typeof u?.update_id === "number") this.offset = u.update_id + 1;
            try {
              await this.handleUpdate(u);
            } catch (e) {
              this.warn("update failed:", describeError(e));
            }
          }
          await this.saveOffset();
        }
      } catch (e) {
        if (this.aborter.signal.aborted) return;
        if (e instanceof TelegramError && e.code === 409) {
          this.warn("getUpdates 409: another poller uses this token; retrying in 10s");
          await sleep(10_000, this.aborter.signal);
        } else if (e instanceof TelegramError && e.code === 429) {
          const wait = (e.retryAfter ?? 5) * 1000;
          this.warn(`getUpdates 429: retry after ${wait}ms`);
          await sleep(wait, this.aborter.signal);
        } else {
          this.warn("getUpdates error:", describeError(e));
          await sleep(backoff, this.aborter.signal);
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
    }
  }

  // ----------------------------------------------------------------- events

  private async eventLoop(): Promise<void> {
    while (!this.aborter.signal.aborted && !this.stopped) {
      try {
        for await (const ev of this.ctx.event.subscribe({ signal: this.aborter.signal })) {
          if (this.aborter.signal.aborted) break;
          // Only the poller/lease holder projects events into Telegram (avoids duplicate
          // cards when the plugin is loaded in several locations of the same server).
          if (!this.leaseHeld) continue;
          try {
            await this.handleEvent(ev);
          } catch (e) {
            this.warn("event failed:", describeError(e));
          }
        }
      } catch (e) {
        if (this.aborter.signal.aborted) return;
        this.warn("event stream error:", describeError(e));
      }
      if (!this.aborter.signal.aborted) await sleep(1500, this.aborter.signal);
    }
  }

  private async handleEvent(ev: any): Promise<void> {
    const type = ev?.type;
    const d = ev?.data ?? ev ?? {};
    switch (type) {
      case "session.execution.started": {
        const turn = this.turns.get(String(d.sessionID ?? ""));
        if (turn && this.cfg.typingIndicator) void this.api.sendChatAction(turn.origin.chatId, "typing", turn.origin.threadId);
        return;
      }
      case "session.execution.succeeded": {
        const sid = String(d.sessionID ?? "");
        if (this.turns.has(sid)) await this.finishTurn(sid, "ok");
        return;
      }
      case "session.execution.interrupted": {
        const sid = String(d.sessionID ?? "");
        if (this.turns.has(sid)) await this.finishTurn(sid, "interrupted");
        return;
      }
      case "session.execution.failed": {
        const sid = String(d.sessionID ?? "");
        if (this.turns.has(sid)) {
          await this.finishTurn(sid, "error", formatExecutionError(d.error ?? d.message ?? d));
        }
        return;
      }
      case "permission.asked":
        await this.handlePermissionAsked(d);
        return;
      case "permission.replied":
      case "permission.rejected":
        await this.handlePermissionReplied(d);
        return;
      case "form.created":
        await this.handleFormCreated(d);
        return;
      case "form.replied":
      case "form.cancelled":
        await this.handleFormClosed(d, type);
        return;
      default:
        return;
    }
  }

  // --------------------------------------------------------------- inbound

  private async handleUpdate(u: any): Promise<void> {
    await this.refreshState();
    if (u.message || u.channel_post) return this.handleMessage(u.message ?? u.channel_post);
    if (u.edited_message || u.edited_channel_post) return this.handleEditedMessage(u.edited_message ?? u.edited_channel_post);
    if (u.callback_query) return this.handleCallback(u.callback_query);
    if (u.message_reaction) return this.handleReaction(u.message_reaction);
    if (u.poll_answer) return this.handlePollAnswer(u.poll_answer);
    if (u.my_chat_member) {
      const m = u.my_chat_member;
      const st = m.new_chat_member?.status;
      const entry = this.access[String(m.chat?.id)];
      if (entry?.bootstrap) {
        await this.syncAccessFromChat(entry, { chatType: m.chat?.type, title: m.chat?.title });
      }
      if ((st === "member" || st === "administrator") && !this.isApproved(m.chat?.id)) {
        await this.requestAccess(m.chat);
      }
    }
  }

  private isApproved(chatId: number | undefined): boolean {
    return chatId !== undefined && !!this.access[String(chatId)];
  }

  /** User reactions (message_reaction update): archive only, never wake the agent. */
  private async handleReaction(raw: any): Promise<void> {
    const r = parseTgReaction(raw);
    if (!r) return;
    const entry = this.access[String(r.chatId)];
    if (!entry) return; // unapproved chat: ignore
    await this.syncAccessFromChat(entry, { chatType: r.chatType, title: r.chatTitle });
    entry.lastUsed = Date.now();
    const summary = [
      r.added.length ? `+${r.added.join(" ")}` : "",
      r.removed.length ? `−${r.removed.join(" ")}` : "",
    ]
      .filter(Boolean)
      .join(" ");
    this.archive.append({
      chatId: r.chatId,
      messageId: r.messageId,
      ts: r.dateMs || Date.now(),
      direction: "reaction",
      userId: r.userId,
      userName: r.userName,
      text: summary,
      reaction: { added: r.added, removed: r.removed },
    });
  }

  private approvedChats(): Access[] {
    return Object.values(this.access).sort((a, b) => b.lastUsed - a.lastUsed);
  }

  /**
   * Confirm a bootstrap entry (or fill missing metadata) from a real Telegram chat update.
   * Bootstrap entries are never treated as confirmed private chats until this runs.
   */
  private async syncAccessFromChat(
    entry: Access,
    info: { chatType?: string; title?: string; fromName?: string },
  ): Promise<void> {
    let changed = false;
    const kind = info.chatType ? chatKind(info.chatType) : entry.kind;
    const title = info.title ?? (kind === "private" ? info.fromName : undefined);
    if (entry.bootstrap) {
      delete entry.bootstrap;
      if (entry.kind !== kind) entry.kind = kind;
      if (title && title.trim()) entry.title = title.trim();
      else if (entry.title === "bootstrap") delete entry.title;
      changed = true;
    } else {
      if (entry.kind !== kind) {
        entry.kind = kind;
        changed = true;
      }
      if (!entry.title && title && title.trim()) {
        entry.title = title.trim();
        changed = true;
      }
    }
    if (changed) await this.saveAccess();
  }

  /** Passive poll answers (voter_chat/user + option ids) are archived if the poll was seen in an approved chat. */
  private async handlePollAnswer(raw: any): Promise<void> {
    const pollId = raw?.poll_id !== undefined ? String(raw.poll_id) : "";
    const meta = pollId ? this.pollMeta.get(pollId) : undefined;
    if (!meta || !this.isApproved(meta.chatId)) return;
    const who = raw.user ? `${raw.user.first_name ?? ""}${raw.user.last_name ? " " + raw.user.last_name : ""}`.trim() || raw.user.username || `id=${raw.user.id}` : raw.voter_chat?.title || "unknown";
    const options = Array.isArray(raw.option_ids) ? raw.option_ids.join(", ") : "";
    this.archive.append({
      chatId: meta.chatId,
      messageId: meta.messageId,
      ts: Date.now(),
      direction: "poll_answer",
      userId: raw.user?.id,
      userName: raw.user?.username ? `${who} (@${raw.user.username})` : who,
      text: `poll ${pollId}: option_ids=[${options}]`,
    });
  }

  /** Edited message/post: archive as edit event and wake the agent with the updated text. */
  private async handleEditedMessage(raw: any): Promise<void> {
    const m = parseTgMessage(raw, true);
    if (!m) return;
    const entry = this.access[String(m.chatId)];
    if (!entry) return;
    await this.syncAccessFromChat(entry, {
      chatType: m.chatType,
      title: m.chatTitle,
      fromName: m.fromName,
    });
    entry.lastUsed = Date.now();
    const text = (m.text || m.eventText || (m.media ? `[${m.media}]` : "")).trim();
    if (!text) return;
    this.archive.append({
      chatId: m.chatId,
      messageId: m.messageId,
      ts: m.dateMs || Date.now(),
      direction: "edit",
      userId: m.fromId,
      userName: m.fromName,
      text,
      event: "edited",
      ...(m.forwardFrom ? { forwardFrom: m.forwardFrom } : {}),
      replyTo: m.replyTo,
      threadId: m.threadId,
    });
    const fresh = m.dateMs >= this.startedAt - this.cfg.startupGraceMs;
    if (!fresh) return;
    const { addressed, reason } = this.computeAddressing(m, text);
    if (this.isGroup(m) && this.cfg.groupPolicy === "addressed" && !addressed) return;
    const origin: Origin = {
      chatId: m.chatId,
      alias: entry.alias,
      title: entry.title,
      userId: m.fromId,
      userName: m.fromName,
      messageId: m.messageId,
      threadId: m.threadId,
      addressed,
      addressedReason: reason,
      botUsername: this.botUsername,
      event: "edited",
      ...(m.fromIsBot ? { senderIsBot: true } : {}),
      ...(m.forwardFrom ? { forwardFrom: m.forwardFrom } : {}),
      ...(m.replyTo !== undefined
        ? { reply: { messageId: m.replyTo, author: m.replyToAuthor, text: m.replyToText ?? "" } }
        : {}),
    };
    await this.trigger(origin, `[сообщение отредактировано] ${text}`);
  }

  private archiveInbound(m: InboundMessage, mediaPath?: string): void {
    if (!(m.text || m.media || m.eventText)) return;
    this.archive.append({
      chatId: m.chatId,
      messageId: m.messageId,
      ts: m.dateMs || Date.now(),
      direction: "in",
      userId: m.fromId,
      userName: m.fromName,
      text: m.text || m.eventText || undefined,
      media: m.media,
      ...(mediaPath ? { mediaPath } : {}),
      ...(m.event ? { event: m.event } : {}),
      ...(m.forwardFrom ? { forwardFrom: m.forwardFrom } : {}),
      replyTo: m.replyTo,
      threadId: m.threadId,
    });
  }

  private recordPollMeta(m: InboundMessage): void {
    if (m.event === "poll" && m.pollId) {
      lruSet(this.pollMeta, m.pollId, { chatId: m.chatId, messageId: m.messageId }, POLL_META_MAX);
    }
  }

  private async handleMessage(raw: any): Promise<void> {
    const m = parseTgMessage(raw);
    if (!m) return;
    // Service message about group -> supergroup upgrade (from old group: migrate_to_chat_id;
    // from new supergroup: migrate_from_chat_id). Never wake the agent; update access/pending only.
    if (m.migrateToChatId !== undefined) {
      await this.migrateChat(m.chatId, m.migrateToChatId, {
        title: m.chatTitle,
        reason: "service message migrate_to_chat_id",
      });
      return;
    }
    if (m.migrateFromChatId !== undefined) {
      await this.migrateChat(m.migrateFromChatId, m.chatId, {
        title: m.chatTitle,
        reason: "service message migrate_from_chat_id",
      });
      return;
    }
    if (!this.isApproved(m.chatId)) {
      // Other bots never create access requests for unknown chats.
      if (m.fromIsBot) return;
      await this.requestAccess({
        id: m.chatId,
        type: m.chatType,
        title: m.chatTitle ?? (m.chatType === "private" ? m.fromName : undefined),
        username: m.fromName,
      }, m.fromId);
      return;
    }

    const entry = this.access[String(m.chatId)];
    await this.syncAccessFromChat(entry, {
      chatType: m.chatType,
      title: m.chatTitle,
      fromName: m.fromName,
    });
    entry.lastUsed = Date.now();
    const text = (m.text || m.eventText || "").trim();
    const command = text.startsWith("/") ? text.split(/\s+/)[0].split("@")[0].toLowerCase() : "";
    const fresh = m.dateMs >= this.startedAt - this.cfg.startupGraceMs;
    if (!fresh) {
      // Backlog: archived without downloading media, not triggered.
      this.archiveInbound(m);
      this.recordPollMeta(m);
      return;
    }

    // Album / media group: Telegram delivers each attachment as a separate message with the
    // same media_group_id. Buffer them briefly and trigger the agent ONCE with all files.
    // Inbound records (with downloaded mediaPath) are written when the group flushes.
    if (m.mediaGroupId) {
      const key = `${m.chatId}:${m.mediaGroupId}`;
      const existing = this.mediaGroups.get(key);
      if (existing) clearTimeout(existing.timer);
      const msgs = existing ? existing.msgs : [];
      msgs.push(m);
      const timer = setTimeout(() => void this.flushMediaGroup(key), this.cfg.mediaGroupDelayMs);
      this.mediaGroups.set(key, { msgs, timer });
      return;
    }

    const isBuiltinCommand = ["/start", "/help", "/chats", "/pending", "/new", "/sessions", "/resume"].includes(command);
    if (!m.media || isBuiltinCommand) {
      this.archiveInbound(m);
      this.recordPollMeta(m);
    }
    if (isBuiltinCommand) {
      await this.flushMessageDebounceForChat(m.chatId);
    }

    if (command === "/start" || command === "/help") {
      await this.sendText(m.chatId, command === "/start" ? "**👋 Привет!**\n\n" + HELP_TEXT_MD : HELP_TEXT_MD);
      return;
    }
    if (command === "/chats") {
      await this.sendText(m.chatId, formatChatsMd(this.approvedChats()));
      return;
    }
    if (command === "/pending") {
      await this.sendText(m.chatId, formatPendingMd(Object.values(this.pending)));
      return;
    }
    if (command === "/new") {
      await this.newSession(m.fromName);
      return;
    }
    if (command === "/sessions") {
      await this.loadSessionHistory();
      const live = await this.fetchOpenCodeSessions();
      const list = mergeSessionLists(live, this.sessions, this.sessionID);
      await this.sendText(m.chatId, formatSessionsMd(list, this.sessionID));
      return;
    }
    if (command === "/resume") {
      const cmdToken = text.split(/\s+/)[0] ?? "";
      const arg = text.slice(cmdToken.length).trim().split(/\s+/)[0] ?? "";
      await this.resumeSession(arg, m.chatId, m.fromName);
      return;
    }

    if (this.forms.size > 0 && text && !m.event) {
      const consumed = await this.consumeFormAnswer(m.chatId, text);
      if (consumed) {
        if (m.media) {
          let mediaPath: string | undefined;
          if (m.mediaFileId && DOWNLOADABLE_MEDIA.has(m.media)) {
            const res = await this.fetchInboundMedia(m);
            if (!("skipped" in res)) mediaPath = res.path;
          }
          this.archiveInbound(m, mediaPath);
        }
        return;
      }
    }

    if (!text && !m.media && !m.eventText) return;

    // Debounce consecutive plain messages in the same chat (not media groups, not commands/form
    // answers): collect for messageDebounceMs and trigger the agent once with combined text.
    // Media messages are archived when flushed (after download, so mediaPath is in the first record).
    if (this.cfg.messageDebounceMs > 0 && !m.mediaGroupId) {
      const key = String(m.chatId);
      const existing = this.messageDebounce.get(key);
      if (existing) clearTimeout(existing.timer);
      const msgs = existing ? existing.msgs : [];
      msgs.push(m);
      const timer = setTimeout(() => void this.flushMessageDebounce(key), this.cfg.messageDebounceMs);
      this.messageDebounce.set(key, { msgs, timer });
      return;
    }

    let files: FileRef[] = [];
    const mediaNotes: string[] = [];
    if (m.media) {
      let mediaPath: string | undefined;
      if (m.mediaFileId && DOWNLOADABLE_MEDIA.has(m.media)) {
        const res = await this.fetchInboundMedia(m);
        if ("skipped" in res) {
          mediaNotes.push(
            `[вложение ${m.media} пропущено: ${res.skipped}${this.stickerMetaSuffix(m)}]`,
          );
        } else {
          mediaPath = res.path;
          if (m.media === "photo" || m.media === "document") {
            files.push(res.file);
          } else {
            mediaNotes.push(this.describeMediaAttachment(m, res));
          }
        }
        this.archiveInbound(m, mediaPath);
      } else {
        this.archiveInbound(m, mediaPath);
        if (!text) {
          await this.sendText(m.chatId, "Поддерживаются текст, фото, документы, видео и голосовые.");
          return;
        }
      }
    }
    if (!text && files.length === 0 && mediaNotes.length === 0) return;
    const agentText = [text || (files.length ? "(вложения)" : `(вложение: ${m.media})`), ...mediaNotes].join("\n");

    const { addressed, reason: addressedReason } = this.computeAddressing(m, text);
    if (this.isGroup(m) && this.cfg.groupPolicy === "addressed" && !addressed) return;

    const origin: Origin = {
      chatId: m.chatId,
      alias: entry.alias,
      title: entry.title,
      userId: m.fromId,
      userName: m.fromName,
      messageId: m.messageId,
      threadId: m.threadId,
      addressed,
      addressedReason,
      botUsername: this.botUsername,
      ...(m.fromIsBot ? { senderIsBot: true } : {}),
      ...(m.event ? { event: m.event } : {}),
      ...(m.forwardFrom ? { forwardFrom: m.forwardFrom } : {}),
      ...(m.replyTo !== undefined
        ? { reply: { messageId: m.replyTo, author: m.replyToAuthor, text: m.replyToText ?? "" } }
        : {}),
    };
    await this.trigger(origin, agentText, files);
    await this.saveAccess();
  }

  /**
   * Single place for message reactions: cancels any pending pass-reaction auto-clear for the message
   * (a newer reaction must not be removed by an old timer) and optionally schedules one.
   */
  private async applyReaction(chatId: number, messageId: number, emoji: string, clearAfterMs?: number): Promise<boolean> {
    let key = `${chatId}:${messageId}`;
    const prev = this.reactionTimers.get(key);
    if (prev) {
      clearTimeout(prev.timer);
      this.reactionTimers.delete(key);
    }
    const applied = await this.withChatMigration(chatId, (id) => this.api.setReaction(id, messageId, emoji));
    const ok = applied.result;
    const effectiveChatId = applied.chatId;
    if (ok && effectiveChatId !== chatId) key = `${effectiveChatId}:${messageId}`;
    if (!ok) {
      // Do not update bookkeeping/status state: the old reaction (e.g. 👀) is still on the message
      // and finishTurn/stop will clear it as usual.
      this.warn(`reaction "${emoji || "clear"}" was not applied on ${key}`);
      return false;
    }
    lruSet(this.currentReaction, key, emoji, CURRENT_REACTION_MAX);
    if (emoji && clearAfterMs && clearAfterMs > 0) {
      const token = ++this.reactionToken;
      const timer = setTimeout(() => void this.clearPassReaction(effectiveChatId, messageId, token), clearAfterMs);
      timer.unref?.();
      this.reactionTimers.set(key, { timer, token });
    }
    return true;
  }

  private async clearPassReaction(chatId: number, messageId: number, token: number): Promise<void> {
    const key = `${chatId}:${messageId}`;
    const rec = this.reactionTimers.get(key);
    if (!rec || rec.token !== token) return;
    this.reactionTimers.delete(key);
    if (this.agentReactionKeys.has(key)) return;
    if (this.currentReaction.get(key) !== this.cfg.passReactionEmoji) return;
    const cleared = await this.withChatMigration(chatId, (id) => this.api.setReaction(id, messageId, ""));
    if (cleared.result) lruSet(this.currentReaction, key, "", CURRENT_REACTION_MAX);
    else this.warn(`failed to clear pass reaction on ${key}`);
  }

  /** Inline prompt note for a downloaded media attachment (sticker includes file_id/pack/emoji/flags). */
  private describeMediaAttachment(m: InboundMessage, res: { path: string; size: number }): string {
    const mb = res.size ? ` (${(res.size / 1048576).toFixed(1)} МБ)` : "";
    let out = `[вложение ${m.media}: ${res.path}${mb}`;
    if (m.media === "sticker") {
      out += ` file_id=${m.mediaFileId ?? "?"}`;
      if (m.stickerSetName) out += ` set_name=${m.stickerSetName}`;
      if (m.stickerEmoji) out += ` emoji=${m.stickerEmoji}`;
      if (m.stickerAnimated) out += " is_animated=true";
      if (m.stickerVideo) out += " is_video=true";
    }
    return out + "]";
  }

  private stickerMetaSuffix(m: InboundMessage): string {
    if (m.media !== "sticker") return "";
    let s = ` file_id=${m.mediaFileId ?? "?"}`;
    if (m.stickerSetName) s += ` set_name=${m.stickerSetName}`;
    if (m.stickerEmoji) s += ` emoji=${m.stickerEmoji}`;
    if (m.stickerAnimated) s += " is_animated=true";
    if (m.stickerVideo) s += " is_video=true";
    return s;
  }

  private isGroup(m: InboundMessage): boolean {
    return m.chatType === "group" || m.chatType === "supergroup";
  }

  /** Flush a per-chat debounce buffer as one prompt (combine texts like a media group; addressed by any/last). */
  private async flushMessageDebounce(key: string): Promise<void> {
    const b = this.messageDebounce.get(key);
    if (!b) return;
    this.messageDebounce.delete(key);
    const msgs = b.msgs;
    if (msgs.length === 0) return;
    const last = msgs[msgs.length - 1];
    const entry = this.access[String(last.chatId)];
    if (!entry) return;

    const files: FileRef[] = [];
    const mediaNotes: string[] = [];
    for (const mm of msgs) {
      if (!mm.media) continue;
      let mediaPath: string | undefined;
      if (mm.mediaFileId && DOWNLOADABLE_MEDIA.has(mm.media)) {
        const res = await this.fetchInboundMedia(mm);
        if ("skipped" in res) {
          mediaNotes.push(`[вложение ${mm.media} пропущено: ${res.skipped}${this.stickerMetaSuffix(mm)}]`);
        } else {
          mediaPath = res.path;
          if (mm.media === "photo" || mm.media === "document") {
            files.push(res.file);
          } else {
            mediaNotes.push(this.describeMediaAttachment(mm, res));
          }
        }
      }
      this.archiveInbound(mm, mediaPath);
    }
    const texts = msgs.map((mm) => (mm.text || mm.eventText || "").trim()).filter(Boolean);
    const mediaMsgs = msgs.filter((mm) => mm.media);
    const kinds = [...new Set(mediaMsgs.map((mm) => mm.media).filter(Boolean))].join("/");
    const fallback = mediaMsgs.length > 0 ? `(вложения: ${mediaMsgs.length} ${kinds || "файлов"})` : "";
    const base = texts.join("\n") || fallback;
    if (!base && files.length === 0 && mediaNotes.length === 0) return;

    let addressed = false;
    let reason = "not_addressed";
    for (const mm of msgs) {
      const a = this.computeAddressing(mm, (mm.text || mm.eventText || "").trim());
      if (a.addressed) {
        addressed = true;
        reason = a.reason;
      }
    }
    if (this.isGroup(last) && this.cfg.groupPolicy === "addressed" && !addressed) return;

    const agentText = [base, ...mediaNotes].filter(Boolean).join("\n");
    const origin: Origin = {
      chatId: last.chatId,
      alias: entry.alias,
      title: entry.title,
      userId: last.fromId,
      userName: last.fromName,
      messageId: last.messageId,
      threadId: last.threadId,
      addressed,
      addressedReason: reason,
      botUsername: this.botUsername,
      ...(last.fromIsBot ? { senderIsBot: true } : {}),
      ...(last.event ? { event: last.event } : {}),
      ...(last.forwardFrom ? { forwardFrom: last.forwardFrom } : {}),
      ...(last.replyTo !== undefined
        ? { reply: { messageId: last.replyTo, author: last.replyToAuthor, text: last.replyToText ?? "" } }
        : {}),
    };
    await this.trigger(origin, agentText, files.length > 0 ? files : undefined);
    await this.saveAccess();
  }

  /** Flush any buffered debounce messages for a chat (e.g. before executing a bot command). */
  private async flushMessageDebounceForChat(chatId: number): Promise<void> {
    for (const key of [...this.messageDebounce.keys()]) {
      if (key === String(chatId) || key.startsWith(`${chatId}:`)) await this.flushMessageDebounce(key);
    }
  }

  private computeAddressing(m: InboundMessage, text: string): { addressed: boolean; reason: string } {
    if (!this.isGroup(m)) return { addressed: true, reason: "private_chat" };
    const uname = this.botUsername?.toLowerCase();
    if ((this.botId !== undefined && m.replyToFromId === this.botId) || (this.botId === undefined && m.replyToIsBot)) {
      return { addressed: true, reason: "reply_to_bot" };
    }
    if (uname && m.mentions.some((x) => x.toLowerCase() === `@${uname}`)) {
      return { addressed: true, reason: "mention" };
    }
    if (this.botId !== undefined && m.mentionUserIds.includes(this.botId)) {
      return { addressed: true, reason: "mention" };
    }
    if (text.startsWith("/")) return { addressed: true, reason: "command" };
    return { addressed: false, reason: "not_addressed" };
  }

  /** Flush one album/media group as a single trigger with all its attachments. */
  private async flushMediaGroup(key: string): Promise<void> {
    const g = this.mediaGroups.get(key);
    if (!g) return;
    this.mediaGroups.delete(key);
    const msgs = g.msgs;
    const first = msgs[0];
    if (!first) return;
    const entry = this.access[String(first.chatId)];
    if (!entry) return;

    const files: FileRef[] = [];
    const mediaNotes: string[] = [];
    for (const mm of msgs) {
      let mediaPath: string | undefined;
      if (mm.media && mm.mediaFileId && DOWNLOADABLE_MEDIA.has(mm.media)) {
        const res = await this.fetchInboundMedia(mm);
        if ("skipped" in res) {
          mediaNotes.push(
            `[вложение ${mm.media} пропущено: ${res.skipped}${this.stickerMetaSuffix(mm)}]`,
          );
        } else {
          mediaPath = res.path;
          if (mm.media === "photo" || mm.media === "document") {
            files.push(res.file);
          } else {
            mediaNotes.push(this.describeMediaAttachment(mm, res));
          }
        }
      }
      this.archiveInbound(mm, mediaPath);
    }
    const captions = msgs.map((x) => x.text.trim()).filter(Boolean);
    const text = captions.join("\n");
    const kinds = [...new Set(msgs.map((x) => x.media).filter(Boolean))].join("/");
    const agentText = [text || `(вложения: ${msgs.length} ${kinds || "файлов"})`, ...mediaNotes].join("\n");
    const { addressed, reason } = this.computeAddressing(first, text);
    if (this.isGroup(first) && this.cfg.groupPolicy === "addressed" && !addressed) return;
    if (files.length === 0 && mediaNotes.length === 0 && !text) {
      await this.sendText(first.chatId, "Поддерживаются текст, фото, документы, видео и голосовые.");
      return;
    }
    const origin: Origin = {
      chatId: first.chatId,
      alias: entry.alias,
      title: entry.title,
      userId: first.fromId,
      userName: first.fromName,
      messageId: first.messageId,
      threadId: first.threadId,
      addressed,
      addressedReason: reason,
      botUsername: this.botUsername,
      ...(first.fromIsBot ? { senderIsBot: true } : {}),
      ...(first.forwardFrom ? { forwardFrom: first.forwardFrom } : {}),
      ...(first.replyTo !== undefined
        ? { reply: { messageId: first.replyTo, author: first.replyToAuthor, text: first.replyToText ?? "" } }
        : {}),
    };
    await this.trigger(origin, agentText, files.length > 0 ? files : undefined);
    await this.saveAccess();
  }

  private async fetchInboundMedia(
    m: InboundMessage,
  ): Promise<{ file: FileRef; path: string; size: number } | { skipped: string }> {
    const LIMIT = 20 * 1024 * 1024;
    if (!m.mediaFileId) return { skipped: "нет file_id" };
    if (m.mediaSize && m.mediaSize > LIMIT) {
      return { skipped: `${(m.mediaSize / 1048576).toFixed(1)} МБ > 20 МБ (лимит Bot API)` };
    }
    try {
      const info = await this.api.getFile(m.mediaFileId);
      if (!info?.file_path) return { skipped: "Telegram не вернул file_path" };
      if (info.file_size && info.file_size > LIMIT) {
        return { skipped: `${(info.file_size / 1048576).toFixed(1)} МБ > 20 МБ (лимит Bot API)` };
      }
      const bytes = await this.api.downloadFile(info.file_path, this.aborter.signal);
      if (bytes.length > LIMIT) return { skipped: "файл больше 20 МБ (лимит Bot API)" };
      const dir = this.cfg.mediaDir;
      mkdirSync(dir, { recursive: true });
      const rawName = m.mediaName || `file_${m.messageId}`;
      const safeName = `${m.chatId}_${m.messageId}_${rawName}`.replace(/[^\w.\-@]+/g, "_");
      const path = join(dir, safeName);
      writeFileSync(path, bytes);
      return { file: { uri: pathToFileURL(path).href, name: rawName }, path, size: bytes.length };
    } catch (e) {
      this.warn("media download failed:", describeError(e));
      return { skipped: `ошибка скачивания: ${describeError(e)}` };
    }
  }

  private async requestAccess(chat: any, fromId?: number): Promise<void> {
    const chatId = Number(chat?.id);
    if (!Number.isFinite(chatId)) return;
    const key = String(chatId);
    if (this.access[key]) return;
    // Idempotent: the same chat can produce several updates (my_chat_member, a first message,
    // a second message while pending) — request and cards are sent only once.
    if (this.pending[key]) return;
    const req: PendingAccess = {
      chatId,
      kind: chatKind(String(chat.type ?? "private")),
      title: chat.title ?? undefined,
      username: chat.username ?? undefined,
      code: String(Math.floor(1000 + Math.random() * 9000)),
      requestedAt: Date.now(),
      cards: [],
    };
    this.pending[key] = req;
    await this.savePending();
    // Access-request cards go ONLY to the single owner private chat (never groups / other privates).
    const approvers = this.ownerTargets();
    const note =
      approvers.length === 0
        ? `Заявка на доступ отправлена.\nКод: ${req.code}\nОдобрите командой /tg-approve ${req.code} в OpenCode (в каталоге агента).`
        : `Заявка на доступ отправлена. Ожидайте одобрения.\nКод: ${req.code}`;
    await this.api.sendMessage(chatId, note).catch(() => undefined);

    const cardText = [
      "🔔 Запрос доступа к агенту",
      `Чат: ${req.title ?? "(без названия)"} (${req.kind}, id ${chatId})`,
      req.username ? `От: ${req.username}` : "",
      `Код: ${req.code}`,
    ]
      .filter(Boolean)
      .join("\n");
    const keyboard: InlineKeyboard = [[
      { text: "✅ Одобрить", callback_data: `a:y:${chatId}` },
      { text: "❌ Отклонить", callback_data: `a:n:${chatId}` },
    ]];
    const cards = req.cards ?? [];
    for (const target of approvers.slice(0, 8)) {
      try {
        const sent = await this.api.sendMessage(target.chatId, cardText, { keyboard });
        if (!cards.some((c) => c.chatId === target.chatId && c.messageId === sent.message_id)) {
          cards.push({ chatId: target.chatId, messageId: sent.message_id });
        }
      } catch {
        // ignore a dead chat
      }
    }
    req.cards = cards;
    await this.savePending();
    this.log(`access request: chat=${chatId} code=${req.code}`);
  }

  async approveByCode(rawCode: string): Promise<string> {
    await this.refreshState();
    const code = rawCode.trim().replace(/^\/?tg-approve\s*/i, "").trim();
    if (!code) return "Использование: /tg-approve <код>";
    const found = Object.values(this.pending).find((p) => p.code === code);
    if (!found) return `Заявка с кодом ${code} не найдена.`;
    const cards = found.cards ?? [];
    const res = approvePending(this.access, this.pending, found.chatId);
    this.access = res.access;
    this.pending = res.pending;
    await this.saveAccess();
    await this.savePending();
    if (
      found.kind === "private" &&
      this.cfg.ownerChatId === undefined &&
      this.ownerChatId === undefined
    ) {
      await this.setOwnerChat(found.chatId);
    }
    for (const c of cards) {
      await this.api.editMessageText(c.chatId, c.messageId, `${this.accessCardText(found)}\n✅ Одобрено`).catch(() => undefined);
    }
    await this.api.sendMessage(found.chatId, "✅ Доступ к агенту одобрен. Напишите задачу.").catch(() => undefined);
    return `Чат ${found.title ?? found.chatId} (${found.chatId}) одобрен.`;
  }

  private accessCardText(p: PendingAccess): string {
    return [
      "🔔 Запрос доступа к агенту",
      `Чат: ${p.title ?? "(без названия)"} (${p.kind}, id ${p.chatId})`,
    ].join("\n");
  }

  private async handleCallback(cb: any): Promise<void> {
    const chatId = Number(cb?.message?.chat?.id);
    const data = String(cb?.data ?? "");
    const answer = (text?: string) => this.api.answerCallbackQuery(cb.id, text).catch(() => undefined);
    if (!Number.isFinite(chatId)) return void (await answer());
    if (!this.isApproved(chatId)) return void (await answer("Этот чат не авторизован."));

    if (data.startsWith("a:")) {
      const [, action, idStr] = data.split(":");
      const targetId = Number(idStr);
      const req = this.pending[String(targetId)];
      if (!req) return void (await answer("Заявка уже обработана."));
      const cards = req.cards ?? [];
      if (action === "y") {
        const res = approvePending(this.access, this.pending, targetId, cb.from?.id);
        this.access = res.access;
        this.pending = res.pending;
        await this.saveAccess();
        await this.savePending();
        // Whoever approves from their private chat becomes the stored owner chat.
        const approver = this.access[String(chatId)];
        if (approver?.kind === "private" && !approver.bootstrap) await this.setOwnerChat(chatId);
        for (const c of cards) {
          await this.api.editMessageText(c.chatId, c.messageId, `${this.accessCardText(req)}\n✅ Одобрено`).catch(() => undefined);
        }
        await this.api.sendMessage(targetId, "✅ Доступ к агенту одобрен. Напишите задачу.").catch(() => undefined);
        await answer("Одобрено");
      } else {
        delete this.pending[String(targetId)];
        await this.savePending();
        for (const c of cards) {
          await this.api.editMessageText(c.chatId, c.messageId, `${this.accessCardText(req)}\n❌ Отклонено`).catch(() => undefined);
        }
        await this.api.sendMessage(targetId, "❌ Доступ отклонён.").catch(() => undefined);
        await answer("Отклонено");
      }
      return;
    }

    if (data.startsWith("p:")) {
      const [, token, choice] = data.split(":");
      const card = this.permissionCards.get(token);
      if (!card) {
        // stale tap (e.g. plugin reloaded): remove the orphaned card bubble
        const mid = Number(cb?.message?.message_id);
        if (Number.isFinite(mid)) await this.api.deleteMessage(chatId, mid).catch(() => undefined);
        return void (await answer("Устарело."));
      }
      if (card.settled) {
        await this.deleteCards(card.cards);
        this.forgetPermissionCard(token);
        return void (await answer("Устарело."));
      }
      if (choice !== "once" && choice !== "always" && choice !== "reject") return void (await answer("Неизвестное действие."));
      const finishOk = async () => {
        card.settled = true;
        this.clearPermissionTimer(token);
        await answer("Готово");
        // Remove every copy of the card (and any legacy duplicates for this request).
        await this.cleanupPermissionRequest(card.requestID);
      };
      try {
        await this.ctx.permission.reply({ sessionID: card.sessionID, requestID: card.requestID, decision: choice });
        await finishOk();
      } catch (e) {
        const detail = describeError(e);
        if (/not\s*found|does\s*not\s*exist|unknown\s+(?:permission|request)|already\s+(?:resolved|answered|processed)/i.test(detail)) {
          // ctx.permission.reply resolves only in the plugin's own location; fall back to HTTP API,
          // which resolves permissions by sessionID in any location.
          const service = readServiceInfo(this.cfg.serviceFile);
          const http = await replyPermissionHttp(service, card.sessionID, card.requestID, choice);
          if (http.kind === "ok") {
            await finishOk();
          } else if (http.kind === "not_found" || http.kind === "unavailable") {
            // Request is gone (or service.json unavailable -> old behavior): drop every copy silently.
            card.settled = true;
            await this.cleanupPermissionRequest(card.requestID);
            await answer("Устарело.");
          } else {
            this.warn(`permission HTTP reply failed for ${card.requestID}: ${http.detail}`);
            await answer(`Ошибка: ${http.detail}`);
          }
        } else {
          await answer(`Ошибка: ${detail}`);
        }
      }
      return;
    }

    if (data.startsWith("q:")) {
      await this.handleAskCallback(cb, answer);
      return;
    }
    await answer();
  }

  private askKeyboard(ask: PendingAsk): InlineKeyboard {
    const rows: InlineKeyboard = ask.options.map((opt, i) => [
      {
        text: (ask.multiple && ask.selected.has(i) ? "✅ " : "") + opt,
        callback_data: `q:${ask.token}:${i}`,
      },
    ]);
    if (ask.multiple) {
      rows.push([
        { text: "✅ Готово", callback_data: `q:${ask.token}:done` },
        { text: "✖ Отмена", callback_data: `q:${ask.token}:cancel` },
      ]);
    }
    return rows;
  }

  private askDisplayText(ask: PendingAsk): string {
    const chosen = [...ask.selected]
      .sort((a, b) => a - b)
      .map((i) => ask.options[i])
      .join(", ");
    return ask.multiple && chosen ? `${ask.text}\n\nВыбрано: ${chosen}` : ask.text;
  }

  private async updateAskMessage(ask: PendingAsk): Promise<void> {
    const md = markdownToHtml(this.askDisplayText(ask));
    try {
      await this.api.editMessageText(ask.chatId, ask.messageId, md, this.askKeyboard(ask), "HTML");
    } catch {
      await this.api
        .editMessageText(ask.chatId, ask.messageId, this.askDisplayText(ask), this.askKeyboard(ask))
        .catch(() => undefined);
    }
  }

  private async editAskFinal(ask: PendingAsk, summary: string): Promise<void> {
    if (ask.messageId <= 0) return;
    const finalText = markdownToHtml(`${ask.text}\n\n${summary}`);
    try {
      await this.api.editMessageText(ask.chatId, ask.messageId, finalText, [], "HTML");
    } catch {
      await this.api.editMessageText(ask.chatId, ask.messageId, `${ask.text}\n\n${summary}`, []).catch(() => undefined);
    }
  }

  private async finishAsk(
    ask: PendingAsk,
    summary: string,
    archiveText: string,
    actor?: { id?: number; name?: string },
  ): Promise<void> {
    if (ask.settled) return;
    ask.settled = true;
    if (ask.timer) clearTimeout(ask.timer);
    this.pendingAsks.delete(ask.token);
    await this.editAskFinal(ask, summary);
    this.archive.append({
      chatId: ask.chatId,
      messageId: ask.messageId,
      ts: Date.now(),
      direction: "ask",
      userId: actor?.id,
      userName: actor?.name ?? "system",
      text: archiveText,
      ...(ask.threadId ? { threadId: ask.threadId } : {}),
    });
    ask.resolve(summary);
  }

  private async handleAskCallback(
    cb: any,
    answer: (text?: string) => Promise<unknown>,
  ): Promise<void> {
    const data = String(cb?.data ?? "");
    const [, token, action] = data.split(":");
    const ask = this.pendingAsks.get(token);
    if (!ask || ask.settled) {
      return void (await answer("Устарело."));
    }
    if (action === "cancel") {
      await answer("Отменено");
      await this.finishAsk(
        ask,
        "Пользователь отменил выбор.",
        "cancelled",
        { id: cb.from?.id, name: callbackUserName(cb.from) },
      );
      return;
    }
    if (action === "done") {
      if (!ask.multiple) return void (await answer("Недоступное действие."));
      const chosen = [...ask.selected].sort((a, b) => a - b).map((i) => ask.options[i]);
      const summary = chosen.length
        ? `Пользователь выбрал: ${chosen.join(", ")}`
        : "Пользователь ничего не выбрал.";
      await answer(chosen.length ? "Готово" : "Ничего не выбрано");
      await this.finishAsk(
        ask,
        summary,
        chosen.length ? `selected: ${chosen.join(", ")}` : "selected: (none)",
        { id: cb.from?.id, name: callbackUserName(cb.from) },
      );
      return;
    }
    const idx = Number(action);
    if (!Number.isInteger(idx) || idx < 0 || idx >= ask.options.length) {
      return void (await answer("Неизвестный вариант."));
    }
    if (ask.multiple) {
      if (ask.selected.has(idx)) ask.selected.delete(idx);
      else ask.selected.add(idx);
      await answer(ask.selected.has(idx) ? `Выбрано: ${ask.options[idx]}` : `Снято: ${ask.options[idx]}`);
      await this.updateAskMessage(ask);
      return;
    }
    const chosen = ask.options[idx];
    await answer(`Выбрано: ${chosen}`);
    await this.finishAsk(
      ask,
      `Пользователь выбрал: ${chosen}`,
      `selected: ${chosen}`,
      { id: cb.from?.id, name: callbackUserName(cb.from) },
    );
  }

  private withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.sessionLock.then(fn, fn);
    this.sessionLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Clear working/queued status reactions for a session's active turn and queued messages. */
  private async clearSessionStatus(sessionID: string): Promise<void> {
    const clearOne = async (chatId: number, messageId: number) => {
      if (this.agentReactionKeys.has(`${chatId}:${messageId}`)) return;
      try {
        await this.applyReaction(chatId, messageId, "");
      } catch {
        // best effort
      }
    };
    const turn = this.turns.get(sessionID);
    if (turn) {
      this.stopTyping(turn);
      for (const r of turn.reactionMessages) await clearOne(r.chatId, r.messageId);
    }
    const queue = this.queues.get(sessionID);
    if (queue) {
      for (const item of queue) await clearOne(item.origin.chatId, item.origin.messageId);
    }
  }

  private newSession(by?: string): Promise<void> {
    return this.withSessionLock(() => this.newSessionLocked(by));
  }

  private async newSessionLocked(by?: string): Promise<void> {
    const old = this.sessionID;
    if (old) {
      const oldInfo = await this.ctx.session.get({ sessionID: old }).catch(() => undefined);
      await this.rememberSession(old, {
        createdAt: oldInfo?.time?.created,
        title: oldInfo?.title,
      });
      await this.clearSessionStatus(old);
      try {
        await this.ctx.session.interrupt({ sessionID: old });
      } catch {
        // ignore
      }
      this.turns.delete(old);
      this.queues.delete(old);
    }
    try {
      const created = await this.ctx.session.create({ title: this.cfg.sessionTitle });
      if (!created || typeof created.id !== "string" || !created.id) {
        throw new Error("session.create returned no session id");
      }
      await this.switchAgent(created.id);
      await this.saveSession(created.id, {
        createdAt: created.time?.created,
        title: created.title ?? this.cfg.sessionTitle,
        label: "создана /new",
      });
      const note = [
        "**🆕 Сессия агента пересоздана**",
        by ? `_Инициатор: ${mdSafeText(by)}_` : "",
        `Новая сессия: \`${created.id}\``,
        "",
        "_Все одобренные чаты теперь работают в новой сессии._",
      ]
        .filter((l) => l !== "")
        .join("\n");
      for (const c of this.approvedChats()) await this.sendText(c.chatId, note);
    } catch (e) {
      this.warn("new session failed:", describeError(e));
    }
  }

  /** `/resume [ses_id|prefix]` — switch this.sessionID back to an existing OpenCode session. */
  private resumeSession(rawArg: string, chatId: number, by?: string): Promise<void> {
    return this.withSessionLock(() => this.resumeSessionLocked(rawArg, chatId, by));
  }

  private async resumeSessionLocked(rawArg: string, chatId: number, by?: string): Promise<void> {
    await this.loadSessionHistory();
    const arg = rawArg.trim().replace(/^`+|`+$/g, "").trim();
    const live = await this.fetchOpenCodeSessions().catch(() => []);
    let target: string | undefined;
    let info: any;

    if (!arg) {
      const merged = mergeSessionLists(live, this.sessions, this.sessionID, SESSION_HISTORY_LIMIT + 1);
      const prev = merged.find((s) => s.id !== this.sessionID) ?? this.sessions.find((s) => s.id !== this.sessionID);
      if (!prev) {
        await this.sendText(chatId, formatNoPreviousSessionMd());
        return;
      }
      target = prev.id;
    } else {
      const known = [
        ...new Set([
          ...live.map((s) => s.id),
          ...this.sessions.map((s) => s.id),
          ...(this.sessionID ? [this.sessionID] : []),
        ]),
      ];
      const res = resolveSessionArg(arg, known);
      if (res.kind === "ambiguous") {
        await this.sendText(chatId, formatSessionAmbiguousMd(arg, res.ids));
        return;
      }
      if (res.kind === "match") {
        target = res.id;
      } else {
        // Not in local lists: still accept any existing OpenCode session id.
        const tries = arg.toLowerCase().startsWith("ses_") ? [arg] : [arg, `ses_${arg}`];
        for (const cand of tries) {
          const got = await this.ctx.session.get({ sessionID: cand }).catch(() => undefined);
          if (got) {
            target = cand;
            info = got;
            break;
          }
        }
        if (!target) {
          await this.sendText(chatId, formatSessionNotFoundMd(arg));
          return;
        }
      }
    }

    if (!info) info = await this.ctx.session.get({ sessionID: target }).catch(() => undefined);
    if (!info) {
      await this.sendText(chatId, formatSessionNotFoundMd(target));
      return;
    }
    if (target === this.sessionID) {
      await this.rememberSession(target, { createdAt: info.time?.created, title: info.title, label: "текущая" });
      await this.sendText(chatId, formatSessionAlreadyCurrentMd(target));
      return;
    }
    const old = this.sessionID;
    if (old) {
      const oldInfo = await this.ctx.session.get({ sessionID: old }).catch(() => undefined);
      await this.rememberSession(old, { createdAt: oldInfo?.time?.created, title: oldInfo?.title });
      await this.clearSessionStatus(old);
      try {
        await this.ctx.session.interrupt({ sessionID: old });
      } catch {
        // ignore
      }
      this.turns.delete(old);
      this.queues.delete(old);
    }
    await this.switchAgent(target);
    await this.saveSession(target, {
      createdAt: info.time?.created,
      title: info.title,
      label: "переключена",
    });
    await this.sendText(chatId, formatSessionSwitchedMd(target, { by, previousId: old }));
  }

  private async switchAgent(sessionID: string): Promise<void> {
    if (!this.cfg.agent) return;
    try {
      await this.ctx.session.switchAgent({ sessionID, agent: this.cfg.agent });
    } catch (e) {
      this.warn(`switchAgent(${this.cfg.agent}) failed:`, describeError(e));
    }
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionID) {
      try {
        await this.ctx.session.get({ sessionID: this.sessionID });
        return this.sessionID;
      } catch {
        this.warn(`stored session ${this.sessionID} is gone; creating a new one`);
        this.sessionID = undefined;
      }
    }
    const created = await this.ctx.session.create({ title: this.cfg.sessionTitle });
    if (!created || typeof created.id !== "string" || !created.id) {
      throw new Error("session.create returned no session id");
    }
    await this.switchAgent(created.id);
    await this.saveSession(created.id, {
      createdAt: created.time?.created,
      title: created.title ?? this.cfg.sessionTitle,
      label: "создана",
    });
    if (this.sessionID !== created.id) throw new Error("session id was not saved");
    return created.id;
  }

  // -------------------------------------------------------------- triggers

  private trigger(origin: Origin, text: string, files?: FileRef[]): Promise<void> {
    return this.withSessionLock(() => this.triggerLocked(origin, text, files));
  }

  private async triggerLocked(origin: Origin, text: string, files?: FileRef[]): Promise<void> {
    let sessionID: string;
    try {
      sessionID = await this.ensureSession();
    } catch (e) {
      await this.sendText(origin.chatId, `⚠️ Не удалось создать сессию: ${describeError(e)}`);
      return;
    }
    const prompt = (id: string, item: QueueItem) => {
      const payload: any = { sessionID: id, text: buildPromptText(item.origin, item.text, this.cfg.prompt), delivery: "steer" };
      if (item.files && item.files.length > 0) payload.files = item.files;
      return this.ctx.session.prompt(payload);
    };
    const active = this.turns.get(sessionID);
    if (active) {
      if (active.origin.chatId === origin.chatId) {
        await this.applyReaction(origin.chatId, origin.messageId, this.cfg.reactions.working);
        if (!active.reactionMessages.some((r) => r.chatId === origin.chatId && r.messageId === origin.messageId)) {
          active.reactionMessages.push({ chatId: origin.chatId, messageId: origin.messageId });
        }
        try {
          await prompt(sessionID, { origin, text, files });
        } catch (e) {
          await this.sendText(origin.chatId, `⚠️ Не удалось передать сообщение: ${describeError(e)}`);
        }
        return;
      }
      const queue = this.queues.get(sessionID) ?? [];
      queue.push({ origin, text, files });
      this.queues.set(sessionID, queue);
      // queued: no text notice — just an hourglass reaction; it becomes 👀 when the turn starts
      await this.applyReaction(origin.chatId, origin.messageId, this.cfg.reactions.queued);
      return;
    }
    await this.startTurn(sessionID, { origin, text, files });
  }

  private async startTurn(sessionID: string, item: QueueItem): Promise<void> {
    const turn: Turn = {
      sessionID,
      origin: item.origin,
      explicit: false,
      passed: false,
      startedAt: Date.now(),
      sent: [],
      reactionMessages: [{ chatId: item.origin.chatId, messageId: item.origin.messageId }],
    };
    this.turns.set(sessionID, turn);
    await this.touchSession(sessionID);
    await this.applyReaction(item.origin.chatId, item.origin.messageId, this.cfg.reactions.working);
    this.startTyping(turn);
    try {
      const payload: any = {
        sessionID,
        text: buildPromptText(item.origin, item.text, this.cfg.prompt),
        delivery: "steer",
      };
      if (item.files && item.files.length > 0) payload.files = item.files;
      await this.ctx.session.prompt(payload);
    } catch (e) {
      this.stopTyping(turn);
      this.turns.delete(sessionID);
      await this.sendText(item.origin.chatId, `⚠️ Не удалось отправить запрос: ${describeError(e)}`, undefined, item.origin.threadId);
      await this.pumpQueue(sessionID);
    }
  }

  private async pumpQueue(sessionID: string): Promise<void> {
    if (this.turns.has(sessionID)) return;
    const queue = this.queues.get(sessionID);
    if (!queue || queue.length === 0) {
      this.queues.delete(sessionID);
      return;
    }
    const next = queue.shift()!;
    if (queue.length === 0) this.queues.delete(sessionID);
    await this.startTurn(sessionID, next);
  }

  /** Telegram "typing…" expires after ~5s: refresh it while a turn is running. */
  private startTyping(turn: Turn): void {
    this.stopTyping(turn);
    if (!this.cfg.typingIndicator) return;
    const chatId = turn.origin.chatId;
    const threadId = turn.origin.threadId;
    turn.typingChatId = chatId;
    turn.typingThreadId = threadId;
    void this.api.sendChatAction(chatId, "typing", threadId);
    const timer = setInterval(() => {
      void this.api.sendChatAction(chatId, "typing", threadId);
    }, Math.max(1000, this.cfg.typingIntervalMs));
    timer.unref?.();
    turn.typingTimer = timer;
  }

  private stopTyping(turn: Turn): void {
    if (turn.typingTimer) {
      clearInterval(turn.typingTimer);
      turn.typingTimer = undefined;
    }
  }

  private async finishTurn(sessionID: string, kind: "ok" | "error" | "interrupted", error?: string): Promise<void> {
    const turn = this.turns.get(sessionID);
    if (!turn) return;
    this.stopTyping(turn);
    this.turns.delete(sessionID);
    const chatId = turn.origin.chatId;
    try {
      const targets = turn.reactionMessages.length > 0
        ? turn.reactionMessages
        : [{ chatId: turn.origin.chatId, messageId: turn.origin.messageId }];
      const finishReaction = async (emoji: string, ttl?: number) => {
        for (const t of targets) {
          // Never overwrite a reaction the agent explicitly set on this message via telegram_reaction.
          if (this.agentReactionKeys.has(`${t.chatId}:${t.messageId}`)) continue;
          await this.applyReaction(t.chatId, t.messageId, emoji, ttl);
        }
      };
      if (kind === "ok") {
        // Outbound is tool-driven only: the model answers via telegram_send / telegram_send_file.
        // Plain final text of the turn is never projected into Telegram automatically.
        if (turn.passed) {
          await finishReaction(this.cfg.passReactionEmoji, this.cfg.passReactionTtlMs);
        } else {
          await finishReaction("");
        }
      } else if (kind === "interrupted") {
        await finishReaction("");
        await this.sendText(chatId, "⏹ Прервано.", undefined, turn.origin.threadId);
      } else {
        await finishReaction(this.cfg.reactions.error);
        // Execution errors are private: send only to the owner's private chat, never to origin groups.
        const owner = this.ownerChat();
        if (owner) {
          await this.sendText(owner.chatId, error ?? "⚠️ Ошибка выполнения\nmessage: неизвестная ошибка");
        } else {
          this.warn("execution failed but no owner private chat is known:", error);
        }
      }
    } catch (e) {
      this.warn("finishTurn projection failed:", describeError(e));
    }
    await this.pumpQueue(sessionID);
  }

  // ------------------------------------------------------------ permissions

  private privateChats(): Access[] {
    return this.approvedChats().filter((c) => c.kind === "private" && !c.bootstrap);
  }

  /** The single owner private chat that receives personal system cards. */
  private ownerChat(): Access | undefined {
    const priv = this.privateChats();
    if (this.cfg.ownerChatId !== undefined) {
      const c = priv.find((x) => x.chatId === this.cfg.ownerChatId);
      if (c) return c;
    }
    if (this.ownerChatId !== undefined) {
      const c = priv.find((x) => x.chatId === this.ownerChatId);
      if (c) return c;
    }
    if (priv.length === 1) return priv[0];
    if (priv.length === 0) return undefined;
    // Prefer a self-approved private chat (chatId == approving user id), else most recently active.
    const selfApproved = priv.find((c) => c.approvedBy !== undefined && c.approvedBy === c.chatId);
    if (selfApproved) return selfApproved;
    return [...priv].sort((a, b) => b.lastUsed - a.lastUsed)[0];
  }

  private ownerTargets(): Access[] {
    const owner = this.ownerChat();
    return owner ? [owner] : [];
  }

  private async setOwnerChat(chatId: number): Promise<void> {
    if (this.cfg.ownerChatId !== undefined) return; // explicit config wins
    if (this.ownerChatId === chatId) return;
    this.ownerChatId = chatId;
    await this.ctx.storage.set(this.kk(K_OWNER), chatId).catch(() => undefined);
  }

  private async deleteCards(cards: CardRef[]): Promise<void> {
    for (const c of cards) {
      await this.api.deleteMessage(c.chatId, c.messageId).catch(() => undefined);
    }
  }

  private clearPermissionTimer(token: string): void {
    const t = this.permissionTimers.get(token);
    if (t) {
      clearTimeout(t);
      this.permissionTimers.delete(token);
    }
  }

  /** Remove in-memory routing maps/timer for a permission card (settled, expired, replied or evicted). */
  private forgetPermissionCard(token: string): void {
    this.clearPermissionTimer(token);
    const card = this.permissionCards.get(token);
    if (card && this.permByRequest.get(card.requestID) === token) this.permByRequest.delete(card.requestID);
    this.permissionCards.delete(token);
  }

  /** Remove every card (and routing/timers) for a requestID, including legacy duplicate cards. */
  private async cleanupPermissionRequest(requestID: string): Promise<void> {
    if (!requestID) return;
    const tokens = new Set<string>();
    const mapped = this.permByRequest.get(requestID);
    if (mapped) tokens.add(mapped);
    for (const [token, card] of this.permissionCards) {
      if (card.requestID === requestID) tokens.add(token);
    }
    this.permByRequest.delete(requestID);
    for (const token of tokens) {
      const card = this.permissionCards.get(token);
      if (!card) continue;
      card.settled = true;
      this.clearPermissionTimer(token);
      this.permissionCards.delete(token);
      if (card.cards.length > 0) await this.deleteCards(card.cards);
    }
  }

  /** Drop settled/expired cards and evict the oldest unresolved cards when the cap is exceeded. */
  private prunePermissionCards(): void {
    const ttl = this.cfg.permissionCardTtlMs;
    const now = Date.now();
    for (const [token, card] of [...this.permissionCards.entries()]) {
      if (card.settled) {
        this.forgetPermissionCard(token);
        continue;
      }
      if (ttl > 0 && now - card.createdAt >= ttl) {
        card.settled = true;
        this.forgetPermissionCard(token);
        void this.deleteCards(card.cards);
      }
    }
    while (this.permissionCards.size >= PERMISSION_CARD_MAX) {
      const oldest = [...this.permissionCards.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (!oldest) break;
      const [token, card] = oldest;
      card.settled = true;
      this.forgetPermissionCard(token);
      void this.deleteCards(card.cards);
    }
  }

  private async expirePermissionCard(token: string): Promise<void> {
    this.permissionTimers.delete(token);
    const card = this.permissionCards.get(token);
    if (!card) return;
    if (!card.settled) {
      card.settled = true;
      await this.deleteCards(card.cards);
    }
    this.forgetPermissionCard(token);
  }

  private permissionText(card: PermissionCard, context?: SessionContext, suffix?: string): string {
    const brief = card.resources.length ? shortenForCard(card.resources.join("\n"), 3, 300) : "";
    const sessionLabel = context?.title ? `${context.title} (${card.sessionID})` : card.sessionID;
    const head = [
      "🔐 Запрос разрешения",
      `Сессия: ${shortenForCard(sessionLabel, 1, 120)}`,
      ...(context?.directory ? [`Каталог: ${shortenForCard(context.directory, 1, 160)}`] : []),
      `Действие: ${card.action}`,
      ...(brief ? [`Суть:\n${brief}`] : []),
    ].join("\n");
    return suffix ? `${head}\n\n${suffix}` : head;
  }

  private async getSessionParentsCached(): Promise<Map<string, string | null>> {
    const now = Date.now();
    const cached = this.sessionParentsCache;
    if (cached && now - cached.at < SESSION_PARENT_CACHE_TTL_MS) {
      if (cached.error) throw new Error(cached.error);
      return cached.parents;
    }
    const dbPath = this.cfg.sessionsDb || defaultOpenCodeDbPath();
    try {
      const parents = await readSessionParentsFromDb(dbPath);
      this.sessionParentsCache = { at: now, parents };
      return parents;
    } catch (e) {
      const message = describeError(e);
      this.sessionParentsCache = { at: now, parents: new Map(), error: message };
      throw new Error(message);
    }
  }

  /** Read the delegated-sessions registry, cached by path + mtime + size (missing file = empty). */
  private loadDelegatedSessions(): Map<string, number> {
    const filePath = this.cfg.delegatedSessionsFile;
    if (!filePath) return new Map();
    let st;
    try {
      st = statSync(filePath);
    } catch (e: any) {
      this.delegatedSessionsCache = undefined;
      if (e && e.code === "ENOENT") return new Map();
      this.warn(
        `delegated sessions registry: cannot stat ${filePath} (${describeError(e)}); ignoring delegated sessions`,
      );
      return new Map();
    }
    if (!st.isFile()) {
      this.delegatedSessionsCache = undefined;
      this.warn(`delegated sessions registry: ${filePath} is not a file; ignoring delegated sessions`);
      return new Map();
    }
    const cached = this.delegatedSessionsCache;
    if (cached && cached.path === filePath && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.error ? new Map() : cached.sessions;
    }
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8"));
      const sessions = parseDelegatedSessionsRegistry(raw);
      this.delegatedSessionsCache = { path: filePath, mtimeMs: st.mtimeMs, size: st.size, sessions };
      return sessions;
    } catch (e) {
      const message = describeError(e);
      this.warn(
        `delegated sessions registry: cannot read ${filePath} (${message}); ignoring delegated sessions`,
      );
      this.delegatedSessionsCache = {
        path: filePath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        sessions: new Map(),
        error: message,
      };
      return new Map();
    }
  }

  private isDelegatedSession(sessionID: string, now: number = Date.now()): boolean {
    const updatedAt = this.loadDelegatedSessions().get(sessionID);
    if (updatedAt === undefined) return false;
    const ttl = this.cfg.delegatedSessionsTtlMs;
    return ttl <= 0 || now - updatedAt <= ttl;
  }

  /** Active (non-expired) delegated session IDs from agent-sessions.json. */
  private activeDelegatedSessionIds(now: number = Date.now()): string[] {
    const ttl = this.cfg.delegatedSessionsTtlMs;
    const out: string[] = [];
    for (const [id, updatedAt] of this.loadDelegatedSessions()) {
      if (ttl <= 0 || now - updatedAt <= ttl) out.push(id);
    }
    return out;
  }

  /**
   * Reconcile pending permissions lost across plugin hot-reload/events:
   * HTTP GET for pilot + delegated sessions, create missing cards (dedup by requestID).
   */
  private async reconcilePendingPermissions(): Promise<void> {
    if (this.stopped || !this.leaseHeld || this.reconcileInFlight) return;
    this.reconcileInFlight = true;
    try {
      const service = readServiceInfo(this.cfg.serviceFile);
      if (!service) return;
      const sessionIDs = new Set<string>();
      const pilot = String(this.sessionID ?? "").trim();
      if (pilot) sessionIDs.add(pilot);
      for (const id of this.activeDelegatedSessionIds()) sessionIDs.add(id);
      for (const sid of sessionIDs) {
        if (this.stopped || !this.leaseHeld) return;
        let pending: PendingPermissionItem[];
        try {
          pending = await listPendingPermissionsHttp(service, sid);
        } catch (e) {
          this.warn(`permission reconcile failed for ${sid}:`, describeError(e));
          continue;
        }
        for (const item of pending) {
          if (this.stopped || !this.leaseHeld) return;
          if (!(await this.isCardSessionAllowed(item.sessionID))) continue;
          await this.createPermissionCard({
            requestID: item.requestID,
            sessionID: item.sessionID,
            action: item.action,
            resources: item.resources,
          });
        }
      }
    } finally {
      this.reconcileInFlight = false;
    }
  }

  /**
   * Whether permission/form cards may be forwarded for this session.
   * Scope "agent": the pilot session (this.sessionID), its descendants in session_v2,
   * or a session marked as delegated by opencode-sessions-plugin (agent-sessions.json).
   * Registry/DB errors fail closed: only already-trusted paths remain, with a warning.
   */
  private async isCardSessionAllowed(sessionID: string): Promise<boolean> {
    if (this.cfg.permissionSessionScope === "all") return true;
    const sid = String(sessionID ?? "").trim();
    if (!sid) return false;
    const pilot = String(this.sessionID ?? "").trim();
    if (pilot && sid === pilot) return true;
    if (this.isDelegatedSession(sid)) return true;
    if (!pilot) return false;
    try {
      const parents = await this.getSessionParentsCached();
      return isSessionDescendantOf(parents, sid, pilot);
    } catch (e) {
      this.warn(
        `permission/form scope: cannot read session_v2 parents (${describeError(e)}); forwarding only pilot session ${pilot}`,
      );
      return false;
    }
  }

  /** Create/send a permission card unless a live card for requestID already exists. */
  private async createPermissionCard(input: {
    requestID: string;
    sessionID: string;
    action: string;
    resources: string[];
  }): Promise<void> {
    const { requestID, sessionID, action, resources } = input;
    this.prunePermissionCards();
    const existingToken = this.permByRequest.get(requestID);
    if (existingToken) {
      const existing = this.permissionCards.get(existingToken);
      if (existing && !existing.settled) return; // duplicate permission.asked/GET for a live card
      this.forgetPermissionCard(existingToken);
      this.permByRequest.delete(requestID);
    }
    const token = shortToken();
    const card: PermissionCard = {
      token,
      requestID,
      sessionID,
      action,
      resources,
      cards: [],
      settled: false,
      createdAt: Date.now(),
    };
    this.permissionCards.set(token, card);
    this.permByRequest.set(requestID, token);
    const context = await readSessionContextFromDb(this.cfg.sessionsDb || defaultOpenCodeDbPath(), sessionID).catch(
      () => undefined,
    );
    const keyboard: InlineKeyboard = [[
      { text: "✅ Один раз", callback_data: `p:${token}:once` },
      { text: "♾ Всегда", callback_data: `p:${token}:always` },
      { text: "❌ Отклонить", callback_data: `p:${token}:reject` },
    ]];
    const text = this.permissionText(card, context);
    // Permission cards are private-chat only: never spam approved groups with system requests.
    for (const target of this.ownerTargets()) {
      try {
        const sent = await this.api.sendMessage(target.chatId, text, { keyboard });
        card.cards.push({ chatId: target.chatId, messageId: sent.message_id });
      } catch {
        // ignore
      }
    }
    if (!card.settled && !this.permissionCards.has(token)) return;
    if (!card.settled && this.cfg.permissionCardTtlMs > 0) {
      const timer = setTimeout(() => void this.expirePermissionCard(token), this.cfg.permissionCardTtlMs);
      timer.unref?.();
      this.permissionTimers.set(token, timer);
    }
  }

  private async handlePermissionAsked(d: any): Promise<void> {
    const requestID = String(d.requestID ?? d.id ?? d.permissionID ?? d.permission?.id ?? "");
    const sessionID = String(d.sessionID ?? d.permission?.sessionID ?? "");
    if (!requestID || !sessionID) {
      this.warn("permission.asked without request/session id:", Object.keys(d ?? {}).join(","));
      return;
    }
    if (!(await this.isCardSessionAllowed(sessionID))) return;
    const action = String(d.action ?? d.permission?.action ?? "action");
    const resources: string[] = Array.isArray(d.resources)
      ? d.resources.map(String)
      : Array.isArray(d.permission?.resources)
        ? d.permission.resources.map(String)
        : [];
    await this.createPermissionCard({ requestID, sessionID, action, resources });
  }

  private async handlePermissionReplied(d: any): Promise<void> {
    const requestID = String(d.requestID ?? d.id ?? d.permissionID ?? d.permission?.id ?? "");
    if (!requestID) return;
    // Answered from TUI/another side, rejected or already settled: remove every copy of the card(s).
    await this.cleanupPermissionRequest(requestID);
  }

  // ------------------------------------------------------------------ forms

  private async handleFormCreated(d: any): Promise<void> {
    const form = d.form ?? d;
    const formID = String(form.id ?? d.formID ?? "");
    const sessionID = String(form.sessionID ?? d.sessionID ?? "");
    if (!formID || !sessionID) return;
    if (!(await this.isCardSessionAllowed(sessionID))) return;
    const rawFields: any[] = Array.isArray(form.fields) ? form.fields : [];
    const fields: FormField[] = rawFields.map((f) => ({
      key: String(f.key ?? ""),
      title: f.title,
      description: f.description,
      type: f.type,
      required: f.required,
      hidden: f.hidden,
      options: Array.isArray(f.options) ? f.options : undefined,
    }));
    const title = String(form.title ?? "Вопрос агента");
    const desc = typeof form.description === "string" && form.description ? `\n${form.description}` : "";
    const fieldLines = describeFormFields(fields);
    const visibleCount = fields.filter((f) => !f.hidden && f.type !== "external").length;
    const hint =
      visibleCount <= 1
        ? "Ответьте текстом в этот чат."
        : `Ответьте текстом, по строке на поле:\nключ: значение`;
    const text = `❓ ${title}${desc}${fieldLines ? "\n\n" + fieldLines : ""}\n\n${hint}`;
    const cards: CardRef[] = [];
    // Form cards go only to the owner private chat, like permission cards.
    const owner = this.ownerChat();
    if (!owner) return;
    const previous = this.forms.get(formID);
    if (previous) {
      this.forms.delete(formID);
      await this.deleteCards(previous.cards);
    }
    try {
      const sent = await this.api.sendMessage(owner.chatId, text);
      cards.push({ chatId: owner.chatId, messageId: sent.message_id });
    } catch {
      // ignore
    }
    this.forms.set(formID, {
      formID,
      sessionID,
      chatId: owner.chatId,
      title,
      fields,
      cards,
      answers: {},
      createdAt: Date.now(),
    });
  }

  private async consumeFormAnswer(chatId: number, text: string): Promise<boolean> {
    const form = [...this.forms.values()]
      .filter((f) => f.chatId === chatId)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!form) return false;
    const parsed = parseFormAnswer(form.fields, text);
    if (!parsed.ok) {
      await this.sendText(chatId, `Не хватает полей: ${parsed.missing.join(", ")}. Формат: ключ: значение (каждое с новой строки).`);
      return true;
    }
    try {
      await this.ctx.session.form.reply({ sessionID: form.sessionID, formID: form.formID, answer: parsed.answer });
    } catch (e) {
      await this.sendText(chatId, `⚠️ Не удалось отправить ответ: ${describeError(e)}`);
      return true;
    }
    this.forms.delete(form.formID);
    await this.deleteCards(form.cards);
    return true;
  }

  private async handleFormClosed(d: any, type: string): Promise<void> {
    const formID = String(d.id ?? d.formID ?? d.form?.id ?? "");
    const form = this.forms.get(formID);
    if (!form) return;
    this.forms.delete(formID);
    // Answered from TUI/another side, cancelled or timed out: remove all card copies.
    await this.deleteCards(form.cards);
  }

  // --------------------------------------------------------------- outbound

  private appendOutbound(
    chatId: number,
    messageId: number,
    text: string,
    opts: { mediaPath?: string; threadId?: number; replyTo?: number; event?: string } = {},
  ): void {
    this.archive.append({
      chatId,
      messageId,
      ts: Date.now(),
      direction: "out",
      text,
      ...(opts.event ? { event: opts.event } : {}),
      ...(opts.mediaPath ? { mediaPath: opts.mediaPath } : {}),
      ...(opts.threadId ? { threadId: opts.threadId } : {}),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    });
  }

  /** Send plain message (optional Markdown → Telegram HTML, falls back to plain text on parse errors). */
  private async sendOne(
    chatId: number,
    raw: string,
    opts: { replyTo?: number; markdown?: boolean; threadId?: number; quote?: string } = {},
  ): Promise<{ messageId: number; chatId: number }> {
    const useMd = opts.markdown !== false;
    let effectiveChatId = chatId;
    if (useMd) {
      try {
        const res = await this.withChatMigration(effectiveChatId, (id) =>
          this.api.sendMessage(id, markdownToHtml(raw), {
            replyTo: opts.replyTo,
            quote: opts.quote,
            threadId: opts.threadId,
            parseMode: "HTML",
          }),
        );
        effectiveChatId = res.chatId;
        const sent = res.result;
        this.clearManualTyping(effectiveChatId, opts.threadId);
        this.appendOutbound(effectiveChatId, sent.message_id, raw, { threadId: opts.threadId, replyTo: opts.replyTo });
        return { messageId: sent.message_id, chatId: effectiveChatId };
      } catch (e) {
        // fall through to plain text for entity/parse errors only
        if (telegramMigrationTarget(e) || !(e instanceof TelegramError)) throw e;
      }
    }
    const res = await this.withChatMigration(effectiveChatId, (id) =>
      this.api.sendMessage(id, raw, {
        replyTo: opts.replyTo,
        quote: opts.quote,
        threadId: opts.threadId,
      }),
    );
    effectiveChatId = res.chatId;
    const sent = res.result;
    this.clearManualTyping(effectiveChatId, opts.threadId);
    this.appendOutbound(effectiveChatId, sent.message_id, raw, { threadId: opts.threadId, replyTo: opts.replyTo });
    return { messageId: sent.message_id, chatId: effectiveChatId };
  }

  private async sendText(
    chatId: number,
    text: string,
    replyTo?: number,
    threadId?: number,
    quote?: string,
  ): Promise<{ ids: number[]; error?: string }> {
    const ids: number[] = [];
    let effectiveChatId = chatId;
    for (const [i, chunk] of splitText(text, 3500).entries()) {
      try {
        const res = await this.sendOne(effectiveChatId, chunk, {
          replyTo: i === 0 ? replyTo : undefined,
          quote: i === 0 ? quote : undefined,
          threadId,
        });
        effectiveChatId = res.chatId;
        ids.push(res.messageId);
      } catch (e) {
        const detail = describeError(e);
        this.warn(`sendMessage to ${effectiveChatId} failed:`, detail);
        return { ids, error: detail };
      }
    }
    return { ids };
  }

  private activeTurn(): Turn | undefined {
    return this.turns.values().next().value as Turn | undefined;
  }

  private resolveTargets(toRaw: unknown): Access[] {
    const to = String(toRaw ?? "origin").trim();
    const lower = to.toLowerCase();
    if (to === "*") {
      const all = this.approvedChats();
      if (all.length === 0) throw new Error("Нет одобренных чатов.");
      return all;
    }
    if (lower === "origin") {
      const turn = this.activeTurn();
      const chatId = turn?.origin.chatId;
      if (chatId !== undefined && this.access[String(chatId)]) return [this.access[String(chatId)]];
      const last = this.approvedChats()[0];
      if (last) return [last];
      throw new Error("Нет активного хода и нет одобренных чатов.");
    }
    const idHits = this.approvedChats().filter((c) => String(c.chatId) === to);
    if (idHits.length === 1) return idHits;
    const hits = this.approvedChats().filter((c) => c.alias.toLowerCase() === lower);
    if (hits.length > 1) {
      throw new Error(
        `Неоднозначный алиас "${to}": подходят чаты ${hits.map((c) => c.chatId).join(", ")}. Используйте chat_id.`,
      );
    }
    if (hits.length === 0) {
      const known = this.approvedChats().map((c) => c.alias).join(", ") || "нет";
      throw new Error(`Чат "${to}" не найден среди одобренных. Доступные: ${known}`);
    }
    return hits;
  }

  // ------------------------------------------------------------- agent tools

  /** Runtime diagnostics for the pilot agent (session, lease/poller, queues, archive/media sizes, bot info). */
  async toolStatus(): Promise<string> {
    await this.refreshState();
    const now = Date.now();
    const lease = (await this.ctx.storage.get(this.kk(K_LEASE)).catch(() => undefined)) as
      | { owner?: string; at?: number }
      | undefined;
    const leaseAgeMs = lease?.at ? Math.max(0, now - lease.at) : undefined;
    const leaseAge = leaseAgeMs !== undefined ? Math.floor(leaseAgeMs / 1000) : undefined;
    const leaseFresh = leaseAgeMs !== undefined && leaseAgeMs <= LEASE_TTL_MS;
    const owner = lease?.owner;
    const ownerOurs = !!owner && owner === this.ownerId;
    const ttlLeft = leaseAgeMs !== undefined ? Math.max(0, Math.ceil((LEASE_TTL_MS - leaseAgeMs) / 1000)) : 0;
    const pollerAlive = !this.stopped && leaseFresh && ownerOurs;
    const beatAge = this.pollerBeatAt > 0 ? Math.max(0, Math.round((now - this.pollerBeatAt) / 1000)) : undefined;

    let botLine: string;
    try {
      const me = await this.api.getMe(this.aborter.signal);
      this.botId = me.id;
      this.botUsername = me.username;
      botLine = `@${me.username ?? "—"} (id ${me.id})`;
    } catch (e) {
      const cached = this.botUsername || this.botId ? `кэш: @${this.botUsername ?? "—"} (id ${this.botId ?? "—"})` : "нет данных";
      botLine = `${cached}; getMe: ошибка — ${describeError(e)}`;
    }

    const chats = this.approvedChats();
    const lines: string[] = [
      `📊 Telegram agent — состояние (v${PLUGIN_VERSION})`,
      `Сессия: ${this.sessionID ?? "—"}`,
      `Бот: ${botLine}`,
      `Чаты: одобрено ${chats.length}${chats.length ? ` (${chats.map((c) => c.alias).sort().join(", ")})` : ""}; заявок: ${Object.keys(this.pending).length}`,
      `Lease: ${lease ? `${ownerOurs ? "этот инстанс" : String(owner).slice(0, 8)} (owner ${String(owner).slice(0, 8)}, age ${leaseAge}s, ttl осталось ${ttlLeft}s, ${leaseFresh ? "активна" : "протухла"})` : "нет"} / held=${this.leaseHeld ? "да" : "нет"}`,
      `Poller: ${pollerAlive ? "жив" : this.stopped ? "остановлен" : leaseFresh ? "не наш инстанс" : "не активен"}${beatAge !== undefined ? `, beat ${beatAge}s назад` : ""}; offset=${this.offset}`,
    ];

    const turns = [...this.turns.entries()];
    lines.push(`Активные ходы: ${turns.length}`);
    for (const [sid, t] of turns) {
      const o = t.origin;
      const flags = [t.passed ? "pass" : t.explicit ? "explicit" : "ожидание", `sent=${t.sent.length}`].join(", ");
      lines.push(
        `• ${sid}: ${o.alias}/msg ${o.messageId}${o.threadId ? `/thread ${o.threadId}` : ""} — ${Math.round((now - t.startedAt) / 1000)}s, ${flags}`,
      );
    }
    const queues = [...this.queues.entries()].filter(([, q]) => q.length > 0);
    const queueTotal = queues.reduce((n, [, q]) => n + q.length, 0);
    lines.push(`Очередь: ${queueTotal}${queues.length ? ` (сессий: ${queues.length})` : ""}`);
    for (const [sid, q] of queues) {
      const items = q.map((it) => `${it.origin.alias}/msg ${it.origin.messageId}`);
      lines.push(`• ${sid}: ${q.length} — ${items.join(", ")}`);
    }

    const ar = this.archive.stats();
    const media = dirStats(this.cfg.mediaDir);
    lines.push(`Архив: ${fmtBytes(ar.bytes)}, записей ${ar.entries} — ${ar.path}`);
    lines.push(`Медиа: ${fmtBytes(media.bytes)}, файлов ${media.files} — ${this.cfg.mediaDir}`);
    lines.push(
      `Опции: agent=${this.cfg.agent ?? "—"}, pollTimeoutSec=${this.cfg.pollTimeoutSec}, groupPolicy=${this.cfg.groupPolicy}, ` +
        `namespace=${this.cfg.namespace || "—"}, reactions=${this.cfg.reactions.working}/${this.cfg.reactions.queued}/${this.cfg.reactions.error}, ` +
        `passReaction=${this.cfg.passReactionEmoji} (${this.cfg.passReactionTtlMs}ms), ` +
        `keepAlive=${Math.round(this.cfg.keepAliveMs / 60_000)}мин, archiveMax=${this.cfg.archiveMaxBytes || "off"}, ` +
        `retentionDays=${this.cfg.archiveRetentionDays || "off"}, typing=${this.cfg.typingIndicator ? `${this.cfg.typingIntervalMs}ms` : "off"}, ` +
        `ownerChatId=${this.cfg.ownerChatId ?? "—"}, sessionTitle=${JSON.stringify(this.cfg.sessionTitle)}`,
    );
    return lines.join("\n");
  }

  /** Inspect/update the Telegram bot command menu (getMyCommands / setMyCommands from BOT_COMMANDS). */
  async toolCommands(input: { action?: string } = {}): Promise<string> {
    const action = String(input?.action ?? "get").trim().toLowerCase();
    if (action !== "get" && action !== "set") {
      throw new Error('action must be "get" (getMyCommands) or "set" (setMyCommands from BOT_COMMANDS)');
    }
    if (action === "set") {
      const commands = BOT_COMMANDS.map((c) => ({ ...c }));
      await this.api.call("setMyCommands", { commands });
      const lines = commands.map((c) => `• /${c.command} — ${c.description}`);
      return `Меню команд обновлено (setMyCommands, ${commands.length}):\n${lines.join("\n")}`;
    }
    const res = await this.api.call("getMyCommands", {});
    const list = Array.isArray(res)
      ? res.map((c: any) => ({ command: String(c?.command ?? ""), description: String(c?.description ?? "") }))
      : [];
    if (list.length === 0) return "Меню команд (getMyCommands): пусто.";
    const lines = list.map((c) => `• /${c.command} — ${c.description}`);
    return `Меню команд (getMyCommands, ${list.length}):\n${lines.join("\n")}`;
  }

  /** Generic read-only Bot API call restricted to an allowlist; returns pretty JSON (truncated if long). */
  async toolApi(input: { method?: string; params?: Record<string, unknown> } = {}): Promise<string> {
    const method = String(input?.method ?? "").trim();
    if (!(READ_ONLY_API_METHODS as readonly string[]).includes(method)) {
      throw new Error(
        `Метод "${method || "(пусто)"}" не разрешён: telegram_api поддерживает только read-only методы: ${READ_ONLY_API_METHODS.join(", ")}.`,
      );
    }
    const rawParams = input?.params;
    if (rawParams !== undefined && rawParams !== null && (typeof rawParams !== "object" || Array.isArray(rawParams))) {
      throw new Error("params must be a JSON object");
    }
    const params = (rawParams ?? {}) as Record<string, unknown>;
    const result = await this.api.call(method, params);
    const json = JSON.stringify(result ?? null, null, 2) ?? "null";
    if (json.length > API_RESULT_MAX_CHARS) {
      return (
        json.slice(0, API_RESULT_MAX_CHARS) +
        `\n… (обрезано: показано ${API_RESULT_MAX_CHARS} из ${json.length} символов)`
      );
    }
    return json;
  }

  async toolChats(): Promise<string> {
    await this.refreshState();
    const list = this.approvedChats();
    if (list.length === 0) return "Одобренных чатов нет.";
    return list
      .map((c) => `${c.alias} — chat_id ${c.chatId} (${c.kind}${c.title ? ", " + c.title : ""})`)
      .join("\n");
  }

  private threadFor(t: Access, inputThread: unknown): number | undefined {
    if (inputThread !== undefined && inputThread !== null && inputThread !== "" && Number.isFinite(Number(inputThread))) {
      return Number(inputThread);
    }
    const turn = this.activeTurn();
    if (turn && turn.origin.chatId === t.chatId) return turn.origin.threadId;
    return undefined;
  }

  async toolSend(input: { to?: string; text?: string; replyTo?: number; quote?: string; thread?: number }): Promise<string> {
    await this.refreshState();
    const text = String(input?.text ?? "");
    if (!text.trim()) throw new Error("text is required");
    const targets = this.resolveTargets(input?.to);
    const replyTo = Number.isFinite(Number(input?.replyTo)) && input?.replyTo ? Number(input.replyTo) : undefined;
    const quote = typeof input?.quote === "string" && input.quote.trim() ? input.quote : undefined;
    const turn = this.activeTurn();
    if (turn) turn.explicit = true;
    const results: string[] = [];
    for (const t of targets) {
      const threadId = this.threadFor(t, input?.thread);
      const sent = await this.sendText(t.chatId, text, replyTo, threadId, quote);
      const ids = sent.ids;
      if (turn && ids.length > 0) turn.sent.push({ chatId: t.chatId, text });
      results.push(
        `${t.alias} (chat_id ${t.chatId})${
          ids.length
            ? ` message_id=${ids.join(",")}`
            : sent.error
              ? ` — ошибка: ${sent.error}`
              : " — не отправлено"
        }`,
      );
    }
    return `Отправлено: ${results.join("; ")}`;
  }

  private resolveFilePath(rawPath: string): string {
    const expanded = expandHome(rawPath.trim());
    return isAbsolute(expanded) ? expanded : resolve(this.ctx.location?.directory ?? process.cwd(), expanded);
  }

  async toolSendFile(input: {
    to?: string;
    path?: string;
    files?: string[];
    caption?: string;
    voice?: boolean;
    sticker?: boolean;
    thread?: number;
    replyTo?: number;
  }): Promise<string> {
    await this.refreshState();
    const rawPaths = Array.isArray(input?.files) && input.files.length > 0
      ? input.files.map(String)
      : input?.path
        ? [String(input.path)]
        : [];
    if (rawPaths.length === 0) throw new Error("path or files is required");
    if (rawPaths.length > 10) throw new Error("Telegram album supports at most 10 files");
    const paths = rawPaths.map((p) => this.resolveFilePath(p));
    const caption = typeof input?.caption === "string" ? input.caption.trim() : undefined;
    const targets = this.resolveTargets(input?.to);
    const turn = this.activeTurn();
    if (turn) turn.explicit = true;
    const results: string[] = [];

    if (paths.length > 1) {
      // Outbound album (sendMediaGroup): 2-10 photo/video/document items, caption on the first.
      const items = paths.map((p) => {
        const st = statSync(p);
        if (st.size > 50 * 1024 * 1024) throw new Error(`file too large: ${p}`);
        const filename = basename(p);
        const kind: "photo" | "video" | "document" =
          /\.(png|jpe?g|webp)$/i.test(filename) && st.size <= 10 * 1024 * 1024
            ? "photo"
            : /\.(mp4|mov|webm|mkv)$/i.test(filename)
              ? "video"
              : "document";
        const bytes = readFileSync(p);
        return { kind, filename, bytes: new Uint8Array(bytes), path: p };
      });
      for (const t of targets) {
        try {
          const threadId = this.threadFor(t, input?.thread);
          const sentRes = await this.withChatMigration(t.chatId, (id) =>
            this.api.sendMediaGroup(
              id,
              items.map((it, i) => ({
                kind: it.kind,
                filename: it.filename,
                bytes: it.bytes,
                ...(i === 0 && caption ? { caption: markdownToHtml(caption) } : {}),
              })),
              threadId,
            ),
          );
          t.chatId = sentRes.chatId;
          const sent = sentRes.result;
          this.clearManualTyping(t.chatId, threadId);
          sent.forEach((msg: any, i: number) => {
            this.appendOutbound(t.chatId, msg.message_id, i === 0 && caption ? caption : `[file ${items[i]?.filename ?? ""}]`, {
              mediaPath: items[i]?.path,
              threadId,
              replyTo: i === 0 ? input?.replyTo : undefined,
            });
          });
          if (turn) turn.sent.push({ chatId: t.chatId, text: caption ?? "" });
          results.push(`${t.alias} (chat_id ${t.chatId}) message_id=${sent.map((m: any) => m.message_id).join(",")}`);
        } catch (e) {
          results.push(`${t.alias} — ошибка: ${describeError(e)}`);
        }
      }
      return `Отправлено: ${results.join("; ")}`;
    }

    const path = paths[0];
    const st = statSync(path);
    if (st.size > 50 * 1024 * 1024) throw new Error("file is too large for Bot API (max 50 MB)");
    const name = basename(path);
    const isSticker = input?.sticker === true || STICKER_EXT_RE.test(name);
    const isPhoto = !isSticker && /\.(png|jpe?g|webp)$/i.test(name) && st.size <= 10 * 1024 * 1024;
    const bytes = readFileSync(path);
    const isVoice = !isSticker && (input?.voice === true || /\.(ogg|opus)$/i.test(name));
    for (const t of targets) {
      try {
        const threadId = this.threadFor(t, input?.thread);
        const cap = caption ? markdownToHtml(caption) : undefined;
        const sentRes = await this.withChatMigration(t.chatId, (id) =>
          isSticker
            ? this.api.sendSticker(id, { filename: name, bytes: new Uint8Array(bytes) }, threadId, input?.replyTo)
            : isVoice
              ? this.api.sendVoice(id, name, new Uint8Array(bytes), cap, threadId, input?.replyTo)
              : isPhoto
                ? this.api.sendPhoto(id, name, new Uint8Array(bytes), cap, threadId, input?.replyTo)
                : this.api.sendDocument(id, name, new Uint8Array(bytes), cap, threadId, input?.replyTo),
        );
        t.chatId = sentRes.chatId;
        const sent = sentRes.result;
        this.clearManualTyping(t.chatId, threadId);
        this.appendOutbound(t.chatId, sent.message_id, isSticker ? `[sticker ${name}]` : caption ?? `[file ${name}]`, {
          mediaPath: path,
          threadId,
          replyTo: input?.replyTo,
        });
        if (turn) turn.sent.push({ chatId: t.chatId, text: isSticker ? `[sticker ${name}]` : caption ?? "" });
        results.push(`${t.alias} (chat_id ${t.chatId}) message_id=${sent.message_id}`);
      } catch (e) {
        results.push(`${t.alias} — ошибка: ${describeError(e)}`);
      }
    }
    return `Отправлено: ${results.join("; ")}`;
  }

  private async getStickerPack(nameRaw: string, refresh = false) {
    const name = nameRaw.trim().replace(/^https?:\/\/t\.me\/addstickers\//i, "");
    if (!name) throw new Error("name of sticker pack is required (e.g. from t.me/addstickers/<name>)");
    const cached = this.stickerSets.get(name);
    if (cached && !refresh && Date.now() - cached.fetchedAt < STICKER_CACHE_TTL_MS) return cached;
    const res = await this.api.call("getStickerSet", { name });
    if (!res || !Array.isArray(res.stickers)) throw new Error(`Стикерпак "${name}" не найден`);
    const pack = {
      name: typeof res.name === "string" ? res.name : name,
      title: typeof res.title === "string" ? res.title : name,
      sticker_type: typeof res.sticker_type === "string" ? res.sticker_type : "regular",
      stickers: res.stickers,
      fetchedAt: Date.now(),
    };
    lruSet(this.stickerSets, name, pack, STICKER_SETS_MAX);
    lruSet(this.stickerSets, pack.name, pack, STICKER_SETS_MAX);
    return pack;
  }

  private stickerDesc(s: any): string {
    const flags = [s?.is_animated ? "animated" : "", s?.is_video ? "video" : ""].filter(Boolean).join(", ");
    return `${s?.type ?? "sticker"}${flags ? ` (${flags})` : ""}`;
  }

  private extractVideoFrame(input: string, output: string): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        execFile(
          "ffmpeg",
          ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-frames:v", "1", output],
          { timeout: 15_000 },
          (err: any) => resolve(!err && existsSync(output)),
        );
      } catch {
        resolve(false);
      }
    });
  }

  private async cacheStickerFile(packName: string, idx: number, st: any): Promise<{
    path?: string;
    ext: string;
    framePath?: string;
    kind: "static" | "animated" | "video";
    error?: string;
    cached?: boolean;
  }> {
    const kind: "static" | "animated" | "video" = st?.is_video ? "video" : st?.is_animated ? "animated" : "static";
    const ext = kind === "video" ? ".webm" : kind === "animated" ? ".tgs" : ".webp";
    const fileId = String(st?.file_id ?? "");
    const cached = fileId ? this.stickerPreviewCache.get(fileId) : undefined;
    if (cached && existsSync(cached.path) && (!cached.framePath || existsSync(cached.framePath))) {
      return { ...cached, cached: true };
    }
    const safePack = String(packName || "pack").replace(/[^\w.-]+/g, "_");
    const unique = String(st?.file_unique_id || fileId || `${idx}`).replace(/[^\w.-]+/g, "_");
    const dir = join(this.cfg.mediaDir, "stickers", safePack);
    mkdirSync(dir, { recursive: true });
    const base = `${String(idx).padStart(2, "0")}_${unique}`;
    const path = join(dir, base + ext);
    try {
      if (!existsSync(path)) {
        const info = await this.api.getFile(fileId);
        if (!info?.file_path) return { ext, kind, error: "Telegram не вернул file_path" };
        const bytes = await this.api.downloadFile(info.file_path, this.aborter.signal);
        writeFileSync(path, bytes);
      }
      let framePath: string | undefined;
      if (kind === "video") {
        const candidate = join(dir, base + ".frame.jpg");
        if (existsSync(candidate)) framePath = candidate;
        else if (await this.extractVideoFrame(path, candidate)) framePath = candidate;
      }
      const rec = { path, ext, framePath, kind };
      if (fileId) lruSet(this.stickerPreviewCache, fileId, rec, STICKER_PREVIEW_CACHE_MAX);
      return rec;
    } catch (e) {
      return { ext, kind, error: describeError(e) };
    }
  }

  /** Download sticker previews (.webp; .webm + ffmpeg frame if possible; .tgs just marked) into mediaDir/stickers/<pack>/. */
  private runStickerAtlas(
    out: string,
    items: Array<{ path: string; idx: number; emoji: string }>,
    columns: number,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let script: string;
      try {
        script = fileURLToPath(new URL("../scripts/sticker_atlas.py", import.meta.url));
      } catch {
        script = join(process.cwd(), "scripts", "sticker_atlas.py");
      }
      const python = process.env.TG_AGENT_PYTHON || (process.platform === "win32" ? "python" : "python3");
      try {
        execFile(
          python,
          [script, "--out", out, "--items", JSON.stringify(items), "--columns", String(columns)],
          { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
          (err: any, stdout: string, stderr: string) => {
            if (err) {
              const detail = (stderr || stdout || err.message || "atlas failed").toString().trim().slice(0, 300);
              reject(new Error(detail));
            } else {
              resolve();
            }
          },
        );
      } catch (e) {
        reject(e);
      }
    });
  }

  /** Download sticker previews (.webp; .webm + ffmpeg frame if possible; .tgs just marked) into mediaDir/stickers/<pack>/
   *  and compose a labeled contact-sheet atlas (8 columns by default). Returns atlas path first; individual file paths
   *  are listed only with separate=true. */
  async toolStickerPreview(input: {
    name?: string;
    emoji?: string;
    from?: number;
    limit?: number;
    refresh?: boolean;
    separate?: boolean;
    columns?: number;
  }): Promise<string> {
    await this.refreshState();
    const name = String(input?.name ?? "").trim();
    if (!name) throw new Error("name of sticker pack is required (from t.me/addstickers/<name>)");
    const pack = await this.getStickerPack(name, input?.refresh === true);
    let items: Array<{ s: any; idx: number }> = pack.stickers.map((s: any, i: number) => ({ s, idx: i + 1 }));
    const emojiFilter = typeof input?.emoji === "string" && input.emoji.trim() ? input.emoji.trim() : "";
    if (emojiFilter) {
      const q = emojiBase(emojiFilter);
      items = items.filter((x) => emojiBase(String(x.s?.emoji ?? "")) === q);
      if (items.length === 0) {
        const avail = [...new Set(pack.stickers.map((s: any) => s.emoji).filter(Boolean))].slice(0, 40).join(" ");
        throw new Error(`В паке ${pack.name} нет стикера с эмодзи ${emojiFilter}. Есть: ${avail}`);
      }
    }
    const from = Math.max(1, Math.floor(Number(input?.from) || 1));
    const limit = Math.min(Math.max(Math.floor(Number(input?.limit) || 10), 1), 30);
    const slice = items.slice(from - 1, from - 1 + limit);
    if (slice.length === 0) {
      return `В паке ${pack.name} нет стикеров в диапазоне с ${from} (всего${emojiFilter ? ` по ${emojiFilter}` : ""}: ${items.length}).`;
    }
    const separate = input?.separate === true;
    const columns = Math.min(Math.max(Math.floor(Number(input?.columns) || 8), 1), 16);
    const details: Array<{
      x: { s: any; idx: number };
      res: Awaited<ReturnType<TgAgent["cacheStickerFile"]>>;
      kindNote: string;
      shortNote: string;
    }> = [];
    const atlasItems: Array<{ path: string; idx: number; emoji: string }> = [];
    for (const x of slice) {
      const res = await this.cacheStickerFile(pack.name, x.idx, x.s);
      const kindNote = res.error
        ? ""
        : res.kind === "static"
          ? "webp"
          : res.kind === "animated"
            ? "animated .tgs (вектор Lottie, превью-картинки нет)"
            : res.framePath
              ? `video .webm; кадр: ${res.framePath}`
              : "video .webm (ffmpeg-кадр не извлечён)";
      const shortNote = res.error
        ? ""
        : res.kind === "static"
          ? "webp"
          : res.kind === "animated"
            ? "animated .tgs — пропущен в атласе"
            : res.framePath
              ? "video .webm — кадр в атласе"
              : "video .webm — пропущен в атласе (нет кадра)";
      details.push({ x, res, kindNote, shortNote });
      if (!res.error) {
        if (res.kind === "static" && res.path) atlasItems.push({ path: res.path, idx: x.idx, emoji: String(x.s?.emoji ?? "") });
        else if (res.kind === "video" && res.framePath)
          atlasItems.push({ path: res.framePath, idx: x.idx, emoji: String(x.s?.emoji ?? "") });
      }
    }
    let atlasPath: string | undefined;
    let atlasError: string | undefined;
    if (atlasItems.length > 0) {
      const safePack = String(pack.name || "pack").replace(/[^\w.-]+/g, "_");
      const dir = join(this.cfg.mediaDir, "stickers", safePack);
      const outPath = join(
        dir,
        `atlas_${String(from).padStart(4, "0")}-${String(from + slice.length - 1).padStart(4, "0")}.png`,
      );
      try {
        await this.runStickerAtlas(outPath, atlasItems, columns);
        atlasPath = outPath;
      } catch (e) {
        atlasError = describeError(e);
      }
    }
    const lines: string[] = [];
    if (atlasPath) {
      lines.push(`Атлас: ${atlasPath} (${atlasItems.length} стикеров, ${columns} колонок)`);
    } else if (atlasError) {
      lines.push(`Атлас не собран: ${atlasError}`);
    } else {
      lines.push("Атлас не собран: нет растровых кадров (.tgs / видео без кадра)");
    }
    lines.push(
      `Пак ${pack.name} — ${pack.title}, стикеры ${from}–${from + slice.length - 1} из ${items.length}${emojiFilter ? ` (фильтр ${emojiFilter})` : ""}:`,
    );
    const showPaths = separate || !atlasPath;
    for (const d of details) {
      const label = `${d.x.idx}. ${d.x.s?.emoji ?? "•"}`;
      if (d.res.error) {
        lines.push(`${label} — ошибка скачивания: ${d.res.error}`);
      } else if (showPaths) {
        lines.push(`${label} — ${d.res.path} (${d.kindNote})${d.res.cached ? " [cache]" : ""}`);
      } else {
        lines.push(`${label} — ${d.shortNote}${d.res.cached ? " [cache]" : ""}`);
      }
    }
    lines.push("", `Путь к медиа: ${join(this.cfg.mediaDir, "stickers")}; атлас и файлы можно открыть через read.`);
    return lines.join("\n");
  }

  /** List stickers of a pack (cached getStickerSet), or summaries of cached packs when name is omitted. */
  async toolStickers(input: { name?: string; emoji?: string; limit?: number; refresh?: boolean }): Promise<string> {
    await this.refreshState();
    const name = String(input?.name ?? "").trim();
    if (!name) {
      if (this.stickerSets.size === 0) {
        return "Кэш стикерпаков пуст. Укажи name (например из ссылки t.me/addstickers/<name>).";
      }
      const seen = new Set<string>();
      const lines: string[] = [];
      for (const p of this.stickerSets.values()) {
        if (seen.has(p.name)) continue;
        seen.add(p.name);
        const emojis = [...new Set(p.stickers.map((s: any) => s.emoji).filter(Boolean))].slice(0, 30).join(" ");
        lines.push(`${p.name} — ${p.title} (${p.stickers.length}): ${emojis || "—"}`);
      }
      return lines.join("\n");
    }
    const pack = await this.getStickerPack(name, input?.refresh === true);
    let items: Array<{ s: any; idx: number }> = pack.stickers.map((s: any, i: number) => ({ s, idx: i + 1 }));
    const emojiFilter = typeof input?.emoji === "string" && input.emoji.trim() ? input.emoji.trim() : "";
    if (emojiFilter) {
      const q = emojiBase(emojiFilter);
      items = items.filter((x) => emojiBase(String(x.s?.emoji ?? "")) === q);
      if (items.length === 0) {
        const avail = [...new Set(pack.stickers.map((s: any) => s.emoji).filter(Boolean))].slice(0, 40).join(" ");
        throw new Error(`В паке ${pack.name} нет стикера с эмодзи ${emojiFilter}. Есть: ${avail}`);
      }
    }
    const limit = Math.min(Math.max(Number(input?.limit) || 40, 1), 100);
    const lines = [
      `Пак ${pack.name} — ${pack.title} (${pack.sticker_type}), всего ${pack.stickers.length}${emojiFilter ? `, совпадений по ${emojiFilter}: ${items.length}` : ""}:`,
    ];
    for (const x of items.slice(0, limit)) {
      lines.push(`${x.idx}. ${x.s?.emoji ?? "•"} — ${x.s?.file_id} (${this.stickerDesc(x.s)})`);
    }
    if (items.length > limit) lines.push(`… ещё ${items.length - limit}`);
    return lines.join("\n");
  }

  /** Send a sticker by file_id or from a sticker pack (setName + emoji/index) via sendSticker. */
  async toolSticker(input: {
    to?: string;
    chat?: string;
    sticker?: string;
    setName?: string;
    emoji?: string;
    index?: number;
    thread?: number;
    replyTo?: number;
  }): Promise<string> {
    await this.refreshState();
    const targets = this.resolveTargets(input?.to ?? input?.chat ?? "origin");
    let fileId = String(input?.sticker ?? "").trim();
    let emoji = String(input?.emoji ?? "").trim();
    let label = emoji ? `стикер ${emoji}` : "стикер";
    if (!fileId) {
      const setName = String(input?.setName ?? "").trim();
      if (!setName) throw new Error("нужен sticker (file_id) или setName (+ emoji или index)");
      const pack = await this.getStickerPack(setName);
      let items: Array<{ s: any; idx: number }> = pack.stickers.map((s: any, i: number) => ({ s, idx: i + 1 }));
      if (emoji) {
        const q = emojiBase(emoji);
        items = items.filter((x) => emojiBase(String(x.s?.emoji ?? "")) === q);
        if (items.length === 0) {
          const avail = [...new Set(pack.stickers.map((s: any) => s.emoji).filter(Boolean))].slice(0, 40).join(" ");
          throw new Error(`В паке ${pack.name} нет стикера с эмодзи ${emoji}. Есть: ${avail}`);
        }
      }
      const idx =
        input?.index !== undefined && Number.isFinite(Number(input.index)) && Number(input.index) > 0
          ? Math.floor(Number(input.index))
          : 1;
      const pick = items[idx - 1];
      if (!pick) {
        throw new Error(`В паке ${pack.name} нет стикера №${idx}${emoji ? ` с эмодзи ${emoji}` : ""} (вариантов: ${items.length})`);
      }
      fileId = pick.s.file_id;
      if (!emoji && pick.s.emoji) emoji = String(pick.s.emoji);
      label = emoji ? `стикер ${emoji}` : `стикер ${pack.name}#${pick.idx}`;
    }
    const turn = this.activeTurn();
    if (turn) turn.explicit = true;
    const results: string[] = [];
    for (const t of targets) {
      try {
        const threadId = this.threadFor(t, input?.thread);
        const sentRes = await this.withChatMigration(t.chatId, (id) =>
          this.api.sendSticker(id, { fileId }, threadId, input?.replyTo),
        );
        t.chatId = sentRes.chatId;
        const sent = sentRes.result;
        this.clearManualTyping(t.chatId, threadId);
        this.appendOutbound(t.chatId, sent.message_id, `[${label}]`, { threadId, replyTo: input?.replyTo });
        if (turn) turn.sent.push({ chatId: t.chatId, text: `[${label}]` });
        results.push(`${t.alias} (chat_id ${t.chatId}) message_id=${sent.message_id}`);
      } catch (e) {
        results.push(`${t.alias} — ошибка: ${describeError(e)}`);
      }
    }
    return `Отправлено (${label}): ${results.join("; ")}`;
  }

  /** Edit an outbound message sent by the bot (Markdown supported). */
  async toolEdit(input: { chat?: string; messageId?: number; text?: string }): Promise<string> {
    await this.refreshState();
    const messageId = Number(input?.messageId);
    if (!Number.isFinite(messageId) || messageId <= 0) throw new Error("messageId is required");
    const text = String(input?.text ?? "");
    if (!text.trim()) throw new Error("text is required");
    const target = this.resolveHistoryChat(input?.chat);
    try {
      const res = await this.withChatMigration(target.chatId, (id) =>
        this.api.editMessageText(id, messageId, markdownToHtml(text), undefined, "HTML"),
      );
      target.chatId = res.chatId;
    } catch (e) {
      if (!(e instanceof TelegramError)) throw e;
      const res = await this.withChatMigration(target.chatId, (id) =>
        this.api.editMessageText(id, messageId, text),
      );
      target.chatId = res.chatId;
    }
    this.archive.append({
      chatId: target.chatId,
      messageId,
      ts: Date.now(),
      direction: "edit",
      text: text.trim(),
    });
    return `Сообщение ${messageId} в ${target.alias} (chat_id ${target.chatId}) отредактировано.`;
  }

  /** Delete any message the bot can delete (its own, or any with admin delete rights); archive history is kept. */
  async toolDelete(input: { chat?: string; messageId?: number }): Promise<string> {
    await this.refreshState();
    const messageId = Number(input?.messageId);
    if (!Number.isFinite(messageId) || messageId <= 0) throw new Error("messageId is required");
    const target = this.resolveHistoryChat(input?.chat);
    try {
      const res = await this.withChatMigration(target.chatId, (id) => this.api.deleteMessage(id, messageId));
      target.chatId = res.chatId;
    } catch (e) {
      throw new Error(
        `Не удалось удалить сообщение ${messageId} в ${target.alias} (chat_id ${target.chatId}): ${describeError(e)}. ` +
          "Бот может удалить только своё сообщение; чужие сообщения — только если он администратор чата с правом удаления сообщений.",
      );
    }
    this.archive.append({
      chatId: target.chatId,
      messageId,
      ts: Date.now(),
      direction: "delete",
    });
    return `Сообщение ${messageId} в ${target.alias} (chat_id ${target.chatId}) удалено.`;
  }

  /** Set (or remove) a reaction on a message; agent-chosen reactions are protected from status cleanup. */
  async toolReaction(input: {
    emoji?: string;
    messageId?: number;
    chat?: string;
    to?: string;
    thread?: number;
  }): Promise<string> {
    await this.refreshState();
    const messageId = Number(input?.messageId);
    if (!Number.isFinite(messageId) || messageId <= 0) throw new Error("messageId is required");
    const raw = input?.emoji === undefined || input?.emoji === null ? "" : String(input.emoji);
    const trimmed = raw.trim();
    if (trimmed && (/\s/.test(trimmed) || trimmed.length > 32)) {
      throw new Error("emoji: expected a single emoji from Telegram allowed reactions (or empty string to remove the reaction)");
    }
    const emoji: string = trimmed ? (canonicalAllowedReaction(trimmed) ?? "") : "";
    if (trimmed && !emoji) {
      throw new Error(
        `Реакция "${trimmed}" не поддерживается Telegram (REACTION_INVALID). ` +
          `Разрешённые реакции Bot API: ${ALLOWED_REACTION_EMOJIS.join(" ")}. ` +
          "Передай пустую строку emoji, чтобы снять реакцию.",
      );
    }
    const chatArg = input?.chat && String(input.chat).trim() ? input.chat : (input?.to ?? input?.chat);
    const target = this.resolveHistoryChat(chatArg);
    let key = `${target.chatId}:${messageId}`;
    const prev = this.currentReaction.get(key) ?? "";
    const ok = await this.applyReaction(target.chatId, messageId, emoji);
    if (!ok) {
      const what = emoji ? `поставить реакцию ${emoji}` : "снять реакцию";
      throw new Error(
        `Не удалось ${what} на сообщении ${messageId} в ${target.alias} (chat_id ${target.chatId}): ` +
          "Telegram отклонил setMessageReaction (подробности в логе). Статус-реакции снимаются как обычно.",
      );
    }
    key = `${target.chatId}:${messageId}`;
    if (emoji) lruAdd(this.agentReactionKeys, key, AGENT_REACTION_KEYS_MAX);
    else this.agentReactionKeys.delete(key);
    const added = emoji && emoji !== prev ? [emoji] : [];
    const removed = prev && prev !== emoji ? [prev] : [];
    if (added.length > 0 || removed.length > 0) {
      const summary = [added.length ? `+${added.join(" ")}` : "", removed.length ? `−${removed.join(" ")}` : ""]
        .filter(Boolean)
        .join(" ");
      this.archive.append({
        chatId: target.chatId,
        messageId,
        ts: Date.now(),
        direction: "reaction",
        userName: "agent",
        text: summary,
        reaction: { added, removed },
        ...(input?.thread !== undefined && Number.isFinite(Number(input.thread)) && Number(input.thread) > 0
          ? { threadId: Number(input.thread) }
          : {}),
      });
    }
    return emoji
      ? `Реакция ${emoji} поставлена на сообщение ${messageId} в ${target.alias}.`
      : `Реакция снята с сообщения ${messageId} в ${target.alias}.`;
  }


  /** Pin a message in an approved chat (pinChatMessage; silent -> disable_notification). */
  async toolPin(input: {
    chat?: string;
    to?: string;
    messageId?: number;
    silent?: boolean;
    thread?: number;
  }): Promise<string> {
    await this.refreshState();
    const messageId = Number(input?.messageId);
    if (!Number.isFinite(messageId) || messageId <= 0) throw new Error("messageId is required");
    const target = this.resolveHistoryChat(input?.to ?? input?.chat);
    const threadId =
      input?.thread !== undefined && input?.thread !== null && Number.isFinite(Number(input.thread)) && Number(input.thread) > 0
        ? Number(input.thread)
        : undefined;
    const silent = input?.silent === true;
    try {
      const res = await this.withChatMigration(target.chatId, (id) =>
        this.api.pinChatMessage(id, messageId, silent),
      );
      target.chatId = res.chatId;
    } catch (e) {
      throw new Error(
        `Не удалось закрепить сообщение ${messageId} в ${target.alias} (chat_id ${target.chatId}): ${describeError(e)}`,
      );
    }
    this.archive.append({
      chatId: target.chatId,
      messageId,
      ts: Date.now(),
      direction: "pin",
      ...(threadId ? { threadId } : {}),
    });
    return `Сообщение ${messageId} в ${target.alias} (chat_id ${target.chatId}) закреплено${silent ? " тихо" : ""}.`;
  }

  /** Unpin a message (or the most recent pinned message when messageId is omitted). */
  async toolUnpin(input: {
    chat?: string;
    to?: string;
    messageId?: number;
    silent?: boolean;
    thread?: number;
  }): Promise<string> {
    await this.refreshState();
    const messageIdRaw = input?.messageId;
    const messageId =
      messageIdRaw !== undefined && messageIdRaw !== null && Number.isFinite(Number(messageIdRaw)) && Number(messageIdRaw) > 0
        ? Math.floor(Number(messageIdRaw))
        : undefined;
    const target = this.resolveHistoryChat(input?.to ?? input?.chat);
    const threadId =
      input?.thread !== undefined && input?.thread !== null && Number.isFinite(Number(input.thread)) && Number(input.thread) > 0
        ? Number(input.thread)
        : undefined;
    try {
      const res = await this.withChatMigration(target.chatId, (id) =>
        this.api.unpinChatMessage(id, messageId),
      );
      target.chatId = res.chatId;
    } catch (e) {
      throw new Error(
        `Не удалось открепить ${messageId !== undefined ? `сообщение ${messageId}` : "закреплённое сообщение"} в ${target.alias} (chat_id ${target.chatId}): ${describeError(e)}`,
      );
    }
    this.archive.append({
      chatId: target.chatId,
      messageId: messageId ?? 0,
      ts: Date.now(),
      direction: "unpin",
      ...(threadId ? { threadId } : {}),
    });
    return messageId !== undefined
      ? `Сообщение ${messageId} в ${target.alias} (chat_id ${target.chatId}) откреплено.`
      : `Закреплённое сообщение в ${target.alias} (chat_id ${target.chatId}) откреплено.`;
  }

  /** Forward an archived/known message from one approved chat to another (optional target forum topic). */
  async toolForward(input: {
    messageId?: number;
    from?: string;
    fromChat?: string;
    to?: string;
    chat?: string;
    thread?: number;
  } = {}): Promise<string> {
    await this.refreshState();
    const messageId = Number(input?.messageId);
    if (!Number.isFinite(messageId) || messageId <= 0) throw new Error("messageId is required");
    const source = this.resolveHistoryChat(input?.from ?? input?.fromChat);
    const dest = this.resolveTargets(input?.to ?? input?.chat ?? "origin")[0];
    const threadId = this.threadFor(dest, input?.thread);
    let sentRes;
    try {
      sentRes = await this.withChatMigration(dest.chatId, (id) =>
        this.api.forwardMessage(id, source.chatId, messageId, threadId),
      );
      dest.chatId = sentRes.chatId;
    } catch (e) {
      throw new Error(
        `Не удалось переслать сообщение ${messageId} из ${source.alias} (chat_id ${source.chatId}) в ${dest.alias} (chat_id ${dest.chatId}): ${describeError(e)}`,
      );
    }
    const sent = sentRes.result;
    this.clearManualTyping(dest.chatId, threadId);
    const srcTarget = this.archive.window({ chatId: source.chatId, messageId, before: 0, after: 0 }).target;
    const srcText = (srcTarget?.text ?? "").trim();
    const archiveText = `[forward ${source.alias} #${messageId}]${srcText ? ` ${srcText}` : ""}`;
    this.archive.append({
      chatId: dest.chatId,
      messageId: sent.message_id,
      ts: Date.now(),
      direction: "out",
      text: archiveText,
      forwardFrom: source.alias,
      ...(threadId ? { threadId } : {}),
    });
    const turn = this.activeTurn();
    if (turn) turn.explicit = true;
    return `Сообщение ${messageId} переслано из ${source.alias} (chat_id ${source.chatId}) в ${dest.alias} (chat_id ${dest.chatId}) message_id=${sent.message_id}${threadId ? ` thread_id=${threadId}` : ""}.`;
  }

  /** Ask the user a question with inline buttons; wait for one/multiple callbacks or timeout. */
  async toolAsk(input: {
    text?: string;
    options?: string[];
    multiple?: boolean;
    to?: string;
    chat?: string;
    thread?: number;
    timeoutSec?: number;
  }): Promise<string> {
    await this.refreshState();
    const rawText = String(input?.text ?? "").trim();
    if (!rawText) throw new Error("text is required");
    if (!Array.isArray(input?.options)) throw new Error("options must be a non-empty array of strings");
    const options = input.options.map((o) => String(o ?? "").trim());
    if (options.length === 0) throw new Error("options must contain at least one option");
    if (options.length > 20) throw new Error("options supports at most 20 options");
    if (options.some((o) => !o)) throw new Error("options must not contain empty values");
    if (this.stopped) throw new Error("Плагин остановлен — вопрос не отправлен.");
    const multiple = input?.multiple === true;
    const target = this.resolveTargets(input?.to ?? input?.chat ?? "origin")[0];
    const threadId = this.threadFor(target, input?.thread);
    const rawTimeout = Number(input?.timeoutSec);
    const timeoutSec =
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(3600, Math.max(0.01, rawTimeout)) : 60;
    const timeoutMs = Math.max(10, Math.round(timeoutSec * 1000));

    let token = shortToken(8);
    while (this.pendingAsks.has(token)) token = shortToken(8);
    const ask: PendingAsk = {
      token,
      chatId: target.chatId,
      messageId: 0,
      threadId,
      text: rawText,
      options,
      multiple,
      selected: new Set<number>(),
      settled: false,
      resolve: () => undefined,
    };
    const resultPromise = new Promise<string>((resolve) => {
      ask.resolve = resolve;
    });
    // Store the pending ask before sending so stop() can settle it even while the send is in flight.
    this.pendingAsks.set(token, ask);
    const keyboard = this.askKeyboard(ask);
    let sentRes;
    try {
      sentRes = await this.withChatMigration(target.chatId, (id) =>
        this.api.sendMessage(id, markdownToHtml(rawText), {
          keyboard,
          parseMode: "HTML",
          threadId,
        }),
      );
    } catch (e) {
      if (telegramMigrationTarget(e) || !(e instanceof TelegramError)) {
        ask.settled = true;
        this.pendingAsks.delete(token);
        ask.resolve("Плагин остановлен — вопрос не отправлен.");
        throw e;
      }
      try {
        sentRes = await this.withChatMigration(target.chatId, (id) =>
          this.api.sendMessage(id, rawText, { keyboard, threadId }),
        );
      } catch (e2) {
        ask.settled = true;
        this.pendingAsks.delete(token);
        ask.resolve("Плагин остановлен — вопрос не отправлен.");
        throw e2;
      }
    }
    target.chatId = sentRes.chatId;
    ask.chatId = sentRes.chatId;
    this.clearManualTyping(ask.chatId, threadId);
    ask.messageId = sentRes.result.message_id;
    this.appendOutbound(ask.chatId, ask.messageId, rawText, { threadId, event: "ask" });
    const turn = this.activeTurn();
    if (turn) turn.explicit = true;

    if (this.stopped || ask.settled) {
      const summary = "Плагин остановлен — ответ на вопрос не получен.";
      if (!ask.settled) {
        ask.settled = true;
        this.pendingAsks.delete(token);
        ask.resolve(summary);
      }
      await this.editAskFinal(ask, summary).catch(() => undefined);
      return resultPromise;
    }
    ask.timer = setTimeout(() => {
      const timeoutSummary = `Пользователь не ответил (таймаут ${timeoutSec} с).`;
      void this.finishAsk(ask, timeoutSummary, "timeout");
    }, timeoutMs);
    return resultPromise;
  }

  private clearManualTypingKey(key: string): void {
    const entry = this.manualTyping.get(key);
    if (!entry) return;
    clearInterval(entry.interval);
    clearTimeout(entry.deadline);
    this.manualTyping.delete(key);
  }

  private clearManualTyping(chatId: number, threadId?: number): void {
    const prefix = threadId ? `${chatId}:${threadId}:` : `${chatId}:`;
    for (const key of [...this.manualTyping.keys()]) {
      if (key.startsWith(prefix)) this.clearManualTypingKey(key);
    }
  }

  /** Manually send a Telegram chat action (typing…) and optionally keep it refreshed. */
  async toolTyping(input: {
    chat?: string;
    to?: string;
    thread?: number;
    action?: string;
    durationMs?: number;
  }): Promise<string> {
    if (this.stopped) throw new Error("Плагин остановлен — chat action не отправлен.");
    await this.refreshState();
    const target = this.resolveHistoryChat(input?.to ?? input?.chat);
    const rawThread = Number(input?.thread);
    const threadId = Number.isFinite(rawThread) && rawThread > 0 ? Math.floor(rawThread) : undefined;
    const action = String(input?.action ?? "typing").trim() || "typing";
    if (!(CHAT_ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`action: поддерживаются ${CHAT_ACTIONS.join(", ")}`);
    }
    const rawDuration = Number(input?.durationMs);
    const durationMs =
      Number.isFinite(rawDuration) && rawDuration > 0 ? Math.min(300_000, Math.max(1_000, Math.round(rawDuration))) : 0;
    const key = `${target.chatId}:${threadId ?? 0}:${action}`;
    this.clearManualTypingKey(key);
    await this.api.sendChatAction(target.chatId, action, threadId);
    if (durationMs > 0) {
      const period = Math.min(4_000, Math.max(1_000, this.cfg.typingIntervalMs || 4_000));
      const deadlineMs = Date.now() + durationMs;
      const interval = setInterval(() => {
        if (!this.manualTyping.has(key)) return;
        if (Date.now() >= deadlineMs) {
          this.clearManualTypingKey(key);
          return;
        }
        void this.api.sendChatAction(target.chatId, action, threadId);
      }, period);
      const deadline = setTimeout(() => this.clearManualTypingKey(key), durationMs);
      interval.unref?.();
      deadline.unref?.();
      this.manualTyping.set(key, { interval, deadline });
    }
    const where = `в ${target.alias}${threadId ? ` (topic ${threadId})` : ""}`;
    return durationMs > 0
      ? `Chat action ${action} отправлен ${where}; продлевается ${Math.round(durationMs / 1000)} с.`
      : `Chat action ${action} отправлен ${where}.`;
  }

  toolPass(): string {
    const turn = this.activeTurn();
    if (turn) {
      turn.explicit = true;
      turn.passed = true;
      return "Ок, остаюсь в этом ходу без ответа.";
    }
    return "Нет активного хода — отвечать некому, можно просто закончить.";
  }

  private resolveHistoryChat(chat: unknown): Access {
    if (chat === undefined || chat === null || String(chat).trim() === "" || String(chat).toLowerCase() === "origin") {
      return this.resolveTargets("origin")[0];
    }
    return this.resolveTargets(String(chat))[0];
  }

  async toolHistory(input: {
    chat?: string;
    before?: number;
    limit?: number;
    thread?: number;
    from?: string;
    since?: string | number;
    until?: string | number;
    sort?: string;
  }): Promise<string> {
    await this.refreshState();
    const target = this.resolveHistoryChat(input?.chat);
    const from = typeof input?.from === "string" && input.from.trim() ? input.from.trim() : undefined;
    const since = parseArchiveDateBound(input?.since, false);
    const until = parseArchiveDateBound(input?.until, true);
    const sort = input?.sort === undefined || input.sort === null || input.sort === "" ? undefined : String(input.sort).toLowerCase();
    if (sort !== undefined && sort !== "asc" && sort !== "desc") throw new Error('sort must be "asc" or "desc"');
    const msgs = this.archive.query({
      chatId: target.chatId,
      beforeMessageId: input?.before ? Number(input.before) : undefined,
      limit: input?.limit ? Number(input.limit) : 20,
      threadId:
        input?.thread !== undefined && input?.thread !== null && Number.isFinite(Number(input.thread))
          ? Number(input.thread)
          : undefined,
      from,
      since,
      until,
      sort: sort as "asc" | "desc" | undefined,
    });
    if (msgs.length === 0) return `История чата ${target.alias} пуста.`;
    const lines = [`История ${target.alias} (${target.chatId}):`, ...msgs.map(formatHistoryLine)];
    return joinLinesTruncated(lines, 4000);
  }

  /** New archived messages in a chat after a per-chat cursor persisted in KV storage. */
  async toolSince(input: { chat?: string; afterMessageId?: number } = {}): Promise<string> {
    await this.refreshState();
    const target = this.resolveHistoryChat(input?.chat);
    const rawCursors = await this.ctx.storage.get(this.kk(K_SINCE)).catch(() => undefined);
    const cursors =
      rawCursors && typeof rawCursors === "object" && !Array.isArray(rawCursors)
        ? ({ ...(rawCursors as Record<string, number>) } as Record<string, number>)
        : {};
    const key = String(target.chatId);
    const existing = typeof cursors[key] === "number" && Number.isFinite(cursors[key]) ? cursors[key] : undefined;
    const explicit =
      input?.afterMessageId !== undefined && Number.isFinite(Number(input.afterMessageId))
        ? Math.max(0, Math.floor(Number(input.afterMessageId)))
        : undefined;
    const after = explicit ?? existing ?? 0;
    const msgs = this.archive.since(target.chatId, after);
    const maxId = msgs.reduce((m, x) => Math.max(m, x.messageId), 0);
    const nextCursor = Math.max(existing ?? 0, maxId, explicit ?? 0);
    if (explicit !== undefined || msgs.length > 0) {
      if (existing !== nextCursor) {
        cursors[key] = nextCursor;
        await this.ctx.storage.set(this.kk(K_SINCE), cursors).catch((e: unknown) => this.warn("save since cursor", e));
      }
    }
    if (msgs.length === 0) {
      return `Новых сообщений в ${target.alias} (chat_id ${target.chatId}) после #${after} нет.`;
    }
    const header =
      msgs.length >= 100
        ? `Новые сообщения ${target.alias} (chat_id ${target.chatId}) после #${after} (показаны последние 100):`
        : `Новые сообщения ${target.alias} (chat_id ${target.chatId}) после #${after}:`;
    return `${header}\n${msgs.map(formatHistoryLine).join("\n")}`;
  }

  /** Neighbor window around a message (before/after entries) plus a quote of the target message. */
  async toolContext(input: {
    chat?: string;
    messageId?: number;
    before?: number;
    after?: number;
  }): Promise<string> {
    await this.refreshState();
    const messageId = Number(input?.messageId);
    if (!Number.isFinite(messageId) || messageId <= 0) throw new Error("messageId is required");
    const target = this.resolveHistoryChat(input?.chat);
    const parseWindow = (v: unknown, fallback: number): number => {
      const n = Number(v);
      return v !== undefined && v !== null && Number.isFinite(n) ? Math.min(20, Math.max(0, Math.floor(n))) : fallback;
    };
    const before = parseWindow(input?.before, 3);
    const after = parseWindow(input?.after, 3);
    const win = this.archive.window({ chatId: target.chatId, messageId, before, after });
    if (!win.target) throw new Error(`Сообщение #${messageId} не найдено в архиве чата ${target.alias}.`);
    const lines: string[] = [`Контекст ${target.alias} (chat_id ${target.chatId}) вокруг #${messageId}:`];
    for (const m of win.before) lines.push(formatHistoryLine(m));
    lines.push(formatHistoryLine(win.target));
    const quote = (win.target.text ?? (win.target.media ? `[${win.target.media}]` : "[empty]")).trim();
    lines.push(`> ${quote.replace(/\n/g, "\n> ")}`);
    for (const m of win.after) lines.push(formatHistoryLine(m));
    return joinLinesTruncated(lines, 4000);
  }

  async toolSearch(input: {
    query?: string;
    chat?: string;
    limit?: number;
    thread?: number;
    from?: string;
    since?: string | number;
    until?: string | number;
    sort?: string;
  }): Promise<string> {
    await this.refreshState();
    const query = String(input?.query ?? "").trim();
    if (!query) throw new Error("query is required");
    let chatId: number | undefined;
    if (input?.chat && String(input.chat).trim() !== "") chatId = this.resolveTargets(String(input.chat))[0].chatId;
    const threadId =
      input?.thread !== undefined && input?.thread !== null && Number.isFinite(Number(input.thread))
        ? Number(input.thread)
        : undefined;
    const from = typeof input?.from === "string" && input.from.trim() ? input.from.trim() : undefined;
    const since = parseArchiveDateBound(input?.since, false);
    const until = parseArchiveDateBound(input?.until, true);
    const sort = input?.sort === undefined || input.sort === null || input.sort === "" ? undefined : String(input.sort).toLowerCase();
    if (sort !== undefined && sort !== "asc" && sort !== "desc") throw new Error('sort must be "asc" or "desc"');
    const hits = this.archive.query({
      chatId,
      query,
      limit: input?.limit ? Number(input.limit) : 20,
      threadId,
      from,
      since,
      until,
      sort: sort as "asc" | "desc" | undefined,
    });
    if (hits.length === 0) return `Ничего не найдено по запросу "${query}".`;
    const aliasOf = (id: number) => this.access[String(id)]?.alias ?? String(id);
    const lines = hits.map((m) => `[${aliasOf(m.chatId)}] ${formatHistoryLine(m)}`);
    return joinLinesTruncated(lines, 4000);
  }

  // ------------------------------------------------------------- keepalive

  private scheduleKeepAlive(): void {
    const poke = async () => {
      if (!this.leaseHeld || this.stopped) return;
      try {
        const created = await this.ctx.session.create({ title: "tg-agent keepalive" });
        await this.ctx.session.remove({ sessionID: created.id });
      } catch (e) {
        this.warn("keepalive failed:", describeError(e));
      }
    };
    const first = setTimeout(() => void poke(), 15_000);
    const iv = setInterval(() => void poke(), this.cfg.keepAliveMs);
    this.timers.push(first, iv);
  }
}
