import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "video_digest.py");
const PY = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");

function have(bin: string): boolean {
  return spawnSync(bin, ["-version"], { stdio: "ignore" }).status === 0;
}

test("video_digest.py: synthetic clip -> frames + contact sheet + markdown digest (no whisper)", { skip: !have("ffmpeg") }, () => {
  const dir = mkdtempSync(join(tmpdir(), "vdigest-"));
  try {
    const clip = join(dir, "clip.mp4");
    const gen = spawnSync(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10:duration=3",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip,
      ],
      { encoding: "utf8" },
    );
    assert.equal(gen.status, 0, gen.stderr);
    const out = join(dir, "out");
    const r = spawnSync(PY, [SCRIPT, clip, "--out", out, "--interval", "1", "--no-whisper"], { encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(out, "digest.md")));
    assert.ok(existsSync(join(out, "contact_sheet.jpg")));
    const frames = readdirSync(join(out, "frames"));
    assert.ok(frames.length >= 2, `expected frames, got ${frames.length}`);
    const digest = readFileSync(join(out, "digest.md"), "utf8");
    assert.match(digest, /## Таймлайн/);
    assert.match(digest, /\[кадр frames\//);
    assert.match(digest, /contact_sheet\.jpg/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("video_digest.py: words_to_segments groups TinyASR words into timed phrases", () => {
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("vd", "${SCRIPT}")
vd = importlib.util.module_from_spec(spec); spec.loader.exec_module(vd)
g1 = [{"text":"And","start":0.48,"end":0.52},{"text":"so","start":0.8,"end":0.84},{"text":"my","start":1.12,"end":1.28},{"text":"fellow","start":1.28,"end":1.6},{"text":"Americans.","start":1.6,"end":2.2}]
g2 = [{"text":"Ask","start":3.52,"end":3.8},{"text":"not","start":4.32,"end":4.36},{"text":"what","start":5.44,"end":5.48}]
print(json.dumps(vd.words_to_segments([g1, g2]), ensure_ascii=False))
`;
  const r = spawnSync(PY, ["-c", py], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [
    { start: 0.48, end: 2.2, text: "And so my fellow Americans." },
    { start: 3.52, end: 5.48, text: "Ask not what" },
  ]);
});

test("video_digest.py: --asr auto uses built TinyASR when available", () => {
  const toolsRoot = process.env.MEDIA_TOOLS_DIR || join(ROOT, ".tools");
  const cli = join(toolsRoot, "tinyasr", process.platform === "win32" ? "tinyasr_cli.exe" : "tinyasr_cli");
  const model = join(toolsRoot, "tinyasr", "models", "en-ru-uk.tzf");
  if (!existsSync(cli) || !existsSync(model)) {
    return; // skip: TinyASR not built on this machine (run scripts/build_tinyasr.sh)
  }
  const dir = mkdtempSync(join(tmpdir(), "vdigest-asr-"));
  try {
    // tiny silent/tonal clip: proves backend selection and digest output (VAD may find no speech)
    const clip = join(dir, "clip.wav");
    const gen = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-ar", "16000", "-ac", "1", clip],
      { encoding: "utf8" },
    );
    assert.equal(gen.status, 0, gen.stderr);
    const out = join(dir, "out");
    const r = spawnSync(PY, [SCRIPT, clip, "--out", out, "--asr", "auto"], { encoding: "utf8", timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    const digest = readFileSync(join(out, "digest.md"), "utf8");
    assert.match(digest, /- ASR: транскрипт: tinyasr en-ru-uk \(en/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("video_digest.py: URL metadata pre-check refuses too-long video before downloading", () => {
  const dir = mkdtempSync(join(tmpdir(), "vdigest-url-"));
  try {
    const fake = join(dir, "yt-dlp");
    writeFileSync(fake, `#!/bin/sh\necho '{"title":"Long Lecture","uploader":"Uni","duration":3600,"filesize_approx":50000000}'\n`);
    chmodSync(fake, 0o755);
    const out = join(dir, "out");
    const r = spawnSync(PY, [SCRIPT, "https://example.com/lecture", "--out", out, "--no-whisper"], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, YTDLP: fake },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /СКИП: видео слишком длинное \(1 ч 0 мин, лимит 15 мин 0 с\) — не буду скачивать/);
    // nothing downloaded, no digest written
    assert.equal(existsSync(join(out, "source")), false);
    assert.equal(existsSync(join(out, "digest.md")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("video_digest.py: size pre-check also refuses before download", () => {
  const dir = mkdtempSync(join(tmpdir(), "vdigest-size-"));
  try {
    const fake = join(dir, "yt-dlp");
    writeFileSync(fake, `#!/bin/sh\necho '{"title":"Huge","uploader":"Uni","duration":60,"filesize_approx":900000000}'\n`);
    chmodSync(fake, 0o755);
    const out = join(dir, "out");
    const r = spawnSync(PY, [SCRIPT, "https://example.com/huge", "--out", out, "--max-size-mb", "50", "--no-whisper"], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, YTDLP: fake },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /СКИП: видео слишком большое/);
    assert.equal(existsSync(join(out, "source")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
