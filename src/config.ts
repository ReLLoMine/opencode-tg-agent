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
  editIntervalMs: number;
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
  tts: TtsConfig;
  permissionCardTtlMs: number;
  ownerChatId?: number;
  namespace: string;
  archiveMaxBytes: number;
  archiveRetentionDays: number;
  typingIntervalMs: number;
}

export interface TtsConfig {
  engine?: string;
  piperBin?: string;
  piperModel?: string;
  modelsDir?: string;
  espeakBin?: string;
  voice?: string;
  character?: string;
  speaker?: number;
  rate?: number;
  pitch?: number;
  formant?: "preserved" | "shifted";
  resonance?: number;
  length_scale?: number;
  noise_scale?: number;
  noise_w?: number;
  sentence_silence?: number;
  volume?: number;
  espeak_pitch?: number;
  espeak_range?: number;
  ssml?: boolean;
}

export const DEFAULT_STATUS_REACTIONS = {
  working: "🤔",
  queued: "🥱",
  error: "🤡",
} as const;

export const DEFAULT_PASS_REACTION = "✍";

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

  const chatIDs = Array.isArray(opts.chatIDs)
    ? opts.chatIDs.map((v) => Number(v)).filter((v) => Number.isFinite(v))
    : typeof opts.chatIDs === "string"
      ? opts.chatIDs.split(/[,\s]+/).map((v) => Number(v)).filter((v) => Number.isFinite(v))
      : [];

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

  const rawTts = opts.tts;
  if (rawTts !== undefined && (typeof rawTts !== "object" || rawTts === null || Array.isArray(rawTts))) {
    throw new Error("tg-agent: options.tts must be an object");
  }
  const ttsOpts = (rawTts ?? {}) as Record<string, unknown>;
  const tts: TtsConfig = {};
  const ttsString = (key: string, ...aliases: string[]): string | undefined => {
    const raw = [key, ...aliases].map((k) => ttsOpts[k]).find((v) => v !== undefined);
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "string") throw new Error(`tg-agent: tts.${key} must be a string`);
    const v = raw.trim();
    return v || undefined;
  };
  const ttsNumber = (key: string, ...aliases: string[]): number | undefined => {
    const raw = [key, ...aliases].map((k) => ttsOpts[k]).find((v) => v !== undefined);
    if (raw === undefined || raw === null) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`tg-agent: tts.${key} must be a number`);
    return n;
  };
  const ttsPath = (key: string, alwaysPath: boolean): string | undefined => {
    const v = ttsString(key);
    if (v === undefined) return undefined;
    if (alwaysPath || v.includes("/") || v.startsWith("~") || v.startsWith(".")) return absPath(v, locationDir);
    return v;
  };
  const ttsEngine = ttsString("engine");
  if (ttsEngine !== undefined) {
    const e = ttsEngine.toLowerCase();
    if (!["auto", "piper", "espeak-ng", "espeak", "espeakng"].includes(e)) {
      throw new Error("tg-agent: tts.engine must be auto|piper|espeak-ng|espeak");
    }
    tts.engine = e;
  }
  const ttsPiperBin = ttsPath("piperBin", false);
  if (ttsPiperBin) tts.piperBin = ttsPiperBin;
  const ttsPiperModel = ttsPath("piperModel", true);
  if (ttsPiperModel) tts.piperModel = ttsPiperModel;
  const ttsModelsDir = ttsPath("modelsDir", true);
  if (ttsModelsDir) tts.modelsDir = ttsModelsDir;
  const ttsEspeakBin = ttsPath("espeakBin", false);
  if (ttsEspeakBin) tts.espeakBin = ttsEspeakBin;
  const ttsVoice = ttsString("voice");
  if (ttsVoice) tts.voice = ttsVoice;
  const ttsCharacter = ttsString("character");
  if (ttsCharacter) tts.character = ttsCharacter;
  for (const key of [
    "speaker",
    "rate",
    "pitch",
    "resonance",
    "length_scale",
    "noise_scale",
    "noise_w",
    "sentence_silence",
    "volume",
    "espeak_pitch",
    "espeak_range",
  ] as const) {
    const aliases: Record<string, string[]> = {
      length_scale: ["lengthScale"],
      noise_scale: ["noiseScale"],
      noise_w: ["noiseW"],
      sentence_silence: ["sentenceSilence"],
      espeak_pitch: ["espeakPitch"],
      espeak_range: ["espeakRange"],
    };
    const v = ttsNumber(key, ...(aliases[key] ?? []));
    if (v !== undefined) (tts as any)[key] = v;
  }
  const ttsFormant = ttsString("formant");
  if (ttsFormant !== undefined) {
    if (ttsFormant !== "preserved" && ttsFormant !== "shifted") {
      throw new Error("tg-agent: tts.formant must be preserved|shifted");
    }
    tts.formant = ttsFormant;
  }
  if (ttsOpts.ssml !== undefined) {
    if (typeof ttsOpts.ssml !== "boolean") throw new Error("tg-agent: tts.ssml must be a boolean");
    tts.ssml = ttsOpts.ssml;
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
    editIntervalMs: Number(opts.editIntervalMs) > 0 ? Number(opts.editIntervalMs) : 1_200,
    pollTimeoutSec: Number(opts.pollTimeoutSec) > 0 ? Number(opts.pollTimeoutSec) : 50,
    groupPolicy: opts.groupPolicy === "addressed" ? "addressed" : "all",
    mediaGroupDelayMs: Number(opts.mediaGroupDelayMs) >= 0 ? Number(opts.mediaGroupDelayMs) : 1200,
    messageDebounceMs:
      opts.messageDebounceMs !== undefined &&
      Number.isFinite(Number(opts.messageDebounceMs)) &&
      Number(opts.messageDebounceMs) >= 0
        ? Number(opts.messageDebounceMs)
        : 1500,
    passReactionTtlMs: Number(opts.passReactionTtlMs) >= 0 ? Number(opts.passReactionTtlMs) : 5_000,
    passReactionEmoji,
    reactions,
    prompt,
    tts,
    permissionCardTtlMs: Number(opts.permissionCardTtlMs) >= 0 ? Number(opts.permissionCardTtlMs) : 10 * 60_000,
    ownerChatId:
      opts.ownerChatId !== undefined && Number.isFinite(Number(opts.ownerChatId)) ? Number(opts.ownerChatId) : undefined,
    namespace,
    archiveMaxBytes: Number(opts.archiveMaxBytes) > 0 ? Number(opts.archiveMaxBytes) : 0,
    archiveRetentionDays: Number(opts.archiveRetentionDays) > 0 ? Number(opts.archiveRetentionDays) : 0,
    typingIntervalMs: Number(opts.typingIntervalMs) > 0 ? Number(opts.typingIntervalMs) : 4_000,
  };
}
