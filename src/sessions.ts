import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "./types.ts";

export const SESSION_HISTORY_LIMIT = 20;

/** Normalize a timestamp (seconds or milliseconds) to epoch milliseconds. */
export function normalizeTs(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
}

/** Validate/dedupe a session history array from ctx.storage (newest first, capped). */
export function normalizeSessionHistory(
  raw: unknown,
  limit = SESSION_HISTORY_LIMIT,
): SessionRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rec: SessionRecord = { id };
    const createdAt = normalizeTs(r.createdAt);
    const lastUsedAt = normalizeTs(r.lastUsedAt);
    if (createdAt !== undefined) rec.createdAt = createdAt;
    if (lastUsedAt !== undefined) rec.lastUsedAt = lastUsedAt;
    if (typeof r.title === "string" && r.title.trim()) rec.title = r.title.trim();
    if (typeof r.label === "string" && r.label.trim()) rec.label = r.label.trim();
    out.push(rec);
    if (out.length >= limit) break;
  }
  return out;
}

/** Default OpenCode data directory / SQLite database path. */
export function defaultOpenCodeDbPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  if (env.OPENCODE_DATA_DIR) return join(env.OPENCODE_DATA_DIR, "opencode.db");
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "opencode", "opencode.db");
  if (platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "opencode", "opencode.db");
  if (platform === "darwin") return join(home, "Library", "Application Support", "opencode", "opencode.db");
  return join(home, ".local", "share", "opencode", "opencode.db");
}

export interface DbSessionQuery {
  directory?: string;
  title?: string;
  limit?: number;
}

/**
 * Read top-level sessions from the real OpenCode SQLite DB (`session_v2`),
 * filtered by pilot directory or session title (newest first).
 */
export async function readSessionsFromDb(
  dbPath: string,
  query: DbSessionQuery,
): Promise<SessionRecord[]> {
  if (!dbPath || !existsSync(dbPath)) return [];
  const directory = query.directory?.trim();
  const title = query.title?.trim();
  if (!directory && !title) return [];
  const limit = Math.min(Math.max(query.limit ?? SESSION_HISTORY_LIMIT, 1), 100);

  let DatabaseSync: any;
  try {
    const mod: any = await import("node:sqlite");
    DatabaseSync = mod.DatabaseSync;
  } catch {
    return [];
  }
  if (typeof DatabaseSync !== "function") return [];

  let db: any;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    try {
      db = new DatabaseSync(dbPath);
    } catch {
      return [];
    }
  }
  try {
    const conds: string[] = ["parent_id IS NULL"];
    const params: unknown[] = [];
    if (directory && title) {
      conds.push("(directory = ? OR title = ?)");
      params.push(directory, title);
    } else if (directory) {
      conds.push("directory = ?");
      params.push(directory);
    } else {
      conds.push("title = ?");
      params.push(title);
    }
    params.push(limit);
    const stmt = db.prepare(
      `SELECT id, title, directory, time_created, time_updated FROM session_v2` +
        ` WHERE ${conds.join(" AND ")} ORDER BY time_updated DESC LIMIT ?`,
    );
    const rows: any[] = stmt.all(...params) ?? [];
    const out: SessionRecord[] = [];
    for (const r of rows) {
      const id = typeof r?.id === "string" ? r.id : "";
      if (!id) continue;
      const rec: SessionRecord = { id };
      const createdAt = normalizeTs(r.time_created);
      const lastUsedAt = normalizeTs(r.time_updated);
      if (createdAt !== undefined) rec.createdAt = createdAt;
      if (lastUsedAt !== undefined) rec.lastUsedAt = lastUsedAt;
      if (typeof r.title === "string" && r.title.trim()) rec.title = r.title.trim();
      out.push(rec);
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Read id -> parent_id from the real OpenCode SQLite DB (`session_v2`).
 * Throws when the DB/table is unavailable so callers can fail closed.
 */
export async function readSessionParentsFromDb(dbPath: string): Promise<Map<string, string | null>> {
  if (!dbPath) throw new Error("sessions DB path is empty");
  if (!existsSync(dbPath)) throw new Error(`sessions DB not found: ${dbPath}`);

  let DatabaseSync: any;
  try {
    const mod: any = await import("node:sqlite");
    DatabaseSync = mod.DatabaseSync;
  } catch (e) {
    throw new Error(`node:sqlite is unavailable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof DatabaseSync !== "function") throw new Error("node:sqlite DatabaseSync is unavailable");

  let db: any;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    try {
      db = new DatabaseSync(dbPath);
    } catch (e) {
      throw new Error(`cannot open sessions DB: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  try {
    const rows: any[] = db.prepare("SELECT id, parent_id FROM session_v2 WHERE id IS NOT NULL").all() ?? [];
    const parents = new Map<string, string | null>();
    for (const r of rows) {
      const id = typeof r?.id === "string" ? r.id.trim() : "";
      if (!id) continue;
      const parent = typeof r?.parent_id === "string" && r.parent_id.trim() ? r.parent_id.trim() : null;
      parents.set(id, parent);
    }
    return parents;
  } catch (e) {
    throw new Error(`failed to read session_v2 parents: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/** True when `sessionID` is a strict descendant of `ancestorID` via parent_id chain (cycle-safe). */
export function isSessionDescendantOf(
  parents: ReadonlyMap<string, string | null>,
  sessionID: string,
  ancestorID: string,
): boolean {
  const start = String(sessionID ?? "").trim();
  const root = String(ancestorID ?? "").trim();
  if (!start || !root || start === root) return false;
  let cur: string | null | undefined = start;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    const node: string = cur;
    seen.add(node);
    const parent: string | null = parents.get(node) ?? null;
    if (!parent) return false;
    if (parent === root) return true;
    cur = parent;
  }
  return false;
}

export interface SessionContext {
  id: string;
  title?: string;
  directory?: string;
}

/**
 * Read title/directory for one session from OpenCode SQLite DB (`session_v2`).
 * Returns undefined when the DB/row/columns are unavailable (callers fall back to session id).
 */
export async function readSessionContextFromDb(
  dbPath: string,
  sessionID: string,
): Promise<SessionContext | undefined> {
  const id = String(sessionID ?? "").trim();
  if (!id || !dbPath || !existsSync(dbPath)) return undefined;
  let DatabaseSync: any;
  try {
    const mod: any = await import("node:sqlite");
    DatabaseSync = mod.DatabaseSync;
  } catch {
    return undefined;
  }
  if (typeof DatabaseSync !== "function") return undefined;
  let db: any;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    try {
      db = new DatabaseSync(dbPath);
    } catch {
      return undefined;
    }
  }
  try {
    const row: any = db.prepare("SELECT title, directory FROM session_v2 WHERE id = ? LIMIT 1").get(id);
    if (!row) return undefined;
    const out: SessionContext = { id };
    if (typeof row.title === "string" && row.title.trim()) out.title = row.title.trim();
    if (typeof row.directory === "string" && row.directory.trim()) out.directory = row.directory.trim();
    return out;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Parse delegated-sessions registry written by opencode-sessions-plugin:
 * `{ version, updatedAt, sessions: { <id>: { updatedAt, ... } } }` -> id -> updatedAt (ms).
 */
export function parseDelegatedSessionsRegistry(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const sessions = (raw as Record<string, unknown>).sessions;
  if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) return out;
  for (const [key, value] of Object.entries(sessions as Record<string, unknown>)) {
    const id = key.trim();
    if (!id) continue;
    let updatedAt: number | undefined;
    if (typeof value === "number") {
      updatedAt = normalizeTs(value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      updatedAt = normalizeTs((value as Record<string, unknown>).updatedAt);
    }
    if (updatedAt !== undefined) out.set(id, updatedAt);
  }
  return out;
}

/**
 * Merge live OpenCode sessions with the bot's KV history: live data wins on
 * timestamps/title, history supplies labels and sessions missing from the DB.
 * The current bot session is always included and the list is newest first.
 */
export function mergeSessionLists(
  live: SessionRecord[],
  history: SessionRecord[],
  currentId?: string,
  limit = SESSION_HISTORY_LIMIT,
): SessionRecord[] {
  const byId = new Map<string, SessionRecord>();
  const add = (rec: SessionRecord) => {
    if (!rec.id) return;
    const prev = byId.get(rec.id);
    if (!prev) {
      byId.set(rec.id, { ...rec });
      return;
    }
    const createdAt = rec.createdAt ?? prev.createdAt;
    const lastUsedAt = rec.lastUsedAt ?? prev.lastUsedAt;
    const title = rec.title ?? prev.title;
    const label = prev.label ?? rec.label;
    byId.set(rec.id, {
      id: rec.id,
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
      ...(title ? { title } : {}),
      ...(label ? { label } : {}),
    });
  };
  for (const s of live) add(s);
  for (const s of history) add(s);
  if (currentId && !byId.has(currentId)) {
    byId.set(currentId, { id: currentId, lastUsedAt: Date.now() });
  }
  const list = [...byId.values()];
  // Keep list order for equal/missing timestamps; newest lastUsedAt first.
  const indexed = list.map((rec, i) => ({ rec, i }));
  indexed.sort((a, b) => {
    const ta = a.rec.lastUsedAt ?? 0;
    const tb = b.rec.lastUsedAt ?? 0;
    if (tb !== ta) return tb - ta;
    return a.i - b.i;
  });
  const out = indexed.map((x) => x.rec);
  if (currentId) {
    const ci = out.findIndex((s) => s.id === currentId);
    if (ci > 0) {
      const [cur] = out.splice(ci, 1);
      out.unshift(cur);
    }
  }
  return out.slice(0, limit);
}
