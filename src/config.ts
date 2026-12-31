import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { ALLOWED_REACTION_EMOJIS, canonicalAllowedReaction, type PromptOptions } from "./pure.ts";

export interface AgentConfig {
  token: string;
  apiBase: string;
  tokenFile?: string;
  chatIDs: number[];
  agent?: string;
  sessionTitle: string;
  sessionsDb?: string;
  archiveFile: string;
  mediaDir: string;
  keepAliveMs: number;
  startupGraceMs: number;
  pollTimeoutSec: number;
  groupPolicy: "all" | "addressed";
  mediaGroupDelayMs: number;
  messageDebounceMs: number;
  passReactionTtlMs: number;
  passReactionEmoji: string;
  reactions: {
    working: string;
    queued: string;
    error: string;
  };
  prompt: PromptOptions;
  permissionCardTtlMs: number;
  /** Forward permission/form cards only for agent-owned sessions (pilot + descendants) or all sessions. */
  permissionSessionScope: "agent" | "all";
  /** Registry of sessions delegated via opencode-sessions-plugin sessions_prompt. */
  delegatedSessionsFile: string;
  /** TTL for delegated-session registry entries in ms (default 7 days; 0 disables TTL). */
  delegatedSessionsTtlMs: number;
  /** OpenCode local service descriptor (url/password) for cross-location permission HTTP API. */
  serviceFile: string;
  /** Append-only warn log file (<project>/.tg-agent/tg-agent.log by default). */
  logFile: string;
  ownerChatId?: number;
  namespace: string;
  archiveMaxBytes: number;
  archiveRetentionDays: number;
  /** Send/refresh Telegram "typing…" chat action while a turn runs (default false: opt-in). */
  typingIndicator: boolean;
  typingIntervalMs: number;
}

export const DEFAULT_STATUS_REACTIONS = {
  working: "🤔",
  queued: "🥱",
  error: "🤡",
} as const;

export const DEFAULT_PASS_REACTION = "✍";
export const DEFAULT_DELEGATED_SESSIONS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function resolveReactionEmoji(optionPath: string, value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`tg-agent: ${optionPath} must be a non-empty Telegram reaction emoji`);
  }
  const canonical = canonicalAllowedReaction(value);
  if (!canonical) {
    throw new Error(
      `tg-agent: ${optionPath} "${value.trim()}" is not an allowed Telegram Bot API reaction emoji. ` +
        `Allowed: ${ALLOWED_REACTION_EMOJIS.join(" ")}`,
    );
  }
  return canonical;
}

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

function absPath(p: string, base: string): string {
  const e = expandHome(p);
  return isAbsolute(e) ? e : resolve(base, e);
}

function readTokenFile(path: string): string {
  if (!existsSync(path)) throw new Error(`tg-agent: token file not found: ${path}`);
  const raw = readFileSync(path, "utf8");
  const token = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!token) throw new Error(`tg-agent: token file is empty: ${path}`);
  return token;
}

export function loadConfig(options: Record<string, unknown>, locationDir: string): AgentConfig {
  const opts = options ?? {};
  const env = typeof opts.env === "object" && opts.env ? (opts.env as Record<string, string>) : process.env;
  const tokenFile = typeof opts.tokenFile === "string" && opts.tokenFile ? absPath(opts.tokenFile, locationDir) : undefined;
  let token = typeof env.TG_AGENT_BOT_TOKEN === "string" ? env.TG_AGENT_BOT_TOKEN.trim() : "";
  if (!token && typeof opts.token === "string") token = opts.token.trim();
  if (!token && tokenFile) token = readTokenFile(tokenFile);
  if (!token) throw new Error("tg-agent: no bot token (set TG_AGENT_BOT_TOKEN or options.tokenFile)");
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error("tg-agent: token format looks invalid");

  const namespace =
    typeof opts.namespace === "string" ? opts.namespace.trim().replace(/[^\w.-]+/g, "_") : "";
  // Archive lives inside the pilot project by default: <project>/.tg-agent[/<namespace>]/archive.jsonl
  const archiveDefault = join(locationDir, ".tg-agent", ...(namespace ? [namespace] : []), "archive.jsonl");

  const parseChatIdList = (value: unknown): number[] => {
    const items = Array.isArray(value)
      ? value
      : typeof value === "string"
        ? value.split(/[,\s]+/)
        : [];
    const out: number[] = [];
    for (const item of items) {
      if (item === null || item === undefined) continue;
      if (typeof item === "string" && !item.trim()) continue;
      const n = Number(item);
      if (Number.isFinite(n) && Number.isInteger(n) && n !== 0 && !out.includes(n)) out.push(n);
    }
    return out;
  };
  const chatIDs = parseChatIdList(opts.chatIDs);

  const rawReactions = opts.reactions;
  if (
    rawReactions !== undefined &&
    (typeof rawReactions !== "object" || rawReactions === null || Array.isArray(rawReactions))
  ) {
    throw new Error("tg-agent: options.reactions must be an object { working?, queued?, error?, pass? }");
  }
  const reactOpts = (rawReactions ?? {}) as Record<string, unknown>;
  const passReactionEmoji = resolveReactionEmoji(
    reactOpts.pass !== undefined ? "reactions.pass" : "passReactionEmoji",
    reactOpts.pass !== undefined ? reactOpts.pass : opts.passReactionEmoji,
    DEFAULT_PASS_REACTION,
  );
  const reactions = {
    working: resolveReactionEmoji("reactions.working", reactOpts.working, DEFAULT_STATUS_REACTIONS.working),
    queued: resolveReactionEmoji("reactions.queued", reactOpts.queued, DEFAULT_STATUS_REACTIONS.queued),
    error: resolveReactionEmoji("reactions.error", reactOpts.error, DEFAULT_STATUS_REACTIONS.error),
  };

  const rawPrompt = opts.prompt;
  if (
    rawPrompt !== undefined &&
    (typeof rawPrompt !== "object" || rawPrompt === null || Array.isArray(rawPrompt))
  ) {
    throw new Error("tg-agent: options.prompt must be an object { note?, replyHint?, extra?, template? }");
  }
  const promptOpts = (rawPrompt ?? {}) as Record<string, unknown>;
  const pickPrompt = (nestedKey: string, flatKey: string): unknown =>
    promptOpts[nestedKey] !== undefined ? promptOpts[nestedKey] : opts[flatKey];
  const parsePromptText = (
    optionPath: string,
    value: unknown,
    allowNull: boolean,
  ): string | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null) {
      if (allowNull) return null;
      throw new Error(`tg-agent: ${optionPath} must be a string`);
    }
    if (typeof value !== "string") {
      throw new Error(`tg-agent: ${optionPath} must be a string${allowNull ? " or null" : ""}`);
    }
    return value;
  };
  const promptNote = parsePromptText("prompt.note", pickPrompt("note", "promptNote"), true);
  const promptReplyHint = parsePromptText("prompt.replyHint", pickPrompt("replyHint", "promptReplyHint"), true);
  const rawPromptExtra = pickPrompt("extra", "promptExtra");
  let promptExtra: string | undefined;
  if (rawPromptExtra !== undefined && rawPromptExtra !== null) {
    if (typeof rawPromptExtra !== "string") throw new Error("tg-agent: prompt.extra must be a string");
    promptExtra = rawPromptExtra;
  }
  const rawPromptTemplate = pickPrompt("template", "promptTemplate");
  let promptTemplate: string | undefined;
  if (rawPromptTemplate !== undefined && rawPromptTemplate !== null) {
    if (typeof rawPromptTemplate !== "string" || !rawPromptTemplate.trim()) {
      throw new Error("tg-agent: prompt.template must be a non-empty string");
    }
    promptTemplate = rawPromptTemplate;
  }
  const prompt: PromptOptions = {};
  if (promptNote !== undefined) prompt.note = promptNote;
  if (promptReplyHint !== undefined) prompt.replyHint = promptReplyHint;
  if (promptExtra !== undefined) prompt.extra = promptExtra;
  if (promptTemplate !== undefined) prompt.template = promptTemplate;

  const rawScope = opts.permissionSessionScope;
  let permissionSessionScope: "agent" | "all" = "agent";
  if (rawScope !== undefined && rawScope !== null && !(typeof rawScope === "string" && !rawScope.trim())) {
    const scope = String(rawScope).trim().toLowerCase();
    if (scope !== "agent" && scope !== "all") {
      throw new Error('tg-agent: options.permissionSessionScope must be "agent" or "all"');
    }
    permissionSessionScope = scope;
  }

  return {
    token,
    tokenFile,
    apiBase: (typeof opts.apiBase === "string" && opts.apiBase.trim()) || env.TG_AGENT_API_BASE || "https://api.telegram.org",
    chatIDs,
    agent: typeof opts.agent === "string" && opts.agent ? opts.agent : undefined,
    sessionTitle: typeof opts.sessionTitle === "string" && opts.sessionTitle ? opts.sessionTitle : "Telegram Agent",
    sessionsDb:
      typeof opts.sessionsDb === "string" && opts.sessionsDb
        ? absPath(opts.sessionsDb, locationDir)
        : undefined,
    archiveFile: typeof opts.archiveFile === "string" && opts.archiveFile ? absPath(opts.archiveFile, locationDir) : archiveDefault,
    mediaDir:
      typeof opts.mediaDir === "string" && opts.mediaDir
        ? absPath(opts.mediaDir, locationDir)
        : join(locationDir, ".media", "telegram"),
    keepAliveMs: Number(opts.keepAliveMs) > 0 ? Number(opts.keepAliveMs) : 45 * 60_000,
    startupGraceMs: Number(opts.startupGraceMs) >= 0 ? Number(opts.startupGraceMs) : 5_000,
    pollTimeoutSec: Number(opts.pollTimeoutSec) > 0 ? Number(opts.pollTimeoutSec) : 50,
    groupPolicy: opts.groupPolicy === "addressed" ? "addressed" : "all",
    mediaGroupDelayMs: Number(opts.mediaGroupDelayMs) >= 0 ? Number(opts.mediaGroupDelayMs) : 1200,
    messageDebounceMs:
      opts.messageDebounceMs !== undefined &&
      opts.messageDebounceMs !== null &&
      !(typeof opts.messageDebounceMs === "string" && !opts.messageDebounceMs.trim()) &&
      Number.isFinite(Number(opts.messageDebounceMs)) &&
      Number(opts.messageDebounceMs) >= 0
        ? Number(opts.messageDebounceMs)
        : 1500,
    passReactionTtlMs: Number(opts.passReactionTtlMs) >= 0 ? Number(opts.passReactionTtlMs) : 5_000,
    passReactionEmoji,
    reactions,
    prompt,
    permissionCardTtlMs: Number(opts.permissionCardTtlMs) >= 0 ? Number(opts.permissionCardTtlMs) : 10 * 60_000,
    permissionSessionScope,
    delegatedSessionsFile:
      typeof opts.delegatedSessionsFile === "string" && opts.delegatedSessionsFile.trim()
        ? absPath(opts.delegatedSessionsFile.trim(), locationDir)
        : join(locationDir, ".tg-agent", "agent-sessions.json"),
    serviceFile:
      typeof opts.serviceFile === "string" && opts.serviceFile.trim()
        ? absPath(opts.serviceFile.trim(), locationDir)
        : join(homedir(), ".local", "state", "opencode", "service.json"),
    logFile:
      typeof opts.logFile === "string" && opts.logFile.trim()
        ? absPath(opts.logFile.trim(), locationDir)
        : join(locationDir, ".tg-agent", "tg-agent.log"),
    delegatedSessionsTtlMs: (() => {
      const raw = opts.delegatedSessionsTtlMs;
      if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
        return DEFAULT_DELEGATED_SESSIONS_TTL_MS;
      }
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DELEGATED_SESSIONS_TTL_MS;
    })(),
    ownerChatId:
      opts.ownerChatId !== undefined &&
      opts.ownerChatId !== null &&
      !(typeof opts.ownerChatId === "string" && !opts.ownerChatId.trim()) &&
      Number.isFinite(Number(opts.ownerChatId)) &&
      Number(opts.ownerChatId) !== 0
        ? Number(opts.ownerChatId)
        : undefined,
    namespace,
    archiveMaxBytes: Number(opts.archiveMaxBytes) > 0 ? Number(opts.archiveMaxBytes) : 0,
    archiveRetentionDays: Number(opts.archiveRetentionDays) > 0 ? Number(opts.archiveRetentionDays) : 0,
    typingIndicator:
      opts.typingIndicator === true ||
      (typeof opts.typingIndicator === "string" && ["1", "true", "yes", "on"].includes(opts.typingIndicator.trim().toLowerCase())),
    typingIntervalMs: (() => {
      const n = Number(opts.typingIntervalMs);
      if (!Number.isFinite(n) || n <= 0) return 4_000;
      return Math.min(60_000, Math.max(1_000, n));
    })(),
  };
}
