import { existsSync, readFileSync } from "node:fs";

/** OpenCode local service descriptor from ~/.local/state/opencode/service.json (password is a secret). */
export interface OpencodeServiceInfo {
  url: string;
  password: string;
}

export interface PendingPermissionItem {
  requestID: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: boolean;
}

export type HttpPermissionReplyResult =
  | { kind: "ok"; status: number }
  | { kind: "not_found"; status: number }
  | { kind: "unavailable" }
  | { kind: "error"; detail: string };

export function parseServiceInfo(raw: unknown): OpencodeServiceInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const url = typeof r.url === "string" ? r.url.trim().replace(/\/+$/, "") : "";
  const password = typeof r.password === "string" ? r.password : "";
  if (!/^https?:\/\//i.test(url) || !password) return undefined;
  return { url, password };
}

/** Read service.json fresh (missing/malformed => undefined; never logs its contents). */
export function readServiceInfo(filePath: string): OpencodeServiceInfo | undefined {
  if (!filePath || !existsSync(filePath)) return undefined;
  try {
    return parseServiceInfo(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return undefined;
  }
}

function basicAuth(password: string): string {
  return "Basic " + Buffer.from(`opencode:${password}`, "utf8").toString("base64");
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
  timer.unref?.();
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function describeFetchError(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "AbortError") return "timeout";
    return e.message;
  }
  return String(e);
}

/** Reply to a pending permission via OpenCode HTTP API (works across plugin locations). */
export async function replyPermissionHttp(
  service: OpencodeServiceInfo | undefined,
  sessionID: string,
  requestID: string,
  decision: string,
  timeoutMs = 15_000,
): Promise<HttpPermissionReplyResult> {
  if (!service) return { kind: "unavailable" };
  const sid = encodeURIComponent(String(sessionID ?? "").trim());
  const rid = encodeURIComponent(String(requestID ?? "").trim());
  if (!sid || !rid) return { kind: "error", detail: "empty sessionID/requestID" };
  const url = `${service.url}/api/session/${sid}/permission/${rid}/reply`;
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          Authorization: basicAuth(service.password),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision }),
      },
      timeoutMs,
    );
    if (res.status === 204 || res.status === 200 || res.status === 201) return { kind: "ok", status: res.status };
    if (res.status === 404) return { kind: "not_found", status: 404 };
    return { kind: "error", detail: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}` };
  } catch (e) {
    return { kind: "error", detail: describeFetchError(e) };
  }
}

/** Parse GET /api/session/{sid}/permission response ({data:[...]}, [...], or {permissions:[...]}). */
export function parsePendingPermissionsResponse(raw: unknown, fallbackSessionID: string): PendingPermissionItem[] {
  let rows: unknown[] = [];
  if (Array.isArray(raw)) rows = raw;
  else if (raw && typeof raw === "object") {
    const r = raw as Record<string, any>;
    if (Array.isArray(r.data)) rows = r.data;
    else if (Array.isArray(r.data?.permissions)) rows = r.data.permissions;
    else if (Array.isArray(r.permissions)) rows = r.permissions;
  }
  const fallback = String(fallbackSessionID ?? "").trim();
  const out: PendingPermissionItem[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const r = row as Record<string, any>;
    const requestID = String(r.id ?? r.requestID ?? r.permissionID ?? r.permission?.id ?? "").trim();
    if (!requestID) continue;
    const sessionID = String(r.sessionID ?? r.permission?.sessionID ?? fallback).trim() || fallback;
    const action = String(r.action ?? r.permission?.action ?? "action");
    const rawResources = Array.isArray(r.resources)
      ? r.resources
      : Array.isArray(r.permission?.resources)
        ? r.permission.resources
        : [];
    const resources = rawResources.map(String);
    const saveRaw = r.save !== undefined ? r.save : r.permission?.save;
    const item: PendingPermissionItem = { requestID, sessionID, action, resources };
    if (typeof saveRaw === "boolean") item.save = saveRaw;
    out.push(item);
  }
  return out;
}

/** List pending permissions for one session via OpenCode HTTP API. */
export async function listPendingPermissionsHttp(
  service: OpencodeServiceInfo,
  sessionID: string,
  timeoutMs = 15_000,
): Promise<PendingPermissionItem[]> {
  const sid = encodeURIComponent(String(sessionID ?? "").trim());
  if (!sid) return [];
  let res: Response;
  try {
    res = await fetchWithTimeout(
      `${service.url}/api/session/${sid}/permission`,
      {
        method: "GET",
        headers: { Authorization: basicAuth(service.password) },
      },
      timeoutMs,
    );
  } catch (e) {
    throw new Error(`permission list request failed: ${describeFetchError(e)}`);
  }
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`permission list failed: HTTP ${res.status}`);
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new Error("permission list returned invalid JSON");
  }
  return parsePendingPermissionsResponse(raw, sessionID);
}
