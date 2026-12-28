import type { Access, ArchivedMsg, FormField, Origin, SessionRecord } from "./types.ts";

export const MAX_MESSAGE_LEN = 4096;

/** Neutralize Markdown metacharacters in user-controlled strings (titles, aliases, names). */
export function mdSafeText(s: string): string {
  return String(s ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/`/g, "'")
    .replace(/\*/g, "·")
    .replace(/_/g, " ")
    .replace(/~/g, "-")
    .replace(/\|/g, "/")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/#/g, "№")
    .trim();
}

/** Neutralize text placed inside an inline `code` span (ids must keep underscores). */
export function mdCodeSafe(s: string): string {
  return String(s ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/`/g, "'")
    .trim();
}

export const HELP_TEXT_MD = [
  "**🤖 Агент в Telegram**",
  "",
  "Просто напиши сообщение в этот чат — оно уйдёт агенту.",
  "",
  "**Команды**",
  "• /new — пересоздать сессию агента для всех чатов",
  "• /sessions — список последних сессий бота",
  "• /resume <id> — вернуться к сессии (без id — предыдущая)",
  "• /chats — список одобренных чатов",
  "• /pending — заявки на доступ и их коды",
  "• /help — эта справка",
  "",
  "_Ответы приходят через инструменты агента; можно просто отреагировать на сообщение — например 😂 или 👍._",
].join("\n");

export function formatChatsMd(
  chats: Array<{ alias: string; title?: string; chatId: number; kind: string }>,
): string {
  const lines = ["**🗂 Одобренные чаты**"];
  if (chats.length === 0) {
    lines.push("", "_Пока нет одобренных чатов._", "", "_Новый чат появится здесь после одобрения заявки._");
    return lines.join("\n");
  }
  lines.push(`_Всего: ${chats.length}_`, "");
  for (const c of chats) {
    const title = c.title ? ` — _${mdSafeText(c.title)}_` : "";
    lines.push(`• **${mdSafeText(c.alias)}**${title} · ${c.kind} · id \`${c.chatId}\``);
  }
  lines.push("", "_/new — новая сессия · /pending — заявки · /help — справка_");
  return lines.join("\n");
}

export function formatPendingMd(
  pending: Array<{ code: string; title?: string; chatId: number; kind: string }>,
): string {
  const lines = ["**🔔 Заявки на доступ**"];
  if (pending.length === 0) {
    lines.push("", "_Заявок нет._", "", "_Новые чаты появятся здесь с кодом для одобрения._");
    return lines.join("\n");
  }
  lines.push(`_Ожидают одобрения: ${pending.length}_`, "");
  for (const p of pending) {
    const title = p.title ? ` — _${mdSafeText(p.title)}_` : "";
    lines.push(`• код \`${mdSafeText(p.code)}\`${title} · ${p.kind} · id \`${p.chatId}\``);
  }
  lines.push("", "_Одобрить: \`/tg-approve <код>\` в OpenCode или кнопкой в карточке доступа._");
  return lines.join("\n");
}

/** Emojis accepted by Telegram Bot API setMessageReaction (REACTION_INVALID otherwise). */
export const ALLOWED_REACTION_EMOJIS = [
  "👍", "👎", "❤", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱",
  "🤬", "😢", "🎉", "🤩", "🤮", "💩", "🙏", "👌", "🕊", "🤡",
  "🥱", "🥴", "😍", "🐳", "❤‍🔥", "🌚", "🌭", "💯", "🤣", "⚡",
  "🍌", "🏆", "💔", "🤨", "😐", "🍓", "🍾", "💋", "🖕", "😈",
  "😴", "😭", "🤓", "👻", "👨‍💻", "👀", "🎃", "🙈", "😇", "😨",
  "🤝", "✍", "🤗", "🫡", "🎅", "🎄", "☃", "💅", "🤪", "🗿",
  "🆒", "💘", "🙉", "🦄", "😘", "💊", "🙊", "😎", "👾", "🤷‍♂",
  "🤷", "🤷‍♀", "😡",
] as const;

/** Compare reaction emojis ignoring variation selector U+FE0F (❤️ vs ❤, 🕊️ vs 🕊). */
export function normalizeReactionEmoji(emoji: string): string {
  return String(emoji ?? "").replace(/\uFE0F/g, "").trim();
}

/** Return the canonical allowed Bot API reaction emoji, or undefined if unsupported. */
export function canonicalAllowedReaction(emoji: string): string | undefined {
  const norm = normalizeReactionEmoji(emoji);
  if (!norm) return undefined;
  return ALLOWED_REACTION_EMOJIS.find((a) => normalizeReactionEmoji(a) === norm);
}

/** Read-only Bot API methods allowed through the generic telegram_api tool. */
export const READ_ONLY_API_METHODS = [
  "getMe",
  "getChat",
  "getChatMember",
  "getChatMemberCount",
  "getChatAdministrators",
  "getMyCommands",
  "getStickerSet",
  "getFile",
] as const;

/** Max characters of JSON returned by telegram_api (longer results are truncated with a note). */
export const API_RESULT_MAX_CHARS = 4000;

export const PLUGIN_VERSION = "0.1.0";

/** Bot command menu registered in Telegram via setMyCommands. */
export const BOT_COMMANDS = [
  { command: "start", description: "Запустить бота" },
  { command: "help", description: "Справка по командам" },
  { command: "new", description: "Пересоздать сессию агента" },
  { command: "sessions", description: "Список последних сессий бота" },
  { command: "resume", description: "Вернуться к сессии (/resume <id> или предыдущая)" },
  { command: "chats", description: "Список одобренных чатов" },
  { command: "pending", description: "Заявки на доступ" },
] as const;

function formatSessionTs(ms: number): string {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return "?";
  return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function formatSessionsMd(
  sessions: SessionRecord[],
  currentSessionId?: string,
): string {
  const lines = ["**🗂 Сессии бота**"];
  if (sessions.length === 0) {
    lines.push("", "_Сессий пока нет._", "", "_Новая сессия появится после первого сообщения или /new._");
    return lines.join("\n");
  }
  lines.push(`_Всего: ${sessions.length}_`, "");
  for (const s of sessions) {
    const parts: string[] = [`\`${mdCodeSafe(s.id)}\``];
    const tags: string[] = [];
    if (s.id === currentSessionId) tags.push("_текущая_");
    if (s.label && s.label !== s.title) tags.push(`_${mdSafeText(s.label)}_`);
    if (tags.length > 0) parts.push(tags.join(" · "));
    if (s.title) parts.push(`_${mdSafeText(s.title)}_`);
    if (typeof s.createdAt === "number" && Number.isFinite(s.createdAt) && s.createdAt > 0) {
      parts.push(`создана ${formatSessionTs(s.createdAt)}`);
    }
    if (
      typeof s.lastUsedAt === "number" &&
      Number.isFinite(s.lastUsedAt) &&
      s.lastUsedAt > 0 &&
      s.lastUsedAt !== s.createdAt
    ) {
      parts.push(`активность ${formatSessionTs(s.lastUsedAt)}`);
    }
    lines.push("• " + parts.join(" · "));
  }
  lines.push("", "_/resume `<id>` — переключиться на сессию · /resume — предыдущая сессия_");
  return lines.join("\n");
}

export function formatSessionSwitchedMd(
  id: string,
  opts: { by?: string; previousId?: string } = {},
): string {
  const lines = ["**🔁 Сессия переключена**"];
  if (opts.by) lines.push(`_Инициатор: ${mdSafeText(opts.by)}_`);
  lines.push(`Текущая сессия: \`${mdCodeSafe(id)}\``);
  if (opts.previousId) lines.push(`_Предыдущая: \`${mdCodeSafe(opts.previousId)}\`_`);
  lines.push("", "_Все одобренные чаты теперь работают в этой сессии._");
  return lines.join("\n");
}

export function formatSessionNotFoundMd(id: string): string {
  return `⚠️ Сессия \`${mdCodeSafe(id)}\` не найдена.`;
}

export function formatSessionAlreadyCurrentMd(id: string): string {
  return `ℹ️ Сессия \`${mdCodeSafe(id)}\` уже текущая.`;
}

export function formatNoPreviousSessionMd(): string {
  return "⚠️ Нет предыдущей сессии для возврата. Список сессий: /sessions";
}

export function formatSessionAmbiguousMd(input: string, ids: string[]): string {
  const lines = [
    `⚠️ Префикс \`${mdCodeSafe(input)}\` подходит к нескольким сессиям:`,
    ...ids.map((id) => `• \`${mdCodeSafe(id)}\``),
    "",
    "_Укажите более длинный префикс или полный id._",
  ];
  return lines.join("\n");
}

/** Resolve a `/resume` argument against known session ids: exact (with/without `ses_`) or unique prefix. */
export function resolveSessionArg(
  input: string,
  ids: string[],
): { kind: "match"; id: string } | { kind: "ambiguous"; ids: string[] } | { kind: "none" } {
  const q = input.trim().replace(/^`+|`+$/g, "").trim().toLowerCase();
  if (!q) return { kind: "none" };
  const uniq = [...new Set(ids)];
  const exact = uniq.filter((id) => {
    const l = id.toLowerCase();
    return l === q || l === `ses_${q}`;
  });
  if (exact.length === 1) return { kind: "match", id: exact[0] };
  if (exact.length > 1) return { kind: "ambiguous", ids: exact };
  const pref = uniq.filter((id) => {
    const l = id.toLowerCase();
    return l.startsWith(q) || l.startsWith(`ses_${q}`);
  });
  if (pref.length === 1) return { kind: "match", id: pref[0] };
  if (pref.length > 1) return { kind: "ambiguous", ids: pref };
  return { kind: "none" };
}

export function splitText(text: string, limit = MAX_MESSAGE_LEN): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [trimmed];
  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function makeAlias(title: string | undefined, chatId: number): string {
  const base = (title ?? "")
    .replace(/\(@[^)]*\)/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9а-яё]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return base || `chat${chatId}`;
}

/** Unique, normalized alias within the current access map (appends -2, -3, ... on collisions). */
export function uniqueAlias(
  title: string | undefined,
  chatId: number,
  access: Record<string, Access>,
): string {
  const used = new Set(
    Object.entries(access)
      .filter(([key]) => key !== String(chatId))
      .map(([, entry]) => entry.alias.toLowerCase()),
  );
  const base = makeAlias(title, chatId);
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; i < 10000; i++) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${base}-${chatId}`;
}

export function chatKind(type: string): Access["kind"] {
  if (type === "private" || type === "group" || type === "supergroup" || type === "channel") return type;
  return "private";
}

export interface InboundMessage {
  chatId: number;
  chatType: string;
  chatTitle?: string;
  fromId: number;
  fromName?: string;
  fromIsBot: boolean;
  messageId: number;
  dateMs: number;
  text: string;
  media?: string;
  replyTo?: number;
  replyToFromId?: number;
  replyToIsBot: boolean;
  replyToAuthor?: string;
  replyToText?: string;
  mentions: string[];
  mentionUserIds: number[];
  mediaFileId?: string;
  mediaName?: string;
  mediaMime?: string;
  mediaSize?: number;
  mediaGroupId?: string;
  stickerSetName?: string;
  stickerEmoji?: string;
  stickerAnimated?: boolean;
  stickerVideo?: boolean;
  event?: string;
  eventText?: string;
  pollId?: string;
  forwardFrom?: string;
  threadId?: number;
  migrateToChatId?: number;
  migrateFromChatId?: number;
  edited: boolean;
}

function mediaKindOfMessage(msg: any): string | undefined {
  if (!msg) return undefined;
  if (Array.isArray(msg.photo) && msg.photo.length > 0) return "photo";
  if (msg.document) return "document";
  if (msg.voice) return "voice";
  if (msg.audio) return "audio";
  if (msg.video) return "video";
  if (msg.video_note) return "video_note";
  if (msg.sticker) return "sticker";
  if (msg.animation) return "animation";
  return undefined;
}

/** Human-readable execution error.
 * Known schema (provider error with type/message or errors[]) -> structured envelope;
 * unknown JSON/object -> fenced ```json code block (truncated). response.body is never dumped
 * when a known schema is recognized. */
export function formatExecutionError(input: unknown): string {
  const clean = (s: string, max = 300) => {
    const one = s.replace(/\s+/g, " ").trim();
    return one.length > max ? one.slice(0, max - 1).trimEnd() + "…" : one;
  };
  const jsonBlock = (v: unknown): string => {
    let raw: string;
    try {
      raw = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    } catch {
      raw = String(v);
    }
    if (raw.length > 1500) raw = raw.slice(0, 1490) + "…";
    return "⚠️ Ошибка выполнения\n\n```json\n" + raw + "\n```";
  };
  const envelope = (type?: string, message?: string): string => {
    const lines = ["⚠️ Ошибка выполнения"];
    if (type) lines.push(`type: ${clean(type, 120)}`);
    if (message) lines.push(`message: ${clean(message)}`);
    return lines.join("\n");
  };

  let obj: any = input;
  if (input instanceof Error) return envelope(undefined, input.message || input.name || "неизвестная ошибка");
  if (typeof input === "string") {
    const s = input.trim();
    if (!s) return envelope(undefined, "неизвестная ошибка");
    if (s.startsWith("{") || s.startsWith("[")) {
      try {
        obj = JSON.parse(s);
      } catch {
        return jsonBlock(s);
      }
    } else {
      return envelope(undefined, s);
    }
  }
  if (!obj || typeof obj !== "object") {
    if (obj === undefined || obj === null) return envelope(undefined, "неизвестная ошибка");
    return jsonBlock(obj);
  }
  const unwrap = (x: any): any => {
    if (!x || typeof x !== "object") return {};
    if (x.error && typeof x.error === "object") return { ...x, ...x.error };
    return x;
  };
  const top = unwrap(obj);
  const list: any[] = [];
  const pushList = (v: any) => {
    if (Array.isArray(v)) for (const e of v) list.push(unwrap(e));
  };
  pushList(obj.errors);
  pushList(top.errors);
  if (obj.error && typeof obj.error === "object") pushList(obj.error.errors);
  const pickStr = (...vals: unknown[]): string | undefined => {
    for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim();
    return undefined;
  };
  let type = pickStr(top.type, top.name, list[0]?.type, list[0]?.name);
  let message = pickStr(top.message, list[0]?.message, list[0]?.msg, list[0]?.detail);
  if (!message && typeof obj.response === "object" && obj.response) {
    const body = (obj.response as any).body;
    if (typeof body === "string") {
      try {
        const parsed = JSON.parse(body);
        const inner = unwrap(parsed?.error ?? parsed);
        if (!type) type = pickStr(inner?.type, inner?.name);
        if (typeof inner?.message === "string") message = inner.message;
      } catch {
        // ignore non-JSON body
      }
    }
  }
  if (type === "error" || type === "Error") type = undefined;
  if (type || message) return envelope(type, message);
  return jsonBlock(obj);
}

/** Shorten a potentially huge command/resource for a compact card: first lines, capped by chars. */
export function shortenForCard(text: string, maxLines = 3, maxChars = 300): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let out = lines.slice(0, maxLines).join("\n");
  if (lines.length > maxLines) out += "…";
  if (out.length > maxChars) out = out.slice(0, maxChars - 1).trimEnd() + "…";
  return out;
}

/** Collapse whitespace/newlines, neutralize double quotes and clip for a one-line reply quote. */
export function normalizeReplyQuote(text: string, max = 250): string {
  const one = text.replace(/\s+/g, " ").trim().replace(/"/g, "'");
  return one.length > max ? one.slice(0, max - 1).trimEnd() + "…" : one;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Escape text nodes only (&, <, >); quotes are escaped separately inside attributes. */
function escapeTextHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Escape quotes for an HTML attribute value (text already had &, <, > escaped). */
function escapeAttrQuotes(s: string): string {
  return s.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Small Markdown → Telegram-safe HTML converter (code, bold, italic, links, headings). */
export function markdownToHtml(md: string): string {
  if (!md) return "";
  const codeBlocks: string[] = [];
  let s = md.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
    const i = codeBlocks.push(`<pre><code>${escapeTextHtml(String(code).replace(/\n$/, ""))}</code></pre>`) - 1;
    return `\u0000CB${i}\u0000`;
  });
  const inline: string[] = [];
  s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
    const i = inline.push(`<code>${escapeTextHtml(code)}</code>`) - 1;
    return `\u0000IC${i}\u0000`;
  });
  s = escapeTextHtml(s);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => `<a href="${escapeAttrQuotes(url)}">${label}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/__([^_\n]+)__/g, "<b>$1</b>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>").replace(/(^|[^_\w])_([^_\n]+)_/g, "$1<i>$2</i>");
  s = s.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
  s = s.replace(/\|\|([^|\n]+)\|\|/g, "<tg-spoiler>$1</tg-spoiler>");
  s = s.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");
  // Markdown tables -> monospace <pre> block with aligned columns (Telegram HTML has no <table>).
  const lines = s.split("\n");
  const tableOut: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i];
    const sep = lines[i + 1];
    const isTableHead = /\|/.test(head) && sep !== undefined && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(sep);
    if (!isTableHead) {
      tableOut.push(head);
      continue;
    }
    const parseRow = (row: string): string[] =>
      row.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());
    const rows: string[][] = [parseRow(head)];
    let j = i + 2;
    while (j < lines.length && /\|/.test(lines[j]) && lines[j].trim() !== "") {
      rows.push(parseRow(lines[j]));
      j++;
    }
    const cols = Math.max(...rows.map((r) => r.length));
    const widths = Array.from({ length: cols }, (_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length)));
    const formatted = rows
      .map((r) => "| " + Array.from({ length: cols }, (_, c) => (r[c] ?? "").padEnd(widths[c])).join(" | ") + " |")
      .join("\n");
    tableOut.push(`<pre>${formatted}</pre>`);
    i = j - 1;
  }
  s = tableOut.join("\n");
  // Blockquotes: consecutive lines starting with "> ".
  s = s.replace(/(?:^&gt;\s?.*(?:\n|$))+/gm, (m) => {
    const inner = m.replace(/^&gt;\s?/gm, "").replace(/\n$/, "");
    return `<blockquote>${inner}</blockquote>\n`;
  });
  s = s.replace(/\u0000IC(\d+)\u0000/g, (_m, i) => inline[Number(i)]);
  s = s.replace(/\u0000CB(\d+)\u0000/g, (_m, i) => codeBlocks[Number(i)]);
  return s;
}

function senderName(from: any): string | undefined {
  if (!from) return undefined;
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ").trim();
  if (from.username) return `${name || from.username} (@${from.username})`;
  return name || undefined;
}

/** Normalize a Telegram message object (message or edited_message). */
export function parseTgMessage(msg: any, edited = false): InboundMessage | null {
  if (!msg?.chat || typeof msg.chat.id !== "number" || typeof msg.message_id !== "number") return null;
  let media: string | undefined;
  let mediaFileId: string | undefined;
  let mediaName: string | undefined;
  let mediaMime: string | undefined;
  let mediaSize: number | undefined;
  let stickerSetName: string | undefined;
  let stickerEmoji: string | undefined;
  let stickerAnimated = false;
  let stickerVideo = false;
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    media = "photo";
    const largest = msg.photo[msg.photo.length - 1];
    mediaFileId = largest?.file_id;
    mediaName = `photo_${msg.message_id}.jpg`;
    mediaMime = "image/jpeg";
    mediaSize = largest?.file_size;
  } else if (msg.document) {
    media = "document";
    mediaFileId = msg.document.file_id;
    mediaName = msg.document.file_name;
    mediaMime = msg.document.mime_type;
    mediaSize = msg.document.file_size;
  } else if (msg.video) {
    media = "video";
    mediaFileId = msg.video.file_id;
    mediaName = msg.video.file_name || `video_${msg.message_id}.mp4`;
    mediaMime = msg.video.mime_type || "video/mp4";
    mediaSize = msg.video.file_size;
  } else if (msg.video_note) {
    media = "video_note";
    mediaFileId = msg.video_note.file_id;
    mediaName = `video_note_${msg.message_id}.mp4`;
    mediaMime = "video/mp4";
    mediaSize = msg.video_note.file_size;
  } else if (msg.voice) {
    media = "voice";
    mediaFileId = msg.voice.file_id;
    mediaName = `voice_${msg.message_id}.ogg`;
    mediaMime = msg.voice.mime_type || "audio/ogg";
    mediaSize = msg.voice.file_size;
  } else if (msg.audio) {
    media = "audio";
    mediaFileId = msg.audio.file_id;
    mediaName = msg.audio.file_name || `audio_${msg.message_id}.mp3`;
    mediaMime = msg.audio.mime_type || "audio/mpeg";
    mediaSize = msg.audio.file_size;
  } else if (msg.sticker) {
    media = "sticker";
    const st = msg.sticker;
    mediaFileId = st.file_id;
    mediaName = `sticker_${msg.message_id}.${st.is_video ? "webm" : st.is_animated ? "tgs" : "webp"}`;
    mediaMime = st.is_video ? "video/webm" : st.is_animated ? "application/x-tgsticker" : "image/webp";
    mediaSize = st.file_size;
    stickerSetName = typeof st.set_name === "string" && st.set_name ? st.set_name : undefined;
    stickerEmoji = typeof st.emoji === "string" && st.emoji ? st.emoji : undefined;
    stickerAnimated = st.is_animated === true;
    stickerVideo = st.is_video === true;
  } else if (msg.animation) {
    media = "animation";
    mediaFileId = msg.animation.file_id;
    mediaName = msg.animation.file_name || `animation_${msg.message_id}.mp4`;
    mediaMime = msg.animation.mime_type || "video/mp4";
    mediaSize = msg.animation.file_size;
  }
  const text = (msg.text ?? msg.caption ?? "").toString();
  // Service/system events: members, polls, location/venue, contacts.
  const userNameOf = (u: any): string => senderName(u) ?? (u?.id !== undefined ? `id=${u.id}` : "unknown");
  let event: InboundMessage["event"];
  let eventText: string | undefined;
  let pollId: string | undefined;
  if (Array.isArray(msg.new_chat_members) && msg.new_chat_members.length > 0) {
    const added = msg.new_chat_members.map(userNameOf).join(", ");
    const by = msg.from ? userNameOf(msg.from) : "";
    event = "member_joined";
    eventText = `В группу добавлен${msg.new_chat_members.length > 1 ? "ы" : ""}: ${added}${by ? `; добавил: ${by}` : ""}`;
  } else if (msg.left_chat_member) {
    const left = userNameOf(msg.left_chat_member);
    const by = msg.from && msg.from.id !== msg.left_chat_member.id ? userNameOf(msg.from) : "";
    event = "member_left";
    eventText = `Участник покинул группу: ${left}${by ? `; удалил: ${by}` : ""}`;
  } else if (msg.poll) {
    const p = msg.poll;
    const opts = (Array.isArray(p.options) ? p.options : []).map((o: any, i: number) => `${i + 1}. ${o?.text ?? ""}`).join("\n");
    const kind = p.type === "quiz" ? "викторина" : "опрос";
    const closed = p.is_closed ? " (закрыт)" : "";
    event = "poll";
    pollId = p.id !== undefined ? String(p.id) : undefined;
    eventText = `[${kind}${closed}] ${p.question ?? ""}${opts ? "\n" + opts : ""}${p.explanation ? `\nПояснение: ${p.explanation}` : ""}`;
  } else if (msg.venue) {
    const v = msg.venue;
    const loc = v.location ?? {};
    const coords = loc.latitude !== undefined && loc.longitude !== undefined ? `${loc.latitude},${loc.longitude}` : "";
    event = "venue";
    eventText = `[место] ${v.title ?? ""}${v.address ? ` — ${v.address}` : ""}${coords ? ` (${coords}) https://maps.google.com/?q=${coords}` : ""}`.trim();
  } else if (msg.location) {
    const loc = msg.location;
    const coords = `${loc.latitude ?? "?"},${loc.longitude ?? "?"}`;
    event = "location";
    eventText = `[геолокация] ${coords} https://maps.google.com/?q=${coords}`;
  } else if (msg.contact) {
    const c = msg.contact;
    const nm = [c.first_name, c.last_name].filter(Boolean).join(" ").trim();
    event = "contact";
    eventText = `[контакт] ${nm || "?"}${c.phone_number ? `, тел: ${c.phone_number}` : ""}${c.user_id ? `, user_id=${c.user_id}` : ""}`;
  } else if (edited) {
    event = "edited";
  }
  // Forward origin (new Bot API) + legacy fallback.
  let forwardFrom: string | undefined;
  const fo = msg.forward_origin;
  if (fo) {
    if (fo.type === "user" && fo.sender_user) forwardFrom = senderName(fo.sender_user);
    else if (fo.type === "hidden_user") forwardFrom = fo.sender_user_name;
    else if ((fo.type === "chat" || fo.type === "channel") && fo.sender_chat) {
      forwardFrom = fo.sender_chat.username
        ? `${fo.sender_chat.title ?? fo.sender_chat.username} (@${fo.sender_chat.username})`
        : fo.sender_chat.title;
    }
  } else if (msg.forward_from) forwardFrom = senderName(msg.forward_from);
  else if (msg.forward_from_chat) {
    forwardFrom = msg.forward_from_chat.username
      ? `${msg.forward_from_chat.title ?? msg.forward_from_chat.username} (@${msg.forward_from_chat.username})`
      : msg.forward_from_chat.title;
  } else if (msg.forward_sender_name) forwardFrom = msg.forward_sender_name;
  if (msg.is_automatic_forward && !forwardFrom) forwardFrom = "linked channel";
  const reply = msg.reply_to_message;
  let replyToAuthor: string | undefined;
  let replyToText: string | undefined;
  if (reply) {
    replyToAuthor = senderName(reply.from);
    const raw = (reply.text ?? reply.caption ?? "").toString();
    if (raw.trim()) replyToText = normalizeReplyQuote(raw);
    else {
      const kind = mediaKindOfMessage(reply);
      if (kind) replyToText = `[${kind}]`;
    }
  }
  const entities: any[] = [...(msg.entities ?? []), ...(msg.caption_entities ?? [])];
  const mentions: string[] = [];
  const mentionUserIds: number[] = [];
  for (const e of entities) {
    if (e?.type === "mention" && typeof e.offset === "number" && typeof e.length === "number") {
      mentions.push(text.slice(e.offset, e.offset + e.length));
    } else if (e?.type === "text_mention" && typeof e.user?.id === "number") {
      mentionUserIds.push(e.user.id);
    }
  }
  return {
    chatId: msg.chat.id,
    chatType: msg.chat.type ?? "private",
    chatTitle: msg.chat.title,
    fromId: msg.from?.id ?? 0,
    fromName: senderName(msg.from),
    fromIsBot: msg.from?.is_bot === true,
    messageId: msg.message_id,
    dateMs: ((edited ? msg.edit_date ?? msg.date : msg.date) ?? 0) * 1000,
    text,
    media,
    replyTo: reply?.message_id,
    replyToFromId: reply?.from?.id,
    replyToIsBot: reply?.from?.is_bot === true,
    replyToAuthor,
    replyToText,
    mentions,
    mentionUserIds,
    mediaFileId,
    mediaName,
    mediaMime,
    mediaSize,
    mediaGroupId: typeof msg.media_group_id === "string" ? msg.media_group_id : undefined,
    ...(stickerSetName ? { stickerSetName } : {}),
    ...(stickerEmoji ? { stickerEmoji } : {}),
    ...(stickerAnimated ? { stickerAnimated: true } : {}),
    ...(stickerVideo ? { stickerVideo: true } : {}),
    event,
    eventText,
    pollId,
    forwardFrom,
    threadId: msg.message_thread_id,
    ...(typeof msg.migrate_to_chat_id === "number" && Number.isFinite(msg.migrate_to_chat_id)
      ? { migrateToChatId: msg.migrate_to_chat_id }
      : {}),
    ...(typeof msg.migrate_from_chat_id === "number" && Number.isFinite(msg.migrate_from_chat_id)
      ? { migrateFromChatId: msg.migrate_from_chat_id }
      : {}),
    edited,
  };
}

export function pickAccessTitle(msg: InboundMessage): string | undefined {
  if (msg.chatTitle) return msg.chatTitle;
  if (msg.chatType === "private") return msg.fromName;
  return undefined;
}

export interface PromptOptions {
  /** Custom note text for addressed=false; null/"" disables the note (undefined = built-in default). */
  note?: string | null;
  /** Replacement for the [reply via telegram_send...] line; null/"" disables it (undefined = default). */
  replyHint?: string | null;
  /** Extra block appended at the end of every prompt (raw text; {extra} placeholder is available). */
  extra?: string;
  /** Optional full prompt template with placeholders ({header}, {replyLine}, {text}, {replyHint}, {note}, {extra}, ...). */
  template?: string;
}

export const DEFAULT_REPLY_HINT =
  '[reply via telegram_send({"to":"origin","text":"..."}) — plain final text is NOT delivered to Telegram]';

export const DEFAULT_PROMPT_TEMPLATE = "{header}\n{replyLine}{text}\n[/telegram]\n{replyHint}{note}{extraBlock}";

/** Sanitize a value placed inside a prompt header `attr="..."`: no quotes, brackets or control chars/newlines. */
export function sanitizeHeaderAttr(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/"/g, "'")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildPromptText(origin: Origin, text: string, prompt: PromptOptions = {}): string {
  const attr = sanitizeHeaderAttr;
  const whoRaw = origin.userName ? `${origin.userName} (id=${origin.userId})` : `id=${origin.userId}`;
  const who = attr(whoRaw);
  const title = origin.title ? ` title="${attr(origin.title)}"` : "";
  const reply = origin.messageId ? ` msg_id=${origin.messageId}` : "";
  const thread = origin.threadId ? ` thread_id=${origin.threadId}` : "";
  const addr = origin.addressed === undefined ? "" : ` addressed="${origin.addressed ? "yes" : "no"}"`;
  const why = origin.addressedReason ? ` reason="${attr(origin.addressedReason)}"` : "";
  const bot = origin.botUsername ? ` bot="@${attr(origin.botUsername)}"` : "";
  const senderBot = origin.senderIsBot ? ` sender_is_bot="true"` : "";
  const eventAttr = origin.event ? ` event="${attr(origin.event)}"` : "";
  const fwd = origin.forwardFrom ? ` forwarded_from="${attr(origin.forwardFrom)}"` : "";
  const header = `[telegram chat="${attr(origin.alias)}" chat_id=${origin.chatId}${title} sender="${who}"${senderBot}${eventAttr}${fwd}${reply}${thread}${addr}${why}${bot}]`;
  const replyLine = origin.reply
    ? `reply_to: msg_id=${origin.reply.messageId}${origin.reply.author ? ` от ${attr(origin.reply.author)}` : ""}: "${normalizeReplyQuote(origin.reply.text)}"\n`
    : "";

  const isOff = (v: string | null | undefined) => v === null || (typeof v === "string" && v.trim() === "");
  const defaultNoteInner =
    `сообщение в групповом чате не адресовано тебе явно (нет упоминания @${origin.botUsername ?? "бота"} и это не ответ на твоё сообщение). ` +
    "Если это обычный разговор людей не про тебя — вызови telegram_pass().";
  const noteInner =
    origin.addressed === false
      ? prompt.note === undefined
        ? defaultNoteInner
        : isOff(prompt.note)
          ? undefined
          : String(prompt.note)
      : undefined;
  const noteBlock = noteInner !== undefined ? `\n[note: ${noteInner}]\n` : "";
  const replyHint =
    prompt.replyHint === undefined
      ? DEFAULT_REPLY_HINT
      : isOff(prompt.replyHint)
        ? ""
        : String(prompt.replyHint);
  const extra = typeof prompt.extra === "string" && prompt.extra.trim() ? prompt.extra.trim() : "";
  const extraBlock = extra ? `\n${extra}` : "";
  const template =
    typeof prompt.template === "string" && prompt.template.trim() ? prompt.template : DEFAULT_PROMPT_TEMPLATE;

  const values: Record<string, string> = {
    header,
    replyLine,
    text,
    replyHint,
    note: noteBlock,
    noteBlock,
    noteText: noteInner ?? "",
    extra,
    extraBlock,
    chat: origin.alias,
    alias: origin.alias,
    chatId: String(origin.chatId),
    title: origin.title ?? "",
    sender: who,
    who,
    userName: origin.userName ?? "",
    userId: String(origin.userId),
    messageId: origin.messageId ? String(origin.messageId) : "",
    msgId: origin.messageId ? String(origin.messageId) : "",
    threadId: origin.threadId ? String(origin.threadId) : "",
    addressed: origin.addressed === undefined ? "" : origin.addressed ? "yes" : "no",
    reason: origin.addressedReason ?? "",
    addressedReason: origin.addressedReason ?? "",
    botUsername: origin.botUsername ?? "",
    bot: origin.botUsername ?? "",
    event: origin.event ?? "",
    forwardedFrom: origin.forwardFrom ?? "",
    replyText: origin.reply?.text ?? "",
    replyAuthor: origin.reply?.author ?? "",
    replyMessageId: origin.reply ? String(origin.reply.messageId) : "",
  };
  let out = template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (m, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : m,
  );
  if (template !== DEFAULT_PROMPT_TEMPLATE && extra && !/\{(?:extra|extraBlock)\}/.test(template)) {
    out += `\n${extra}`;
  }
  return out;
}

/** Parse a date/time filter bound for archive tools (ISO string, YYYY-MM-DD, Unix seconds or ms). */
export function parseArchiveDateBound(value: unknown, endOfDay = false): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("invalid date bound");
    return value >= 1e12 || value < 1e9 ? Math.floor(value) : Math.floor(value * 1000);
  }
  const raw = String(value).trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`invalid date "${raw}"`);
    return n >= 1e12 || n < 1e9 ? Math.floor(n) : Math.floor(n * 1000);
  }
  const dateOnly = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const mo = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    const start = Date.UTC(y, mo - 1, d, 0, 0, 0, 0);
    const check = new Date(start);
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
      throw new Error(`invalid date "${raw}"`);
    }
    return endOfDay ? start + 86_400_000 - 1 : start;
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new Error(`invalid date "${raw}": use ISO date/time or YYYY-MM-DD`);
  }
  return parsed;
}

/** Join output lines and cap the whole result at maxChars, appending "…ещё N" omitted lines. */
export function joinLinesTruncated(lines: string[], maxChars = 4000): string {
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;
  const suffix = (n: number) => `\n…ещё ${n}`;
  let used = 0;
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const sep = kept.length > 0 ? 1 : 0;
    // Reserve room for the suffix, whose number of digits is unknown until we stop.
    const maxBody = maxChars - 32;
    if (used + sep + lines[i].length > maxBody) break;
    used += sep + lines[i].length;
    kept.push(lines[i]);
  }
  const omitted = lines.length - kept.length;
  if (kept.length === 0) {
    const first = lines[0] ?? "";
    const room = Math.max(0, maxChars - suffix(omitted).length);
    return first.slice(0, room) + suffix(omitted);
  }
  let text = kept.join("\n") + suffix(omitted);
  if (text.length > maxChars) {
    text = kept.join("\n").slice(0, Math.max(0, maxChars - suffix(omitted).length)) + suffix(omitted);
  }
  return text;
}

export function formatHistoryLine(m: ArchivedMsg): string {
  const d = new Date(m.ts);
  const ts = isNaN(d.getTime()) ? "?" : d.toISOString().replace("T", " ").slice(0, 16) + "Z";
  const isUser =
    m.direction === "in" ||
    m.direction === "reaction" ||
    m.direction === "poll_answer" ||
    m.direction === "ask" ||
    (m.direction === "edit" && (m.userId !== undefined || m.userName !== undefined));
  const who = isUser ? m.userName ?? `user${m.userId ?? "?"}` : "agent";
  const topic = m.threadId ? ` [topic=${m.threadId}]` : "";
  const fwd = m.forwardFrom ? ` [forwarded from ${m.forwardFrom}]` : "";
  if (m.direction === "reaction") {
    const added = m.reaction?.added?.length ? `+${m.reaction.added.join(" ")}` : "";
    const removed = m.reaction?.removed?.length ? `−${m.reaction.removed.join(" ")}` : "";
    return `${ts} #${m.messageId}${topic} ${who} reaction: ${[added, removed].filter(Boolean).join(" ")}`.trim();
  }
  if (m.direction === "edit") {
    return `${ts} #${m.messageId}${topic} ${who} edited: ${(m.text ?? "").trim() || "[empty]"}${fwd}`;
  }
  if (m.direction === "delete") {
    return `${ts} #${m.messageId}${topic} ${who} deleted${(m.text ?? "").trim() ? `: ${m.text!.trim()}` : ""}`;
  }
  if (m.direction === "poll_answer") {
    return `${ts} #${m.messageId}${topic} ${who} poll_answer: ${(m.text ?? "").trim()}`;
  }
  if (m.direction === "ask") {
    return `${ts} #${m.messageId}${topic} ${who} ask: ${(m.text ?? "").trim() || "[empty]"}`;
  }
  if (m.direction === "pin" || m.direction === "unpin") {
    const body = (m.text ?? "").trim();
    return `${ts} #${m.messageId}${topic} ${who} ${m.direction === "pin" ? "pinned" : "unpinned"}${body ? `: ${body}` : ""}`;
  }
  const body = m.text?.trim() || (m.media ? `[${m.media}]` : "[empty]");
  return `${ts} #${m.messageId}${topic} ${who}${fwd}: ${body}`;
}

export interface InboundReaction {
  chatId: number;
  chatType: string;
  chatTitle?: string;
  messageId: number;
  userId?: number;
  userName?: string;
  dateMs: number;
  added: string[];
  removed: string[];
}

function reactionEmojiOf(r: any): string | undefined {
  if (!r || typeof r !== "object") return undefined;
  if (r.type === "emoji" && typeof r.emoji === "string") return r.emoji;
  if (r.type === "custom_emoji" && typeof r.custom_emoji_id === "string") return `custom:${r.custom_emoji_id}`;
  if (r.type === "paid") return "⭐";
  return undefined;
}

/** Normalize a Telegram `message_reaction` update (old/new reaction sets -> added/removed). */
export function parseTgReaction(raw: any): InboundReaction | null {
  if (!raw?.chat || typeof raw.chat.id !== "number" || typeof raw.message_id !== "number") return null;
  const list = (arr: any): string[] =>
    (Array.isArray(arr) ? arr : []).map(reactionEmojiOf).filter((x: string | undefined): x is string => !!x);
  const oldSet = list(raw.old_reaction);
  const newSet = list(raw.new_reaction);
  const added = newSet.filter((e) => !oldSet.includes(e));
  const removed = oldSet.filter((e) => !newSet.includes(e));
  if (added.length === 0 && removed.length === 0) return null;
  return {
    chatId: raw.chat.id,
    chatType: raw.chat.type ?? "private",
    chatTitle: raw.chat.title,
    messageId: raw.message_id,
    userId: raw.user?.id ?? raw.actor_chat?.id,
    userName: senderName(raw.user ?? raw.actor_chat),
    dateMs: (raw.date ?? 0) * 1000,
    added,
    removed,
  };
}

export function describeFormFields(fields: FormField[]): string {
  return fields
    .filter((f) => !f.hidden && f.type !== "external")
    .map((f, i) => {
      const title = f.title || f.key;
      const opts = f.options?.length
        ? ` [${f.options.map((o) => `${o.label ?? o.value}=${o.value}`).join(" | ")}]`
        : "";
      const req = f.required ? " *" : "";
      return `${i + 1}. ${f.key}${req} — ${title} (${f.type ?? "string"})${opts}`;
    })
    .join("\n");
}

/** Parse a free-text form answer. One visible field -> whole text; several -> "key: value" lines. */
export function parseFormAnswer(
  fields: FormField[],
  text: string,
): { ok: true; answer: Record<string, unknown> } | { ok: false; missing: string[] } {
  const visible = fields.filter((f) => !f.hidden && f.type !== "external");
  const answer: Record<string, unknown> = {};
  const coerce = (f: FormField, raw: string): unknown => {
    const s = raw.trim();
    if (f.type === "boolean") return /^(true|yes|да|y|1|\+)$/i.test(s);
    if (f.type === "number") return Number(s);
    if (f.type === "integer") return Math.trunc(Number(s));
    if (f.type === "multiselect") {
      return s
        .split(/\s*,\s*/)
        .map((part) => matchOption(f, part) ?? part)
        .filter(Boolean);
    }
    if (f.options?.length) return matchOption(f, s) ?? s;
    return s;
  };
  if (visible.length === 1) {
    answer[visible[0].key] = coerce(visible[0], text);
    return { ok: true, answer };
  }
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/);
    if (!m) continue;
    const field = visible.find((f) => f.key === m[1]);
    if (field) answer[field.key] = coerce(field, m[2]);
  }
  const missing = visible.filter((f) => f.required && !(f.key in answer)).map((f) => f.key);
  if (missing.length > 0) return { ok: false, missing };
  for (const f of visible) if (!(f.key in answer)) answer[f.key] = coerce(f, "");
  return { ok: true, answer };
}

function matchOption(f: FormField, raw: string): string | undefined {
  if (!f.options?.length) return undefined;
  const needle = raw.trim().toLowerCase();
  const num = Number.parseInt(needle, 10);
  if (Number.isFinite(num) && num >= 1 && num <= f.options.length) return f.options[num - 1].value;
  const hit = f.options.find(
    (o) => o.value.toLowerCase() === needle || (o.label ?? "").trim().toLowerCase() === needle,
  );
  return hit?.value;
}

export interface ApprovalChange {
  access: Record<string, Access>;
  pending: Record<string, any>;
}

export function approvePending(
  access: Record<string, Access>,
  pending: Record<string, any>,
  chatId: number,
  approvedBy?: number,
  now = Date.now(),
): { access: Record<string, Access>; pending: Record<string, any>; entry?: Access } {
  const key = String(chatId);
  const req = pending[key];
  if (!req || access[key]) return { access, pending };
  const nextPending = { ...pending };
  delete nextPending[key];
  const entry: Access = {
    chatId,
    kind: req.kind ?? "private",
    title: req.title,
    alias: uniqueAlias(req.title, chatId, access),
    approvedBy,
    approvedAt: now,
    lastUsed: now,
  };
  return { access: { ...access, [key]: entry }, pending: nextPending, entry };
}

/** Telegram Bot API sendChatAction actions (Bot API docs). */
export const CHAT_ACTIONS = [
  "typing",
  "upload_photo",
  "record_video",
  "upload_video",
  "record_voice",
  "upload_voice",
  "upload_document",
  "choose_sticker",
  "find_location",
  "record_video_note",
  "upload_video_note",
] as const;
