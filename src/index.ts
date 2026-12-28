import { Plugin } from "@opencode/plugin";
import { loadConfig } from "./config.ts";
import { TelegramApi } from "./telegram.ts";
import { MessageArchive } from "./archive.ts";
import { TgAgent } from "./controller.ts";
import { ALLOWED_REACTION_EMOJIS } from "./pure.ts";

/**
 * OpenCode V2 server plugin.
 *
 * One pilot agent session shared by all approved Telegram chats.
 * Trigger = incoming text message in any approved chat.
 * Outbound = agent tools (telegram_send / telegram_pass), with a hybrid fallback:
 * if the agent calls neither, the final text is sent back to the origin chat.
 */
export default Plugin.define({
  id: "opencode-tg-agent",
  async setup(ctx) {
    const cfg = loadConfig(ctx.options as Record<string, unknown>, ctx.location.directory);
    const api = new TelegramApi(cfg.apiBase, cfg.token);
    const archive = new MessageArchive(cfg.archiveFile, {
      maxBytes: cfg.archiveMaxBytes,
      retentionDays: cfg.archiveRetentionDays,
    });
    const agent = new TgAgent(ctx, cfg, api, archive);

    const tools = await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "telegram",
        description: "Approved Telegram chats of the pilot agent: list chats, send messages, read/search history",
      });

      editor.add({
        name: "api",
        description:
          "Generic READ-ONLY Telegram Bot API call (no write methods). Allowed methods: " +
          "getMe, getChat, getChatMember, getChatMemberCount, getChatAdministrators, getMyCommands, getStickerSet, getFile. " +
          "Pass params as a JSON object (e.g. {chat_id: -100...} for getChat, {file_id} for getFile, {name} for getStickerSet). " +
          "Returns the Bot API result as pretty JSON (truncated around 4000 chars). Unknown/disallowed methods return an error.",
        input: {
          type: "object",
          properties: {
            method: { type: "string", description: "Read-only Bot API method name from the allowlist" },
            params: { type: "object", description: "Bot API parameters object (optional)", additionalProperties: true },
          },
          required: ["method"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolApi(input ?? {}) }),
      });

      editor.add({
        name: "commands",
        description:
          'Inspect or update the Telegram bot command menu without restarting the plugin. ' +
          'action "get" (default) calls getMyCommands and lists the current menu; ' +
          'action "set" calls setMyCommands with the menu defined in code (BOT_COMMANDS: start, help, new, sessions, resume, chats, pending, Russian descriptions). ' +
          'Returns the resulting commands with descriptions.',
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["get", "set"], description: 'get = getMyCommands (default), set = setMyCommands from BOT_COMMANDS' },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolCommands(input ?? {}) }),
      });

      editor.add({
        name: "status",
        description:
          "Show runtime diagnostics of the Telegram agent: current session id, approved chats, lease/poller health " +
          "(owner, age, ttl, heartbeat), update offset, active turns and queued messages, archive/media sizes, " +
          "bot username/id (getMe) and key options. Use when something looks stuck or to verify registration.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "telegram", codemode: true },
        execute: async () => ({ content: await agent.toolStatus() }),
      });

      editor.add({
        name: "chats",
        description:
          "List approved Telegram chats that the agent can read and send to (alias, chat_id, kind, title).",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "telegram", codemode: true },
        execute: async () => ({ content: await agent.toolChats() }),
      });

      editor.add({
        name: "send",
        description:
          'The ONLY way to reply in Telegram (Markdown supported). "to" can be "origin" (the chat that triggered ' +
          'this turn), a chat alias from telegram_chats, a numeric chat_id, or "*" for all approved chats. ' +
          "Call it every time you want to say something; you may call it several times per turn (e.g. first " +
          "«сейчас подумаю…», then the result). Plain assistant text is NOT delivered to Telegram.",
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: 'Target: "origin", alias, numeric chat_id, or "*"' },
            text: { type: "string", description: "Message text (Markdown supported; long text is split at 4096 chars)" },
            replyTo: { type: "number", description: "Optional Telegram message_id to reply to" },
            quote: { type: "string", description: "Optional quote from the replied message (reply-цитата, with replyTo)" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id); default origin topic" },
          },
          required: ["text"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolSend(input ?? {}) }),
      });

      editor.add({
        name: "send_file",
        description:
          "Upload a file/photo/voice/sticker or an album (2-10 files) to an approved chat. " +
          "Single: .webp/.tgs/.webm or sticker=true -> sendSticker; photo for png/jpg up to 10 MB; " +
          "voice for .ogg with voice=true; otherwise document up to 50 MB. " +
          'Album: pass "files": [paths]. To send a sticker from a Telegram sticker pack, use telegram_stickers + telegram_sticker. ' +
          '"to" works like in telegram_send (default "origin"); optional Markdown caption, thread, replyTo.',
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: 'Target: "origin", alias, numeric chat_id, or "*"' },
            path: { type: "string", description: "Single file: absolute path (or relative to the agent location)" },
            files: {
              type: "array",
              items: { type: "string" },
              description: "Album: 2-10 file paths (photo/video/document)",
            },
            caption: { type: "string", description: "Optional caption (Markdown; album caption on first item)" },
            voice: { type: "boolean", description: "Send single audio file as Telegram voice note" },
            sticker: { type: "boolean", description: "Force send as Telegram sticker (sendSticker; also auto for .webp/.tgs/.webm)" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id)" },
            replyTo: { type: "number", description: "Optional Telegram message_id to reply to" },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolSendFile(input ?? {}) }),
      });

      editor.add({
        name: "stickers",
        description:
          'Show stickers of a Telegram sticker pack (getStickerSet, cached): pack name from link t.me/addstickers/<name> -> ' +
          "list `index. emoji — file_id (type/animated/video)`. Optional emoji filter. Without name — show cached packs " +
          "pack -> emojis. Then send one with telegram_sticker({setName, emoji|index}) or telegram_sticker({sticker: file_id}); to download and look at sticker images use telegram_sticker_preview.",
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "Sticker pack name (from t.me/addstickers/<name>); omit to list cached packs" },
            emoji: { type: "string", description: "Optional: only stickers with this emoji" },
            limit: { type: "number", description: "Max lines (1-100, default 40)" },
            refresh: { type: "boolean", description: "Bypass cache and fetch getStickerSet again" },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolStickers(input ?? {}) }),
      });

      editor.add({
        name: "sticker_preview",
        description:
          "Download sticker images of a pack into <mediaDir>/stickers/<pack>/NN_<unique>.<ext> (cached by file_id) " +
          "and compose a labeled contact-sheet atlas (PNG, 8 columns by default, #index captions) in the same folder; " +
          "returns the atlas path FIRST. Static .webp stickers and video .webm frames (ffmpeg) go into the atlas; animated .tgs " +
          "are saved and marked as vector / skipped in the atlas. Individual file paths are listed only with separate=true " +
          "(if the atlas cannot be built they are shown as fallback). Options: name (required), emoji filter, from (1-based, " +
          "default 1), limit (1-30, default 10), refresh (sticker set cache), separate, columns (1-16, default 8).",
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "Sticker pack name (from t.me/addstickers/<name>)" },
            emoji: { type: "string", description: "Optional: only stickers with this emoji" },
            from: { type: "number", description: "1-based start index within filtered stickers (default 1)" },
            limit: { type: "number", description: "How many stickers to download/show (1-30, default 10)" },
            refresh: { type: "boolean", description: "Bypass getStickerSet cache" },
            separate: { type: "boolean", description: "Also list individual sticker file paths (default false: atlas path only + compact lines)" },
            columns: { type: "number", description: "Atlas columns (1-16, default 8)" },
          },
          required: ["name"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolStickerPreview(input ?? {}) }),
      });

      editor.add({
        name: "sticker",
        description:
          "Send a Telegram sticker via sendSticker. Either pass sticker=file_id, or setName + emoji (first match; " +
          "optional index=1..N within matches, e.g. 2 for the second 😂 in the pack), or setName + index (1-based in pack). " +
          'Recommended flow: telegram_stickers({name:"pack"}) -> pick emoji/file_id -> telegram_sticker({to:"origin", setName, emoji}). ' +
          'Default chat: origin; supports thread and replyTo.',
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: 'Target: "origin", alias, numeric chat_id, or "*"' },
            chat: { type: "string", description: "Alias for to" },
            sticker: { type: "string", description: "Sticker file_id (from telegram_stickers)" },
            setName: { type: "string", description: "Sticker pack name (from t.me/addstickers/<name>)" },
            emoji: { type: "string", description: "Emoji to pick from the pack (e.g. 😂)" },
            index: { type: "number", description: "1-based index within emoji matches, or within the whole pack if no emoji" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id)" },
            replyTo: { type: "number", description: "Optional Telegram message_id to reply to" },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolSticker(input ?? {}) }),
      });

      editor.add({
        name: "edit",
        description: "Edit a message previously sent by the bot (Markdown supported). Default chat: origin.",
        input: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Alias or chat_id (default: origin)" },
            messageId: { type: "number", description: "Telegram message_id to edit" },
            text: { type: "string", description: "New text (Markdown supported)" },
          },
          required: ["messageId", "text"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolEdit(input ?? {}) }),
      });

      editor.add({
        name: "delete",
        description:
          "Delete any message the bot is allowed to delete: its own messages, or any message in a chat where the bot is an " +
          "administrator with delete-messages rights. Default chat: origin. If deletion is not allowed, returns a clear error " +
          "explaining the bot/admin rights. Archive history is kept as is (a delete event is appended on success).",
        input: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Alias or chat_id (default: origin)" },
            messageId: { type: "number", description: "Telegram message_id to delete" },
          },
          required: ["messageId"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolDelete(input ?? {}) }),
      });

      editor.add({
        name: "reaction",
        description:
          "Set or remove a Telegram reaction on a message (default chat: origin). Use it instead of a text reply for a funny meme, " +
          "acknowledgement, etc: e.g. emoji 🤣 / 🎉 / 👍 and then telegram_pass() (or just end the turn) to stay silent. " +
          "messageId is required; emoji MUST be one of the Bot API allowed reactions: " +
          ALLOWED_REACTION_EMOJIS.join(" ") +
          " (or empty string to remove the reaction). Unsupported emojis return a clear error before calling Telegram. " +
          "The reaction is preserved from automatic status cleanup (finishTurn/stop) only if Telegram accepted it; if it failed, " +
          "status reactions like 👀 are cleared as usual. Logged to archive as a reaction event on success.",
        input: {
          type: "object",
          properties: {
            emoji: {
              type: "string",
              description:
                "Allowed Bot API reaction emoji (" + ALLOWED_REACTION_EMOJIS.join(" ") + "), or empty string to remove the reaction",
            },
            messageId: { type: "number", description: "Telegram message_id to react to" },
            chat: { type: "string", description: "Alias or chat_id (default: origin)" },
            to: { type: "string", description: "Alias or chat_id (alias for chat; default origin)" },
            thread: { type: "number", description: "Optional forum topic id for archive metadata" },
          },
          required: ["emoji", "messageId"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolReaction(input ?? {}) }),
      });

      editor.add({
        name: "tts",
        description:
          "Voice reply via local TTS: piper (preferred, Russian models) or espeak-ng/espeak fallback -> WAV -> ffmpeg " +
          "(rubberband pitch/formant, EQ resonance, libopus) -> ogg/opus -> sendVoice. " +
          "Options: engine (auto|piper|espeak-ng|espeak), voice (piper model alias e.g. irina/denis/natasha or path, " +
          "or espeak voice e.g. ru / ru+f3), character/persona preset (neutral|cheerful|happy|calm|serious|strict|" +
          "storyteller|narrator + Russian aliases; explicit options override preset), rate/speed (factor 0.25-4), " +
          "pitch (semitones -24..24, rubberband formant mode), formant (preserved|shifted), resonance (EQ 300Hz dB -12..12), " +
          "piper: length_scale (0.25-4, effective = length_scale/rate), noise_scale, noise_w, sentence_silence, speaker, volume; " +
          "espeak: espeak_pitch (0-99), espeak_range (0-99), ssml (markup with -m). " +
          "Default chat: origin; optional thread/replyTo. If no local TTS/model is available returns a clear error " +
          "(no heavy deps bundled); configured via options.tts or TG_AGENT_PIPER_* / TG_AGENT_TTS_BIN.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "Text to speak (SSML when espeak + ssml=true)" },
            to: { type: "string", description: 'Target: "origin", alias, or numeric chat_id (default origin)' },
            chat: { type: "string", description: "Alias for to" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id)" },
            replyTo: { type: "number", description: "Optional Telegram message_id to reply to" },
            engine: { type: "string", enum: ["auto", "piper", "espeak-ng", "espeak"], description: "TTS engine (default auto: piper then espeak fallback)" },
            voice: { type: "string", description: "piper model alias/path (irina/denis/natasha/...) or espeak voice (ru, ru+f3)" },
            character: { type: "string", description: "Voice character preset: neutral, cheerful/happy, calm, serious/strict, storyteller/narrator" },
            persona: { type: "string", description: "Alias for character" },
            speaker: { type: "number", description: "piper speaker id (for multi-speaker models)" },
            rate: { type: "number", description: "Speed factor 0.25-4 (default 1; faster >1)" },
            speed: { type: "number", description: "Alias for rate" },
            pitch: { type: "number", description: "Pitch shift in semitones -24..24 (ffmpeg rubberband/asetrate)" },
            formant: { type: "string", enum: ["preserved", "shifted"], description: "Formant mode for pitch shift (rubberband)" },
            resonance: { type: "number", description: "Resonance/body EQ at 300Hz in dB -12..12" },
            length_scale: { type: "number", description: "piper phoneme length scale 0.25-4 (effective = length_scale/rate)" },
            noise_scale: { type: "number", description: "piper generator noise scale 0-2" },
            noise_w: { type: "number", description: "piper phoneme width noise 0-2" },
            sentence_silence: { type: "number", description: "piper silence after each sentence in seconds 0-5" },
            volume: { type: "number", description: "Volume multiplier 0.1-3" },
            espeak_pitch: { type: "number", description: "espeak-ng native pitch 0-99 (default 50)" },
            espeak_range: { type: "number", description: "espeak-ng pitch range 0-99" },
            ssml: { type: "boolean", description: "Interpret text as SSML markup (espeak -m)" },
          },
          required: ["text"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolTts(input ?? {}) }),
      });

      editor.add({
        name: "pin",
        description:
          "Pin a message in an approved chat (pinChatMessage). silent=true passes disable_notification. " +
          'Default chat: origin (requires messageId); optional thread is stored in archive metadata.',
        input: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Alias or chat_id (default: origin)" },
            to: { type: "string", description: "Alias for chat" },
            messageId: { type: "number", description: "Telegram message_id to pin" },
            silent: { type: "boolean", description: "Pin without notification (disable_notification=true)" },
            thread: { type: "number", description: "Optional forum topic for archive metadata" },
          },
          required: ["messageId"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolPin(input ?? {}) }),
      });

      editor.add({
        name: "unpin",
        description:
          "Unpin a message in an approved chat (unpinChatMessage). Omit messageId to unpin the most recent pinned message. " +
          'Default chat: origin; optional thread is stored in archive metadata.',
        input: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Alias or chat_id (default: origin)" },
            to: { type: "string", description: "Alias for chat" },
            messageId: { type: "number", description: "Optional Telegram message_id to unpin" },
            silent: { type: "boolean", description: "Accepted for symmetry (Telegram unpin has no notification)" },
            thread: { type: "number", description: "Optional forum topic for archive metadata" },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolUnpin(input ?? {}) }),
      });

      editor.add({
        name: "forward",
        description:
          "Forward a message between approved chats via forwardMessage. from is the source chat (default origin), " +
          "to/chat is the destination (default origin); messageId is required; optional thread sets the destination " +
          "forum topic (message_thread_id). The forwarded copy is archived in the destination chat.",
        input: {
          type: "object",
          properties: {
            messageId: { type: "number", description: "Source Telegram message_id to forward" },
            from: { type: "string", description: "Source chat alias or chat_id (default origin)" },
            fromChat: { type: "string", description: "Alias for from" },
            to: { type: "string", description: "Destination chat alias or chat_id (default origin)" },
            chat: { type: "string", description: "Alias for to" },
            thread: { type: "number", description: "Destination forum topic (message_thread_id)" },
          },
          required: ["messageId"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolForward(input ?? {}) }),
      });

      editor.add({
        name: "ask",
        description:
          "Ask the user a question with inline buttons in an approved chat and wait for the answer. " +
          "options: array of button labels (1-20); multiple=true allows toggling several options with a Готово button " +
          "(otherwise the first click resolves immediately). timeoutSec defaults to 60. Returns the selected option(s) " +
          "or a timeout/cancel message. Buttons are removed after answer/timeout; question and answer are archived. " +
          'Default chat: origin (override with to/chat alias or chat_id); optional forum thread.',
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "Question text (Markdown supported)" },
            options: {
              type: "array",
              items: { type: "string" },
              description: "Answer buttons (1-20 non-empty labels)",
            },
            multiple: { type: "boolean", description: "Allow selecting several options; finish with Готово" },
            to: { type: "string", description: 'Target: "origin", alias, or numeric chat_id (default origin)' },
            chat: { type: "string", description: "Alias for to" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id)" },
            timeoutSec: { type: "number", description: "Wait timeout in seconds (default 60, max 3600)" },
          },
          required: ["text", "options"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolAsk(input ?? {}) }),
      });

      editor.add({
        name: "pass",
        description:
          "Explicitly choose not to answer in this turn (stay silent). Use when the message is not addressed to " +
          "you or does not need a reply. The incoming message gets the configured pass reaction (✍ by default).",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "telegram", codemode: true },
        execute: async () => ({ content: agent.toolPass() }),
      });

      editor.add({
        name: "history",
        description:
          "Read recent archived Telegram messages of an approved chat (default: the origin chat). " +
          "Supports filters: from (author name/@username/user id, substring/case-insensitive), since/until " +
          "(ISO date/time, YYYY-MM-DD, Unix seconds/ms; until includes the whole date), before (message_id), " +
          "thread, limit, sort (asc|desc; default latest N in chronological order). Output is capped at ~4000 chars " +
          'with a "…ещё N" note.',
        input: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Alias or chat_id (default: origin)" },
            before: { type: "number", description: "Only messages with message_id below this value" },
            limit: { type: "number", description: "How many messages (1-100, default 20)" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id) filter" },
            from: { type: "string", description: "Author filter: name, @username or user id (case-insensitive substring)" },
            since: { type: "string", description: "Start date/time (ISO, YYYY-MM-DD, Unix seconds/ms)" },
            until: { type: "string", description: "End date/time (ISO, YYYY-MM-DD, Unix seconds/ms; date includes whole day)" },
            sort: { type: "string", enum: ["asc", "desc"], description: "Result order (default: chronological asc for latest N)" },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolHistory(input ?? {}) }),
      });

      editor.add({
        name: "since",
        description:
          "Return new archived Telegram messages in a chat since the last viewed message id. " +
          "The per-chat cursor is stored in KV storage and advanced on every call; pass afterMessageId to override " +
          'the starting point without rewinding the cursor. Default chat: origin.',
        input: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Alias or chat_id (default origin)" },
            afterMessageId: { type: "number", description: "Optional: only messages with message_id greater than this" },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolSince(input ?? {}) }),
      });

      editor.add({
        name: "context",
        description:
          "Show the context window around an archived message: up to before/after neighbor messages (default 3 each, max 20) " +
          "plus a quote of the target message. Default chat: origin.",
        input: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Alias or chat_id (default origin)" },
            messageId: { type: "number", description: "Target Telegram message_id" },
            before: { type: "number", description: "How many messages before the target (0-20, default 3)" },
            after: { type: "number", description: "How many messages after the target (0-20, default 3)" },
          },
          required: ["messageId"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolContext(input ?? {}) }),
      });

      editor.add({
        name: "search",
        description:
          "Full-text substring search over the Telegram message archive (all approved chats, or one chat). " +
          "All query terms must match; supports from/since/until filters, limit and sort (asc|desc). " +
          'Output is capped at ~4000 chars with a "…ещё N" note.',
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words to search for" },
            chat: { type: "string", description: "Optional alias or chat_id to limit the search" },
            limit: { type: "number", description: "Max hits (1-50, default 20)" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id) filter" },
            from: { type: "string", description: "Author filter: name, @username or user id (case-insensitive substring)" },
            since: { type: "string", description: "Start date/time (ISO, YYYY-MM-DD, Unix seconds/ms)" },
            until: { type: "string", description: "End date/time (ISO, YYYY-MM-DD, Unix seconds/ms; date includes whole day)" },
            sort: { type: "string", enum: ["asc", "desc"], description: "Result order (default: chronological asc for latest N)" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolSearch(input ?? {}) }),
      });
    });

    const command = await ctx.command.transform((editor) => {
      editor.add({
        name: "tg-approve",
        description: "Approve a pending Telegram chat access request by its code",
        execute: async ({ sessionID, prompt }) => {
          const res = await agent.approveByCode(String((prompt as any)?.text ?? ""));
          await ctx.session.synthetic({ sessionID, text: res }).catch(() => undefined);
        },
      });
    });

    await agent.start();

    return async () => {
      await agent.stop();
      await command.dispose().catch(() => undefined);
      await tools.dispose().catch(() => undefined);
    };
  },
});
