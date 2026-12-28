import { Plugin } from "@opencode/plugin";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDigestArgs,
  defaultOutDir,
  defaultPython,
  parseDigestOutput,
  resolveProjectPath,
  type DigestInput,
} from "./core.ts";

function runCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
  opts: { signal?: AbortSignal; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let timedOut = false;
    const child = execFile(
      cmd,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (err: any, stdout: string, stderr: string) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        if (err && err.killed) timedOut = true;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "", timedOut });
      },
    );
    child.on("error", () => undefined);
  });
}

function isAbsolutePath(p: string): boolean {
  return isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/");
}

/**
 * OpenCode plugin: media digest (video/audio file or video URL) as a first-class tool.
 * Completely independent from Telegram: wraps scripts/video_digest.py (ffmpeg, yt-dlp, whisper/tinyasr).
 */
export default Plugin.define({
  id: "opencode-media-plugin",
  async setup(ctx) {
    const opts = (ctx.options ?? {}) as Record<string, unknown>;
    const python = typeof opts.python === "string" && opts.python.trim() ? opts.python.trim() : defaultPython();
    const defaultScript = fileURLToPath(new URL("../../scripts/video_digest.py", import.meta.url));
    const script = typeof opts.script === "string" && opts.script.trim() ? opts.script.trim() : defaultScript;
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15 * 60_000;
    const projectDir = ctx.location.directory;
    const outRoot = typeof opts.outDir === "string" && opts.outDir.trim() ? opts.outDir.trim() : ".media/digests";
    const toolsDirOpt = typeof opts.toolsDir === "string" && opts.toolsDir.trim() ? opts.toolsDir.trim() : ".tools";
    const toolsDir = resolveProjectPath(projectDir, toolsDirOpt);

    const tools = await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "media",
        description: "Video/audio/URL digest: sampled frames, contact sheet, Whisper or TinyASR transcript",
      });
      editor.add({
        name: "digest",
        description:
          "Build a markdown digest for a local video/audio file or a video URL (YouTube etc., bounded by yt-dlp pre-check). " +
          "Returns summary lines, paths to digest.md / contact_sheet.jpg / frames, and digest.md content. " +
          "For URLs, metadata (title/duration/size) is checked BEFORE download; over-limit video returns " +
          "a 'СКИП: ...' verdict without downloading — decide yourself what to tell the user.",
        input: {
          type: "object",
          properties: {
            source: { type: "string", description: "Absolute/relative local media path or http(s) video URL" },
            out: { type: "string", description: "Output directory (default: <project>/.media/digests/<slug>-<timestamp>; relative paths resolve against project)" },
            interval: { type: "number", description: "Frame grid interval seconds (default 5)" },
            max_frames: { type: "number", description: "Max grid frames (default 16)" },
            scene_threshold: { type: "number", description: "Scene change threshold (default 0.2, 0 = off)" },
            asr: { type: "string", enum: ["auto", "tinyasr", "whisper", "none"], description: "ASR backend (default auto)" },
            tinyasr_lang: { type: "string", enum: ["en", "ru", "uk"], description: "TinyASR language (default en)" },
            whisper_model: { type: "string", description: "faster-whisper model (default base)" },
            max_height: { type: "number", description: "yt-dlp max height, default 720" },
            max_duration: { type: "number", description: "Max URL duration seconds, default 900 (15 min)" },
            max_size_mb: { type: "number", description: "Max URL approximate size MB, default 256" },
            no_install: { type: "boolean", description: "Never pip-install missing tools" },
          },
          required: ["source"],
          additionalProperties: false,
        },
        options: { namespace: "media", codemode: true },
        execute: async (rawInput: any, context: any) => {
          if (!existsSync(script)) {
            throw new Error(`video_digest.py not found: ${script}`);
          }
          const input = { ...((rawInput ?? {}) as DigestInput) };
          if (!input.out) {
            input.out = defaultOutDir(projectDir, String(input.source ?? ""), outRoot);
          } else if (!isAbsolutePath(String(input.out))) {
            input.out = resolveProjectPath(projectDir, String(input.out));
          }
          let spec: { cmd: string; args: string[] };
          try {
            spec = buildDigestArgs(input, script, python);
          } catch (e) {
            throw new Error(e instanceof Error ? e.message : String(e));
          }
          const env = { ...process.env, MEDIA_TOOLS_DIR: toolsDir };
          const res = await runCommand(spec.cmd, spec.args, timeoutMs, {
            signal: context?.signal,
            cwd: projectDir,
            env,
          });
          const info = parseDigestOutput(res.stdout);
          const parts: string[] = [];
          if (res.stdout.trim()) parts.push(res.stdout.trim());
          if (res.stderr.trim()) parts.push(res.stderr.trim());
          if (res.code !== 0 || info.error) {
            const detail = parts.join("\n").slice(0, 3000);
            const why = res.timedOut
              ? `media digest timed out after ${Math.round(timeoutMs / 1000)}s`
              : `media digest failed (code ${res.code})${info.error ? `: ${info.error}` : ""}`;
            throw new Error(detail ? `${why}\n${detail}` : why);
          }
          if (info.digestPath && existsSync(info.digestPath)) {
            try {
              const digest = readFileSync(info.digestPath, "utf8");
              parts.push(`\n--- digest.md (${info.digestPath}) ---\n${digest.slice(0, 12000)}`);
            } catch {
              // ignore read errors
            }
          }
          return { content: parts.join("\n") };
        },
      });
    });

    return async () => {
      await tools.dispose().catch(() => undefined);
    };
  },
});
