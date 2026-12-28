import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ArchivedMsg } from "./types.ts";

/** Author label matching formatHistoryLine semantics (agent for outgoing/delete/agent-edit events). */
export function archivedAuthor(m: ArchivedMsg): string {
  const isUser =
    m.direction === "in" ||
    m.direction === "reaction" ||
    m.direction === "poll_answer" ||
    m.direction === "ask" ||
    (m.direction === "edit" && (m.userId !== undefined || m.userName !== undefined));
  return isUser ? m.userName ?? `user${m.userId ?? "?"}` : "agent";
}

export interface ArchiveOptions {
  maxBytes?: number;
  retentionDays?: number;
}

/**
 * Append-only JSONL archive of approved-chat messages (in + out + events).
 * Deliberately dependency-free; fine for personal volumes. Optional retention:
 * maxBytes (keep newest entries within budget) and retentionDays (drop older entries).
 */
export class MessageArchive {
  private seen = new Set<string>();
  private loaded = false;
  private pruning = false;
  private readonly maxBytes: number;
  private readonly retentionDays: number;

  constructor(private readonly file: string, opts: ArchiveOptions = {}) {
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) writeFileSync(file, "", "utf8");
    this.maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 0;
    this.retentionDays = Number(opts.retentionDays) > 0 ? Number(opts.retentionDays) : 0;
    if (this.maxBytes > 0 || this.retentionDays > 0) this.prune();
  }

  private key(m: ArchivedMsg): string {
    if (m.direction !== "in" && m.direction !== "out") {
      // repeatable events on the same message (reactions, edits, poll answers): key by time/actor/payload
      const payload = m.reaction ? (m.reaction.added ?? []).join(",") + "/" + (m.reaction.removed ?? []).join(",") : "";
      return `${m.chatId}:${m.messageId}:${m.direction}:${m.userId ?? "?"}:${m.ts}:${payload}`;
    }
    return `${m.chatId}:${m.messageId}:${m.direction}`;
  }

  private loadSeen(): void {
    if (this.loaded) return;
    this.loaded = true;
    for (const m of this.readAll()) this.seen.add(this.key(m));
  }

  append(msg: ArchivedMsg): void {
    this.loadSeen();
    const key = this.key(msg);
    if (this.seen.has(key)) return;
    try {
      appendFileSync(this.file, JSON.stringify(msg) + "\n", "utf8");
      this.seen.add(key);
      if (this.maxBytes > 0 || this.retentionDays > 0) this.prune();
    } catch {
      // archive must never break message flow; keep the key unseen so a retry can still append
    }
  }

  /** Size/line stats for diagnostics. */
  stats(): { path: string; bytes: number; entries: number } {
    const bytes = existsSync(this.file) ? statSync(this.file).size : 0;
    const entries = existsSync(this.file)
      ? readFileSync(this.file, "utf8")
          .split("\n")
          .filter((l) => l.trim().length > 0).length
      : 0;
    return { path: this.file, bytes, entries };
  }

  /** Drop entries older than retentionDays and the oldest entries until the file fits maxBytes. */
  prune(now = Date.now()): void {
    if (this.pruning) return;
    if (this.maxBytes <= 0 && this.retentionDays <= 0) return;
    this.pruning = true;
    try {
      let all = this.readAll();
      if (this.retentionDays > 0) {
        const cutoff = now - this.retentionDays * 86_400_000;
        all = all.filter((m) => (m.ts || 0) >= cutoff);
      }
      let lines = all.map((m) => JSON.stringify(m));
      if (this.maxBytes > 0) {
        let total = lines.reduce((s, l) => s + Buffer.byteLength(l) + 1, 0);
        let drop = 0;
        while (drop < lines.length - 1 && total > this.maxBytes) {
          total -= Buffer.byteLength(lines[drop]) + 1;
          drop++;
        }
        lines = lines.slice(drop);
      }
      const content = lines.length ? lines.join("\n") + "\n" : "";
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, content, "utf8");
      renameSync(tmp, this.file);
      this.seen = new Set<string>();
      for (const l of lines) {
        try {
          this.seen.add(this.key(JSON.parse(l) as ArchivedMsg));
        } catch {
          // ignore
        }
      }
      this.loaded = true;
    } catch {
      try {
        const tmp = `${this.file}.${process.pid}.tmp`;
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // ignore
      }
    } finally {
      this.pruning = false;
    }
  }

  private readAll(): ArchivedMsg[] {
    if (!existsSync(this.file)) return [];
    const out: ArchivedMsg[] = [];
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as ArchivedMsg;
        if (m && typeof m.chatId === "number" && typeof m.messageId === "number") out.push(m);
      } catch {
        // skip corrupt line
      }
    }
    return out;
  }

  /** Filtered archive query used by telegram_history/telegram_search (author/date/text/env filters). */
  query(input: {
    chatId?: number;
    threadId?: number;
    query?: string;
    from?: string;
    since?: number;
    until?: number;
    beforeMessageId?: number;
    limit?: number;
    sort?: "asc" | "desc";
  }): ArchivedMsg[] {
    const needle = input.query?.trim().toLowerCase() ?? "";
    const terms = needle ? needle.split(/\s+/) : [];
    const fromRaw = input.from?.trim().toLowerCase() ?? "";
    const fromNeedle = fromRaw.replace(/^@/, "");
    let all = this.readAll().filter((m) => {
      if (input.chatId !== undefined && m.chatId !== input.chatId) return false;
      if (input.threadId !== undefined && m.threadId !== input.threadId) return false;
      if (input.beforeMessageId !== undefined && !(m.messageId < input.beforeMessageId)) return false;
      if (input.since !== undefined && !(m.ts >= input.since)) return false;
      if (input.until !== undefined && !(m.ts <= input.until)) return false;
      if (fromRaw) {
        const who = archivedAuthor(m);
        const hay = `${who} ${m.userName ?? ""} ${m.userId ?? ""} ${m.forwardFrom ?? ""}`.toLowerCase();
        if (!hay.includes(fromRaw) && !(fromNeedle && hay.includes(fromNeedle))) return false;
      }
      if (terms.length > 0) {
        const reaction = m.reaction ? `${m.reaction.added.join(" ")} ${m.reaction.removed.join(" ")}` : "";
        const kind =
          m.direction === "delete"
            ? "deleted delete"
            : m.direction === "edit"
              ? "edited edit"
              : m.direction === "reaction"
                ? "reaction"
                : m.direction === "ask"
                  ? "ask answer"
                  : "";
        const hay2 = `${m.text ?? ""} ${m.userName ?? ""} ${archivedAuthor(m)} ${reaction} ${m.forwardFrom ?? ""} ${kind}`.toLowerCase();
        if (!terms.every((t) => hay2.includes(t))) return false;
      }
      return true;
    });
    all.sort((a, b) => a.ts - b.ts || a.messageId - b.messageId);
    const explicitLimit =
      input.limit !== undefined && Number.isFinite(Number(input.limit))
        ? Math.min(500, Math.max(1, Math.floor(Number(input.limit))))
        : undefined;
    if (input.sort === "desc") {
      all.sort((a, b) => b.ts - a.ts || b.messageId - a.messageId);
      return explicitLimit ? all.slice(0, explicitLimit) : all;
    }
    if (input.sort === "asc") {
      return explicitLimit ? all.slice(0, explicitLimit) : all;
    }
    return explicitLimit ? all.slice(-explicitLimit) : all;
  }

  /** All entries of a chat after a message id, chronological (newest capped at 100). */
  since(chatId: number, afterMessageId: number, limit = 100): ArchivedMsg[] {
    const all = this.readAll()
      .filter((m) => m.chatId === chatId && m.messageId > afterMessageId)
      .sort((a, b) => a.ts - b.ts || a.messageId - b.messageId);
    const cap = Math.min(Math.max(limit, 1), 100);
    return all.length > cap ? all.slice(-cap) : all;
  }

  /** Neighbors around messageId in one chat (target + up to `before`/`after` archived entries). */
  window(input: {
    chatId: number;
    messageId: number;
    before: number;
    after: number;
  }): { before: ArchivedMsg[]; target?: ArchivedMsg; after: ArchivedMsg[] } {
    const all = this.readAll()
      .filter((m) => m.chatId === input.chatId)
      .sort((a, b) => a.ts - b.ts || a.messageId - b.messageId);
    let idx = all.findIndex(
      (m) => m.messageId === input.messageId && (m.direction === "in" || m.direction === "out"),
    );
    if (idx < 0) idx = all.findIndex((m) => m.messageId === input.messageId);
    if (idx < 0) return { before: [], after: [] };
    const beforeN = Math.min(Math.max(Math.floor(input.before), 0), 50);
    const afterN = Math.min(Math.max(Math.floor(input.after), 0), 50);
    return {
      before: all.slice(Math.max(0, idx - beforeN), idx),
      target: all[idx],
      after: all.slice(idx + 1, idx + 1 + afterN),
    };
  }

  read(input: { chatId: number; beforeMessageId?: number; limit?: number; threadId?: number }): ArchivedMsg[] {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const all = this.readAll().filter(
      (m) =>
        m.chatId === input.chatId &&
        (input.threadId === undefined || m.threadId === input.threadId),
    );
    const filtered =
      input.beforeMessageId !== undefined ? all.filter((m) => m.messageId < input.beforeMessageId!) : all;
    filtered.sort((a, b) => a.ts - b.ts || a.messageId - b.messageId);
    return filtered.slice(-limit);
  }

  search(input: { chatId?: number; query: string; limit?: number; threadId?: number }): ArchivedMsg[] {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    const needle = input.query.trim().toLowerCase();
    if (!needle) return [];
    const terms = needle.split(/\s+/);
    const all = this.readAll().filter(
      (m) =>
        (input.chatId === undefined || m.chatId === input.chatId) &&
        (input.threadId === undefined || m.threadId === input.threadId),
    );
    const hits = all.filter((m) => {
      const reaction = m.reaction ? `${m.reaction.added.join(" ")} ${m.reaction.removed.join(" ")}` : "";
      const kind =
        m.direction === "delete"
          ? "deleted delete"
          : m.direction === "edit"
            ? "edited edit"
            : m.direction === "reaction"
              ? "reaction"
              : m.direction === "ask"
                ? "ask answer"
                : "";
      const hay = `${m.text ?? ""} ${m.userName ?? ""} ${archivedAuthor(m)} ${reaction} ${m.forwardFrom ?? ""} ${kind}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    hits.sort((a, b) => b.ts - a.ts);
    return hits.slice(0, limit).sort((a, b) => a.ts - b.ts);
  }
}
