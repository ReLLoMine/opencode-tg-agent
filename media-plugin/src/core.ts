import { isAbsolute, join } from "node:path";

export interface DigestInput {
  source?: string;
  out?: string;
  interval?: number;
  max_frames?: number;
  scene_threshold?: number;
  asr?: "auto" | "tinyasr" | "whisper" | "none";
  tinyasr_lang?: string;
  whisper_model?: string;
  max_height?: number;
  max_duration?: number;
  max_size_mb?: number;
  no_install?: boolean;
}

export function defaultPython(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (env.MEDIA_PYTHON && env.MEDIA_PYTHON.trim()) return env.MEDIA_PYTHON.trim();
  return platform === "win32" ? "python" : "python3";
}

/** Default digest output directory inside the current OpenCode project: <project>/<outRoot>/<slug>-<timestamp>. */
export function defaultOutDir(
  projectDir: string,
  source: string,
  outRoot = ".media/digests",
  now: number = Date.now(),
): string {
  let name = "";
  const src = String(source ?? "").trim();
  if (/^https?:\/\//i.test(src)) {
    try {
      const u = new URL(src);
      name = (u.pathname.split("/").filter(Boolean).pop() || u.hostname).replace(/\.[a-z0-9]{1,8}$/i, "");
    } catch {
      name = "url";
    }
  } else {
    name = src.split(/[\\/]/).pop() || "media";
    name = name.replace(/\.[a-z0-9]{1,8}$/i, "");
  }
  const slug = (name || "media").toLowerCase().replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "media";
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return join(projectDir, outRoot, `${slug}-${stamp}`);
}

/** Resolve an option path against the project dir (absolute stays absolute, ~ expanded to home). */
export function resolveProjectPath(
  projectDir: string,
  p: string,
  home: string = process.env.HOME || process.env.USERPROFILE || "~",
): string {
  let v = String(p ?? "").trim();
  if (v === "~") v = home;
  else if (v.startsWith("~/") || v.startsWith("~\\")) v = join(home, v.slice(2));
  if (isAbsolute(v)) return v;
  return join(projectDir, v);
}

/** Build child_process argv for scripts/video_digest.py (no shell, cross-platform). */
export function buildDigestArgs(
  input: DigestInput,
  scriptPath: string,
  python: string,
): { cmd: string; args: string[] } {
  const source = String(input.source ?? "").trim();
  if (!source) throw new Error("source is required (local file path or http(s) URL)");
  const args: string[] = [scriptPath, source];
  const num = (flag: string, v: unknown, positive = true) => {
    if (v === undefined || v === null || v === "") return;
    const n = Number(v);
    if (!Number.isFinite(n) || (positive && n <= 0)) throw new Error(`${flag}: expected positive number`);
    args.push(flag, String(n));
  };
  if (input.out) args.push("--out", String(input.out));
  num("--interval", input.interval);
  num("--max-frames", input.max_frames);
  num("--scene-threshold", input.scene_threshold, false);
  if (input.asr) {
    if (!["auto", "tinyasr", "whisper", "none"].includes(input.asr)) throw new Error("asr: expected auto|tinyasr|whisper|none");
    args.push("--asr", input.asr);
  }
  if (input.tinyasr_lang) {
    const lang = String(input.tinyasr_lang).toLowerCase();
    if (!["en", "ru", "uk"].includes(lang)) throw new Error("tinyasr_lang: expected en|ru|uk");
    args.push("--tinyasr-lang", lang);
  }
  if (input.whisper_model) args.push("--whisper-model", String(input.whisper_model));
  num("--max-height", input.max_height);
  num("--max-duration", input.max_duration);
  num("--max-size-mb", input.max_size_mb);
  if (input.no_install) args.push("--no-install");
  return { cmd: python, args };
}

export interface DigestOutput {
  digestPath?: string;
  contactSheet?: string;
  frames?: number;
  segments?: number;
  skip?: string;
  error?: string;
}

/** Parse the script's stdout lines ("OK: digest=...", "OK: contact_sheet=...", "OK: frames=N segments=M", "СКИП: ..."). */
export function parseDigestOutput(stdout: string): DigestOutput {
  const out: DigestOutput = {};
  for (const raw of (stdout || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("OK: digest=")) out.digestPath = line.slice("OK: digest=".length).trim();
    else if (line.startsWith("OK: contact_sheet=")) out.contactSheet = line.slice("OK: contact_sheet=".length).trim();
    else if (line.startsWith("OK: frames=")) {
      const m = line.match(/frames=(\d+)\s+segments=(\d+)/);
      if (m) {
        out.frames = Number(m[1]);
        out.segments = Number(m[2]);
      }
    } else if (line.startsWith("СКИП:")) out.skip = line.slice("СКИП:".length).trim();
    else if (line.startsWith("ОШИБКА:")) out.error = line.slice("ОШИБКА:".length).trim();
  }
  return out;
}
