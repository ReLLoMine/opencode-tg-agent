import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ArchivedMsg } from "./types.ts";

/**
 * Append-only JSONL archive of approved-chat messages (in + out).
 * Deliberately dependency-free; fine for personal volumes.
 */
export class MessageArchive {
  private seen = new Set<string>();
  private loaded = false;

  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) writeFileSync(file, "", "utf8");
  }

  private key(m: ArchivedMsg): string {
    if (m.direction === "reaction") {
      // reactions are repeatable events on the same message: key by actor + time + payload
      const payload = (m.reaction?.added ?? []).join(",") + "/" + (m.reaction?.removed ?? []).join(",");
      return `${m.chatId}:${m.messageId}:reaction:${m.userId ?? "?"}:${m.ts}:${payload}`;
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
    this.seen.add(key);
    try {
      appendFileSync(this.file, JSON.stringify(msg) + "\n", "utf8");
    } catch {
      // archive must never break message flow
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

  read(input: { chatId: number; beforeMessageId?: number; limit?: number }): ArchivedMsg[] {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const all = this.readAll().filter((m) => m.chatId === input.chatId);
    const filtered =
      input.beforeMessageId !== undefined ? all.filter((m) => m.messageId < input.beforeMessageId!) : all;
    filtered.sort((a, b) => a.ts - b.ts || a.messageId - b.messageId);
    return filtered.slice(-limit);
  }

  search(input: { chatId?: number; query: string; limit?: number }): ArchivedMsg[] {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    const needle = input.query.trim().toLowerCase();
    if (!needle) return [];
    const terms = needle.split(/\s+/);
    const all = this.readAll().filter((m) => input.chatId === undefined || m.chatId === input.chatId);
    const hits = all.filter((m) => {
      const reaction = m.reaction ? `${m.reaction.added.join(" ")} ${m.reaction.removed.join(" ")}` : "";
      const hay = `${m.text ?? ""} ${m.userName ?? ""} ${reaction}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    hits.sort((a, b) => b.ts - a.ts);
    return hits.slice(0, limit).sort((a, b) => a.ts - b.ts);
  }
}
