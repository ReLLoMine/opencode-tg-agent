import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TgAgent } from "../src/controller.ts";
import { MessageArchive } from "../src/archive.ts";
import type { AgentConfig } from "../src/config.ts";

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), "tg-agent-ctl-"));
  const cfg: AgentConfig = {
    token: "123:abc",
    apiBase: "https://api.telegram.org",
    chatIDs: [],
    sessionTitle: "Test Agent",
    archiveFile: join(dir, "archive.jsonl"),
    keepAliveMs: 45 * 60_000,
    startupGraceMs: 5000,
    editIntervalMs: 0,
    pollTimeoutSec: 1,
    groupPolicy: "all",
    mediaGroupDelayMs: 5,
    passReactionTtlMs: 60_000,
    permissionCardTtlMs: 600_000,
  };
  const sent: Array<{ chatId: number; text: string; opts: any }> = [];
  const edits: Array<{ chatId: number; messageId: number; text: string }> = [];
  const deleted: Array<{ chatId: number; messageId: number }> = [];
  const callbacks: string[] = [];
  const reactions: Array<{ chatId: number; messageId: number; emoji: string }> = [];
  let nextMsgId = 1000;
  const api: any = {
    sendMessage: async (chatId: number, text: string, opts: any = {}) => {
      sent.push({ chatId, text, opts });
      return { message_id: ++nextMsgId };
    },
    editMessageText: async (chatId: number, messageId: number, text: string) => {
      edits.push({ chatId, messageId, text });
    },
    deleteMessage: async (chatId: number, messageId: number) => {
      deleted.push({ chatId, messageId });
    },
    answerCallbackQuery: async (id: string, text?: string) => {
      callbacks.push(`${id}:${text ?? ""}`);
    },
    sendChatAction: async () => undefined,
    setReaction: async (chatId: number, messageId: number, emoji: string) => {
      reactions.push({ chatId, messageId, emoji });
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
        if (sessionID === "s1") return { id: "s1" };
        throw new Error("not found");
      },
      async create({ title }: any) {
        const id = ++sessionCounter === 1 ? "s1" : `s${sessionCounter}`;
        return { id, title };
      },
      async prompt(input: any) {
        prompts.push(input);
        return {};
      },
      async switchAgent() {},
      async interrupt() {},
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
  return { agent, ctx, cfg, api, sent, edits, deleted, callbacks, reactions, prompts, permReplies, formReplies, synthetics, archive, msg, cleanup };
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
    assert.ok(h.reactions.some((r) => r.chatId === -100 && r.messageId === 5 && r.emoji === "👍"));
  } finally {
    h.cleanup();
  }
});

test("pass reaction 👍 is removed automatically after passReactionTtlMs", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.passReactionTtlMs = 25;
    await h.agent.handleMessage(h.msg(-100, 61, "просто к сведению"));
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    const forMsg = () => h.reactions.filter((r) => r.chatId === -100 && r.messageId === 61).map((r) => r.emoji);
    assert.deepEqual(forMsg(), ["👀", "👍"]);
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(forMsg(), ["👀", "👍", ""]);
    assert.equal(h.agent.reactionTimers.size, 0);
  } finally {
    h.cleanup();
  }
});

test("a newer reaction on the message is not removed by the 👍 auto-clear timer", async () => {
  const h = makeHarness();
  try {
    h.agent.cfg.passReactionTtlMs = 30;
    await h.agent.handleMessage(h.msg(-100, 62, "пас"));
    h.agent.toolPass();
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    // some newer reaction lands on the same message before the timer fires
    await h.agent.applyReaction(-100, 62, "😢");
    await new Promise((r) => setTimeout(r, 80));
    const forMsg = () => h.reactions.filter((r) => r.chatId === -100 && r.messageId === 62).map((r) => r.emoji);
    assert.deepEqual(forMsg(), ["👀", "👍", "😢"]); // no trailing "" clearing the newer reaction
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
    assert.deepEqual(forMsg, ["👀", "👍"]); // timer never fired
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
    // queued: no text notice, only ⏳ on the queued message
    assert.equal(h.sent.filter((s) => s.chatId === 200).length, 0);
    const reactionsFor = (chatId: number, messageId: number) =>
      h.reactions.filter((r) => r.chatId === chatId && r.messageId === messageId).map((r) => r.emoji);
    assert.deepEqual(reactionsFor(200, 2), ["⏳"]);
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(h.prompts.length, 2);
    assert.match(h.prompts[1].text, /chat="me"/);
    assert.deepEqual(reactionsFor(200, 2), ["⏳", "👀"]); // picked up from queue
    await h.agent.handleEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.deepEqual(reactionsFor(200, 2), ["⏳", "👀", ""]);
  } finally {
    h.cleanup();
  }
});

test("permission card goes only to private chats, is shortened, buttons work", async () => {
  const h = makeHarness();
  try {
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
