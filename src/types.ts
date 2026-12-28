export type ChatId = number;

export interface Access {
  chatId: ChatId;
  kind: "private" | "group" | "supergroup" | "channel";
  title?: string;
  alias: string;
  approvedBy?: number;
  approvedAt: number;
  lastUsed: number;
  /** Bootstrap entry from options.chatIDs: not yet confirmed by a real Telegram chat type/title. */
  bootstrap?: boolean;
}

/** Entry in the bot's session history (ctx.storage key `tg.sessions`, newest first). */
export interface SessionRecord {
  id: string;
  createdAt?: number;
  lastUsedAt?: number;
  title?: string;
  label?: string;
}

export interface CardRef {
  chatId: ChatId;
  messageId: number;
}

export interface PendingAccess {
  chatId: ChatId;
  kind: Access["kind"];
  title?: string;
  username?: string;
  code: string;
  requestedAt: number;
  cards: CardRef[];
}

export interface Origin {
  chatId: ChatId;
  alias: string;
  title?: string;
  userId: number;
  userName?: string;
  messageId: number;
  threadId?: number;
  addressed?: boolean;
  addressedReason?: string;
  botUsername?: string;
  senderIsBot?: boolean;
  event?: string;
  forwardFrom?: string;
  reply?: { messageId: number; author?: string; text: string };
}

export interface ArchivedMsg {
  chatId: ChatId;
  messageId: number;
  ts: number;
  direction: "in" | "out" | "reaction" | "edit" | "delete" | "poll_answer" | "ask" | "pin" | "unpin";
  reaction?: { added: string[]; removed: string[] };
  userId?: number;
  userName?: string;
  text?: string;
  event?: string;
  forwardFrom?: string;
  media?: string;
  mediaPath?: string;
  replyTo?: number;
  threadId?: number;
}

export interface FileRef {
  uri: string;
  name: string;
}

export interface FormField {
  key: string;
  title?: string;
  description?: string;
  type?: string;
  required?: boolean;
  hidden?: boolean;
  options?: Array<{ value: string; label?: string }>;
}

export interface PendingForm {
  formID: string;
  sessionID: string;
  /** Owner private chat where the form card was sent; only answers from this chat are accepted. */
  chatId: ChatId;
  title: string;
  fields: FormField[];
  cards: CardRef[];
  answers: Record<string, unknown>;
  createdAt: number;
}

export interface PermissionCard {
  token: string;
  requestID: string;
  sessionID: string;
  action: string;
  resources: string[];
  cards: CardRef[];
  settled: boolean;
  createdAt: number;
}

export interface Turn {
  sessionID: string;
  origin: Origin;
  explicit: boolean;
  passed: boolean;
  startedAt: number;
  sent: Array<{ chatId: number; text: string }>;
  reactionMessages: Array<{ chatId: number; messageId: number }>;
  typingTimer?: ReturnType<typeof setInterval>;
  typingChatId?: number;
  typingThreadId?: number;
}

export interface QueueItem {
  origin: Origin;
  text: string;
  files?: FileRef[];
}
