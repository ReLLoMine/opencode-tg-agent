import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TgAgent } from "../src/controller.ts";
import { MessageArchive } from "../src/archive.ts";
import { TelegramApi, TelegramError, formatTelegramError } from "../src/telegram.ts";
import type { AgentConfig } from "../src/config.ts";

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), "tg-agent-ctl-"));
  const cfg: AgentConfig = {
    token: "123:abc",
    apiBase: "https://api.telegram.org",
    chatIDs: [],
    sessionTitle: "Test Agent",
    sessionsDb: join(dir, "opencode.db"),
    archiveFile: join(dir, "archive.jsonl"),
    mediaDir: join(dir, "media"),
    keepAliveMs: 45 * 60_000,
    startupGraceMs: 5000,
    pollTimeoutSec: 1,
    groupPolicy: "all",
    mediaGroupDelayMs: 5,
    messageDebounceMs: 0,
    passReactionTtlMs: 60_000,
    passReactionEmoji: "✍",
    reactions: { working: "🤔", queued: "🥱", error: "🤡" },
    prompt: {},
    permissionCardTtlMs: 600_000,
    permissionSessionScope: "agent",
    delegatedSessionsFile: join(dir, ".tg-agent", "agent-sessions.json"),
    delegatedSessionsTtlMs: 7 * 24 * 60 * 60 * 1000,
    serviceFile: join(dir, "service.json"),
    logFile: join(dir, ".tg-agent", "tg-agent.log"),
    namespace: "",
    archiveMaxBytes: 0,
    archiveRetentionDays: 0,
    typingIndicator: false,
    typingIntervalMs: 4000,
  };
  const sent: Array<{ chatId: number; text: string; opts: any; messageId: number }> = [];
  const edits: Array<{ chatId: number; messageId: number; text: string }> = [];
  const editKeyboards: Array<{ chatId: number; messageId: number; keyboard: any }> = [];
  const deleted: Array<{ chatId: number; messageId: number }> = [];
  const callbacks: string[] = [];
  const reactions: Array<{ chatId: number; messageId: number; emoji: string }> = [];
  const media: any[] = [];
  const chatActions: any[] = [];
  const pins: any[] = [];
  const unpins: any[] = [];
  const forwards: any[] = [];
  const botCalls: Array<{ method: string; params: any }> = [];
  let nextMsgId = 1000;
  const api: any = {
    getMe: async () => ({ id: 777, username: "mybot" }),
    call: async (method: string, params: any) => {
      botCalls.push({ method, params });
      if (method === "getStickerSet") {
        return {
          name: params?.name ?? "meme_pack",
          title: "Meme Pack",
          sticker_type: "regular",
          stickers: [
            { file_id: "stk1", file_unique_id: "u1", type: "regular", emoji: "😂", is_animated: false, is_video: false },
            { file_id: "stk2", file_unique_id: "u2", type: "regular", emoji: "😂", is_animated: false, is_video: true },
            { file_id: "stk3", file_unique_id: "u3", type: "regular", emoji: "🎉", is_animated: true, is_video: false },
          ],
        };
      }
      return [];
    },
    sendMessage: async (chatId: number, text: string, opts: any = {}) => {
      const id = ++nextMsgId;
      sent.push({ chatId, text, opts, messageId: id });
      return { message_id: id };
    },
    editMessageText: async (chatId: number, messageId: number, text: string, _kb?: any, parseMode?: string) => {
      edits.push({ chatId, messageId, text });
      editKeyboards.push({ chatId, messageId, keyboard: _kb });
      media.push({ kind: "edit", chatId, messageId, text, parseMode });
    },
    deleteMessage: async (chatId: number, messageId: number) => {
      deleted.push({ chatId, messageId });
    },
    answerCallbackQuery: async (id: string, text?: string) => {
      callbacks.push(`${id}:${text ?? ""}`);
    },
    sendChatAction: async (chatId: number, action = "typing", threadId?: number) => {
      chatActions.push({ chatId, action, threadId });
    },
    sendPhoto: async (chatId: number, filename: string, _bytes: any, caption?: string, threadId?: number, replyTo?: number) => {
      media.push({ kind: "photo", chatId, filename, caption, threadId, replyTo });
      return { message_id: ++nextMsgId };
    },
    sendDocument: async (chatId: number, filename: string, _bytes: any, caption?: string, threadId?: number, replyTo?: number) => {
      media.push({ kind: "document", chatId, filename, caption, threadId, replyTo });
      return { message_id: ++nextMsgId };
    },
    sendVoice: async (chatId: number, filename: string, _bytes: any, caption?: string, threadId?: number, replyTo?: number) => {
      media.push({ kind: "voice", chatId, filename, caption, threadId, replyTo });
      return { message_id: ++nextMsgId };
    },
    sendMediaGroup: async (chatId: number, items: any[], threadId?: number) => {
      media.push({ kind: "album", chatId, items, threadId });
      return items.map(() => ({ message_id: ++nextMsgId }));
    },
    pinChatMessage: async (chatId: number, messageId: number, silent?: boolean) => {
      pins.push({ chatId, messageId, silent });
      return true;
    },
    unpinChatMessage: async (chatId: number, messageId?: number) => {
      unpins.push({ chatId, messageId });
      return true;
    },
    forwardMessage: async (toChatId: number, fromChatId: number, messageId: number, threadId?: number) => {
      forwards.push({ toChatId, fromChatId, messageId, threadId });
      return { message_id: ++nextMsgId };
    },
    sendSticker: async (chatId: number, spec: any, threadId?: number, replyTo?: number) => {
      media.push({ kind: "sticker", chatId, spec, threadId, replyTo });
      return { message_id: ++nextMsgId };
    },
    setReaction: async (chatId: number, messageId: number, emoji: string) => {
      reactions.push({ chatId, messageId, emoji });
      return true;
    },
    fileCalls: [] as string[],
    getFile: async (fileId: string) => {
      api.fileCalls.push(fileId);
      return { file_id: fileId, file_path: `files/${fileId}`, file_size: 4 };
    },
    downloadFile: async () => new Uint8Array([1, 2, 3, 4]),
  };
  const prompts: any[] = [];
  const permReplies: any[] = [];
  const formReplies: any[] = [];
  const synthetics: any[] = [];
  const knownSessions = new Set<string>(["s1"]);
  const interrupts: string[] = [];
  const switches: string[] = [];
  let sessionCounter = 0;
  const ctx: any = {
    storage: {
      map: new Map<string, any>(),
      async get(k: string) {
        return this.map.get(k);
      },
      async set(k: string, v: any) {
        this.map.set(k, v);
      },
    },
    session: {
      async get({ sessionID }: any) {
        if (knownSessions.has(sessionID)) {
          const t = Date.now();
          return { id: sessionID, title: "Test Agent", time: { created: t - 1000, updated: t } };
        }
        throw new Error("not found");
      },
      async create({ title }: any) {
        const id = ++sessionCounter === 1 ? "s1" : `s${sessionCounter}`;
        knownSessions.add(id);
        const t = Date.now();
        return { id, title, time: { created: t, updated: t } };
      },
      async prompt(input: any) {
        prompts.push(input);
        return {};
      },
      async switchAgent(input: any) {
        switches.push(input?.sessionID);
      },
      async interrupt(input: any) {
        interrupts.push(input?.sessionID);
      },
      async remove() {},
      async synthetic(input: any) {
        synthetics.push(input);
      },
      form: {
        async reply(input: any) {
          formReplies.push(input);
        },
      },
    },
    permission: {
      async reply(input: any) {
        permReplies.push(input);
      },
    },
    event: {
      subscribe() {
        return (async function* () {})();
      },
    },
    location: { directory: dir },
  };
  const archive = new MessageArchive(cfg.archiveFile);
  const agent = new TgAgent(ctx, cfg, api, archive) as any;
  agent.access = {
    "-100": { chatId: -100, kind: "supergroup", title: "Work", alias: "work", approvedAt: 1, lastUsed: 1 },
    "200": { chatId: 200, kind: "private", title: "Me", alias: "me", approvedAt: 1, lastUsed: 1 },
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const msg = (chatId: number, id: number, text: string, extra: any = {}) => ({
    chat: { id: chatId, type: chatId < 0 ? "supergroup" : "private", title: chatId < 0 ? "Work" : "Me" },
    from: { id: 7, is_bot: false, first_name: "Vasya" },
    message_id: id,
    date: nowSec,
    text,
    ...extra,
  });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { agent, ctx, cfg, api, sent, edits, editKeyboards, deleted, callbacks, pins, unpins, forwards, reactions, media, chatActions, botCalls, prompts, permReplies, formReplies, synthetics, knownSessions, interrupts, switches, archive, msg, cleanup };
}

test("approved chat message triggers one session; replies go only through tools", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 1, "hello"));
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /chat="work"/);
    assert.match(h.prompts[0].text, /hello/);
    assert.match(h.prompts[0].text, /telegram_send/);
    assert.equal(h.prompts[0].sessionID, "s1");

    // plain assistant text is NOT projected to Telegram
    await h.agent.handleEvent({ type: "session.text.delta", data: { sessionID: "s1", delta: "Hi " } });
    await h.agent.handleEvent({ type: "session.text.ended", data: { sessionID: "s1", text: "Hi there" } });
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(h.sent.length, 0);
    assert.ok(h.reactions.some((r) => r.emoji === "")); // eyes cleared
    assert.ok(h.agent.turns.size === 0);

    // agent replies via tool (Markdown -> Telegram HTML), archived as markdown
    await h.agent.handleMessage(h.msg(-100, 2, "как дела?"));
    const res = await h.agent.toolSend({ to: "origin", text: "**Отлично!**" });
    assert.match(res, /work \(chat_id -100\)/);
    const out = h.sent.filter((s) => s.chatId === -100);
    assert.equal(out.length, 1);
    assert.equal(out[0].text, "<b>Отлично!</b>");
    assert.equal(out[0].opts.parseMode, "HTML");
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const hist = h.archive.read({ chatId: -100 });
    assert.equal(hist[hist.length - 1].direction, "out");
    assert.equal(hist[hist.length - 1].text, "**Отлично!**");
  } finally {
    h.cleanup();
  }
});

test("agent can send several messages per turn and to other chats", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 11, "сложная задача"));
    await h.agent.toolSend({ to: "origin", text: "Сейчас подумаю…" });
    await h.agent.toolSend({ to: "me", text: "private answer" });
    await h.agent.toolSend({ to: "origin", text: "Готово, вот результат." });
    await h.agent.handleEvent({ type: "session.text.ended", data: { sessionID: "s1", text: "Готово, вот результат." } });
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const out = h.sent.filter((s) => s.chatId === -100).map((s) => s.text);
    assert.deepEqual(out, ["Сейчас подумаю…", "Готово, вот результат."]);
    assert.ok(h.sent.some((s) => s.chatId === 200 && s.text === "private answer"));
    assert.equal(h.deleted.length, 0);
    assert.ok(h.reactions.some((r) => r.emoji === "")); // eyes cleared after reply
  } finally {
    h.cleanup();
  }
});

test("pass suppresses auto reply and marks the message", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 5, "just FYI"));
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.text.ended", data: { sessionID: "s1", text: "noted" } });
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const out = h.sent.filter((s) => s.chatId === -100);
    assert.equal(out.length, 0);
    assert.ok(h.reactions.some((r) => r.chatId === -100 && r.messageId === 5 && r.emoji === "✍"));
  } finally {
    h.cleanup();
  }
});

test("pass reaction ✍ is removed automatically after passReactionTtlMs", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.passReactionTtlMs = 25;
    await h.agent.handleMessage(h.msg(-100, 61, "просто к сведению"));
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const forMsg = () => h.reactions.filter((r) => r.chatId === -100 && r.messageId === 61).map((r) => r.emoji);
    assert.deepEqual(forMsg(), ["🤔", "✍"]);
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(forMsg(), ["🤔", "✍", ""]);
    assert.equal(h.agent.reactionTimers.size, 0);
  } finally {
    h.cleanup();
  }
});

test("a newer reaction on the message is not removed by the pass-reaction auto-clear timer", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.passReactionTtlMs = 30;
    await h.agent.handleMessage(h.msg(-100, 62, "пас"));
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    // some newer reaction lands on the same message before the timer fires
    await h.agent.applyReaction(-100, 62, "🤡");
    await new Promise((r) => setTimeout(r, 80));
    const forMsg = () => h.reactions.filter((r) => r.chatId === -100 && r.messageId === 62).map((r) => r.emoji);
    assert.deepEqual(forMsg(), ["🤔", "✍", "🤡"]); // no trailing "" clearing the newer reaction
    assert.equal(h.agent.reactionTimers.size, 0);
  } finally {
    h.cleanup();
  }
});

test("stop() cancels pending reaction timers", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.passReactionTtlMs = 30;
    await h.agent.handleMessage(h.msg(-100, 63, "пас"));
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(h.agent.reactionTimers.size, 1);
    await h.agent.stop();
    assert.equal(h.agent.reactionTimers.size, 0);
    await new Promise((r) => setTimeout(r, 60));
    const forMsg = h.reactions.filter((r) => r.chatId === -100 && r.messageId === 63).map((r) => r.emoji);
    // stop() clears the still-visible ✍ immediately and cancels the timer (no repeat after wait)
    assert.deepEqual(forMsg, ["🤔", "✍", ""]);
  } finally {
    h.cleanup();
  }
});

test("stop() clears active/queued status reactions and removes permission/form cards", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 201, "активная задача"));
    await h.agent.handleMessage(h.msg(200, 202, "в очереди")); // other chat -> queued with 🥱
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-stop", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    await h.agent.handleEvent({
      type: "form.created",
      data: { form: { id: "form-stop", sessionID: "s1", title: "Вопрос", fields: [{ key: "a", required: true }] } },
    });
    assert.equal(h.agent.turns.size, 1);
    assert.equal(h.agent.queues.size, 1);
    assert.equal(h.agent.permissionCards.size, 1);
    assert.equal(h.agent.forms.size, 1);

    await h.agent.stop();

    const react = (chatId: number, messageId: number) =>
      h.reactions.filter((r) => r.chatId === chatId && r.messageId === messageId).map((r) => r.emoji);
    assert.deepEqual(react(-100, 201), ["🤔", ""]); // active turn reaction cleared
    assert.deepEqual(react(200, 202), ["🥱", ""]); // queued hourglass cleared
    // permission + form cards deleted from owner chat
    assert.ok(h.deleted.filter((d) => d.chatId === 200).length >= 2, "both cards should be deleted on stop");
    assert.equal(h.agent.turns.size, 0);
    assert.equal(h.agent.queues.size, 0);
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.forms.size, 0);
  } finally {
    h.cleanup();
  }
});

test("unapproved chat creates pending request, approval by callback unlocks it", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage({
      chat: { id: 300, type: "private" },
      from: { id: 9, is_bot: false, first_name: "Guest", username: "guest" },
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      text: "let me in",
    });
    assert.equal(h.prompts.length, 0);
    assert.ok(h.sent.some((s) => s.chatId === 300 && /Заявка на доступ/.test(s.text)));
    // card goes to private chats only, never to approved groups
    const card = h.sent.find((s) => s.chatId === 200 && /Запрос доступа/.test(s.text));
    assert.ok(card);
    assert.equal(h.sent.some((s) => s.chatId === -100 && /Запрос доступа/.test(s.text)), false);
    assert.ok(card!.opts.keyboard?.[0]?.[0]?.callback_data === "a:y:300");
    // callback from non-approved chat must not approve
    await h.agent.handleCallback({ id: "cb0", data: "a:y:300", message: { chat: { id: 300 } }, from: { id: 9 } });
    assert.ok(!h.agent.isApproved(300));

    await h.agent.handleCallback({ id: "cb1", data: "a:y:300", message: { chat: { id: 200 } }, from: { id: 7 } });
    assert.ok(h.agent.isApproved(300));
    assert.equal((await h.agent.toolChats()).includes("guest"), true);
    await h.agent.handleMessage({
      chat: { id: 300, type: "private" },
      from: { id: 9, is_bot: false, first_name: "Guest" },
      message_id: 2,
      date: Math.floor(Date.now() / 1000),
      text: "hello now",
    });
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /chat="guest"/);
  } finally {
    h.cleanup();
  }
});

test("access request with only group chats approved: no card in group, code hint only", async () => {
  const h = makeHarness();
  try {
    h.agent.access = {
      "-100": { chatId: -100, kind: "supergroup", title: "Work", alias: "work", approvedAt: 1, lastUsed: 1 },
    };
    await h.agent.handleMessage({
      chat: { id: 301, type: "group", title: "New Group" },
      from: { id: 9, is_bot: false, first_name: "Guest", username: "guest" },
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      text: "hi",
    });
    assert.equal(h.sent.some((s) => /Запрос доступа/.test(s.text)), false, "no approval card in groups");
    assert.equal(h.sent.some((s) => s.chatId === -100), false);
    const note = h.sent.find((s) => s.chatId === 301);
    assert.ok(note);
    assert.match(note!.text, /tg-approve \d{4}/);
  } finally {
    h.cleanup();
  }
});

test("system cards (access/permission/form) go only to the single owner private chat", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    // second private chat appears; explicit ownerChatId picks 250
    h.agent.access["250"] = { chatId: 250, kind: "private", title: "Other", alias: "other", approvedAt: 2, lastUsed: 2 };
    h.agent.cfg.ownerChatId = 250;

    // permission card -> only 250
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-owner", sessionID: "s1", action: "shell", resources: ["echo hi"] },
    });
    const permCards = h.sent.filter((s) => /Запрос разрешения/.test(s.text));
    assert.equal(permCards.length, 1);
    assert.equal(permCards[0].chatId, 250);
    assert.equal(h.sent.some((s) => s.chatId === 200 || s.chatId === -100), false);
    await h.agent.handleEvent({ type: "permission.replied", data: { sessionID: "s1", requestID: "req-owner", reply: "once" } });

    // form card -> only 250
    await h.agent.handleEvent({
      type: "form.created",
      data: { form: { id: "form-owner", sessionID: "s1", title: "Pick one", fields: [{ key: "x", required: true }] } },
    });
    const formCards = h.sent.filter((s) => /Pick one/.test(s.text));
    assert.equal(formCards.length, 1);
    assert.equal(formCards[0].chatId, 250);
    await h.agent.handleEvent({ type: "form.cancelled", data: { id: "form-owner", sessionID: "s1" } });

    // access-request card for a new group -> only 250
    await h.agent.handleMessage({
      chat: { id: 302, type: "group", title: "New Group" },
      from: { id: 9, is_bot: false, first_name: "Guest" },
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      text: "hi",
    });
    const accessCards = h.sent.filter((s) => /Запрос доступа/.test(s.text));
    assert.equal(accessCards.length, 1);
    assert.equal(accessCards[0].chatId, 250);
    assert.equal(h.sent.some((s) => s.chatId === 200 || s.chatId === -100), false);
  } finally {
    h.cleanup();
  }
});

test("approving from a private chat remembers it as owner chat for later cards", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    h.agent.access["250"] = { chatId: 250, kind: "private", title: "Other", alias: "other", approvedAt: 2, lastUsed: 2 };
    h.agent.access["-100"] = { chatId: -100, kind: "supergroup", title: "Work", alias: "work", approvedAt: 1, lastUsed: 1 };
    h.agent.pending["303"] = {
      chatId: 303,
      kind: "group",
      title: "Guests",
      code: "4242",
      requestedAt: Date.now(),
      cards: [],
    };
    // owner presses Approve in private chat 250
    await h.agent.handleCallback({ id: "cb-own", data: "a:y:303", message: { chat: { id: 250 } }, from: { id: 250 } });
    assert.equal(h.agent.isApproved(303), true);
    assert.equal(h.agent.ownerChatId, 250);
    // next permission card goes to 250 only
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-after", sessionID: "s1", action: "edit", resources: ["file.ts"] },
    });
    const permCards = h.sent.filter((s) => /Запрос разрешения/.test(s.text));
    assert.equal(permCards.length, 1);
    assert.equal(permCards[0].chatId, 250);
    assert.equal(h.sent.some((s) => /Запрос разрешения/.test(s.text) && s.chatId !== 250), false);
  } finally {
    h.cleanup();
  }
});

test("media group (album) triggers once with all attachments", async () => {
  const h = makeHarness();
  try {
    const base = { chat: { id: 200, type: "private" }, from: { id: 7, is_bot: false, first_name: "Vasya" }, date: Math.floor(Date.now() / 1000) };
    const photo = (id: number, caption?: string) => ({
      ...base,
      message_id: id,
      media_group_id: "album-1",
      ...(caption ? { caption } : {}),
      photo: [{ file_id: `small${id}` }, { file_id: `big${id}` }],
    });
    await h.agent.handleMessage(photo(1, "вот 5 скринов"));
    await h.agent.handleMessage(photo(2));
    await h.agent.handleMessage(photo(3));
    await h.agent.handleMessage(photo(4));
    await h.agent.handleMessage(photo(5));
    assert.equal(h.prompts.length, 0, "must wait for the debounce window");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.prompts.length, 1, "album must trigger exactly once");
    const p = h.prompts[0];
    assert.equal(p.files.length, 5);
    assert.match(p.text, /вот 5 скринов/);
    assert.equal(h.agent.turns.size, 1);
    assert.equal(h.archive.read({ chatId: 200 }).length, 5); // all 5 archived as inbound
    // album in a group that is not addressed respects addressed flag on the merged message
    const gbase = { chat: { id: -100, type: "supergroup", title: "Work" }, from: { id: 7, is_bot: false, first_name: "Vasya" }, date: Math.floor(Date.now() / 1000) };
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    await h.agent.handleMessage({ ...gbase, message_id: 10, media_group_id: "album-2", photo: [{ file_id: "x" }] });
    await h.agent.handleMessage({ ...gbase, message_id: 11, media_group_id: "album-2", photo: [{ file_id: "y" }] });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.prompts.length, 2);
    assert.match(h.prompts[1].text, /addressed="no"/);
  } finally {
    h.cleanup();
  }
});

test("repeated updates from an unapproved chat produce only one access request and one card", async () => {
  const h = makeHarness();
  try {
    const guestMsg = (id: number) => ({
      chat: { id: 301, type: "group", title: "Guests" },
      from: { id: 9, is_bot: false, first_name: "Guest" },
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      text: "hi",
    });
    await h.agent.handleMessage(guestMsg(1));
    await h.agent.handleMessage(guestMsg(2));
    await h.agent.handleUpdate({ my_chat_member: { chat: { id: 301, type: "group", title: "Guests" }, new_chat_member: { status: "member" } } });
    const cards = h.sent.filter((s) => s.chatId === 200 && /Запрос доступа/.test(s.text));
    assert.equal(cards.length, 1, "expected exactly one approval card (private chat only)");
    assert.equal(h.sent.some((s) => s.chatId === -100), false, "no approval card in the group");
    const notes = h.sent.filter((s) => s.chatId === 301 && /Заявка на доступ/.test(s.text));
    assert.equal(notes.length, 1, "expected exactly one note in the new chat");
    assert.equal(Object.keys(h.agent.pending).length, 1);
  } finally {
    h.cleanup();
  }
});

test("messages from other bots in approved chats are archived and reach the agent (no loops)", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage({
      chat: { id: 200, type: "private", title: "Me" },
      from: { id: 555, is_bot: true, first_name: "Liya", username: "liya_bot" },
      message_id: 80,
      date: Math.floor(Date.now() / 1000),
      text: "Отчёт Лии: всё готово",
    });
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /sender="Liya \(@liya_bot\) \(id=555\)"/);
    assert.match(h.prompts[0].text, /sender_is_bot="true"/);
    assert.match(h.prompts[0].text, /Отчёт Лии: всё готово/);
    const hist = h.archive.read({ chatId: 200 });
    assert.equal(hist.length, 1);
    assert.equal(hist[0].text, "Отчёт Лии: всё готово");

    // no automatic reply / loop: without explicit telegram_send the turn produces no Telegram messages
    await h.agent.handleEvent({ type: "session.text.ended", data: { sessionID: "s1", text: "не отправлять" } });
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(h.sent.length, 0);
    assert.ok(h.reactions.some((r) => r.emoji === ""));

    // bot messages from unapproved chats are ignored (no access request, no prompt)
    await h.agent.handleMessage({
      chat: { id: 777, type: "private" },
      from: { id: 555, is_bot: true, first_name: "Liya", username: "liya_bot" },
      message_id: 81,
      date: Math.floor(Date.now() / 1000),
      text: "чужая",
    });
    assert.equal(h.prompts.length, 1);
    assert.equal(h.sent.length, 0);
    assert.equal(Object.keys(h.agent.pending).length, 0);
    assert.equal(h.agent.isApproved(777), false);
  } finally {
    h.cleanup();
  }
});

test("messages from another chat while busy are queued and started after finish", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 1, "first"));
    await h.agent.handleMessage(h.msg(200, 2, "second"));
    assert.equal(h.prompts.length, 1);
    // queued: no text notice, only 🥱 on the queued message
    assert.equal(h.sent.filter((s) => s.chatId === 200).length, 0);
    const reactionsFor = (chatId: number, messageId: number) =>
      h.reactions.filter((r) => r.chatId === chatId && r.messageId === messageId).map((r) => r.emoji);
    assert.deepEqual(reactionsFor(200, 2), ["🥱"]);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(h.prompts.length, 2);
    assert.match(h.prompts[1].text, /chat="me"/);
    assert.deepEqual(reactionsFor(200, 2), ["🥱", "🤔"]); // picked up from queue
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.deepEqual(reactionsFor(200, 2), ["🥱", "🤔", ""]);
  } finally {
    h.cleanup();
  }
});

test("permission card goes only to private chats, is shortened, buttons work", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    const longCmd = "set -e\ncd /srv/app\necho " + "x".repeat(500) + "\nrm -rf /tmp/x\nfinal line";
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req1", sessionID: "s1", action: "shell", resources: [longCmd] },
    });
    const cards = h.sent.filter((s) => /Запрос разрешения/.test(s.text));
    assert.equal(cards.length, 1);
    const card = cards[0];
    assert.equal(card.chatId, 200); // private chat only
    assert.equal(h.sent.some((s) => s.chatId === -100), false); // group must NOT receive it
    assert.match(card.text, /Действие: shell/);
    assert.match(card.text, /set -e\ncd \/srv\/app\necho x+…/);
    assert.ok(!card.text.includes("final line"));
    assert.ok(!card.text.includes("rm -rf"));
    assert.ok(card.text.length < 420, `card too long: ${card.text.length}`);
    const keyboard = card.opts.keyboard;
    assert.match(keyboard[0][0].callback_data, /^p:[A-Za-z0-9]+:once$/);
    assert.match(keyboard[0][1].callback_data, /:always$/);
    assert.match(keyboard[0][2].callback_data, /:reject$/);
    const token = (keyboard[0][0].callback_data as string).split(":")[1];
    await h.agent.handleCallback({ id: "c1", data: `p:${token}:once`, message: { chat: { id: 200 } } });
    assert.deepEqual(h.permReplies, [{ sessionID: "s1", requestID: "req1", decision: "once" }]);
    await h.agent.handleCallback({ id: "c2", data: `p:${token}:once`, message: { chat: { id: 200 } } });
    assert.equal(h.permReplies.length, 1);
    // resolved card is deleted from the chat, not left as an "allowed" bubble
    assert.ok(h.deleted.some((d) => d.chatId === 200));
    assert.equal(h.edits.some((e) => /Разрешено один раз/.test(e.text)), false);
  } finally {
    h.cleanup();
  }
});

test("permission card is deleted when answered from another side (permission.replied) and on stale taps", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req2", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    assert.equal(h.sent.filter((s) => /Запрос разрешения/.test(s.text)).length, 1);
    await h.agent.handleEvent({
      type: "permission.replied",
      data: { sessionID: "s1", requestID: "req2", reply: "once" },
    });
    assert.ok(h.deleted.some((d) => d.chatId === 200));
    assert.equal(h.edits.length, 0);

    // stale tap for an unknown token: the clicked bubble itself is removed
    h.deleted.length = 0;
    await h.agent.handleCallback({
      id: "c3",
      data: "p:unknwn:once",
      message: { chat: { id: 200 }, message_id: 777 },
    });
    assert.deepEqual(h.deleted, [{ chatId: 200, messageId: 777 }]);
  } finally {
    h.cleanup();
  }
});

test("permission card is removed by timeout (permissionCardTtlMs)", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    h.agent.cfg.permissionCardTtlMs = 25;
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req3", sessionID: "s1", action: "shell", resources: ["pwd"] },
    });
    assert.equal(h.deleted.length, 0);
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(h.deleted.some((d) => d.chatId === 200));
    assert.equal(h.agent.permissionTimers.size, 0);
  } finally {
    h.cleanup();
  }
});

test("form.created shows fields only in private chats and next text answers the form", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    await h.agent.handleEvent({
      type: "form.created",
      data: {
        form: {
          id: "form1",
          sessionID: "s1",
          title: "Deploy target",
          fields: [{ key: "region", title: "Region", type: "string", required: true }],
        },
      },
    });
    assert.ok(h.sent.some((s) => s.chatId === 200 && /Deploy target/.test(s.text) && /region/.test(s.text)));
    assert.equal(h.sent.some((s) => s.chatId === -100), false); // no form cards in groups
    await h.agent.handleMessage(h.msg(200, 7, "us-east-1"));
    assert.equal(h.prompts.length, 0);
    assert.deepEqual(h.formReplies, [{ sessionID: "s1", formID: "form1", answer: { region: "us-east-1" } }]);
    assert.ok(h.deleted.some((d) => d.chatId === 200)); // form card removed after answer
  } finally {
    h.cleanup();
  }
});

test("form card is deleted when the form is answered or cancelled elsewhere", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    await h.agent.handleEvent({
      type: "form.created",
      data: {
        form: { id: "form2", sessionID: "s1", title: "Confirm?", fields: [{ key: "ok", type: "boolean", required: true }] },
      },
    });
    await h.agent.handleEvent({ type: "form.cancelled", data: { id: "form2", sessionID: "s1" } });
    assert.ok(h.deleted.some((d) => d.chatId === 200));
    assert.equal(h.edits.length, 0);
  } finally {
    h.cleanup();
  }
});

test("stream/text events never send Telegram messages by themselves", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 21, "дзынь"));
    await h.agent.handleEvent({ type: "session.text.delta", data: { sessionID: "s1", delta: "Привет! На связи." } });
    await h.agent.handleEvent({ type: "session.text.ended", data: { sessionID: "s1", text: "Привет! На связи." } });
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(h.sent.filter((s) => s.chatId === -100).length, 0);
    assert.equal(h.edits.length, 0);
    assert.ok(h.reactions.some((r) => r.emoji === "")); // eyes cleared
  } finally {
    h.cleanup();
  }
});

test("group messages carry addressed flags: mention/reply_to_bot vs chatter", async () => {
  const h = makeHarness();
  try {
    h.agent.botId = 777;
    h.agent.botUsername = "mybot";
    // plain chatter in group -> not addressed, still triggers under groupPolicy=all
    await h.agent.handleMessage(h.msg(-100, 31, "просто болтаем"));
    assert.match(h.prompts[0].text, /addressed="no"/);
    assert.match(h.prompts[0].text, /reason="not_addressed"/);
    assert.match(h.prompts[0].text, /telegram_pass/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // mention @mybot
    await h.agent.handleMessage(
      h.msg(-100, 32, "@mybot глянь", {
        entities: [{ type: "mention", offset: 0, length: 6 }],
      }),
    );
    assert.match(h.prompts[1].text, /addressed="yes"/);
    assert.match(h.prompts[1].text, /reason="mention"/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // reply to bot's message
    await h.agent.handleMessage(
      h.msg(-100, 33, "да, точно", {
        reply_to_message: { message_id: 20, from: { id: 777, is_bot: true } },
      }),
    );
    assert.match(h.prompts[2].text, /addressed="yes"/);
    assert.match(h.prompts[2].text, /reason="reply_to_bot"/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // private chat is always addressed
    await h.agent.handleMessage(h.msg(200, 34, "привет"));
    assert.match(h.prompts[3].text, /addressed="yes"/);
    assert.match(h.prompts[3].text, /reason="private_chat"/);
  } finally {
    h.cleanup();
  }
});

test("groupPolicy=addressed drops unaddressed group messages but archives them", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.groupPolicy = "addressed";
    h.agent.botId = 777;
    h.agent.botUsername = "mybot";
    await h.agent.handleMessage(h.msg(-100, 41, "болтовня"));
    assert.equal(h.prompts.length, 0);
    assert.equal(h.archive.read({ chatId: -100 }).length, 1);
    await h.agent.handleMessage(
      h.msg(-100, 42, "@mybot помоги", { entities: [{ type: "mention", offset: 0, length: 6 }] }),
    );
    assert.equal(h.prompts.length, 1);
  } finally {
    h.cleanup();
  }
});

test("prompt shows which message the user is replying to", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(
      h.msg(-100, 51, "уже смотрю", {
        reply_to_message: {
          message_id: 66,
          from: { id: 7, is_bot: false, first_name: "Vasya", username: "vasya" },
          text: "что там по\nдеплою?",
        },
      }),
    );
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /reply_to: msg_id=66 от Vasya \(@vasya\): "что там по деплою\?"/);
    assert.ok(h.prompts[0].text.indexOf("reply_to:") < h.prompts[0].text.indexOf("уже смотрю"));
  } finally {
    h.cleanup();
  }
});

test("message_reaction updates are archived (who/emoji/removal) and never trigger the agent", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleUpdate({
      message_reaction: {
        chat: { id: -100, type: "supergroup", title: "Work" },
        message_id: 33,
        user: { id: 7, is_bot: false, first_name: "Vasya", username: "vasya" },
        date: Math.floor(Date.now() / 1000),
        old_reaction: [],
        new_reaction: [{ type: "emoji", emoji: "🔥" }],
      },
    });
    assert.equal(h.prompts.length, 0); // reaction is a passive event
    assert.equal(h.sent.length, 0);
    await h.agent.handleUpdate({
      message_reaction: {
        chat: { id: -100, type: "supergroup", title: "Work" },
        message_id: 33,
        user: { id: 7, is_bot: false, first_name: "Vasya", username: "vasya" },
        date: Math.floor(Date.now() / 1000) + 1,
        old_reaction: [{ type: "emoji", emoji: "🔥" }],
        new_reaction: [],
      },
    });
    const hist = h.archive.read({ chatId: -100 });
    assert.equal(hist.length, 2); // both events kept even for the same message
    assert.equal(hist[0].direction, "reaction");
    assert.deepEqual(hist[0].reaction, { added: ["🔥"], removed: [] });
    assert.equal(hist[0].userName, "Vasya (@vasya)");
    assert.deepEqual(hist[1].reaction, { added: [], removed: ["🔥"] });
    const text = await h.agent.toolHistory({ chat: "work" });
    assert.match(text, /#33 Vasya \(@vasya\) reaction: \+🔥/);
    assert.match(text, /#33 Vasya \(@vasya\) reaction: −🔥/);
    assert.match(await h.agent.toolSearch({ query: "🔥" }), /#33/);
    // unapproved chat reactions are ignored
    await h.agent.handleUpdate({
      message_reaction: {
        chat: { id: 999, type: "private" },
        message_id: 1,
        user: { id: 8, first_name: "X" },
        date: Math.floor(Date.now() / 1000),
        old_reaction: [],
        new_reaction: [{ type: "emoji", emoji: "👍" }],
      },
    });
    assert.equal(h.archive.read({ chatId: 999 }).length, 0);
  } finally {
    h.cleanup();
  }
});

test("video and voice are downloaded to media dir and passed as path + digest command", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(
      h.msg(-100, 70, "", {
        video: { file_id: "vid1", file_name: "clip.mp4", mime_type: "video/mp4", file_size: 12345 },
      }),
    );
    assert.equal(h.prompts.length, 1);
    const p = h.prompts[0];
    assert.equal(p.files, undefined); // video is not attached as model file: agent works via shell path
    assert.match(p.text, /\[вложение video: .*_clip\.mp4 \(0\.0 МБ\)\]/);
    assert.ok(!p.text.includes("video_digest.py")); // Telegram plugin no longer embeds media pipeline commands
    assert.ok(p.text.includes(h.cfg.mediaDir), "inbound media must be saved inside configured mediaDir");
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    await h.agent.handleMessage(
      h.msg(200, 71, "", { voice: { file_id: "vo1", mime_type: "audio/ogg", file_size: 1000 } }),
    );
    assert.equal(h.prompts.length, 2);
    assert.equal(h.prompts[1].files, undefined);
    assert.match(h.prompts[1].text, /\[вложение voice: .*_voice_71\.ogg/);
    assert.ok(!h.prompts[1].text.includes("video_digest.py"));
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // >20 MB (Bot API getFile limit): skipped with a note, no download attempted
    h.api.fileCalls.length = 0;
    await h.agent.handleMessage(
      h.msg(-100, 72, "", {
        video: { file_id: "huge1", file_name: "huge.mp4", mime_type: "video/mp4", file_size: 30 * 1024 * 1024 },
      }),
    );
    assert.equal(h.prompts.length, 3);
    assert.match(h.prompts[2].text, /\[вложение video пропущено: 30\.0 МБ > 20 МБ/);
    assert.deepEqual(h.api.fileCalls, []);
  } finally {
    h.cleanup();
  }
});

test("new_chat_members / left_chat_member are archived and delivered as service events", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage({
      chat: { id: -100, type: "supergroup", title: "Work" },
      from: { id: 7, is_bot: false, first_name: "Vasya", username: "vasya" },
      message_id: 90,
      date: Math.floor(Date.now() / 1000),
      new_chat_members: [{ id: 555, is_bot: true, first_name: "Liya", username: "liya_bot" }],
    });
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /event="member_joined"/);
    assert.match(h.prompts[0].text, /addressed="no"/); // group chatter rule, groupPolicy=all still delivers
    assert.match(h.prompts[0].text, /В группу добавлен: Liya \(@liya_bot\); добавил: Vasya \(@vasya\)/);
    let hist = h.archive.read({ chatId: -100 });
    assert.equal(hist.length, 1);
    assert.equal(hist[0].event, "member_joined");
    assert.match(hist[0].text!, /В группу добавлен: Liya/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // groupPolicy=addressed: unaddressed service event is archived only, agent not woken
    h.agent.cfg.groupPolicy = "addressed";
    await h.agent.handleMessage({
      chat: { id: -100, type: "supergroup", title: "Work" },
      from: { id: 7, is_bot: false, first_name: "Vasya", username: "vasya" },
      message_id: 91,
      date: Math.floor(Date.now() / 1000),
      left_chat_member: { id: 555, is_bot: true, first_name: "Liya", username: "liya_bot" },
    });
    assert.equal(h.prompts.length, 1);
    hist = h.archive.read({ chatId: -100 });
    assert.equal(hist.length, 2);
    assert.equal(hist[1].event, "member_left");
    assert.match(hist[1].text!, /Участник покинул группу: Liya \(@liya_bot\); удалил: Vasya \(@vasya\)/);
  } finally {
    h.cleanup();
  }
});

test("backlog messages are archived but do not trigger", async () => {
  const h = makeHarness();
  try {
    const old = Math.floor(Date.now() / 1000) - 3600;
    await h.agent.handleMessage(h.msg(-100, 8, "old stuff", { date: old }));
    assert.equal(h.prompts.length, 0);
    assert.equal(h.archive.read({ chatId: -100 }).length, 1);
  } finally {
    h.cleanup();
  }
});

test("edited_message is archived as edit and wakes the agent with event=edited", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleUpdate({
      edited_message: h.msg(-100, 40, "исправленный текст", {
        date: undefined,
        edit_date: Math.floor(Date.now() / 1000),
      }),
    });
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /event="edited"/);
    assert.match(h.prompts[0].text, /\[сообщение отредактировано\] исправленный текст/);
    const hist = h.archive.read({ chatId: -100 });
    assert.equal(hist.length, 1);
    assert.equal(hist[0].direction, "edit");
    assert.equal(hist[0].text, "исправленный текст");
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // groupPolicy=addressed: edit in group without mention is archived only
    h.agent.cfg.groupPolicy = "addressed";
    await h.agent.handleUpdate({
      edited_message: h.msg(-100, 41, "ещё правка", { edit_date: Math.floor(Date.now() / 1000) }),
    });
    assert.equal(h.prompts.length, 1);
    assert.equal(h.archive.read({ chatId: -100 }).length, 2);
  } finally {
    h.cleanup();
  }
});

test("forwarded messages carry forwarded_from in prompt and archive", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(
      h.msg(-100, 50, "новость", { forward_origin: { type: "channel", sender_chat: { id: 9, title: "News", username: "news" } } }),
    );
    assert.match(h.prompts[0].text, /forwarded_from="News \(@news\)"/);
    assert.equal(h.archive.read({ chatId: -100 })[0].forwardFrom, "News (@news)");
  } finally {
    h.cleanup();
  }
});

test("stickers/animations are downloaded; polls, location, contacts and poll answers are handled", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(
      h.msg(-100, 60, "", { sticker: { file_id: "st1", set_name: "meme_pack", emoji: "😂", is_video: false, is_animated: false, file_size: 10 } }),
    );
    assert.match(h.prompts[0].text, /\[вложение sticker: .*sticker_60\.webp/);
    assert.match(h.prompts[0].text, /file_id=st1 set_name=meme_pack emoji=😂\]/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    await h.agent.handleMessage(
      h.msg(-100, 61, "", { animation: { file_id: "an1", file_name: "fun.gif", mime_type: "image/gif", file_size: 20 } }),
    );
    assert.match(h.prompts[1].text, /\[вложение animation: .*fun\.gif/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    await h.agent.handleMessage(
      h.msg(-100, 62, "", { poll: { id: "poll1", question: "Куда идём?", options: [{ text: "В кино" }, { text: "Домой" }], type: "regular" } }),
    );
    assert.equal(h.prompts.length, 3);
    assert.match(h.prompts[2].text, /event="poll"/);
    assert.match(h.prompts[2].text, /\[опрос\] Куда идём\?/);
    assert.match(h.prompts[2].text, /1\. В кино/);
    const pollArchive = h.archive.read({ chatId: -100 });
    assert.ok(pollArchive.some((m) => m.event === "poll"));
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // passive poll_answer update: archived, does not wake the agent
    h.agent.access["-100"].lastUsed = 1;
    await h.agent.handleUpdate({
      poll_answer: { poll_id: "poll1", user: { id: 7, first_name: "Vasya", username: "vasya" }, option_ids: [1] },
    });
    assert.equal(h.prompts.length, 3);
    const pa = h.archive.read({ chatId: -100 }).find((m) => m.direction === "poll_answer");
    assert.ok(pa);
    assert.match(pa!.text!, /option_ids=\[1\]/);

    await h.agent.handleMessage(h.msg(-100, 63, "", { location: { latitude: 55.75, longitude: 37.62 } }));
    assert.match(h.prompts[3].text, /event="location"/);
    assert.match(h.prompts[3].text, /maps\.google\.com/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    await h.agent.handleMessage(h.msg(-100, 64, "", { venue: { title: "Cafe", address: "Main st", location: { latitude: 1, longitude: 2 } } }));
    assert.match(h.prompts[4].text, /event="venue"/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    await h.agent.handleMessage(h.msg(-100, 65, "", { contact: { phone_number: "+7999", first_name: "Ivan", user_id: 42 } }));
    assert.match(h.prompts[5].text, /event="contact"/);
    assert.match(h.prompts[5].text, /\+7999/);
  } finally {
    h.cleanup();
  }
});

test("channel_post and edited_channel_post are handled for approved channels", async () => {
  const h = makeHarness();
  try {
    h.agent.access["-555"] = { chatId: -555, kind: "channel", title: "News", alias: "news", approvedAt: 1, lastUsed: 1 };
    const nowSec = Math.floor(Date.now() / 1000);
    await h.agent.handleUpdate({
      channel_post: { chat: { id: -555, type: "channel", title: "News" }, message_id: 1, date: nowSec, text: "пост в канале" },
    });
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /chat="news"/);
    assert.match(h.prompts[0].text, /пост в канале/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    await h.agent.handleUpdate({
      edited_channel_post: { chat: { id: -555, type: "channel", title: "News" }, message_id: 1, date: nowSec - 10, edit_date: nowSec, text: "исправленный пост" },
    });
    assert.equal(h.prompts.length, 2);
    assert.match(h.prompts[1].text, /event="edited"/);
    assert.match(h.prompts[1].text, /исправленный пост/);
  } finally {
    h.cleanup();
  }
});

test("forum topics: outbound replies carry message_thread_id; history filters by thread", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 70, "в топике", { message_thread_id: 77 }));
    assert.match(h.prompts[0].text, /thread_id=77/);
    const res = await h.agent.toolSend({ to: "origin", text: "ответ в топик" });
    assert.match(res, /work \(chat_id -100\)/);
    const outgoing = h.sent.find((s) => s.text === "ответ в топик" && s.chatId === -100)!;
    assert.equal(outgoing.opts.threadId, 77);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const outEntry = h.archive.read({ chatId: -100, threadId: 77 }).find((m) => m.direction === "out");
    assert.ok(outEntry);
    assert.equal(outEntry!.threadId, 77);
    const text77 = await h.agent.toolHistory({ chat: "work", thread: 77 });
    assert.match(text77, /\[topic=77\]/);
    assert.match(text77, /ответ в топик/);
    const text99 = await h.agent.toolHistory({ chat: "work", thread: 99 });
    assert.match(text99, /пуста/);
  } finally {
    h.cleanup();
  }
});

test("typing indicator is off by default (no sendChatAction typing)", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 79, "без typing", { message_thread_id: 5 }));
    assert.equal(h.agent.activeTurn()?.typingTimer, undefined);
    await h.agent.handleEvent({ type: "session.execution.started", data: { sessionID: "s1" } });
    assert.equal(h.chatActions.filter((a) => a.action === "typing").length, 0);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
  } finally {
    h.cleanup();
  }
});

test("telegram_typing tool sends chat action manually and refreshes with durationMs", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 81, "привет", { message_thread_id: 5 }));
    h.agent.cfg.typingIntervalMs = 1000;
    const res = await h.agent.toolTyping({ to: "origin", thread: 5, durationMs: 1500 });
    assert.match(res, /Chat action typing/);
    assert.match(res, /продлевается/);
    await new Promise((r) => setTimeout(r, 1250));
    const calls = h.chatActions.filter((a) => a.action === "typing" && a.chatId === -100);
    assert.ok(calls.length >= 2, `manual typing calls=${calls.length}`);
    assert.ok(calls.every((c) => c.threadId === 5));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((h.agent as any).manualTyping.size, 0);
    await assert.rejects(() => h.agent.toolTyping({ action: "dance" }), /action: поддерживаются/);
    const single = await h.agent.toolTyping({});
    assert.match(single, /отправлен/);
    assert.doesNotMatch(single, /продлевается/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
  } finally {
    h.cleanup();
  }
});

test("telegram_typing: action allowlist, clamp, thread, origin fallback, send/stop cleanup", async () => {
  const h = makeHarness();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    // origin without an active turn resolves to an approved chat; duration 120 clamps to 1000 ms
    const resNoTurn = await h.agent.toolTyping({ action: "upload_photo", durationMs: 120 });
    assert.match(resNoTurn, /upload_photo/);
    assert.match(resNoTurn, /продлевается 1 с/);
    const first = h.chatActions[h.chatActions.length - 1];
    assert.equal(first.action, "upload_photo");
    assert.equal(first.threadId, undefined);
    assert.equal((h.agent as any).manualTyping.size, 1);
    // deadline timer cleans the entry even when the refresh interval (4000 ms) never fires
    await sleep(1150);
    assert.equal((h.agent as any).manualTyping.size, 0);
    const callsAfterDeadline = h.chatActions.length;

    // upper clamp: 999999 -> 300000 ms
    const maxRes = await h.agent.toolTyping({ to: "work", thread: 7, durationMs: 999999 });
    assert.match(maxRes, /продлевается 300 с/);
    assert.equal(h.chatActions[h.chatActions.length - 1].threadId, 7);
    // same key replaces the previous timers instead of stacking them
    await h.agent.toolTyping({ to: "work", thread: 7, durationMs: 2000 });
    assert.equal((h.agent as any).manualTyping.size, 1);

    // message to another topic does not clear topic 7; message to topic 7 does
    await h.agent.toolSend({ to: "work", thread: 8, text: "other topic" });
    assert.equal((h.agent as any).manualTyping.size, 1);
    await h.agent.toolSend({ to: "work", thread: 7, text: "answer" });
    assert.equal((h.agent as any).manualTyping.size, 0);
    assert.equal(h.chatActions.length, callsAfterDeadline + 2);

    // invalid actions are rejected
    await assert.rejects(() => h.agent.toolTyping({ to: "work", action: "sendMessage" }), /action: поддерживаются/);

    // stop() clears keep-alive timers so no further chat actions are sent
    await h.agent.toolTyping({ to: "work", thread: 9, durationMs: 30000 });
    assert.equal((h.agent as any).manualTyping.size, 1);
    await h.agent.stop();
    assert.equal((h.agent as any).manualTyping.size, 0);
    const before = h.chatActions.length;
    await sleep(60);
    assert.equal(h.chatActions.length, before);
    await assert.rejects(() => h.agent.toolTyping({ to: "work" }), /остановлен/);
  } finally {
    await h.agent.stop().catch(() => undefined);
    h.cleanup();
  }
});

test("typing indicator refreshes during long turn and stops on finish", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.typingIndicator = true;
    h.agent.cfg.typingIntervalMs = 1000;
    await h.agent.handleMessage(h.msg(-100, 80, "долгая задача", { message_thread_id: 5 }));
    const turn = h.agent.activeTurn();
    assert.ok(turn.typingTimer);
    await new Promise((r) => setTimeout(r, 1150));
    const calls = h.chatActions.filter((a) => a.chatId === -100 && a.action === "typing");
    assert.ok(calls.length >= 2, `typing calls=${calls.length}`);
    assert.ok(calls.every((c) => c.threadId === 5));
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(h.agent.activeTurn(), undefined);
    assert.equal(h.agent.turns.size, 0);
  } finally {
    h.cleanup();
  }
});

test("outbound tools: quote/reply, edit, delete, album and voice", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 90, "вопрос", { message_thread_id: 3 }));
    await h.agent.toolSend({ to: "origin", text: "цитирую", replyTo: 90, quote: "вопро" });
    const quoted = h.sent.find((s) => s.text === "цитирую" && s.chatId === -100)!;
    assert.equal(quoted.opts.replyTo, 90);
    assert.equal(quoted.opts.quote, "вопро");
    assert.equal(quoted.opts.threadId, 3);

    const resEdit = await h.agent.toolEdit({ chat: "work", messageId: 1234, text: "**новый**" });
    assert.match(resEdit, /отредактировано/);
    const editCall = h.media.find((m) => m.kind === "edit" && m.messageId === 1234)!;
    assert.ok(editCall);
    assert.equal(editCall.text, "<b>новый</b>");
    assert.equal(editCall.parseMode, "HTML");

    const resDel = await h.agent.toolDelete({ chat: "work", messageId: 1234 });
    assert.match(resDel, /удалено/);
    assert.ok(h.deleted.some((d) => d.chatId === -100 && d.messageId === 1234));

    // album: create 2 temp files
    const a = join(tmpdir(), `tg-a-${process.pid}.jpg`);
    const b = join(tmpdir(), `tg-b-${process.pid}.jpg`);
    writeFileSync(a, Buffer.from([1, 2, 3]));
    writeFileSync(b, Buffer.from([4, 5, 6]));
    try {
      const resAlbum = await h.agent.toolSendFile({ to: "origin", files: [a, b], caption: "альбом", thread: 3 });
      assert.match(resAlbum, /work \(chat_id -100\)/);
      const album = h.media.find((m) => m.kind === "album")!;
      assert.ok(album);
      assert.equal(album.items.length, 2);
      assert.equal(album.threadId, 3);

      const ogg = join(tmpdir(), `tg-v-${process.pid}.ogg`);
      writeFileSync(ogg, Buffer.from([7, 8, 9]));
      try {
        const resVoice = await h.agent.toolSendFile({ to: "origin", path: ogg, voice: true, caption: "голос" });
        assert.match(resVoice, /message_id=/);
        assert.ok(h.media.some((m) => m.kind === "voice" && m.filename === `tg-v-${process.pid}.ogg`));
      } finally {
        try { rmSync(ogg, { force: true }); } catch { /* ignore */ }
      }
    } finally {
      rmSync(a, { force: true });
      rmSync(b, { force: true });
    }
  } finally {
    h.cleanup();
  }
});

test("execution errors go only to the owner private chat in human-readable form", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 95, "задача в группе"));
    assert.equal(h.prompts.length, 1);
    await h.agent.handleEvent({
      type: "session.execution.failed",
      data: {
        sessionID: "s1",
        error: {
          type: "provider.invalid-request",
          message: 'Failed to load model "google/gemma-4-26b-a4b-qat". Error: Failed to load model.',
          status: 400,
          response: { body: '{"error":{"type":"invalid_request_error","message":"SHOULD NOT LEAK BODY"}}' },
        },
      },
    });
    const errMsgs = h.sent.filter((s) => /Ошибка выполнения/.test(s.text));
    assert.equal(errMsgs.length, 1);
    assert.equal(errMsgs[0].chatId, 200); // owner private chat only
    assert.equal(
      errMsgs[0].text,
      '⚠️ Ошибка выполнения\n' +
        'type: provider.invalid-request\n' +
        'message: Failed to load model "google/gemma-4-26b-a4b-qat". Error: Failed to load model.',
    );
    assert.equal(h.sent.some((s) => s.chatId === -100 && /Ошибка выполнения/.test(s.text)), false);
    assert.ok(!errMsgs[0].text.includes("SHOULD NOT LEAK BODY"));
    assert.ok(!errMsgs[0].text.includes("response"));
    assert.equal(h.agent.activeTurn(), undefined);
    // owner private archive contains the error message, group archive does not
    assert.ok(h.archive.read({ chatId: 200 }).some((m) => /Ошибка выполнения/.test(m.text ?? "")));
    assert.equal(h.archive.read({ chatId: -100 }).some((m) => /Ошибка выполнения/.test(m.text ?? "")), false);
  } finally {
    h.cleanup();
  }
});

test("telegram_edit and telegram_delete are logged into archive (edit/delete events)", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 91, "контекст"));
    await h.agent.toolEdit({ chat: "work", messageId: 77, text: "новый текст" });
    await h.agent.toolDelete({ chat: "work", messageId: 77 });
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const hist = h.archive.read({ chatId: -100, limit: 100 });
    const editEvent = hist.find((m) => m.direction === "edit" && m.messageId === 77);
    assert.ok(editEvent, "edit event must be archived");
    assert.equal(editEvent!.chatId, -100);
    assert.equal(editEvent!.text, "новый текст");
    assert.ok(typeof editEvent!.ts === "number" && editEvent!.ts > 0);
    const delEvent = hist.find((m) => m.direction === "delete" && m.messageId === 77);
    assert.ok(delEvent, "delete event must be archived");
    assert.equal(delEvent!.chatId, -100);
    assert.equal(delEvent!.text, undefined);
    const lines = await h.agent.toolHistory({ chat: "work" });
    assert.match(lines, /#77 agent edited: новый текст/);
    assert.match(lines, /#77 agent deleted/);
    const found = await h.agent.toolSearch({ query: "deleted" });
    assert.match(found, /#77 agent deleted/);
  } finally {
    h.cleanup();
  }
});

test("passReactionEmoji option is configurable (and timer checks the configured emoji)", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.passReactionEmoji = "🔥";
    h.agent.cfg.passReactionTtlMs = 25;
    await h.agent.handleMessage(h.msg(-100, 66, "пас кастомно"));
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const forMsg = () => h.reactions.filter((r) => r.chatId === -100 && r.messageId === 66).map((r) => r.emoji);
    assert.deepEqual(forMsg(), ["🤔", "🔥"]);
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(forMsg(), ["🤔", "🔥", ""]); // only the configured reaction is auto-cleared
  } finally {
    h.cleanup();
  }
});

test("telegram_reaction sets reaction, survives finish/pass/stop, logged as agent reaction", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 300, "смешной мем"));
    const res = await h.agent.toolReaction({ emoji: "🤣", messageId: 300 });
    assert.match(res, /🤣.*300.*work/);
    // agent chooses silence: pass must not overwrite the reaction with pass emoji or clear it
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const forMsg = (chatId: number, messageId: number) =>
      h.reactions.filter((r) => r.chatId === chatId && r.messageId === messageId).map((r) => r.emoji);
    assert.deepEqual(forMsg(-100, 300), ["🤔", "🤣"]); // no auto ✍ / "" after
    const hist = h.archive.read({ chatId: -100 });
    const ev = hist.find((m) => m.direction === "reaction" && m.messageId === 300 && m.userName === "agent");
    assert.ok(ev, "agent reaction event archived");
    assert.deepEqual(ev!.reaction, { added: ["🤣"], removed: ["🤔"] });
    const lines = await h.agent.toolHistory({ chat: "work" });
    assert.match(lines, /#300 agent reaction: \+🤣/);
    const found = await h.agent.toolSearch({ query: "agent reaction" });
    assert.match(found, /#300/);

    // reaction on a message in another chat survives plugin stop/reload cleanup
    await h.agent.toolReaction({ emoji: "🔥", chat: "me", messageId: 500 });
    await h.agent.stop();
    assert.deepEqual(forMsg(200, 500), ["🔥"]); // no trailing "" clearing agent reaction
  } finally {
    h.cleanup();
  }
});

test("telegram_reaction with empty emoji removes reaction; validates single emoji", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 301, "ещё мем"));
    await h.agent.toolReaction({ emoji: "🎉", messageId: 301 });
    const res = await h.agent.toolReaction({ emoji: "", messageId: 301 });
    assert.match(res, /снята/);
    const react = h.reactions.filter((r) => r.chatId === -100 && r.messageId === 301).map((r) => r.emoji);
    assert.deepEqual(react.slice(0, 3), ["🤔", "🎉", ""]);
    const evs = h.archive
      .read({ chatId: -100, limit: 100 })
      .filter((m) => m.direction === "reaction" && m.messageId === 301 && m.userName === "agent");
    assert.equal(evs.length, 2);
    assert.deepEqual(evs[0].reaction, { added: ["🎉"], removed: ["🤔"] });
    assert.deepEqual(evs[1].reaction, { added: [], removed: ["🎉"] });
    await assert.rejects(() => h.agent.toolReaction({ emoji: "a b", messageId: 301 }), /single emoji/);
    await assert.rejects(() => h.agent.toolReaction({ emoji: "🤣" } as any), /messageId is required/);
  } finally {
    h.cleanup();
  }
});

test("setupBotInfo registers bot command menu via setMyCommands with Russian descriptions", async () => {
  const h = makeHarness();
  try {
    await h.agent.setupBotInfo();
    assert.equal(h.agent.botId, 777);
    assert.equal(h.agent.botUsername, "mybot");
    const call = h.botCalls.find((c) => c.method === "setMyCommands");
    assert.ok(call, "setMyCommands must be called after getMe");
    const cmds = call!.params.commands as Array<{ command: string; description: string }>;
    assert.deepEqual(cmds.map((c) => c.command), ["start", "help", "new", "sessions", "resume", "chats", "pending"]);
    assert.equal(cmds.find((c) => c.command === "new")!.description, "Пересоздать сессию агента");
    assert.equal(cmds.find((c) => c.command === "sessions")!.description, "Список последних сессий бота");
    assert.equal(cmds.find((c) => c.command === "chats")!.description, "Список одобренных чатов");
    assert.equal(cmds.find((c) => c.command === "pending")!.description, "Заявки на доступ");
    assert.equal(cmds.find((c) => c.command === "help")!.description, "Справка по командам");
    assert.equal(cmds.find((c) => c.command === "start")!.description, "Запустить бота");
  } finally {
    h.cleanup();
  }
});

test("setupBotInfo: setMyCommands/getMe errors are logged but do not throw", async () => {
  const h = makeHarness();
  try {
    h.api.call = async () => {
      throw new Error("api down");
    };
    await h.agent.setupBotInfo(); // must not throw
    assert.equal(h.agent.botUsername, "mybot");
    h.api.getMe = async () => {
      throw new Error("telegram down");
    };
    await h.agent.setupBotInfo(); // must not throw
  } finally {
    h.cleanup();
  }
});

test("telegram_send_file: .webp/.tgs/.webm or sticker=true sends via sendSticker", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 400, "мем"));
    const webp = join(tmpdir(), `tg-meme-${process.pid}.webp`);
    writeFileSync(webp, Buffer.from([1, 2, 3]));
    try {
      const res = await h.agent.toolSendFile({ to: "origin", path: webp, caption: "ignored", thread: 3, replyTo: 400 });
      assert.match(res, /message_id=/);
      const stickerCall = h.media.find((m) => m.kind === "sticker")!;
      assert.ok(stickerCall, "sendSticker must be called");
      assert.equal(stickerCall.chatId, -100);
      assert.equal(stickerCall.spec.filename, `tg-meme-${process.pid}.webp`);
      assert.equal(stickerCall.threadId, 3);
      assert.equal(stickerCall.replyTo, 400);
      const out = h.archive.read({ chatId: -100, limit: 100 }).find((m) => m.direction === "out");
      assert.match(out!.text!, /\[sticker tg-meme-\d+\.webp\]/);
    } finally {
      rmSync(webp, { force: true });
    }
    // explicit sticker=true for a non-sticker extension
    const bin = join(tmpdir(), `tg-stk-${process.pid}.bin`);
    writeFileSync(bin, Buffer.from([4, 5]));
    try {
      await h.agent.toolSendFile({ to: "origin", path: bin, sticker: true });
      assert.equal(h.media.filter((m) => m.kind === "sticker").length, 2);
    } finally {
      rmSync(bin, { force: true });
    }
  } finally {
    h.cleanup();
  }
});

test("telegram_stickers / telegram_sticker: cached pack listing and sending by emoji/index/file_id", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 401, "стикерпак"));
    const list = await h.agent.toolStickers({ name: "meme_pack" });
    assert.match(list, /Пак meme_pack — Meme Pack \(regular\), всего 3/);
    assert.match(list, /1\. 😂 — stk1 \(regular\)/);
    assert.match(list, /2\. 😂 — stk2 \(regular \(video\)\)/);
    assert.match(list, /3\. 🎉 — stk3 \(regular \(animated\)\)/);
    const setCalls = () => h.botCalls.filter((c) => c.method === "getStickerSet").length;
    assert.equal(setCalls(), 1);
    // cached: no second getStickerSet
    await h.agent.toolStickers({ name: "meme_pack" });
    assert.equal(setCalls(), 1);
    // emoji filter
    const filtered = await h.agent.toolStickers({ name: "meme_pack", emoji: "😂" });
    assert.match(filtered, /совпадений по 😂: 2/);
    assert.ok(!filtered.includes("stk3"));
    // refresh bypasses cache
    await h.agent.toolStickers({ name: "meme_pack", refresh: true });
    assert.equal(setCalls(), 2);
    // cached pack summary without name
    const summary = await h.agent.toolStickers({});
    assert.match(summary, /meme_pack — Meme Pack/);
    assert.match(summary, /😂/);
    assert.match(summary, /🎉/);

    // send by setName + emoji (first match)
    const r1 = await h.agent.toolSticker({ to: "origin", setName: "meme_pack", emoji: "😂" });
    assert.match(r1, /стикер 😂.*message_id=/);
    assert.equal(h.media.filter((m) => m.kind === "sticker").at(-1).spec.fileId, "stk1");
    // second match of the same emoji
    await h.agent.toolSticker({ to: "origin", setName: "meme_pack", emoji: "😂", index: 2 });
    assert.equal(h.media.filter((m) => m.kind === "sticker").at(-1).spec.fileId, "stk2");
    // by emoji only
    await h.agent.toolSticker({ to: "origin", setName: "meme_pack", emoji: "🎉" });
    assert.equal(h.media.filter((m) => m.kind === "sticker").at(-1).spec.fileId, "stk3");
    // by explicit file_id with thread/reply
    await h.agent.toolSticker({ to: "origin", sticker: "stk3", thread: 7, replyTo: 401 });
    const last = h.media.filter((m) => m.kind === "sticker").at(-1)!;
    assert.equal(last.spec.fileId, "stk3");
    assert.equal(last.threadId, 7);
    assert.equal(last.replyTo, 401);
    assert.ok(h.archive.read({ chatId: -100, limit: 100 }).some((m) => m.text === "[стикер 🎉]"));
    await assert.rejects(() => h.agent.toolSticker({ to: "origin", setName: "meme_pack", emoji: "🐱" }), /нет стикера/);
    await assert.rejects(() => h.agent.toolSticker({ to: "origin" }), /нужен sticker/);
  } finally {
    h.cleanup();
  }
});

test("bot commands render pretty Markdown->HTML with escaping and hints", async () => {
  const h = makeHarness();
  try {
    h.agent.access["200"].title = "Me *bold* [x]";
    const lastTo = (chatId: number) => h.sent.filter((s) => s.chatId === chatId).at(-1)!;

    await h.agent.handleMessage(h.msg(200, 10, "/help"));
    let m = lastTo(200);
    assert.equal(m.opts.parseMode, "HTML");
    assert.match(m.text, /<b>🤖 Агент в Telegram<\/b>/);
    assert.match(m.text, /<b>Команды<\/b>/);
    assert.match(m.text, /• \/new — пересоздать сессию агента/);
    assert.match(m.text, /<i>Ответы приходят через инструменты агента/);

    await h.agent.handleMessage(h.msg(200, 11, "/start"));
    m = lastTo(200);
    assert.match(m.text, /<b>👋 Привет!<\/b>/);
    assert.match(m.text, /<b>🤖 Агент в Telegram<\/b>/);

    await h.agent.handleMessage(h.msg(200, 12, "/chats"));
    m = lastTo(200);
    assert.match(m.text, /<b>🗂 Одобренные чаты<\/b>/);
    assert.match(m.text, /<i>Всего: 2<\/i>/);
    assert.match(m.text, /• <b>work<\/b> — <i>Work<\/i> · supergroup · id <code>-100<\/code>/);
    assert.match(m.text, /• <b>me<\/b> — <i>Me ·bold· \(x\)<\/i> · private · id <code>200<\/code>/);
    assert.ok(!m.text.includes("<b>bold</b>"), "titles must be escaped/neutralized");
    assert.match(m.text, /\/new — новая сессия · \/pending/);

    await h.agent.handleMessage(h.msg(200, 13, "/pending"));
    m = lastTo(200);
    assert.match(m.text, /<b>🔔 Заявки на доступ<\/b>/);
    assert.match(m.text, /<i>Заявок нет\.<\/i>/);

    // pending request from a new group with markdown chars in title
    await h.agent.handleMessage({
      chat: { id: 301, type: "group", title: "New *Group*" },
      from: { id: 9, is_bot: false, first_name: "G" },
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      text: "hi",
    });
    await h.agent.handleMessage(h.msg(200, 14, "/pending"));
    m = lastTo(200);
    assert.match(m.text, /<i>Ожидают одобрения: 1<\/i>/);
    assert.match(m.text, /• код <code>\d{4}<\/code> — <i>New ·Group·<\/i> · group · id <code>301<\/code>/);
    assert.match(m.text, /<code>\/tg-approve &lt;код&gt;<\/code>/);

    await h.agent.handleMessage(h.msg(200, 15, "/new"));
    const announcement = h.sent.find((s) => /Сессия агента пересоздана/.test(s.text))!;
    assert.ok(announcement);
    assert.match(announcement.text, /<b>🆕 Сессия агента пересоздана<\/b>/);
    assert.match(announcement.text, /<i>Инициатор: Vasya<\/i>/);
    assert.match(announcement.text, /Новая сессия: <code>s\d+<\/code>/);
    assert.match(announcement.text, /<i>Все одобренные чаты теперь работают в новой сессии\.<\/i>/);
  } finally {
    h.cleanup();
  }
});

test("/sessions lists bot sessions and /resume switches back after /new", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(200, 20, "привет"));
    assert.equal(h.agent.sessionID, "s1");
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    await h.agent.handleMessage(h.msg(200, 21, "/sessions"));
    let m = h.sent.filter((s) => s.chatId === 200).at(-1)!;
    assert.match(m.text, /<b>🗂 Сессии бота<\/b>/);
    assert.match(m.text, /<code>s1<\/code> · <i>текущая<\/i>/);
    assert.match(m.text, /\/resume/);

    await h.agent.handleMessage(h.msg(200, 22, "/new"));
    assert.equal(h.agent.sessionID, "s2");
    await h.agent.handleMessage(h.msg(200, 23, "/sessions"));
    m = h.sent.filter((s) => s.chatId === 200).at(-1)!;
    assert.match(m.text, /<code>s2<\/code> · <i>текущая<\/i>/);
    assert.match(m.text, /<code>s1<\/code>/);
    assert.ok(m.text.indexOf("<code>s2</code>") < m.text.indexOf("<code>s1</code>"), "current/newest first");

    // active turn/queue on s2 must be interrupted and cleared on /resume
    await h.agent.handleMessage(h.msg(-100, 24, "задача в s2"));
    await h.agent.handleMessage(h.msg(200, 25, "в очереди"));
    assert.equal(h.agent.turns.has("s2"), true);
    assert.equal(h.agent.queues.has("s2"), true);
    const intBefore = h.interrupts.length;
    await h.agent.handleMessage(h.msg(200, 26, "/resume s1"));
    assert.equal(h.agent.sessionID, "s1");
    assert.ok(h.interrupts.slice(intBefore).includes("s2"));
    assert.equal(h.agent.turns.has("s2"), false);
    assert.equal(h.agent.queues.has("s2"), false);
    assert.equal(h.ctx.storage.map.get("tg.session"), "s1");
    const switched = h.sent.filter((s) => s.chatId === 200).at(-1)!;
    assert.match(switched.text, /<b>🔁 Сессия переключена<\/b>/);
    assert.match(switched.text, /<i>Инициатор: Vasya<\/i>/);
    assert.match(switched.text, /Текущая сессия: <code>s1<\/code>/);
    assert.match(switched.text, /<i>Предыдущая: <code>s2<\/code><\/i>/);

    // next message goes to the resumed session
    await h.agent.handleMessage(h.msg(200, 27, "после возврата"));
    assert.equal(h.prompts.at(-1).sessionID, "s1");
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // bare /resume picks the most recent non-current session (s2)
    await h.agent.handleMessage(h.msg(200, 28, "/resume"));
    assert.equal(h.agent.sessionID, "s2");
  } finally {
    h.cleanup();
  }
});

test("/resume resolves prefixes (with/without ses_), reports ambiguity and not-found", async () => {
  const h = makeHarness();
  try {
    for (const id of ["ses_aaa111", "ses_aaa222", "ses_bbb333"]) h.knownSessions.add(id);
    h.agent.sessionID = "ses_aaa111";
    await h.ctx.storage.set("tg.sessions", [
      { id: "ses_aaa111", createdAt: 1000, lastUsedAt: 3000, title: "Telegram Agent" },
      { id: "ses_aaa222", createdAt: 1000, lastUsedAt: 2000, title: "Telegram Agent" },
      { id: "ses_bbb333", createdAt: 1000, lastUsedAt: 1000, title: "Telegram Agent" },
    ]);

    // ambiguous prefix leaves session untouched
    await h.agent.handleMessage(h.msg(200, 30, "/resume ses_aaa"));
    assert.equal(h.agent.sessionID, "ses_aaa111");
    let m = h.sent.filter((s) => s.chatId === 200).at(-1)!;
    assert.match(m.text, /подходит к нескольким сессиям/);
    assert.match(m.text, /<code>ses_aaa111<\/code>/);
    assert.match(m.text, /<code>ses_aaa222<\/code>/);

    // unique prefix without ses_
    await h.agent.handleMessage(h.msg(200, 31, "/resume bbb"));
    assert.equal(h.agent.sessionID, "ses_bbb333");
    m = h.sent.filter((s) => s.chatId === 200).at(-1)!;
    assert.match(m.text, /Текущая сессия: <code>ses_bbb333<\/code>/);

    // exact id with ses_ prefix
    await h.agent.handleMessage(h.msg(200, 32, "/resume ses_aaa222"));
    assert.equal(h.agent.sessionID, "ses_aaa222");

    // unknown session: warning in chat, session stays
    await h.agent.handleMessage(h.msg(200, 33, "/resume ses_nope"));
    assert.equal(h.agent.sessionID, "ses_aaa222");
    m = h.sent.filter((s) => s.chatId === 200).at(-1)!;
    assert.match(m.text, /⚠️ Сессия <code>ses_nope<\/code> не найдена\./);
  } finally {
    h.cleanup();
  }
});

test("/sessions reads real OpenCode DB (session_v2) filtered by pilot directory/title", async () => {
  const h = makeHarness();
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = join(h.cfg.archiveFile, "..", "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE session_v2 (
      id text PRIMARY KEY, title text, directory text, parent_id text,
      time_created integer NOT NULL, time_updated integer NOT NULL
    )`);
    const ins = db.prepare(
      "INSERT INTO session_v2 (id, title, directory, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const dir = h.ctx.location.directory;
    ins.run("ses_bot_old", "Test Agent", dir, null, 1000, 2000);
    ins.run("ses_bot_new", "Test Agent", dir, null, 1000, 4000);
    ins.run("ses_child", "Test Agent", dir, "ses_bot_new", 1000, 9000);
    ins.run("ses_other", "Other Project", "/elsewhere", null, 1000, 9000);
    ins.run("ses_dir_extra", "Custom title", dir, null, 1000, 3000);
    db.close();
    h.agent.sessionID = "ses_bot_new";
    h.knownSessions.add("ses_bot_new");

    await h.agent.handleMessage(h.msg(200, 40, "/sessions"));
    const m = h.sent.filter((s) => s.chatId === 200).at(-1)!;
    assert.match(m.text, /<code>ses_bot_new<\/code> · <i>текущая<\/i> · <i>Test Agent<\/i>/);
    assert.match(m.text, /<code>ses_dir_extra<\/code>/);
    assert.match(m.text, /<code>ses_bot_old<\/code>/);
    assert.ok(!m.text.includes("ses_child"), "subagent sessions must be excluded");
    assert.ok(!m.text.includes("ses_other"), "other directories/other titles must be excluded");
    assert.ok(m.text.indexOf("ses_bot_new") < m.text.indexOf("ses_dir_extra"));
    assert.ok(m.text.indexOf("ses_dir_extra") < m.text.indexOf("ses_bot_old"));

    // /resume can switch to a session known only from the real DB list
    h.knownSessions.add("ses_bot_old");
    await h.agent.handleMessage(h.msg(200, 41, "/resume bot_old"));
    assert.equal(h.agent.sessionID, "ses_bot_old");
  } finally {
    h.cleanup();
  }
});

test("incoming sticker metadata is present in media-group prompt too (file_id/set/emoji/flags)", async () => {
  const h = makeHarness();
  try {
    const base = { chat: { id: 200, type: "private" }, from: { id: 7, is_bot: false, first_name: "Vasya" }, date: Math.floor(Date.now() / 1000) };
    await h.agent.handleMessage({
      ...base,
      message_id: 501,
      media_group_id: "stickers-1",
      sticker: { file_id: "stkA", set_name: "meme_pack", emoji: "😂", is_animated: false, is_video: false, file_size: 10 },
    });
    await h.agent.handleMessage({
      ...base,
      message_id: 502,
      media_group_id: "stickers-1",
      sticker: { file_id: "stkB", set_name: "vid_pack", emoji: "🎉", is_animated: false, is_video: true, file_size: 20 },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.prompts.length, 1);
    const text = h.prompts[0].text;
    assert.match(text, /file_id=stkA set_name=meme_pack emoji=😂\]/);
    assert.match(text, /file_id=stkB set_name=vid_pack emoji=🎉 is_video=true\]/);
    // agent can remember and resend by file_id later
    await h.agent.toolSticker({ to: "origin", sticker: "stkA" });
    assert.equal(h.media.filter((m) => m.kind === "sticker").at(-1).spec.fileId, "stkA");
  } finally {
    h.cleanup();
  }
});

test("telegram_sticker_preview downloads webp/video/tgs stickers into mediaDir with cache and range", async () => {
  const h = makeHarness();
  try {
    const res = await h.agent.toolStickerPreview({ name: "meme_pack", limit: 3 });
    const dir = join(h.cfg.mediaDir, "stickers", "meme_pack");
    const f1 = join(dir, "01_u1.webp");
    const f2 = join(dir, "02_u2.webm");
    const f3 = join(dir, "03_u3.tgs");
    assert.ok(existsSync(f1), "static sticker .webp saved");
    assert.ok(existsSync(f2), "video sticker .webm saved");
    assert.ok(existsSync(f3), "animated sticker .tgs saved");
    assert.match(res, /1\. 😂 — .*01_u1\.webp \(webp\)/);
    assert.match(res, /2\. 😂 — .*02_u2\.webm \(video \.webm/);
    assert.match(res, /3\. 🎉 — .*03_u3\.tgs \(animated \.tgs/);
    assert.deepEqual(h.api.fileCalls, ["stk1", "stk2", "stk3"]);

    // second call uses cache (no new getFile calls)
    h.api.fileCalls.length = 0;
    const cached = await h.agent.toolStickerPreview({ name: "meme_pack", limit: 3 });
    assert.deepEqual(h.api.fileCalls, []);
    assert.match(cached, /01_u1\.webp.*\[cache\]/);

    // emoji filter + from/limit range (2nd 😂 -> pack index 2)
    h.api.fileCalls.length = 0;
    const filtered = await h.agent.toolStickerPreview({ name: "meme_pack", emoji: "😂", from: 2, limit: 1 });
    assert.match(filtered, /стикеры 2–2 из 2 \(фильтр 😂\)/);
    assert.match(filtered, /2\. 😂 — .*02_u2\.webm/);
    assert.ok(!filtered.includes("01_u1"));
    assert.deepEqual(h.api.fileCalls, []);
  } finally {
    h.cleanup();
  }
});

test("telegram_sticker_preview builds labeled atlas first; separate paths only with separate=true", async () => {
  const h = makeHarness();
  try {
    // valid 1x1 PNG bytes (PIL sniffs content regardless of .webp extension)
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGM8ISfHgA0wYRUdtBIA0MoBFD5jqJkAAAAASUVORK5CYII=",
      "base64",
    );
    h.api.downloadFile = async () => new Uint8Array(png);
    const res = await h.agent.toolStickerPreview({ name: "meme_pack", limit: 2 });
    const firstLine = res.split("\n")[0];
    const m = firstLine.match(/^Атлас: (.+atlas_0001-0002\.png) \(\d+ стикеров, 8 колонок\)/);
    assert.ok(m, `atlas path must be first line, got: ${firstLine}`);
    const atlasPath = m![1];
    assert.ok(atlasPath.startsWith(join(h.cfg.mediaDir, "stickers", "meme_pack")));
    assert.ok(existsSync(atlasPath), "atlas PNG must exist");
    // default (separate=false): individual file path is not listed
    assert.ok(!res.includes("01_u1.webp"), "individual paths hidden when atlas is built");
    assert.match(res, /1\. 😂 — webp/);
    assert.match(res, /2\. 😂 — video \.webm/);
    assert.ok(res.includes("кадр в атласе") || res.includes("пропущен в атласе"));

    // separate=true lists individual files too, atlas still first
    const sep = await h.agent.toolStickerPreview({ name: "meme_pack", limit: 2, separate: true });
    assert.ok(sep.split("\\n")[0].startsWith("Атлас: "));
    assert.ok(sep.includes("01_u1.webp"));
    assert.ok(sep.includes("02_u2.webm"));
  } finally {
    h.cleanup();
  }
});

test("telegram_status reports session, chats, lease/poller, offset, turns/queue, archive/media and options", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "ses_status_1";
    h.agent.offset = 42;
    h.agent.botId = 777;
    h.agent.botUsername = "mybot";
    h.agent.leaseHeld = true;
    h.agent.pollerBeatAt = Date.now() - 2500;
    await h.ctx.storage.set("tg.lease", { owner: h.agent.ownerId, at: Date.now() - 1000 });
    h.agent.turns.set("ses_status_1", {
      sessionID: "ses_status_1",
      origin: { chatId: -100, alias: "work", userId: 7, messageId: 400 },
      explicit: true,
      passed: false,
      startedAt: Date.now() - 5000,
      sent: [],
      reactionMessages: [],
    });
    h.agent.queues.set("ses_status_1", [
      { origin: { chatId: 200, alias: "me", userId: 7, messageId: 401 }, text: "queued" },
    ]);
    h.agent.pending = {
      "301": { chatId: 301, kind: "group", title: "New", code: "1234", requestedAt: 1, cards: [] },
    };
    h.archive.append({ chatId: -100, messageId: 400, ts: 1, direction: "in", text: "hi" });
    mkdirSync(h.cfg.mediaDir, { recursive: true });
    writeFileSync(join(h.cfg.mediaDir, "f.bin"), Buffer.alloc(2048));
    const res = await h.agent.toolStatus();
    assert.match(res, /📊 Telegram agent — состояние \(v0\.1\.0\)/);
    assert.match(res, /Сессия: ses_status_1/);
    assert.match(res, /Бот: @mybot \(id 777\)/);
    assert.match(res, /Чаты: одобрено 2 \(me, work\); заявок: 1/);
    assert.match(res, /Lease: этот инстанс .*активна.*\/ held=да/);
    assert.match(res, /Poller: жив, beat \d+s назад; offset=42/);
    assert.match(res, /Активные ходы: 1/);
    assert.match(res, /• ses_status_1: work\/msg 400 — \d+s, explicit, sent=0/);
    assert.match(res, /Очередь: 1 \(сессий: 1\)/);
    assert.match(res, /• ses_status_1: 1 — me\/msg 401/);
    assert.match(res, /Архив: \d+(\.\d+)? (Б|КБ), записей 1 — /);
    assert.match(res, /Медиа: 2\.0 КБ, файлов 1 — /);
    assert.match(res, /Опции: agent=—, pollTimeoutSec=1, groupPolicy=all/);
  } finally {
    h.cleanup();
  }
});

test("telegram_status survives getMe failure and stale/foreign lease", async () => {
  const h = makeHarness();
  try {
    h.api.getMe = async () => {
      throw new Error("telegram down");
    };
    await h.ctx.storage.set("tg.lease", { owner: "another-owner-xyz", at: Date.now() - 200_000 });
    h.agent.leaseHeld = false;
    const res = await h.agent.toolStatus();
    assert.match(res, /Бот: нет данных; getMe: ошибка — telegram down/);
    assert.match(res, /Lease: another- \(owner another-, age \d+s, ttl осталось 0s, протухла\) \/ held=нет/);
    assert.match(res, /Poller: не активен; offset=0/);
    assert.match(res, /Активные ходы: 0/);
    assert.match(res, /Очередь: 0/);
  } finally {
    h.cleanup();
  }
});

test("telegram_commands: get calls getMyCommands; set re-registers BOT_COMMANDS via setMyCommands; bad action errors", async () => {
  const h = makeHarness();
  try {
    const origCall = h.api.call;
    h.api.call = async (method: string, params: any) => {
      if (method === "getMyCommands") {
        h.botCalls.push({ method, params });
        return [
          { command: "start", description: "Запустить бота" },
          { command: "old", description: "Old command" },
        ];
      }
      return origCall(method, params);
    };
    const got = await h.agent.toolCommands({});
    assert.match(got, /Меню команд \(getMyCommands, 2\):/);
    assert.match(got, /• \/start — Запустить бота/);
    assert.match(got, /• \/old — Old command/);
    assert.equal(h.botCalls.filter((c) => c.method === "getMyCommands").length, 1);

    const set = await h.agent.toolCommands({ action: "set" });
    assert.match(set, /Меню команд обновлено \(setMyCommands, 7\):/);
    assert.match(set, /• \/new — Пересоздать сессию агента/);
    const setCall = h.botCalls.find((c) => c.method === "setMyCommands");
    assert.ok(setCall);
    assert.deepEqual(
      (setCall!.params.commands as any[]).map((c) => c.command),
      ["start", "help", "new", "sessions", "resume", "chats", "pending"],
    );
    const upper = await h.agent.toolCommands({ action: "GET" });
    assert.match(upper, /getMyCommands/);
    await assert.rejects(() => h.agent.toolCommands({ action: "delete" }), /action must be/);
  } finally {
    h.cleanup();
  }
});

test("telegram_commands: empty getMyCommands menu is reported", async () => {
  const h = makeHarness();
  try {
    const res = await h.agent.toolCommands({ action: "get" });
    assert.match(res, /Меню команд \(getMyCommands\): пусто\./);
  } finally {
    h.cleanup();
  }
});

test("telegram_delete: clear permission error and archive unchanged; admin-capable delete archives event", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 700, "сохранить в архиве"));
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const origDelete = h.api.deleteMessage;
    h.api.deleteMessage = async () => {
      throw new TelegramError("deleteMessage", {
        ok: false,
        error_code: 400,
        description: "Bad Request: message can't be deleted",
      });
    };
    await assert.rejects(
      () => h.agent.toolDelete({ chat: "work", messageId: 700 }),
      (e: any) => {
        assert.match(e.message, /Не удалось удалить сообщение 700 в work \(chat_id -100\): deleteMessage: 400 Bad Request: message can't be deleted/);
        assert.match(e.message, /только своё сообщение/);
        assert.match(e.message, /администратор чата с правом удаления/);
        return true;
      },
    );
    const histAfterFail = h.archive.read({ chatId: -100, limit: 100 });
    assert.ok(histAfterFail.some((m) => m.messageId === 700 && m.direction === "in"), "existing archive stays as is");
    assert.equal(histAfterFail.some((m) => m.direction === "delete"), false, "no delete event on failure");

    // with admin rights Telegram permits deleting someone else's message
    h.api.deleteMessage = origDelete;
    const ok = await h.agent.toolDelete({ chat: "work", messageId: 700 });
    assert.match(ok, /Сообщение 700 в work \(chat_id -100\) удалено\./);
    assert.ok(h.deleted.some((d) => d.chatId === -100 && d.messageId === 700));
    assert.ok(h.archive.read({ chatId: -100, limit: 100 }).some((m) => m.messageId === 700 && m.direction === "delete"));
    await assert.rejects(() => h.agent.toolDelete({ chat: "work", messageId: 0 }), /messageId is required/);
  } finally {
    h.cleanup();
  }
});

test("telegram_api: allowlisted read-only calls return JSON, disallowed methods and bad params error", async () => {
  const h = makeHarness();
  try {
    const origCall = h.api.call;
    h.api.call = async (method: string, params: any) => {
      h.botCalls.push({ method, params });
      if (method === "getChat") return { id: params.chat_id, type: "supergroup", title: "Work" };
      if (method === "getMe") return { id: 777, is_bot: true, username: "mybot" };
      return { ok: true, method };
    };
    const allow = [
      "getMe",
      "getChat",
      "getChatMember",
      "getChatMemberCount",
      "getChatAdministrators",
      "getMyCommands",
      "getStickerSet",
      "getFile",
    ];
    for (const method of allow) {
      const res = await h.agent.toolApi({ method, params: { chat_id: -100 } });
      const parsed = JSON.parse(res);
      if (method === "getMe") assert.equal(parsed.username, "mybot");
      else if (method === "getChat") assert.equal(parsed.title, "Work");
      else assert.equal(parsed.ok, true);
    }
    const chatRes = JSON.parse(await h.agent.toolApi({ method: "getChat", params: { chat_id: -100 } }));
    assert.deepEqual(chatRes, { id: -100, type: "supergroup", title: "Work" });
    const lastCall = h.botCalls.at(-1)!;
    assert.equal(lastCall.method, "getChat");
    assert.deepEqual(lastCall.params, { chat_id: -100 });

    const before = h.botCalls.length;
    for (const bad of ["sendMessage", "deleteMessage", "getme", ""]) {
      await assert.rejects(() => h.agent.toolApi({ method: bad }), /не разрешён.*read-only методы/);
    }
    assert.equal(h.botCalls.length, before, "disallowed methods must not call Bot API");
    await assert.rejects(
      () => h.agent.toolApi({ method: "getChat", params: [1, 2] as any }),
      /params must be a JSON object/,
    );
    // defaults to empty params object
    const me = JSON.parse(await h.agent.toolApi({ method: "getMe" }));
    assert.equal(me.username, "mybot");
    assert.ok(origCall);
  } finally {
    h.cleanup();
  }
});

test("telegram_api truncates long JSON result with a clear note", async () => {
  const h = makeHarness();
  try {
    h.api.call = async (method: string, params: any) => {
      h.botCalls.push({ method, params });
      if (method === "getStickerSet") return { name: "pack", stickers: Array.from({ length: 80 }, (_, i) => ({ file_id: `f${i}`, emoji: "😂", is_animated: false })) };
      return {};
    };
    const res = await h.agent.toolApi({ method: "getStickerSet", params: { name: "pack" } });
    assert.ok(res.length > 4000);
    assert.ok(res.includes("… (обрезано: показано 4000 из "));
    assert.ok(res.startsWith("{\n  \"name\": \"pack\""));
    assert.ok(!res.includes('"file_id": "f79"'), "tail must be truncated");
  } finally {
    h.cleanup();
  }
});

test("telegram_reaction rejects unsupported emojis before calling API; accepts allowed with variation selectors", async () => {
  const h = makeHarness();
  try {
    for (const bad of ["😝", "😆", "😂"]) {
      await assert.rejects(
        () => h.agent.toolReaction({ emoji: bad, chat: "work", messageId: 310 }),
        (e: any) => {
          assert.match(e.message, new RegExp(`Реакция "${bad}" не поддерживается Telegram`));
          assert.match(e.message, /Реакция.*Bot API/);
          assert.match(e.message, /🤣/);
          assert.match(e.message, /разрешённые реакции|Разрешённые реакции/);
          return true;
        },
      );
    }
    assert.equal(h.reactions.length, 0, "invalid emoji must not call setReaction");
    assert.equal(h.agent.agentReactionKeys.size, 0);
    assert.equal(h.archive.read({ chatId: -100, limit: 100 }).length, 0);
    // ❤️ / 🕊️ with variation selector normalize to canonical Bot API emojis
    await h.agent.toolReaction({ emoji: "❤️", chat: "work", messageId: 311 });
    await h.agent.toolReaction({ emoji: "🕊️", chat: "work", messageId: 312 });
    assert.ok(h.reactions.some((r) => r.messageId === 311 && r.emoji === "❤"));
    assert.ok(h.reactions.some((r) => r.messageId === 312 && r.emoji === "🕊"));
    // ❤‍🔥 (ZWJ sequence) is allowed as well
    await h.agent.toolReaction({ emoji: "❤‍🔥", chat: "work", messageId: 313 });
    assert.ok(h.reactions.some((r) => r.messageId === 313 && r.emoji === "❤‍🔥"));
    assert.equal(h.agent.agentReactionKeys.size, 3);

    // regression: invalid emoji during an active turn must not leave 🤔 stuck
    await h.agent.handleMessage(h.msg(-100, 314, "стикер с реакцией"));
    await assert.rejects(() => h.agent.toolReaction({ emoji: "😝", messageId: 314 }), /не поддерживается Telegram/);
    assert.equal(h.agent.agentReactionKeys.has("-100:314"), false);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const seq = h.reactions.filter((r) => r.chatId === -100 && r.messageId === 314).map((r) => r.emoji);
    assert.deepEqual(seq, ["🤔", ""]); // status eyes cleared normally
  } finally {
    h.cleanup();
  }
});

test("failed reaction does not take ownership: logs, errors, clears 🤔 as usual on finish", async () => {
  const h = makeHarness();
  try {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: any[]) => warns.push(args.join(" "));
    try {
      await h.agent.handleMessage(h.msg(-100, 320, "мем с реакцией"));
      // status 🤔 succeeded; agent reaction is rejected by Telegram (false)
      h.api.setReaction = async (chatId: number, messageId: number, emoji: string) => {
        h.reactions.push({ chatId, messageId, emoji });
        return emoji !== "🔥";
      };
      await assert.rejects(
        () => h.agent.toolReaction({ emoji: "🔥", messageId: 320 }),
        /Не удалось поставить реакцию 🔥 на сообщении 320 в work \(chat_id -100\).*setMessageReaction/,
      );
      assert.equal(h.agent.agentReactionKeys.has("-100:320"), false);
      assert.equal(h.agent.currentReaction.get("-100:320"), "🤔");
      assert.equal(
        h.archive.read({ chatId: -100, limit: 100 }).some((m) => m.direction === "reaction" && m.userName === "agent"),
        false,
      );
      // finishTurn still clears the status reaction normally (not stuck on 🤔)
      await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
      const seq = h.reactions.filter((r) => r.chatId === -100 && r.messageId === 320).map((r) => r.emoji);
      assert.deepEqual(seq, ["🤔", "🔥", ""]);
      assert.ok(warns.some((w) => /reaction "🔥" was not applied on -100:320/.test(w)));
    } finally {
      console.warn = origWarn;
    }
  } finally {
    h.cleanup();
  }
});

test("TelegramApi.setReaction returns bool and logs setMessageReaction failures", async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => warnings.push(args.join(" "));
  try {
    const makeApi = (body: any) =>
      new TelegramApi("https://api.telegram.org", "123:abc", (async () => ({
        status: 200,
        json: async () => body,
      })) as any);
    const bad = makeApi({ ok: false, error_code: 400, description: "Bad Request: REACTION_INVALID" });
    assert.equal(await bad.setReaction(-100, 330, "😝"), false);
    assert.ok(warnings.some((w) => /setMessageReaction failed for -100:330 \(😝\): setMessageReaction: 400 Bad Request: REACTION_INVALID/.test(w)));
    const good = makeApi({ ok: true, result: true });
    assert.equal(await good.setReaction(-100, 330, "🤣"), true);
    assert.equal(await good.setReaction(-100, 330, ""), true);
  } finally {
    console.warn = origWarn;
  }
});

test("migration service message moves approved access to supergroup, preserves alias/title and logs", async () => {
  const h = makeHarness();
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: any[]) => logs.push(args.join(" "));
  try {
    const oldId = -5300076476;
    const newId = -1005905151819;
    h.agent.access[String(oldId)] = {
      chatId: oldId,
      kind: "group",
      title: "Шизофрения",
      alias: "шизофрения",
      approvedBy: 990787043,
      approvedAt: 100,
      lastUsed: 200,
    };
    await h.agent.handleMessage({
      chat: { id: oldId, type: "group", title: "Шизофрения" },
      from: { id: 7, is_bot: false, first_name: "Vasya" },
      message_id: 900,
      date: Math.floor(Date.now() / 1000),
      migrate_to_chat_id: newId,
    });
    assert.equal(h.agent.access[String(oldId)], undefined, "old access entry removed");
    const moved = h.agent.access[String(newId)];
    assert.ok(moved, "new access entry present");
    assert.equal(moved.chatId, newId);
    assert.equal(moved.alias, "шизофрения");
    assert.equal(moved.title, "Шизофрения");
    assert.equal(moved.kind, "supergroup");
    assert.equal(moved.approvedBy, 990787043);
    assert.equal(h.prompts.length, 0, "migration service message must not wake the agent");
    const stored = (await h.ctx.storage.get("tg.access")) as Record<string, any>;
    assert.ok(stored[String(newId)]);
    assert.equal(stored[String(oldId)], undefined);
    assert.ok(logs.some((l) => l.includes(`chat migrated: ${oldId} -> ${newId}`)), "migration logged");

    // reverse service message (migrate_from_chat_id in the new supergroup) also migrates
    const old2 = -5300076477;
    const new2 = -1005905151820;
    h.agent.access[String(old2)] = {
      chatId: old2,
      kind: "group",
      title: "Backup",
      alias: "backup",
      approvedAt: 1,
      lastUsed: 2,
    };
    await h.agent.handleMessage({
      chat: { id: new2, type: "supergroup", title: "Backup" },
      message_id: 2,
      date: Math.floor(Date.now() / 1000),
      migrate_from_chat_id: old2,
    });
    assert.equal(h.agent.access[String(old2)], undefined);
    assert.equal(h.agent.access[String(new2)]?.alias, "backup");
    assert.equal(h.agent.access[String(new2)]?.kind, "supergroup");
  } finally {
    console.log = origLog;
    h.cleanup();
  }
});

test("migration service message cleans old pending + cards and re-requests access in the new supergroup", async () => {
  const h = makeHarness();
  try {
    const oldId = -5300076480;
    const newId = -1005905151830;
    h.agent.pending[String(oldId)] = {
      chatId: oldId,
      kind: "group",
      title: "Pending Group",
      code: "4321",
      requestedAt: 1,
      cards: [{ chatId: 200, messageId: 900 }],
    };
    await h.agent.handleMessage({
      chat: { id: oldId, type: "group", title: "Pending Group" },
      from: { id: 7, is_bot: false, first_name: "Vasya" },
      message_id: 901,
      date: Math.floor(Date.now() / 1000),
      migrate_to_chat_id: newId,
    });
    assert.equal(h.agent.pending[String(oldId)], undefined, "old pending removed");
    assert.ok(h.deleted.some((d) => d.chatId === 200 && d.messageId === 900), "old pending card deleted");
    const migratedPending = h.agent.pending[String(newId)];
    assert.ok(migratedPending, "new pending access request created");
    assert.equal(migratedPending.chatId, newId);
    assert.equal(migratedPending.kind, "supergroup");
    assert.equal(migratedPending.title, "Pending Group");
    assert.notEqual(migratedPending.code, "4321");
    assert.ok(h.sent.some((m) => m.chatId === newId && /Заявка на доступ/.test(m.text)));
    assert.equal(h.prompts.length, 0);
  } finally {
    h.cleanup();
  }
});

test("send errors 'upgraded to a supergroup' migrate access and retry sendSticker/sendMessage on new chat id", async () => {
  const h = makeHarness();
  try {
    // 1) sendSticker migration
    const oldA = -5300076476;
    const newA = -1005905151819;
    h.agent.access[String(oldA)] = {
      chatId: oldA,
      kind: "group",
      title: "Legacy Sticker",
      alias: "legacy_sticker",
      approvedAt: 1,
      lastUsed: 2,
    };
    const origSticker = h.api.sendSticker;
    let stickerFailedOld = false;
    h.api.sendSticker = async (chatId: number, spec: any, threadId?: number, replyTo?: number) => {
      if (chatId === oldA) {
        stickerFailedOld = true;
        throw new TelegramError("sendSticker", {
          ok: false,
          error_code: 400,
          description: "Bad Request: group chat was upgraded to a supergroup chat",
          parameters: { migrate_to_chat_id: newA },
        });
      }
      return origSticker(chatId, spec, threadId, replyTo);
    };
    const resSticker = await h.agent.toolSticker({ to: "legacy_sticker", sticker: "stk_retry" });
    assert.ok(stickerFailedOld);
    assert.match(resSticker, new RegExp(`legacy_sticker \\(chat_id ${newA}\\) message_id=`));
    const stickerCall = h.media.filter((m) => m.kind === "sticker").at(-1)!;
    assert.equal(stickerCall.chatId, newA);
    assert.equal(stickerCall.spec.fileId, "stk_retry");
    assert.equal(h.agent.access[String(oldA)], undefined);
    assert.equal(h.agent.access[String(newA)]?.alias, "legacy_sticker");
    assert.equal(h.agent.access[String(newA)]?.title, "Legacy Sticker");
    assert.equal(h.agent.access[String(newA)]?.kind, "supergroup");
    assert.ok(h.archive.read({ chatId: newA, limit: 100 }).some((m) => m.direction === "out" && m.text === "[стикер]"));

    // 2) sendMessage migration (HTML path retried on new id)
    const oldB = -5300076477;
    const newB = -1005905151820;
    h.agent.access[String(oldB)] = {
      chatId: oldB,
      kind: "group",
      title: "Legacy Text",
      alias: "legacy_text",
      approvedAt: 1,
      lastUsed: 2,
    };
    const origSend = h.api.sendMessage;
    let messageFailedOld = false;
    h.api.sendMessage = async (chatId: number, text: string, opts?: any) => {
      if (chatId === oldB) {
        messageFailedOld = true;
        throw new TelegramError("sendMessage", {
          ok: false,
          error_code: 400,
          description: "Bad Request: group chat was upgraded to a supergroup chat",
          parameters: { migrate_to_chat_id: newB },
        });
      }
      return origSend(chatId, text, opts);
    };
    const resText = await h.agent.toolSend({ to: "legacy_text", text: "**привет**" });
    assert.ok(messageFailedOld);
    assert.match(resText, new RegExp(`legacy_text \\(chat_id ${newB}\\) message_id=`));
    const sentCall = h.sent.filter((m) => m.chatId === newB).at(-1)!;
    assert.equal(sentCall.text, "<b>привет</b>");
    assert.equal(h.agent.access[String(oldB)], undefined);
    assert.equal(h.agent.access[String(newB)]?.alias, "legacy_text");
    assert.equal(h.agent.access[String(newB)]?.kind, "supergroup");
    assert.ok(h.archive.read({ chatId: newB, limit: 100 }).some((m) => m.direction === "out" && m.text === "**привет**"));
  } finally {
    h.cleanup();
  }
});

test("status reactions are configurable (working/queued/error/pass) across turn, error, queue, pass and cleanup", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.reactions = { working: "😍", queued: "🥴", error: "💩" };
    h.agent.cfg.passReactionEmoji = "🔥";
    h.agent.cfg.passReactionTtlMs = 30;
    const forMsg = (chatId: number, messageId: number) =>
      h.reactions.filter((r) => r.chatId === chatId && r.messageId === messageId).map((r) => r.emoji);

    await h.agent.handleMessage(h.msg(-100, 710, "active"));
    await h.agent.handleMessage(h.msg(200, 711, "queued")); // different chat while turn is active
    assert.deepEqual(forMsg(-100, 710), ["😍"]);
    assert.deepEqual(forMsg(200, 711), ["🥴"]);

    // error finish uses configured error reaction; queued message then starts with working reaction
    await h.agent.handleEvent({ type: "session.execution.failed", data: { sessionID: "s1", error: "boom" } });
    assert.deepEqual(forMsg(-100, 710), ["😍", "💩"]);
    assert.deepEqual(forMsg(200, 711), ["🥴", "😍"]);

    // pass uses passReactionEmoji and auto-clears after passReactionTtlMs
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.deepEqual(forMsg(200, 711), ["🥴", "😍", "🔥"]);
    await new Promise((r) => setTimeout(r, 65));
    assert.deepEqual(forMsg(200, 711), ["🥴", "😍", "🔥", ""]);
  } finally {
    h.cleanup();
  }
});

test("stop cleanup clears configured working/queued status reactions", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.reactions = { working: "😍", queued: "🥴", error: "💩" };
    await h.agent.handleMessage(h.msg(-100, 721, "active"));
    await h.agent.handleMessage(h.msg(200, 722, "queued"));
    await h.agent.stop();
    const forMsg = (chatId: number, messageId: number) =>
      h.reactions.filter((r) => r.chatId === chatId && r.messageId === messageId).map((r) => r.emoji);
    assert.deepEqual(forMsg(-100, 721), ["😍", ""]);
    assert.deepEqual(forMsg(200, 722), ["🥴", ""]);
  } finally {
    h.cleanup();
  }
});

function tgRes(status: number, body: any, headers: Record<string, string> = {}, statusText = "") {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    statusText,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null },
    json: async () => body,
  } as any;
}

test("TelegramApi.call retries 429 (parameters.retry_after and Retry-After) for write methods", async () => {
  let t = 0;
  const sleeps: number[] = [];
  const calls: Array<{ url: string; t: number }> = [];
  const responses = [
    tgRes(429, { ok: false, error_code: 429, description: "Too Many Requests: retry after 2", parameters: { retry_after: 2 } }),
    tgRes(429, { ok: false, error_code: 429, description: "Too Many Requests" }, { "Retry-After": "3" }),
    tgRes(200, { ok: true, result: { message_id: 55 } }),
  ];
  const api = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async (url: string) => {
      calls.push({ url, t });
      return responses.shift()!;
    }) as any,
    {
      maxAttempts: 4,
      maxRetryWaitMs: 10_000,
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
      rateLimit: false,
    },
  );
  const res = await api.sendMessage(-100, "hi");
  assert.deepEqual(res, { message_id: 55 });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => /sendMessage$/.test(c.url)));
  assert.deepEqual(sleeps, [2000, 3000]);

  // retry_after is capped by maxRetryWaitMs and attempts are bounded
  let t2 = 0;
  const sleeps2: number[] = [];
  let n2 = 0;
  const api2 = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async () => {
      n2++;
      return tgRes(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 10 } });
    }) as any,
    {
      maxAttempts: 3,
      maxRetryWaitMs: 1500,
      now: () => t2,
      sleep: async (ms: number) => {
        sleeps2.push(ms);
        t2 += ms;
      },
      rateLimit: false,
    },
  );
  await assert.rejects(() => api2.sendMessage(1, "x"), /Too Many Requests/);
  assert.equal(n2, 3);
  assert.deepEqual(sleeps2, [1500, 1500]);
});

test("TelegramApi.call backs off on 5xx/network errors but does not retry timed-out write methods", async () => {
  // 5xx: non-JSON + JSON 502 -> success, with exponential backoff (base 10ms)
  let t = 0;
  const sleeps: number[] = [];
  const seq = [
    tgRes(502, null, {}, "Bad Gateway"),
    tgRes(503, { ok: false, error_code: 503, description: "Service Unavailable" }),
    tgRes(200, { ok: true, result: true }),
  ];
  // res.json() for first response throws
  (seq[0] as any).json = async () => {
    throw new Error("not json");
  };
  const api = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async () => seq.shift()!) as any,
    {
      maxAttempts: 4,
      retryBackoffMs: 10,
      maxRetryWaitMs: 1000,
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
      rateLimit: false,
    },
  );
  assert.equal(await api.editMessageText(1, 2, "ok"), undefined);
  assert.deepEqual(sleeps, [10, 20]);

  // timeout on a write method: single attempt only
  let writeCalls = 0;
  const timeoutErr = Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
  const apiWrite = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async () => {
      writeCalls++;
      throw timeoutErr;
    }) as any,
    { maxAttempts: 3, retryBackoffMs: 1, sleep: async () => {}, rateLimit: false },
  );
  await assert.rejects(() => apiWrite.sendMessage(1, "x"), /timed out/);
  assert.equal(writeCalls, 1);

  // timeout on a read method (getMe) is retried; plain network errors retry even for writes
  let readCalls = 0;
  const apiRead = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async () => {
      readCalls++;
      throw timeoutErr;
    }) as any,
    { maxAttempts: 3, retryBackoffMs: 1, sleep: async () => {}, rateLimit: false },
  );
  await assert.rejects(() => apiRead.getMe(), /timed out/);
  assert.equal(readCalls, 3);

  let netWriteCalls = 0;
  const netErr = Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
  const apiNet = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async () => {
      netWriteCalls++;
      throw netErr;
    }) as any,
    { maxAttempts: 2, retryBackoffMs: 1, sleep: async () => {}, rateLimit: false },
  );
  await assert.rejects(() => apiNet.sendMessage(1, "x"), /ECONNRESET/);
  assert.equal(netWriteCalls, 2);
});

test("TelegramApi pacer enforces 1 msg/sec per chat, 20/min per group, 30/sec global", async () => {
  let t = 0;
  const sleeps: number[] = [];
  const callTimes: number[] = [];
  const makeApi = () =>
    new TelegramApi(
      "https://api.telegram.org",
      "123:abc",
      (async () => {
        callTimes.push(t);
        return tgRes(200, { ok: true, result: { message_id: 1 } });
      }) as any,
      {
        now: () => t,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          t += ms;
        },
        rateLimit: {},
      },
    );

  // per-chat ~1/sec
  let api = makeApi();
  t = 0;
  callTimes.length = 0;
  sleeps.length = 0;
  await Promise.all([api.sendMessage(200, "a"), api.sendMessage(200, "b"), api.sendMessage(200, "c")]);
  assert.deepEqual(callTimes, [0, 1000, 2000]);

  // per-group ~20/min (one every 3s)
  api = makeApi();
  t = 0;
  callTimes.length = 0;
  sleeps.length = 0;
  await Promise.all([api.sendMessage(-100, "a"), api.sendMessage(-100, "b")]);
  assert.deepEqual(callTimes, [0, 3000]);
  assert.ok(sleeps.includes(3000));

  // global ~30/sec across different chats
  api = makeApi();
  t = 0;
  callTimes.length = 0;
  sleeps.length = 0;
  await Promise.all(Array.from({ length: 31 }, (_, i) => api.sendMessage(1000 + i, `m${i}`)));
  assert.equal(callTimes.length, 31);
  assert.ok(callTimes[30] >= 1000 && callTimes[30] < 1200, `31st call at ${callTimes[30]}ms`);
  assert.ok(callTimes[29] < 1000, "30 calls fit into the first second");
});

test("message debounce combines consecutive messages in a chat into one prompt; commands bypass", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.messageDebounceMs = 40;
    await h.agent.handleMessage(h.msg(200, 901, "первое"));
    await h.agent.handleMessage(h.msg(200, 902, "второе"));
    await h.agent.handleMessage(h.msg(200, 903, "третье"));
    assert.equal(h.prompts.length, 0, "must wait for debounce window");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /первое\nвторое\nтретье/);
    assert.match(h.prompts[0].text, /msg_id=903/, "origin uses the last message");
    assert.equal(h.archive.read({ chatId: 200, limit: 100 }).filter((x) => x.direction === "in").length, 3);

    // built-in command is answered immediately, not debounced
    const before = h.sent.length;
    await h.agent.handleMessage(h.msg(200, 904, "/help"));
    assert.ok(h.sent.length > before);
    assert.match(h.sent.at(-1)!.text, /Агент в Telegram/);
    assert.equal(h.prompts.length, 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h.prompts.length, 1, "command must not become an agent prompt");

    // media group is not debounced into this path (uses flushMediaGroup) — skip here, covered elsewhere
  } finally {
    await h.agent.stop();
    h.cleanup();
  }
});

test("message debounce addressed: any message addressed (not only last) triggers in groupPolicy=addressed", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.messageDebounceMs = 30;
    h.agent.cfg.groupPolicy = "addressed";
    h.agent.botUsername = "mybot";
    const base = {
      chat: { id: -100, type: "supergroup", title: "Work" },
      from: { id: 7, is_bot: false, first_name: "Vasya" },
      date: Math.floor(Date.now() / 1000),
    };
    // first addressed (mention), last not addressed -> any-addressed wins
    await h.agent.handleMessage({
      ...base,
      message_id: 911,
      text: "@mybot проверь",
      entities: [{ type: "mention", offset: 0, length: 6 }],
    });
    await h.agent.handleMessage({ ...base, message_id: 912, text: "и ещё деталь" });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(h.prompts.length, 1);
    assert.match(h.prompts[0].text, /@mybot проверь\nи ещё деталь/);
    assert.match(h.prompts[0].text, /addressed="yes"/);

    // neither message addressed -> no trigger; archived only
    await h.agent.handleMessage({ ...base, message_id: 913, text: "просто болтаю" });
    await h.agent.handleMessage({ ...base, message_id: 914, text: "без упоминаний" });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(h.prompts.length, 1);
  } finally {
    await h.agent.stop();
    h.cleanup();
  }
});

test("message debounce can be disabled with messageDebounceMs=0 and flushes before /command", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.messageDebounceMs = 0;
    await h.agent.handleMessage(h.msg(200, 921, "сразу"));
    assert.equal(h.prompts.length, 1, "disabled debounce triggers immediately");

    h.agent.cfg.messageDebounceMs = 50;
    await h.agent.handleMessage(h.msg(200, 922, "до команды"));
    await h.agent.handleMessage(h.msg(200, 923, "/help"));
    assert.equal(h.prompts.length, 2, "pending buffer flushed before built-in command");
    assert.match(h.prompts[1].text, /до команды/);
    assert.ok(h.sent.some((x) => /Агент в Telegram/.test(x.text)));
  } finally {
    await h.agent.stop();
    h.cleanup();
  }
});

test("telegram_ask single: inline buttons with one-time token, resolves answer, removes keyboard, archives", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 950, "запрос"));
    const p = h.agent.toolAsk({
      text: "Выбери **вариант**",
      options: ["Альфа", "Бета", "Гамма"],
      timeoutSec: 5,
    });
    await new Promise((r) => setTimeout(r, 0));
    const askMsg = h.sent.find((x) => x.opts?.keyboard)!;
    assert.ok(askMsg, "ask message with keyboard sent");
    assert.equal(askMsg.chatId, -100);
    assert.match(askMsg.text, /<b>вариант<\/b>/);
    const kb = askMsg.opts.keyboard;
    assert.equal(kb.length, 3);
    assert.deepEqual(kb.map((row: any[]) => row[0].text), ["Альфа", "Бета", "Гамма"]);
    const data = kb[1][0].callback_data as string;
    assert.match(data, /^q:[A-Za-z0-9_-]+:1$/);
    const token = data.split(":")[1];
    assert.ok(h.agent.pendingAsks.has(token));

    await h.agent.handleUpdate({
      callback_query: {
        id: "cb1",
        from: { id: 7, first_name: "Vasya", username: "vasya" },
        message: { chat: { id: -100, type: "supergroup" }, message_id: askMsg.messageId },
        data,
      },
    });
    const res = await p;
    assert.match(res, /Пользователь выбрал: Бета/);
    assert.equal(h.agent.pendingAsks.size, 0);
    const edit = h.editKeyboards.filter((e) => e.chatId === -100 && e.messageId === askMsg.messageId).at(-1)!;
    assert.deepEqual(edit.keyboard, [], "buttons removed after answer");
    assert.match(h.edits.at(-1)!.text, /Пользователь выбрал: Бета/);
    assert.ok(h.callbacks.some((c) => c === "cb1:Выбрано: Бета"));
    const hist = h.archive.read({ chatId: -100, limit: 100 });
    assert.ok(hist.some((m) => m.direction === "out" && m.event === "ask" && /Выбери/.test(m.text ?? "")));
    const ans = hist.find((m) => m.direction === "ask");
    assert.ok(ans);
    assert.match(ans!.text ?? "", /Бета/);
    assert.equal(ans!.userName, "Vasya (@vasya)");
    const histText = String(await h.agent.toolHistory({ chat: "work" }));
    assert.match(histText.split("\n").find((l: string) => l.includes(" ask: ")) ?? "", /Vasya.*ask: selected: Бета/);

    // one-time token: second click is stale and changes nothing
    h.callbacks.length = 0;
    await h.agent.handleUpdate({
      callback_query: {
        id: "cb2",
        from: { id: 7, first_name: "Vasya" },
        message: { chat: { id: -100, type: "supergroup" }, message_id: askMsg.messageId },
        data,
      },
    });
    assert.ok(h.callbacks.some((c) => /Устарело/.test(c)));
  } finally {
    await h.agent.stop();
    h.cleanup();
  }
});

test("telegram_ask multiple: toggles several options and resolves with Готово; archived selection", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(200, 951, "выбор"));
    const p = h.agent.toolAsk({
      text: "Что берём?",
      options: ["A", "B", "C"],
      multiple: true,
      timeoutSec: 5,
    });
    await new Promise((r) => setTimeout(r, 0));
    const askMsg = h.sent.find((x) => x.opts?.keyboard)!;
    const kb = askMsg.opts.keyboard;
    assert.equal(kb.length, 4); // 3 options + done/cancel
    const token = String(kb[0][0].callback_data).split(":")[1];
    const click = async (action: string, id: string) => {
      await h.agent.handleUpdate({
        callback_query: {
          id,
          from: { id: 7, first_name: "Vasya" },
          message: { chat: { id: 200, type: "private" }, message_id: askMsg.messageId },
          data: `q:${token}:${action}`,
        },
      });
    };
    await click("0", "m1");
    await click("2", "m2");
    // toggling updates the keyboard with checkmarks, not settled yet
    assert.ok(h.agent.pendingAsks.has(token));
    const midEdit = h.editKeyboards.filter((e) => e.messageId === askMsg.messageId).at(-1)!;
    assert.equal(midEdit.keyboard[0][0].text, "✅ A");
    assert.equal(midEdit.keyboard[2][0].text, "✅ C");

    await click("done", "m3");
    const res = await p;
    assert.match(res, /Пользователь выбрал: A, C/);
    assert.ok(!res.includes("B"));
    assert.equal(h.agent.pendingAsks.size, 0);
    const finalEdit = h.editKeyboards.filter((e) => e.messageId === askMsg.messageId).at(-1)!;
    assert.deepEqual(finalEdit.keyboard, []);
    const ans = h.archive.read({ chatId: 200, limit: 100 }).find((m) => m.direction === "ask")!;
    assert.match(ans.text ?? "", /selected: A, C/);
  } finally {
    await h.agent.stop();
    h.cleanup();
  }
});

test("telegram_ask timeout: resolves with timeout text, removes buttons, archives timeout; validates input", async () => {
  const h = makeHarness();
  try {
    const p = h.agent.toolAsk({ text: "Ответишь?", options: ["Да", "Нет"], to: "me", timeoutSec: 0.03 });
    const res = await p;
    assert.match(res, /Пользователь не ответил \(таймаут 0\.03 с\)/);
    assert.equal(h.agent.pendingAsks.size, 0);
    const askMsg = h.sent.find((x) => /Ответишь/.test(x.text))!;
    const edit = h.editKeyboards.filter((e) => e.chatId === 200 && e.messageId === askMsg.messageId).at(-1)!;
    assert.deepEqual(edit.keyboard, []);
    assert.match(h.edits.at(-1)!.text, /таймаут 0\.03 с/);
    const ans = h.archive.read({ chatId: 200, limit: 100 }).find((m) => m.direction === "ask")!;
    assert.equal(ans.text, "timeout");

    await assert.rejects(() => h.agent.toolAsk({ text: "", options: ["A"] }), /text is required/);
    await assert.rejects(() => h.agent.toolAsk({ text: "q", options: [] }), /at least one option/);
    await assert.rejects(() => h.agent.toolAsk({ text: "q", options: "A" as any }), /non-empty array/);
    await assert.rejects(() => h.agent.toolAsk({ text: "q", options: ["A", " "], timeoutSec: 1 }), /empty values/);
  } finally {
    await h.agent.stop();
    h.cleanup();
  }
});

test("telegram_ask stop settles pending ask and clears timer", async () => {
  const h = makeHarness();
  try {
    const p = h.agent.toolAsk({ text: "Ждём", options: ["A"], to: "me", timeoutSec: 5 });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(h.agent.pendingAsks.size, 1);
    await h.agent.stop();
    const res = await p;
    assert.match(res, /Плагин остановлен/);
    assert.equal(h.agent.pendingAsks.size, 0);
    const askMsg = h.sent.find((x) => /Ждём/.test(x.text))!;
    assert.ok(askMsg);
    const edit = h.editKeyboards.filter((e) => e.chatId === 200 && e.messageId === askMsg.messageId).at(-1);
    assert.deepEqual(edit?.keyboard, [], "stop must remove inline buttons");
  } finally {
    h.cleanup();
  }
});

test("telegram_since returns new messages after per-chat KV cursor, advances it, supports afterMessageId override", async () => {
  const h = makeHarness();
  try {
    for (const [chatId, id, text] of [
      [-100, 10, "старое"],
      [-100, 11, "ещё"],
      [-100, 12, "последнее"],
      [200, 20, "личка"],
    ] as Array<[number, number, string]>) {
      h.archive.append({ chatId, messageId: id, ts: id, direction: "in", userName: "Vasya", text });
    }
    let res = await h.agent.toolSince({ chat: "work" });
    assert.match(res, /Новые сообщения work \(chat_id -100\) после #0:/);
    assert.match(res, /#10.*старое/);
    assert.match(res, /#12.*последнее/);
    assert.ok(!res.includes("личка"));
    assert.equal((h.ctx.storage.map.get("tg.since") as any)["-100"], 12);

    // no new messages: cursor stays
    res = await h.agent.toolSince({ chat: "work" });
    assert.match(res, /после #12 нет/);
    assert.equal((h.ctx.storage.map.get("tg.since") as any)["-100"], 12);

    // new message arrives -> only it; OUT/event entries with newer message ids included too
    h.archive.append({ chatId: -100, messageId: 13, ts: 13, direction: "in", userId: 7, userName: "Vasya", text: "новое" });
    h.archive.append({ chatId: -100, messageId: 13, ts: 14, direction: "edit", userId: 7, userName: "Vasya", text: "новое (edited)" });
    res = await h.agent.toolSince({ chat: "work" });
    assert.match(res, /после #12:/);
    assert.match(res, /новое/);
    assert.ok(!res.includes("старое"));
    assert.equal((h.ctx.storage.map.get("tg.since") as any)["-100"], 13);

    // explicit afterMessageId overrides reading from cursor, but does not rewind it
    h.archive.append({ chatId: -100, messageId: 14, ts: 15, direction: "out", userName: "agent", text: "ответ" });
    res = await h.agent.toolSince({ chat: "work", afterMessageId: 12 });
    assert.match(res, /после #12:/);
    assert.match(res, /новое/);
    assert.match(res, /ответ/);
    assert.ok(!res.includes("старое"));
    assert.equal((h.ctx.storage.map.get("tg.since") as any)["-100"], 14);

    // separate cursor for another chat; first view returns its archive
    res = await h.agent.toolSince({ chat: "me" });
    assert.match(res, /личка/);
    assert.equal((h.ctx.storage.map.get("tg.since") as any)["200"], 20);
    assert.equal((h.ctx.storage.map.get("tg.since") as any)["-100"], 14);
  } finally {
    h.cleanup();
  }
});

test("telegram_context returns neighbor window and quotes the target message", async () => {
  const h = makeHarness();
  try {
    for (let id = 10; id <= 17; id++) {
      h.archive.append({
        chatId: -100,
        messageId: id,
        ts: id,
        direction: id % 2 === 0 ? "out" : "in",
        userName: id % 2 === 0 ? "agent" : "Vasya",
        text: `сообщение ${id}`,
      });
    }
    const res = await h.agent.toolContext({ chat: "work", messageId: 13, before: 2, after: 1 });
    assert.match(res, /Контекст work \(chat_id -100\) вокруг #13:/);
    assert.match(res, /#11.*сообщение 11/);
    assert.match(res, /#12.*сообщение 12/);
    assert.match(res, /#13.*сообщение 13/);
    assert.match(res, /^> сообщение 13$/m, "target quoted");
    assert.match(res, /#14.*сообщение 14/);
    assert.ok(!res.includes("сообщение 10"), "outside before window");
    assert.ok(!res.includes("сообщение 15"), "outside after window");

    const edge = await h.agent.toolContext({ chat: "work", messageId: 10, before: 5, after: 0 });
    assert.match(edge, /^> сообщение 10$/m);
    assert.ok(!edge.includes("сообщение 11"));
    await assert.rejects(() => h.agent.toolContext({ chat: "work", messageId: 999 }), /не найдено в архиве/);
    await assert.rejects(() => h.agent.toolContext({ chat: "work" } as any), /messageId is required/);
  } finally {
    h.cleanup();
  }
});

test("telegram_history supports from/since/until/sort/limit filters", async () => {
  const h = makeHarness();
  try {
    const day = (d: number, hour = 12) => Date.UTC(2026, 0, d, hour, 0, 0);
    h.archive.append({ chatId: -100, messageId: 1, ts: day(1), direction: "in", userId: 7, userName: "Vasya (@vasya)", text: "привет мир" });
    h.archive.append({ chatId: -100, messageId: 2, ts: day(2), direction: "out", text: "ответ агента" });
    h.archive.append({ chatId: -100, messageId: 3, ts: day(3), direction: "in", userId: 8, userName: "Petya (@petya)", text: "привет снова" });
    h.archive.append({ chatId: -100, messageId: 4, ts: day(4), direction: "in", userId: 7, userName: "Vasya (@vasya)", text: "финальное" });
    h.archive.append({ chatId: 200, messageId: 5, ts: day(4), direction: "in", userId: 7, userName: "Vasya (@vasya)", text: "личное" });

    let res = await h.agent.toolHistory({ chat: "work", from: "vasya" });
    assert.match(res, /#1.*привет мир/);
    assert.match(res, /#4.*финальное/);
    assert.ok(!res.includes("#3") && !res.includes("#2") && !res.includes("личное"));

    res = await h.agent.toolHistory({ chat: "work", from: "@petya" });
    assert.match(res, /#3.*привет снова/);
    assert.ok(!res.includes("#1"));
    res = await h.agent.toolHistory({ chat: "work", from: "8" });
    assert.match(res, /#3/);
    assert.ok(!res.includes("#1"));
    res = await h.agent.toolHistory({ chat: "work", from: "agent" });
    assert.match(res, /#2.*ответ агента/);
    assert.ok(!res.includes("#1"));

    res = await h.agent.toolHistory({ chat: "work", since: "2026-01-02", until: "2026-01-03" });
    assert.match(res, /#2/);
    assert.match(res, /#3/);
    assert.ok(!res.includes("#1") && !res.includes("#4"));
    // until date includes the whole day
    res = await h.agent.toolHistory({ chat: "work", since: "2026-01-04", until: "2026-01-04" });
    assert.match(res, /#4/);
    assert.ok(!res.includes("#3"));

    // numeric Unix seconds / ms and explicit sort
    res = await h.agent.toolHistory({ chat: "work", since: day(2) / 1000, until: day(4) });
    assert.match(res, /#2/);
    assert.match(res, /#4/);
    assert.ok(!res.includes("#1"));
    res = await h.agent.toolHistory({ chat: "work", limit: 2, sort: "desc" });
    const i4 = res.indexOf("#4");
    const i3 = res.indexOf("#3");
    assert.ok(i4 >= 0 && i3 > i4, "desc: newest first");
    assert.ok(!res.includes("#2"));
    await assert.rejects(() => h.agent.toolHistory({ chat: "work", since: "nope" }), /invalid date/);
    await assert.rejects(() => h.agent.toolHistory({ chat: "work", sort: "sideways" }), /sort must be/);
  } finally {
    h.cleanup();
  }
});

test("telegram_search supports from/since/until/sort and long outputs are truncated with …ещё N", async () => {
  const h = makeHarness();
  try {
    const day = (d: number) => Date.UTC(2026, 0, d, 12, 0, 0);
    h.archive.append({ chatId: -100, messageId: 10, ts: day(1), direction: "in", userId: 7, userName: "Vasya", text: "общее слово первое" });
    h.archive.append({ chatId: -100, messageId: 11, ts: day(2), direction: "in", userId: 8, userName: "Petya", text: "общее слово второе" });
    h.archive.append({ chatId: -100, messageId: 12, ts: day(3), direction: "in", userId: 7, userName: "Vasya", text: "общее слово третье" });
    let res = await h.agent.toolSearch({ query: "общее слово", from: "vasya", since: "2026-01-01", until: "2026-01-03" });
    assert.match(res, /#10/);
    assert.match(res, /#12/);
    assert.ok(!res.includes("#11"));
    res = await h.agent.toolSearch({ query: "общее слово", sort: "desc", limit: 2 });
    assert.ok(res.indexOf("#12") < res.indexOf("#11"));
    assert.ok(!res.includes("#10"));
    res = await h.agent.toolSearch({ query: "общее слово", sort: "asc", limit: 2 });
    assert.ok(res.indexOf("#10") < res.indexOf("#11"));
    assert.ok(!res.includes("#12"));
    res = await h.agent.toolSearch({ query: "общее слово", from: "8" });
    assert.match(res, /#11/);
    assert.ok(!res.includes("#10"));

    // many long matching messages -> history and search output capped at 4000 chars with omitted count
    for (let id = 100; id < 150; id++) {
      h.archive.append({
        chatId: 200,
        messageId: id,
        ts: day(1) + id,
        direction: "in",
        userId: 7,
        userName: "Vasya",
        text: "длинный текст " + "я".repeat(110),
      });
    }
    const hist = String(await h.agent.toolHistory({ chat: "me", limit: 100 }));
    assert.ok(hist.length <= 4000, `history length ${hist.length}`);
    assert.match(hist, /…ещё \d+/);
    const found = String(await h.agent.toolSearch({ query: "длинный", chat: "me", limit: 50 }));
    assert.ok(found.length <= 4000, `search length ${found.length}`);
    assert.match(found, /…ещё \d+/);
  } finally {
    h.cleanup();
  }
});

test("TelegramError unified contract: fields, retry_after, migrate_to_chat_id and hints", () => {
  const e401 = new TelegramError("sendMessage", { ok: false, error_code: 401, description: "Unauthorized" });
  assert.equal(e401.method, "sendMessage");
  assert.equal(e401.code, 401);
  assert.equal(e401.description, "Unauthorized");
  assert.match(e401.hint, /токен|token/i);
  const f401 = formatTelegramError(e401);
  assert.match(f401, /^sendMessage: 401 Unauth/m);
  assert.match(f401, /code: 401/);
  assert.match(f401, /description: Unauthorized/);
  assert.match(f401, /hint: .*токен/i);

  const e429 = new TelegramError("sendMessage", {
    ok: false,
    error_code: 429,
    description: "Too Many Requests: retry after 7",
    parameters: { retry_after: 7 },
  });
  assert.equal(e429.retryAfter, 7);
  assert.match(e429.hint, /через 7 с/);
  const f429 = formatTelegramError(e429);
  assert.match(f429, /retry_after: 7/);
  assert.match(f429, /hint: .*7/);

  // retry_after parsed from description if parameters are absent
  const e429b = new TelegramError("sendMessage", {
    ok: false,
    error_code: 429,
    description: "Too Many Requests: retry after 4",
  });
  assert.equal(e429b.retryAfter, 4);
  assert.match(e429b.hint, /4/);

  const e403 = new TelegramError("deleteMessage", { ok: false, error_code: 403, description: "Forbidden: not enough rights" });
  assert.match(e403.hint, /прав/i);
  assert.match(e403.hint, /администратор|бот/i);

  const e400 = new TelegramError("sendMessage", { ok: false, error_code: 400, description: "Bad Request: chat not found" });
  assert.match(e400.hint, /параметр/i);

  const eMig = new TelegramError("sendSticker", {
    ok: false,
    error_code: 400,
    description: "Bad Request: group chat was upgraded to a supergroup chat",
    parameters: { migrate_to_chat_id: -1005905151819 },
  });
  assert.equal(eMig.migrateToChatId, -1005905151819);
  const fMig = formatTelegramError(eMig);
  assert.match(fMig, /migrate_to_chat_id: -1005905151819/);
  assert.match(eMig.hint, /-1005905151819/);
});

test("tool errors expose the unified Telegram error contract", async () => {
  const h = makeHarness();
  try {
    const origCall = h.api.call;
    h.api.call = async () => {
      throw new TelegramError("getChat", {
        ok: false,
        error_code: 403,
        description: "Forbidden: bot is not a member of the chat",
      });
    };
    await assert.rejects(
      () => h.agent.toolApi({ method: "getChat", params: { chat_id: -100 } }) as Promise<any>,
      (e: any) => {
        assert.match(e.message, /^getChat: 403 Forbidden/m);
        assert.match(e.message, /code: 403/);
        assert.match(e.message, /description: Forbidden: bot is not a member/);
        assert.match(e.message, /hint: .*прав/i);
        return true;
      },
    );
    h.api.call = origCall;

    h.api.sendMessage = async () => {
      throw new TelegramError("sendMessage", {
        ok: false,
        error_code: 403,
        description: "Forbidden: bot was blocked by the user",
      });
    };
    const res = await h.agent.toolSend({ to: "me", text: "привет" });
    assert.match(res, /ошибка: sendMessage: 403 Forbidden/);
    assert.match(res, /code: 403/);
    assert.match(res, /hint: .*прав/i);
  } finally {
    h.cleanup();
  }
});

test("telegram_pin/unpin call Bot API, honor silent/thread, archive events, and surface formatted errors", async () => {
  const h = makeHarness();
  try {
    const resPin = await h.agent.toolPin({ chat: "work", messageId: 500, silent: true, thread: 77 });
    assert.match(resPin, /Сообщение 500 в work \(chat_id -100\) закреплено тихо\./);
    assert.deepEqual(h.pins.at(-1), { chatId: -100, messageId: 500, silent: true });

    const resPin2 = await h.agent.toolPin({ to: "me", messageId: 501 });
    assert.match(resPin2, /закреплено\./);
    assert.deepEqual(h.pins.at(-1), { chatId: 200, messageId: 501, silent: false });

    const resUnpin = await h.agent.toolUnpin({ chat: "work", messageId: 500, thread: 77 });
    assert.match(resUnpin, /Сообщение 500 в work .* откреплено\./);
    assert.deepEqual(h.unpins.at(-1), { chatId: -100, messageId: 500 });
    const resUnpinAll = await h.agent.toolUnpin({ chat: "me" });
    assert.match(resUnpinAll, /Закреплённое сообщение в me .* откреплено\./);
    assert.deepEqual(h.unpins.at(-1), { chatId: 200, messageId: undefined });

    const hist = h.archive.read({ chatId: -100, limit: 100 });
    const pinEv = hist.find((m) => m.direction === "pin" && m.messageId === 500)!;
    assert.ok(pinEv);
    assert.equal(pinEv.threadId, 77);
    assert.ok(hist.some((m) => m.direction === "unpin" && m.messageId === 500));
    const meHist = h.archive.read({ chatId: 200, limit: 100 });
    assert.ok(meHist.some((m) => m.direction === "unpin" && m.messageId === 0));
    const textHist = String(await h.agent.toolHistory({ chat: "work" }));
    assert.match(textHist, /#500.*agent pinned/);

    await assert.rejects(() => h.agent.toolPin({ chat: "work" } as any), /messageId is required/);
    h.api.pinChatMessage = async () => {
      throw new TelegramError("pinChatMessage", { ok: false, error_code: 403, description: "Forbidden: not enough rights" });
    };
    await assert.rejects(
      () => h.agent.toolPin({ chat: "work", messageId: 502 }),
      (e: any) => {
        assert.match(e.message, /Не удалось закрепить сообщение 502/);
        assert.match(e.message, /code: 403/);
        assert.match(e.message, /hint: .*прав/i);
        return true;
      },
    );
  } finally {
    h.cleanup();
  }
});

test("telegram_forward forwards between chats, passes destination topic, and archives the copy", async () => {
  const h = makeHarness();
  try {
    h.archive.append({
      chatId: -100,
      messageId: 50,
      ts: 1000,
      direction: "in",
      userId: 7,
      userName: "Vasya",
      text: "исходный текст для пересылки",
    });
    const res = await h.agent.toolForward({ from: "work", to: "me", messageId: 50, thread: 9 });
    assert.match(res, /Сообщение 50 переслано из work \(chat_id -100\) в me \(chat_id 200\) message_id=\d+ thread_id=9\./);
    assert.deepEqual(h.forwards.at(-1), { toChatId: 200, fromChatId: -100, messageId: 50, threadId: 9 });
    const sentId = Number(res.match(/message_id=(\d+)/)![1]);
    const destHist = h.archive.read({ chatId: 200, limit: 100 });
    const fwd = destHist.find((m) => m.messageId === sentId && m.direction === "out")!;
    assert.ok(fwd, "forward archived in destination");
    assert.match(fwd.text ?? "", /\[forward work #50\] исходный текст для пересылки/);
    assert.equal(fwd.forwardFrom, "work");
    assert.equal(fwd.threadId, 9);
    assert.match(String(await h.agent.toolSearch({ query: "исходный текст", chat: "me" })), /#\d+/);

    // chat is accepted as destination alias; default thread is undefined
    const res2 = await h.agent.toolForward({ from: "work", chat: "me", messageId: 51 });
    assert.match(res2, /переслано из work .* в me /);
    assert.equal(h.forwards.at(-1)!.messageId, 51);
    assert.equal(h.forwards.at(-1)!.threadId, undefined);

    await assert.rejects(() => h.agent.toolForward({ from: "work", to: "me" } as any), /messageId is required/);
    h.api.forwardMessage = async () => {
      throw new TelegramError("forwardMessage", { ok: false, error_code: 400, description: "Bad Request: message to forward not found" });
    };
    await assert.rejects(
      () => h.agent.toolForward({ from: "work", to: "me", messageId: 999 }),
      (e: any) => {
        assert.match(e.message, /Не удалось переслать сообщение 999/);
        assert.match(e.message, /code: 400/);
        assert.match(e.message, /hint: .*параметр/i);
        return true;
      },
    );
  } finally {
    h.cleanup();
  }
});

test("bootstrap chatIDs are not treated as private until confirmed; kind/title update on first update", async () => {
  const h = makeHarness();
  try {
    h.agent.pollLoop = async () => {};
    h.agent.eventLoop = async () => {};
    h.agent.scheduleKeepAlive = () => {};
    h.agent.setupBotInfo = async () => {};
    h.agent.access = {};
    h.agent.cfg.chatIDs = [-300, 400];
    await h.agent.start();
    assert.equal(h.agent.access["-300"].bootstrap, true);
    assert.equal(h.agent.access["-300"].kind, "group");
    assert.equal(h.agent.access["-300"].alias, "chat-300");
    assert.equal(h.agent.access["400"].bootstrap, true);
    assert.equal(h.agent.ownerChat(), undefined, "unconfirmed bootstrap must not become owner private chat");
    assert.deepEqual(h.agent.privateChats(), []);

    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-boot", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    assert.equal(h.sent.filter((x) => /Запрос разрешения/.test(x.text)).length, 0);

    await h.agent.handleMessage(
      h.msg(-300, 1, "hello group", { chat: { id: -300, type: "group", title: "Boot Group" } }),
    );
    const group = h.agent.access["-300"];
    assert.equal(group.bootstrap, undefined);
    assert.equal(group.kind, "group");
    assert.equal(group.title, "Boot Group");
    assert.deepEqual(h.agent.privateChats().map((c: any) => c.chatId), []);
    assert.equal(h.agent.ownerChat(), undefined);

    await h.agent.handleMessage(h.msg(400, 2, "hello private"));
    const priv = h.agent.access["400"];
    assert.equal(priv.bootstrap, undefined);
    assert.equal(priv.kind, "private");
    assert.equal(priv.title, "Me");
    assert.equal(h.agent.ownerChat()?.chatId, 400);

    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-boot2", sessionID: "s1", action: "shell", resources: ["pwd"] },
    });
    const cards = h.sent.filter((x) => /Запрос разрешения/.test(x.text));
    assert.equal(cards.length, 1);
    assert.equal(cards[0].chatId, 400);
    await h.agent.stop();
  } finally {
    h.cleanup();
  }
});

test("form answers are bound to owner chat and formID; other chats proceed normally", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    h.agent.access["400"] = {
      chatId: 400,
      kind: "private",
      title: "Second",
      alias: "second",
      approvedAt: 1,
      lastUsed: 1,
    };
    h.agent.cfg.ownerChatId = 400;
    await h.agent.handleEvent({
      type: "form.created",
      data: {
        form: { id: "form-400", sessionID: "s1", title: "Form 400", fields: [{ key: "x", required: true }] },
      },
    });
    h.agent.cfg.ownerChatId = 200;
    await h.agent.handleEvent({
      type: "form.created",
      data: {
        form: { id: "form-200", sessionID: "s1", title: "Form 200", fields: [{ key: "y", required: true }] },
      },
    });
    assert.ok(h.sent.some((s) => s.chatId === 400 && /Form 400/.test(s.text)));
    assert.ok(h.sent.some((s) => s.chatId === 200 && /Form 200/.test(s.text)));

    // a group message is not a form answer and reaches the agent as usual
    await h.agent.handleMessage(h.msg(-100, 500, "just a message"));
    assert.equal(h.formReplies.length, 0);
    assert.equal(h.prompts.length, 1);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    // answer from 400 answers only form-400
    await h.agent.handleMessage(h.msg(400, 501, "alpha"));
    assert.deepEqual(h.formReplies, [{ sessionID: "s1", formID: "form-400", answer: { x: "alpha" } }]);
    assert.equal(h.prompts.length, 1);
    assert.equal(h.agent.forms.has("form-400"), false);
    assert.equal(h.agent.forms.has("form-200"), true);

    // answer from 200 answers remaining form-200
    await h.agent.handleMessage(h.msg(200, 502, "beta"));
    assert.deepEqual(h.formReplies[1], { sessionID: "s1", formID: "form-200", answer: { y: "beta" } });
    assert.equal(h.agent.forms.size, 0);
  } finally {
    h.cleanup();
  }
});

test("permission cards clean routing entries and cap active cards without blocking new ones", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-settle", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    assert.equal(h.agent.permissionCards.size, 1);
    assert.equal(h.agent.permByRequest.size, 1);
    const card = h.sent.find((s) => /Запрос разрешения/.test(s.text))!;
    const token = String(card.opts.keyboard[0][0].callback_data).split(":")[1];
    await h.agent.handleCallback({
      id: "c1",
      data: `p:${token}:once`,
      message: { chat: { id: 200 }, message_id: card.messageId },
      from: { id: 7 },
    });
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.permByRequest.size, 0);
    assert.equal(h.agent.permissionTimers.size, 0);

    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-reply", sessionID: "s1", action: "edit", resources: ["a"] },
    });
    await h.agent.handleEvent({
      type: "permission.replied",
      data: { sessionID: "s1", requestID: "req-reply", reply: "once" },
    });
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.permByRequest.size, 0);

    h.agent.cfg.permissionCardTtlMs = 20;
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-exp", sessionID: "s1", action: "edit", resources: ["b"] },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.permByRequest.size, 0);
    assert.equal(h.agent.permissionTimers.size, 0);

    h.agent.cfg.permissionCardTtlMs = 600_000;
    h.deleted.length = 0;
    const sentBefore = h.sent.length;
    for (let i = 0; i < 55; i++) {
      await h.agent.handleEvent({
        type: "permission.asked",
        data: { id: `req-cap-${i}`, sessionID: "s1", action: "shell", resources: [`cmd-${i}`] },
      });
    }
    assert.equal(h.agent.permissionCards.size, 50);
    assert.equal(h.agent.permByRequest.size, 50);
    const capCards = h.sent.slice(sentBefore).filter((s) => /Запрос разрешения/.test(s.text));
    assert.equal(capCards.length, 55, "cap must evict old cards instead of blocking new ones");
    assert.ok(h.agent.permByRequest.has("req-cap-54"));
    assert.equal(h.agent.permByRequest.has("req-cap-0"), false);
    assert.ok(h.deleted.length >= 5, "evicted cards should be removed from chat");
    await h.agent.stop();
  } finally {
    h.cleanup();
  }
});

test("inbound media archives one record with mediaPath for single, debounce and album; file URI encoded", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.mediaDir = join(h.ctx.location.directory, "media dir#1");
    await h.agent.handleMessage(h.msg(200, 600, "photo caption", { photo: [{ file_id: "p1" }] }));
    let hist = h.archive.read({ chatId: 200, limit: 100 }).filter((m) => m.direction === "in" && m.messageId === 600);
    assert.equal(hist.length, 1);
    assert.ok(hist[0].mediaPath && existsSync(hist[0].mediaPath));
    assert.equal(h.prompts[0].files.length, 1);
    assert.ok(h.prompts[0].files[0].uri.startsWith("file://"));
    assert.ok(h.prompts[0].files[0].uri.includes("%20"));
    assert.ok(!h.prompts[0].files[0].uri.includes(" "));
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    h.agent.cfg.messageDebounceMs = 30;
    await h.agent.handleMessage(h.msg(200, 601, "deferred", { photo: [{ file_id: "p2" }] }));
    await new Promise((r) => setTimeout(r, 70));
    hist = h.archive.read({ chatId: 200, limit: 100 }).filter((m) => m.direction === "in" && m.messageId === 601);
    assert.equal(hist.length, 1);
    assert.ok(hist[0].mediaPath && existsSync(hist[0].mediaPath));
    assert.equal(h.prompts.length, 2);
    assert.match(h.prompts[1].text, /deferred/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });

    h.agent.cfg.messageDebounceMs = 0;
    const base = {
      chat: { id: 200, type: "private" },
      from: { id: 7, is_bot: false, first_name: "Vasya" },
      date: Math.floor(Date.now() / 1000),
    };
    await h.agent.handleMessage({ ...base, message_id: 610, media_group_id: "alb-doc", photo: [{ file_id: "a1" }] });
    await h.agent.handleMessage({ ...base, message_id: 611, media_group_id: "alb-doc", photo: [{ file_id: "a2" }] });
    await new Promise((r) => setTimeout(r, 40));
    const alb = h.archive
      .read({ chatId: 200, limit: 100 })
      .filter((m) => m.direction === "in" && (m.messageId === 610 || m.messageId === 611));
    assert.equal(alb.length, 2);
    for (const rec of alb) assert.ok(rec.mediaPath && existsSync(rec.mediaPath));
  } finally {
    await h.agent.stop();
    h.cleanup();
  }
});

test("concurrent triggers serialize session creation and queue order", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = undefined;
    let createCalls = 0;
    const origCreate = h.ctx.session.create;
    h.ctx.session.create = async (arg: any) => {
      createCalls++;
      await new Promise((r) => setTimeout(r, 20));
      return origCreate.call(h.ctx.session, arg);
    };
    await Promise.all([
      h.agent.handleMessage(h.msg(-100, 700, "first")),
      h.agent.handleMessage(h.msg(200, 701, "second")),
    ]);
    assert.equal(createCalls, 1);
    assert.equal(h.agent.sessionID, "s1");
    assert.equal(h.prompts.length, 1);
    assert.equal(h.prompts[0].sessionID, "s1");
    assert.match(h.prompts[0].text, /first/);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(h.prompts.length, 2);
    assert.equal(h.prompts[1].sessionID, "s1");
    assert.match(h.prompts[1].text, /second/);
  } finally {
    h.cleanup();
  }
});

test("approved aliases are unique; title lookup removed; ambiguous alias rejected", async () => {
  const h = makeHarness();
  try {
    h.agent.pending["901"] = { chatId: 901, kind: "private", title: "Dup Chat", code: "1111", requestedAt: 1, cards: [] };
    h.agent.pending["902"] = { chatId: 902, kind: "private", title: "Dup Chat", code: "2222", requestedAt: 1, cards: [] };
    await h.agent.approveByCode("1111");
    await h.agent.approveByCode("2222");
    assert.equal(h.agent.access["901"].alias, "dup-chat");
    assert.equal(h.agent.access["902"].alias, "dup-chat-2");
    h.sent.length = 0;
    const res = await h.agent.toolSend({ to: "dup-chat", text: "only one" });
    assert.match(res, /901/);
    assert.equal(h.sent.filter((s) => s.chatId === 901).length, 1);
    assert.equal(h.sent.filter((s) => s.chatId === 902).length, 0);
    await assert.rejects(() => h.agent.toolSend({ to: "Dup Chat", text: "by title" }), /не найден/);
    h.agent.access["902"].alias = "dup-chat";
    await assert.rejects(() => h.agent.toolSend({ to: "dup-chat", text: "x" }), /Неоднозначный алиас/);
  } finally {
    h.cleanup();
  }
});

test("TelegramApi multipart/album retries 429/5xx and handles non-JSON 502 safely", async () => {
  let t = 0;
  const sleeps: number[] = [];
  let calls = 0;
  const responses = [
    tgRes(502, null, {}, "Bad Gateway"),
    tgRes(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } }),
    tgRes(200, { ok: true, result: { message_id: 77 } }),
  ];
  (responses[0] as any).json = async () => {
    throw new Error("not json");
  };
  const api = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async (url: string, init: any) => {
      calls++;
      assert.ok(url.endsWith("/sendPhoto"));
      assert.ok(init.body instanceof FormData);
      return responses.shift()!;
    }) as any,
    {
      maxAttempts: 4,
      maxRetryWaitMs: 5000,
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
      rateLimit: false,
    },
  );
  const res = await api.sendPhoto(1, "a.jpg", new Uint8Array([1]), "cap");
  assert.deepEqual(res, { message_id: 77 });
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [500, 1000]);

  let albumCalls = 0;
  let t2 = 0;
  const albumResponses = [
    tgRes(502, null, {}, "Bad Gateway"),
    tgRes(200, { ok: true, result: [{ message_id: 1 }, { message_id: 2 }] }),
  ];
  (albumResponses[0] as any).json = async () => {
    throw new Error("not json");
  };
  const api2 = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async (url: string, init: any) => {
      albumCalls++;
      assert.ok(url.endsWith("/sendMediaGroup"));
      assert.ok(init.body instanceof FormData);
      return albumResponses.shift()!;
    }) as any,
    {
      maxAttempts: 3,
      retryBackoffMs: 10,
      maxRetryWaitMs: 1000,
      now: () => t2,
      sleep: async (ms: number) => {
        t2 += ms;
      },
      rateLimit: false,
    },
  );
  const alb = await api2.sendMediaGroup(1, [{ kind: "photo", filename: "a.jpg", bytes: new Uint8Array([1]) }]);
  assert.deepEqual(alb, [{ message_id: 1 }, { message_id: 2 }]);
  assert.equal(albumCalls, 2);
});

test("/new and /resume clear working/queued status reactions before dropping turns/queues", async () => {
  const h = makeHarness();
  try {
    await h.agent.handleMessage(h.msg(-100, 800, "active"));
    await h.agent.handleMessage(h.msg(200, 801, "queued"));
    const react = (chatId: number, mid: number) =>
      h.reactions.filter((r) => r.chatId === chatId && r.messageId === mid).map((r) => r.emoji);
    assert.deepEqual(react(-100, 800), ["🤔"]);
    assert.deepEqual(react(200, 801), ["🥱"]);
    await h.agent.handleMessage(h.msg(200, 802, "/new"));
    assert.deepEqual(react(-100, 800), ["🤔", ""]);
    assert.deepEqual(react(200, 801), ["🥱", ""]);
    assert.equal(h.agent.sessionID, "s2");
    assert.equal(h.agent.turns.size, 0);
    assert.equal(h.agent.queues.size, 0);

    await h.agent.handleMessage(h.msg(-100, 803, "active2"));
    await h.agent.handleMessage(h.msg(200, 804, "queued2"));
    assert.deepEqual(react(-100, 803), ["🤔"]);
    assert.deepEqual(react(200, 804), ["🥱"]);
    await h.agent.handleMessage(h.msg(200, 805, "/resume s1"));
    assert.equal(h.agent.sessionID, "s1");
    assert.deepEqual(react(-100, 803), ["🤔", ""]);
    assert.deepEqual(react(200, 804), ["🥱", ""]);
  } finally {
    await h.agent.stop();
    h.cleanup();
  }
});

test("TelegramPacer does not let a chat waiting 1s block unrelated chats", async () => {
  let now = 0;
  const pending: Array<{ ms: number; resolve: () => void }> = [];
  const sleep = (ms: number) =>
    new Promise<void>((resolve) =>
      pending.push({
        ms,
        resolve: () => {
          now += ms;
          resolve();
        },
      }),
    );
  const calls: Array<{ chatId: number; t: number }> = [];
  const api = new TelegramApi(
    "https://api.telegram.org",
    "123:abc",
    (async (_url: string, init: any) => {
      const body = JSON.parse(String(init.body));
      calls.push({ chatId: Number(body.chat_id), t: now });
      return tgRes(200, { ok: true, result: { message_id: 1 } });
    }) as any,
    {
      now: () => now,
      sleep,
      rateLimit: { chatPerSec: 1, globalPerSec: 30, groupPerMin: 20 },
    },
  );
  await api.sendMessage(200, "a");
  assert.deepEqual(calls, [{ chatId: 200, t: 0 }]);
  const p2 = api.sendMessage(200, "b");
  const p3 = api.sendMessage(300, "c");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(pending.length, 2, "both waits should be parked independently");
  const slowIdx = pending.findIndex((e) => e.ms >= 900);
  const fastIdx = pending.findIndex((e) => e.ms < 900);
  assert.ok(slowIdx >= 0 && fastIdx >= 0);
  pending[fastIdx].resolve();
  await p3;
  assert.ok(calls.some((c) => c.chatId === 300 && c.t < 1000), "chat 300 sent without waiting for chat 200");
  assert.ok(!calls.some((c) => c.chatId === 200 && c.t > 0), "chat 200 second message still waits");
  pending[slowIdx].resolve();
  await p2;
  assert.ok(calls.some((c) => c.chatId === 200 && c.t >= 1000));
});

test("TelegramApi redacts bot token from network error messages", async () => {
  const token = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";
  const api = new TelegramApi(
    "https://api.telegram.org",
    token,
    (async (url: string) => {
      throw new Error(`connect failed ${url}`);
    }) as any,
    { maxAttempts: 1, rateLimit: false },
  );
  await assert.rejects(
    () => api.sendMessage(1, "x"),
    (e: any) => {
      assert.ok(!String(e.message).includes(token));
      assert.match(String(e.message), /\*\*\*/);
      return true;
    },
  );
});

test("telegram_ask tracks pending before send, removes keyboard on stop, rejects when stopped", async () => {
  const h = makeHarness();
  try {
    let releaseSend: (() => void) | undefined;
    const origSend = h.api.sendMessage;
    h.api.sendMessage = async (chatId: number, text: string, opts: any = {}) => {
      if (/Ждём ответ/.test(text)) {
        await new Promise<void>((r) => {
          releaseSend = () => r();
        });
      }
      return origSend(chatId, text, opts);
    };
    const p = h.agent.toolAsk({ text: "Ждём ответ", options: ["A"], to: "me", timeoutSec: 5 });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(h.agent.pendingAsks.size, 1, "ask is tracked before the send resolves");
    await h.agent.stop();
    releaseSend!();
    const res = await p;
    assert.match(res, /Плагин остановлен/);
    assert.equal(h.agent.pendingAsks.size, 0);
    const askMsg = h.sent.find((s) => /Ждём ответ/.test(s.text))!;
    const edit = h.editKeyboards.filter((e) => e.chatId === 200 && e.messageId === askMsg.messageId).at(-1);
    assert.deepEqual(edit?.keyboard, [], "keyboard removed after stop during send");
    await assert.rejects(
      () => h.agent.toolAsk({ text: "q", options: ["A"], to: "me" }),
      /Плагин остановлен/,
    );
  } finally {
    h.cleanup();
  }
});

test("telegram_context truncates long windows to ~4000 chars with omitted note", async () => {
  const h = makeHarness();
  try {
    for (let id = 1; id <= 45; id++) {
      h.archive.append({
        chatId: -100,
        messageId: id,
        ts: id,
        direction: "in",
        userName: "Vasya",
        text: `#${id} ` + "x".repeat(200),
      });
    }
    const res = await h.agent.toolContext({ chat: "work", messageId: 23, before: 20, after: 20 });
    assert.ok(res.length <= 4000, `context length ${res.length}`);
    assert.match(res, /…ещё \d+/);
  } finally {
    h.cleanup();
  }
});

test("unbounded maps have LRU caps (pollMeta, stickerSets)", async () => {
  const h = makeHarness();
  try {
    const old = Math.floor(Date.now() / 1000) - 3600;
    for (let i = 0; i < 600; i++) {
      await h.agent.handleMessage({
        chat: { id: -100, type: "supergroup", title: "Work" },
        from: { id: 7, is_bot: false, first_name: "V" },
        message_id: 1000 + i,
        date: old,
        poll: { id: `poll-${i}`, question: "q", options: [{ text: "a" }], type: "regular" },
      });
    }
    assert.ok(h.agent.pollMeta.size <= 500);
    assert.equal(h.agent.pollMeta.has("poll-0"), false);
    assert.equal(h.agent.pollMeta.has("poll-599"), true);
    h.api.call = async (method: string, params: any) =>
      method === "getStickerSet"
        ? {
            name: params.name,
            title: params.name,
            sticker_type: "regular",
            stickers: [{ file_id: "f", type: "regular" }],
          }
        : [];
    for (let i = 0; i < 30; i++) await h.agent.getStickerPack(`pack_${i}`);
    assert.ok(h.agent.stickerSets.size <= 40);
  } finally {
    h.cleanup();
  }
});

test("telegram_send_file rejects oversized outbound files before reading contents", async () => {
  const h = makeHarness();
  try {
    const p = join(h.ctx.location.directory, "big.bin");
    writeFileSync(p, "");
    truncateSync(p, 50 * 1024 * 1024 + 1);
    await assert.rejects(() => h.agent.toolSendFile({ to: "me", path: p }), /too large/);
    await assert.rejects(
      () => h.agent.toolSendFile({ to: "me", files: [p, p] }),
      /too large/,
    );
  } finally {
    h.cleanup();
  }
});

test("permission/form cards are limited to pilot and descendant sessions by default", async () => {
  const h = makeHarness();
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(h.cfg.sessionsDb!);
    db.exec("CREATE TABLE session_v2 (id text PRIMARY KEY, parent_id text)");
    const ins = db.prepare("INSERT INTO session_v2 (id, parent_id) VALUES (?, ?)");
    for (const [id, parent] of [
      ["s1", null],
      ["s1-child", "s1"],
      ["s1-grand", "s1-child"],
      ["foreign", null],
      ["foreign-child", "foreign"],
    ] as const) {
      ins.run(id, parent);
    }
    db.close();
    h.agent.sessionID = "s1";

    const permCards = () => h.sent.filter((s) => /Запрос разрешения/.test(s.text));
    const ask = (id: string, sessionID: string) =>
      h.agent.handleEvent({
        type: "permission.asked",
        data: { id, sessionID, action: "shell", resources: [id] },
      });

    await ask("p-pilot", "s1");
    await ask("p-child", "s1-child");
    await ask("p-grand", "s1-grand");
    assert.equal(permCards().length, 3);
    assert.equal(h.agent.permissionCards.size, 3);
    assert.deepEqual([...h.agent.permByRequest.keys()].sort(), ["p-child", "p-grand", "p-pilot"]);

    const sentBeforeForeign = h.sent.length;
    await ask("p-foreign", "foreign");
    await ask("p-foreign-child", "foreign-child");
    await ask("p-unknown", "missing-session");
    await ask("p-empty", "");
    assert.equal(h.sent.length, sentBeforeForeign);
    assert.equal(h.agent.permissionCards.size, 3);
    for (const id of ["p-foreign", "p-foreign-child", "p-unknown", "p-empty"]) {
      assert.equal(h.agent.permByRequest.has(id), false, `${id} must not be stored`);
    }

    const form = (id: string, sessionID: string, title: string) =>
      h.agent.handleEvent({
        type: "form.created",
        data: { form: { id, sessionID, title, fields: [{ key: "x", required: true }] } },
      });
    await form("f-pilot", "s1", "Deploy form pilot");
    await form("f-child", "s1-child", "Deploy form child");
    await form("f-grand", "s1-grand", "Deploy form grand");
    assert.equal(h.sent.filter((s) => /Deploy form/.test(s.text)).length, 3);
    assert.equal(h.agent.forms.size, 3);

    const sentBeforeForeignForm = h.sent.length;
    await form("f-foreign", "foreign", "Deploy form foreign");
    await form("f-foreign-child", "foreign-child", "Deploy form foreign-child");
    await form("f-unknown", "missing-session", "Deploy form unknown");
    await form("f-empty", "", "Deploy form empty");
    assert.equal(h.sent.length, sentBeforeForeignForm);
    assert.equal(h.agent.forms.size, 3);
    for (const id of ["f-foreign", "f-foreign-child", "f-unknown", "f-empty"]) {
      assert.equal(h.agent.forms.has(id), false, `${id} must not be stored`);
    }
    await h.agent.stop();
  } finally {
    h.cleanup();
  }
});

test("permissionSessionScope=all forwards permission/form cards for foreign sessions", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    h.agent.cfg.permissionSessionScope = "all";
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "p-any", sessionID: "foreign-tui", action: "shell", resources: ["ls"] },
    });
    assert.equal(h.sent.filter((s) => /Запрос разрешения/.test(s.text)).length, 1);
    assert.ok(h.agent.permByRequest.has("p-any"));
    await h.agent.handleEvent({
      type: "form.created",
      data: { form: { id: "f-any", sessionID: "foreign-tui", title: "Any form", fields: [{ key: "x", required: true }] } },
    });
    assert.ok(h.sent.some((s) => /Any form/.test(s.text)));
    assert.ok(h.agent.forms.has("f-any"));

    // Scope "all" works even without a pilot session and with an unavailable DB.
    h.agent.sessionID = undefined;
    h.agent.cfg.sessionsDb = join(h.ctx.location.directory, "missing.db");
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "p-any2", sessionID: "whatever", action: "edit", resources: ["x"] },
    });
    assert.ok(h.agent.permByRequest.has("p-any2"));
    await h.agent.stop();
  } finally {
    h.cleanup();
  }
});

test("permission/form scope fails closed on DB error: pilot only and a warning", async () => {
  const h = makeHarness();
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => warnings.push(args.join(" "));
  try {
    h.agent.sessionID = "s1";
    // h.cfg.sessionsDb points to a missing DB file in the harness.
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "e-pilot", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    assert.ok(h.agent.permByRequest.has("e-pilot"));
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "e-child", sessionID: "s1-child", action: "shell", resources: ["ls"] },
    });
    assert.equal(h.agent.permByRequest.has("e-child"), false);
    assert.equal(h.sent.filter((s) => /Запрос разрешения/.test(s.text)).length, 1);
    assert.ok(
      warnings.some((w) => /cannot read session_v2 parents/.test(w) && /only pilot session s1/.test(w)),
      warnings.join("\n"),
    );
    await h.agent.handleEvent({
      type: "form.created",
      data: { form: { id: "e-form-child", sessionID: "s1-child", title: "Child form", fields: [{ key: "x", required: true }] } },
    });
    assert.equal(h.agent.forms.has("e-form-child"), false);
    assert.equal(h.sent.some((s) => /Child form/.test(s.text)), false);
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "e-empty", sessionID: "" },
    });
    assert.equal(h.agent.permByRequest.has("e-empty"), false);
  } finally {
    console.warn = origWarn;
    await h.agent.stop().catch(() => undefined);
    h.cleanup();
  }
});

test("permission/form cards allow delegated-sessions registry entries and reject removed/stale ones", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    const file = join(h.ctx.location.directory, "delegated-registry.json");
    h.agent.cfg.delegatedSessionsFile = file;
    const writeReg = (sessions: Record<string, any>) =>
      writeFileSync(file, JSON.stringify({ version: 1, updatedAt: Date.now(), sessions }), "utf8");
    const ask = (id: string, sessionID: string) =>
      h.agent.handleEvent({
        type: "permission.asked",
        data: { id, sessionID, action: "shell", resources: [id] },
      });
    const cards = () => h.sent.filter((s) => /Запрос разрешения/.test(s.text));

    const now = Date.now();
    writeReg({ ses_delegated: { updatedAt: now, title: "Delegated task" } });
    await ask("d-perm", "ses_delegated");
    assert.equal(cards().length, 1);
    assert.ok(h.agent.permByRequest.has("d-perm"));
    await h.agent.handleEvent({
      type: "form.created",
      data: { form: { id: "d-form", sessionID: "ses_delegated", title: "Delegated form", fields: [{ key: "x", required: true }] } },
    });
    assert.ok(h.agent.forms.has("d-form"));
    assert.ok(h.sent.some((s) => /Delegated form/.test(s.text)));

    // rewriting the same file (size/mtime change) removes the entry -> cache reloads, session rejected
    writeReg({});
    const before = h.sent.length;
    await ask("d-gone", "ses_delegated");
    assert.equal(h.sent.length, before);
    assert.equal(h.agent.permByRequest.has("d-gone"), false);

    // stale entry older than TTL -> rejected
    writeReg({ ses_stale: { updatedAt: now - h.agent.cfg.delegatedSessionsTtlMs - 1000 } });
    await ask("d-stale", "ses_stale");
    assert.equal(h.sent.length, before);
    assert.equal(h.agent.permByRequest.has("d-stale"), false);

    // TTL 0 disables expiry: a very old entry is still accepted
    h.agent.cfg.delegatedSessionsTtlMs = 0;
    writeReg({ ses_old_ok: { updatedAt: now - 365 * 24 * 60 * 60 * 1000 } });
    await ask("d-old-ok", "ses_old_ok");
    assert.equal(cards().length, 2);
    assert.ok(h.agent.permByRequest.has("d-old-ok"));

    // deleted registry file -> no delegated sessions
    h.agent.cfg.delegatedSessionsTtlMs = 7 * 24 * 60 * 60 * 1000;
    rmSync(file);
    const beforeDel = h.sent.length;
    await ask("d-after-delete", "ses_old_ok");
    assert.equal(h.sent.length, beforeDel);
    await h.agent.stop();
  } finally {
    h.cleanup();
  }
});

test("delegated-sessions registry read errors fail closed (pilot works, delegated ignored, warning)", async () => {
  const h = makeHarness();
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => warnings.push(args.join(" "));
  try {
    h.agent.sessionID = "s1";
    const file = join(h.ctx.location.directory, ".tg-agent", "agent-sessions.json");
    mkdirSync(join(h.ctx.location.directory, ".tg-agent"), { recursive: true });
    writeFileSync(file, "{ broken json", "utf8");
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "corrupt-pilot", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    assert.ok(h.agent.permByRequest.has("corrupt-pilot"));
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "corrupt-delegated", sessionID: "ses_delegated", action: "shell", resources: ["ls"] },
    });
    assert.equal(h.agent.permByRequest.has("corrupt-delegated"), false);
    assert.equal(h.sent.filter((s) => /Запрос разрешения/.test(s.text)).length, 1);
    assert.ok(
      warnings.some((w) => /delegated sessions registry: cannot read/.test(w) && /ignoring delegated sessions/.test(w)),
      warnings.join("\n"),
    );

    // identical corrupt file (same mtime/size) stays cached -> registry warning is not repeated
    const registryWarns = warnings.filter((w) => /delegated sessions registry/.test(w)).length;
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "corrupt-delegated2", sessionID: "ses_delegated", action: "shell", resources: ["ls"] },
    });
    assert.equal(warnings.filter((w) => /delegated sessions registry/.test(w)).length, registryWarns);

    // scope "all" still forwards regardless of the corrupt registry
    h.agent.cfg.permissionSessionScope = "all";
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "all-any", sessionID: "some-other", action: "shell", resources: ["ls"] },
    });
    assert.ok(h.agent.permByRequest.has("all-any"));
    await h.agent.stop();
  } finally {
    console.warn = origWarn;
    h.cleanup();
  }
});

test("duplicate permission.asked for the same requestID does not create a second card", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    for (let i = 0; i < 3; i++) {
      await h.agent.handleEvent({
        type: "permission.asked",
        data: { id: "req-dup", sessionID: "s1", action: "shell", resources: ["ls"] },
      });
    }
    const cards = h.sent.filter((s) => /Запрос разрешения/.test(s.text));
    assert.equal(cards.length, 1);
    assert.equal(h.agent.permissionCards.size, 1);
    assert.equal(h.agent.permByRequest.size, 1);
    const token = [...h.agent.permissionCards.keys()][0];
    assert.equal(h.agent.permByRequest.get("req-dup"), token);

    await h.agent.handleEvent({
      type: "permission.replied",
      data: { sessionID: "s1", requestID: "req-dup", reply: "once" },
    });
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.permByRequest.size, 0);
    assert.ok(h.deleted.some((d) => d.chatId === 200 && d.messageId === cards[0].messageId));
  } finally {
    await h.agent.stop().catch(() => undefined);
    h.cleanup();
  }
});

test("permission callback 'not found' reply removes stale card and answers Устарело.", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-gone", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    const card = h.sent.find((s) => /Запрос разрешения/.test(s.text))!;
    const token = String(card.opts.keyboard[0][0].callback_data).split(":")[1];
    h.ctx.permission.reply = async () => {
      throw new Error("Permission request not found: per_gone");
    };
    await h.agent.handleCallback({
      id: "cb-gone",
      data: `p:${token}:once`,
      message: { chat: { id: 200 }, message_id: card.messageId },
      from: { id: 7 },
    });
    assert.ok(h.callbacks.includes("cb-gone:Устарело."), h.callbacks.join("\n"));
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.permByRequest.size, 0);
    assert.ok(h.deleted.some((d) => d.chatId === 200 && d.messageId === card.messageId));
    assert.equal(h.sent.some((s) => /Ошибка:/.test(s.text)), false);

    // Non-"not found" reply errors keep the previous behavior: show the error and leave the card intact.
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-net", sessionID: "s1", action: "shell", resources: ["pwd"] },
    });
    const card2 = [...h.sent].reverse().find((s) => /Запрос разрешения/.test(s.text))!;
    const token2 = String(card2.opts.keyboard[0][0].callback_data).split(":")[1];
    h.ctx.permission.reply = async () => {
      throw new Error("network boom");
    };
    await h.agent.handleCallback({
      id: "cb-net",
      data: `p:${token2}:once`,
      message: { chat: { id: 200 }, message_id: card2.messageId },
      from: { id: 7 },
    });
    assert.ok(h.callbacks.includes("cb-net:Ошибка: network boom"), h.callbacks.join("\n"));
    assert.equal(h.agent.permissionCards.size, 1);
    assert.equal(h.agent.permByRequest.has("req-net"), true);
  } finally {
    await h.agent.stop().catch(() => undefined);
    h.cleanup();
  }
});

test("permission.rejected removes cards and cleans every card with the same requestID", async () => {
  const h = makeHarness();
  try {
    h.agent.sessionID = "s1";
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-rej", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    const card = h.sent.find((s) => /Запрос разрешения/.test(s.text))!;
    const token = String(card.opts.keyboard[0][0].callback_data).split(":")[1];
    // Simulate a legacy duplicate card with another token but the same requestID.
    h.agent.permissionCards.set("dup2", {
      token: "dup2",
      requestID: "req-rej",
      sessionID: "s1",
      action: "shell",
      resources: ["ls"],
      cards: [{ chatId: 200, messageId: 9999 }],
      settled: false,
      createdAt: Date.now(),
    });
    await h.agent.handleEvent({
      type: "permission.rejected",
      data: { sessionID: "s1", requestID: "req-rej", reply: "reject" },
    });
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.permByRequest.size, 0);
    assert.equal(h.agent.permissionTimers.size, 0);
    assert.ok(h.deleted.some((d) => d.chatId === 200 && d.messageId === card.messageId));
    assert.ok(h.deleted.some((d) => d.chatId === 200 && d.messageId === 9999));
    assert.equal(h.agent.permByRequest.has("req-rej"), false);
    void token;
  } finally {
    await h.agent.stop().catch(() => undefined);
    h.cleanup();
  }
});

test("permission callback falls back to HTTP reply across locations; 404 stale, 500 keeps card", async () => {
  const h = makeHarness();
  const origFetch = globalThis.fetch;
  try {
    h.agent.sessionID = "s1";
    writeFileSync(h.cfg.serviceFile, JSON.stringify({ url: "http://127.0.0.1:4096", password: "svc-secret" }), "utf8");
    const calls: Array<{ url: string; init: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(null, { status: 204 });
    }) as any;
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-http", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    const card = h.sent.filter((s) => /Запрос разрешения/.test(s.text)).at(-1)!;
    const token = String(card.opts.keyboard[0][0].callback_data).split(":")[1];
    h.ctx.permission.reply = async () => {
      throw new Error("Permission request not found: per_http");
    };
    await h.agent.handleCallback({
      id: "cb-http",
      data: `p:${token}:once`,
      message: { chat: { id: 200 }, message_id: card.messageId },
      from: { id: 7 },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:4096/api/session/s1/permission/req-http/reply");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers.Authorization, "Basic " + Buffer.from("opencode:svc-secret").toString("base64"));
    assert.deepEqual(JSON.parse(calls[0].init.body), { decision: "once" });
    assert.ok(h.callbacks.includes("cb-http:Готово"), h.callbacks.join("\n"));
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.permByRequest.size, 0);
    assert.ok(h.deleted.some((d) => d.chatId === 200 && d.messageId === card.messageId));

    // HTTP 404 => stale cleanup + "Устарело."
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as any;
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-http-404", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    const card404 = h.sent.filter((s) => /Запрос разрешения/.test(s.text)).at(-1)!;
    const token404 = String(card404.opts.keyboard[0][0].callback_data).split(":")[1];
    await h.agent.handleCallback({
      id: "cb-404",
      data: `p:${token404}:once`,
      message: { chat: { id: 200 }, message_id: card404.messageId },
      from: { id: 7 },
    });
    assert.ok(h.callbacks.includes("cb-404:Устарело."), h.callbacks.join("\n"));
    assert.equal(h.agent.permissionCards.size, 0);
    assert.equal(h.agent.permByRequest.size, 0);
    assert.ok(h.deleted.some((d) => d.chatId === 200 && d.messageId === card404.messageId));

    // HTTP 500 => show error, keep the card for retry
    globalThis.fetch = (async () => new Response("boom", { status: 500, statusText: "Internal Server Error" })) as any;
    await h.agent.handleEvent({
      type: "permission.asked",
      data: { id: "req-http-500", sessionID: "s1", action: "shell", resources: ["ls"] },
    });
    const card500 = h.sent.filter((s) => /Запрос разрешения/.test(s.text)).at(-1)!;
    const token500 = String(card500.opts.keyboard[0][0].callback_data).split(":")[1];
    await h.agent.handleCallback({
      id: "cb-500",
      data: `p:${token500}:once`,
      message: { chat: { id: 200 }, message_id: card500.messageId },
      from: { id: 7 },
    });
    assert.ok(h.callbacks.includes("cb-500:Ошибка: HTTP 500 Internal Server Error"), h.callbacks.join("\n"));
    assert.equal(h.agent.permissionCards.size, 1);
    assert.equal(h.agent.permByRequest.has("req-http-500"), true);

    // service.json password must never appear in the warn log
    const log = existsSync(h.cfg.logFile) ? readFileSync(h.cfg.logFile, "utf8") : "";
    assert.ok(!log.includes("svc-secret"));
  } finally {
    globalThis.fetch = origFetch;
    await h.agent.stop().catch(() => undefined);
    h.cleanup();
  }
});

test("reconcilePendingPermissions recreates cards for pilot + delegated sessions with session context", async () => {
  const h = makeHarness();
  const origFetch = globalThis.fetch;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(h.cfg.sessionsDb!);
    db.exec("CREATE TABLE session_v2 (id text PRIMARY KEY, title text, directory text)");
    const ins = db.prepare("INSERT INTO session_v2 (id, title, directory) VALUES (?, ?, ?)");
    ins.run("s1", "Telegram Agent", "/work/Assistant");
    ins.run("ses_del", "Delegated Task", "/work/Other");
    db.close();
    h.agent.sessionID = "s1";
    h.agent.leaseHeld = true;
    const now = Date.now();
    mkdirSync(join(h.ctx.location.directory, ".tg-agent"), { recursive: true });
    writeFileSync(
      h.cfg.delegatedSessionsFile,
      JSON.stringify({
        version: 1,
        updatedAt: now,
        sessions: {
          ses_del: { updatedAt: now, title: "Delegated Task" },
          ses_stale: { updatedAt: now - h.agent.cfg.delegatedSessionsTtlMs - 1000 },
        },
      }),
      "utf8",
    );
    writeFileSync(h.cfg.serviceFile, JSON.stringify({ url: "http://127.0.0.1:4096", password: "svc-secret" }), "utf8");
    const requested: string[] = [];
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      requested.push(u);
      if (u.endsWith("/api/session/s1/permission")) {
        return new Response(
          JSON.stringify({ data: [{ id: "per_pilot", sessionID: "s1", action: "shell", resources: ["ls"], save: true }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.endsWith("/api/session/ses_del/permission")) {
        return new Response(
          JSON.stringify({ data: [{ id: "per_del", sessionID: "ses_del", action: "edit", resources: ["a.ts"] }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;

    await h.agent.reconcilePendingPermissions();
    assert.deepEqual(
      requested.map((u) => u.split("/").at(-2)).sort(),
      ["s1", "ses_del"],
      "only pilot + active delegated sessions are queried (stale TTL entry skipped)",
    );
    assert.equal(h.agent.permissionCards.size, 2);
    assert.ok(h.agent.permByRequest.has("per_pilot"));
    assert.ok(h.agent.permByRequest.has("per_del"));
    const cards = h.sent.filter((s) => /Запрос разрешения/.test(s.text));
    assert.equal(cards.length, 2);
    const pilotCard = cards.find((c) => /Действие: shell/.test(c.text))!;
    assert.match(pilotCard.text, /Сессия: Telegram Agent \(s1\)/);
    assert.match(pilotCard.text, /Каталог: \/work\/Assistant/);
    const delCard = cards.find((c) => /Действие: edit/.test(c.text))!;
    assert.match(delCard.text, /Сессия: Delegated Task \(ses_del\)/);
    assert.match(delCard.text, /Каталог: \/work\/Other/);

    // Second reconcile deduplicates by requestID and does not resend cards.
    await h.agent.reconcilePendingPermissions();
    assert.equal(h.agent.permissionCards.size, 2);
    assert.equal(h.sent.filter((s) => /Запрос разрешения/.test(s.text)).length, 2);
  } finally {
    globalThis.fetch = origFetch;
    await h.agent.stop().catch(() => undefined);
    h.cleanup();
  }
});

test("warn() writes to .tg-agent/tg-agent.log with redaction, throttling and rotation", () => {
  const h = makeHarness();
  try {
    h.agent.warn("token 123:abc failed");
    const first = readFileSync(h.cfg.logFile, "utf8");
    assert.match(first, /\[tg-agent\] token \*\*\* failed/);
    assert.ok(!first.includes("123:abc"));
    const linesBefore = first.trim().split("\n").length;
    h.agent.warn("token 123:abc failed"); // identical warning right away: throttled
    assert.equal(readFileSync(h.cfg.logFile, "utf8").trim().split("\n").length, linesBefore);

    writeFileSync(h.cfg.logFile, "x".repeat(600 * 1024), "utf8");
    h.agent.warn("rotated warning");
    assert.ok(existsSync(h.cfg.logFile + ".1"));
    assert.ok(!readFileSync(h.cfg.logFile + ".1", "utf8").includes("rotated warning"));
    const fresh = readFileSync(h.cfg.logFile, "utf8");
    assert.match(fresh, /rotated warning/);
    assert.ok(fresh.length < 600 * 1024);
  } finally {
    h.cleanup();
  }
});
