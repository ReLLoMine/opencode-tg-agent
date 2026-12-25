import type { Access, ArchivedMsg, FormField, Origin } from "./types.ts";

export const MAX_MESSAGE_LEN = 4096;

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
  event?: "member_joined" | "member_left";
  eventText?: string;
  threadId?: number;
  edited: boolean;
}

function mediaKindOfMessage(msg: any): string | undefined {
  if (!msg) return undefined;
  if (Array.isArray(msg.photo) && msg.photo.length > 0) return "photo";
  if (msg.document) return "document";
  if (msg.voice) return "voice";
  if (msg.audio) return "audio";
  if (msg.video) return "video";
  if (msg.sticker) return "sticker";
  return undefined;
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
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Small Markdown → Telegram-safe HTML converter (code, bold, italic, links, headings). */
export function markdownToHtml(md: string): string {
  if (!md) return "";
  const codeBlocks: string[] = [];
  let s = md.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
    const i = codeBlocks.push(`<pre><code>${escapeHtml(String(code).replace(/\n$/, ""))}</code></pre>`) - 1;
    return `\u0000CB${i}\u0000`;
  });
  const inline: string[] = [];
  s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
    const i = inline.push(`<code>${escapeHtml(code)}</code>`) - 1;
    return `\u0000IC${i}\u0000`;
  });
  s = escapeHtml(s);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/__([^_\n]+)__/g, "<b>$1</b>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>").replace(/(^|[^_\w])_([^_\n]+)_/g, "$1<i>$2</i>");
  s = s.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");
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
  } else if (msg.sticker) media = "sticker";
  const text = (msg.text ?? msg.caption ?? "").toString();
  // Service events: members added to / removed from the chat.
  let event: InboundMessage["event"];
  let eventText: string | undefined;
  const userNameOf = (u: any): string => senderName(u) ?? (u?.id !== undefined ? `id=${u.id}` : "unknown");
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
  }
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
    dateMs: (msg.date ?? 0) * 1000,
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
    event,
    eventText,
    threadId: msg.message_thread_id,
    edited,
  };
}

export function pickAccessTitle(msg: InboundMessage): string | undefined {
  if (msg.chatTitle) return msg.chatTitle;
  if (msg.chatType === "private") return msg.fromName;
  return undefined;
}

export function buildPromptText(origin: Origin, text: string): string {
  const who = origin.userName ? `${origin.userName} (id=${origin.userId})` : `id=${origin.userId}`;
  const title = origin.title ? ` title="${origin.title}"` : "";
  const reply = origin.messageId ? ` msg_id=${origin.messageId}` : "";
  const thread = origin.threadId ? ` thread_id=${origin.threadId}` : "";
  const addr = origin.addressed === undefined ? "" : ` addressed="${origin.addressed ? "yes" : "no"}"`;
  const why = origin.addressedReason ? ` reason="${origin.addressedReason}"` : "";
  const bot = origin.botUsername ? ` bot="@${origin.botUsername}"` : "";
  const senderBot = origin.senderIsBot ? ` sender_is_bot="true"` : "";
  const eventAttr = origin.event ? ` event="${origin.event}"` : "";
  const note =
    origin.addressed === false
      ? `\n[note: сообщение в групповом чате не адресовано тебе явно (нет упоминания @${origin.botUsername ?? "бота"} и это не ответ на твоё сообщение). Если это обычный разговор людей не про тебя — вызови telegram_pass().]\n`
      : "";
  const replyLine = origin.reply
    ? `reply_to: msg_id=${origin.reply.messageId}${origin.reply.author ? ` от ${origin.reply.author.replace(/"/g, "'")}` : ""}: "${normalizeReplyQuote(origin.reply.text)}"\n`
    : "";
  return (
    `[telegram chat="${origin.alias}" chat_id=${origin.chatId}${title} sender="${who}"${senderBot}${eventAttr}${reply}${thread}${addr}${why}${bot}]\n` +
    replyLine +
    `${text}\n` +
    `[/telegram]\n` +
    `[reply via telegram_send({"to":"origin","text":"..."}) — plain final text is NOT delivered to Telegram]${note}`
  );
}

export function formatHistoryLine(m: ArchivedMsg): string {
  const d = new Date(m.ts);
  const ts = isNaN(d.getTime()) ? "?" : d.toISOString().replace("T", " ").slice(0, 16) + "Z";
  const who = m.direction === "in" ? m.userName ?? `user${m.userId ?? "?"}` : m.direction === "reaction" ? m.userName ?? `user${m.userId ?? "?"}` : "agent";
  if (m.direction === "reaction") {
    const added = m.reaction?.added?.length ? `+${m.reaction.added.join(" ")}` : "";
    const removed = m.reaction?.removed?.length ? `−${m.reaction.removed.join(" ")}` : "";
    return `${ts} #${m.messageId} ${who} reaction: ${[added, removed].filter(Boolean).join(" ")}`.trim();
  }
  const body = m.text?.trim() || (m.media ? `[${m.media}]` : "[empty]");
  return `${ts} #${m.messageId} ${who}: ${body}`;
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
    alias: makeAlias(req.title, chatId),
    approvedBy,
    approvedAt: now,
    lastUsed: now,
  };
  return { access: { ...access, [key]: entry }, pending: nextPending, entry };
}
