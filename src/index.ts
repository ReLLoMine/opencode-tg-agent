import { Plugin } from "@opencode/plugin";
import { loadConfig } from "./config.ts";
import { TelegramApi } from "./telegram.ts";
import { MessageArchive } from "./archive.ts";
import { TgAgent } from "./controller.ts";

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
          "Upload a file/photo/voice or an album (2-10 files) to an approved chat. " +
          "Single: photo for png/jpg/webp up to 10 MB, voice for .ogg with voice=true, otherwise document up to 50 MB. " +
          'Album: pass "files": [paths]. "to" works like in telegram_send (default "origin"); optional Markdown caption, thread, replyTo.',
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
            thread: { type: "number", description: "Optional forum topic (message_thread_id)" },
            replyTo: { type: "number", description: "Optional Telegram message_id to reply to" },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolSendFile(input ?? {}) }),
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
        description: "Delete a message previously sent by the bot. Default chat: origin.",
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
          "acknowledgement, etc: e.g. emoji 😂 / 🎉 / 👍 and then telegram_pass() (or just end the turn) to stay silent. " +
          "messageId is required; emoji is one emoji, or empty string to remove the reaction. The reaction is preserved from " +
          "automatic status cleanup (finishTurn/stop). Logged to archive as a reaction event.",
        input: {
          type: "object",
          properties: {
            emoji: { type: "string", description: "Single emoji to set, or empty string to remove the reaction" },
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
        name: "pass",
        description:
          "Explicitly choose not to answer in this turn (stay silent). Use when the message is not addressed to " +
          "you or does not need a reply. The incoming message gets a thumbs-up reaction.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "telegram", codemode: true },
        execute: async () => ({ content: agent.toolPass() }),
      });

      editor.add({
        name: "history",
        description:
          "Read recent archived Telegram messages of an approved chat (default: the origin chat). " +
          "Use beforeMessageId to page backwards.",
        input: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Alias or chat_id (default: origin)" },
            before: { type: "number", description: "Only messages with message_id below this value" },
            limit: { type: "number", description: "How many messages (1-100, default 20)" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id) filter" },
          },
          additionalProperties: false,
        },
        options: { namespace: "telegram", codemode: true },
        execute: async (input: any) => ({ content: await agent.toolHistory(input ?? {}) }),
      });

      editor.add({
        name: "search",
        description:
          "Full-text substring search over the Telegram message archive (all approved chats, or one chat). " +
          "All query terms must match; results are chronological.",
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words to search for" },
            chat: { type: "string", description: "Optional alias or chat_id to limit the search" },
            limit: { type: "number", description: "Max hits (default 20)" },
            thread: { type: "number", description: "Optional forum topic (message_thread_id) filter" },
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
