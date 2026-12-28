import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  buildDigestArgs,
  defaultOutDir,
  defaultPython,
  parseDigestOutput,
  resolveProjectPath,
} from "../media-plugin/src/core.ts";

test("media plugin: defaultOutDir is inside the pilot project under .media/digests", () => {
  const fixed = Date.UTC(2026, 11, 28, 13, 5, 9);
  const outFile = defaultOutDir("/home/u/Assistant", "/home/u/Assistant/.media/telegram/123_clip.mp4", ".media/digests", fixed);
  assert.ok(outFile.startsWith(join("/home/u/Assistant", ".media", "digests")));
  assert.match(outFile, /123_clip-\d{8}-\d{6}$/);
  const outUrl = defaultOutDir("/home/u/Assistant", "https://youtu.be/abc?t=1", ".media/digests", fixed);
  assert.match(outUrl, /abc-\d{8}-\d{6}$/);
  assert.equal(resolveProjectPath("/home/u/Assistant", ".tools"), join("/home/u/Assistant", ".tools"));
  assert.equal(resolveProjectPath("/home/u/Assistant", "/opt/media"), "/opt/media");
});

test("media plugin: defaultPython picks platform default and honours MEDIA_PYTHON", () => {
  assert.equal(defaultPython("linux", {}), "python3");
  assert.equal(defaultPython("darwin", {}), "python3");
  assert.equal(defaultPython("win32", {}), "python");
  assert.equal(defaultPython("win32", { MEDIA_PYTHON: "py -3" }), "py -3");
  assert.equal(defaultPython("linux", { MEDIA_PYTHON: "/opt/py/bin/python" }), "/opt/py/bin/python");
});

test("media plugin: buildDigestArgs maps options to video_digest.py flags without shell", () => {
  const { cmd, args } = buildDigestArgs(
    {
      source: "https://youtu.be/abc",
      out: "/tmp/out dir",
      interval: 2,
      max_frames: 8,
      scene_threshold: 0,
      asr: "tinyasr",
      tinyasr_lang: "ru",
      whisper_model: "small",
      max_height: 480,
      max_duration: 120,
      max_size_mb: 50,
      no_install: true,
    },
    "/repo/scripts/video_digest.py",
    "python3",
  );
  assert.equal(cmd, "python3");
  assert.deepEqual(args, [
    "/repo/scripts/video_digest.py",
    "https://youtu.be/abc",
    "--out",
    "/tmp/out dir",
    "--interval",
    "2",
    "--max-frames",
    "8",
    "--scene-threshold",
    "0",
    "--asr",
    "tinyasr",
    "--tinyasr-lang",
    "ru",
    "--whisper-model",
    "small",
    "--max-height",
    "480",
    "--max-duration",
    "120",
    "--max-size-mb",
    "50",
    "--no-install",
  ]);
  // minimal call
  assert.deepEqual(buildDigestArgs({ source: "clip.mp4" }, "s.py", "python").args, ["s.py", "clip.mp4"]);
  // validation
  assert.throws(() => buildDigestArgs({}, "s.py", "python"), /source is required/);
  assert.throws(() => buildDigestArgs({ source: "x", asr: "bad" as any }, "s.py", "python"), /asr/);
  assert.throws(() => buildDigestArgs({ source: "x", tinyasr_lang: "de" }, "s.py", "python"), /tinyasr_lang/);
  assert.throws(() => buildDigestArgs({ source: "x", interval: -1 }, "s.py", "python"), /--interval/);
});

test("media plugin: parseDigestOutput reads OK/SKIP/ERROR lines", () => {
  const ok = parseDigestOutput(
    "OK: digest=/tmp/out/digest.md\nOK: contact_sheet=/tmp/out/contact_sheet.jpg\nOK: frames=4 segments=3\n",
  );
  assert.deepEqual(ok, {
    digestPath: "/tmp/out/digest.md",
    contactSheet: "/tmp/out/contact_sheet.jpg",
    frames: 4,
    segments: 3,
  });
  const skip = parseDigestOutput("СКИП: видео слишком длинное (1 ч 0 мин, лимит 15 мин 0 с) — не буду скачивать | title='X'");
  assert.match(skip.skip!, /слишком длинное/);
  const err = parseDigestOutput("ОШИБКА: файл не найден: x");
  assert.match(err.error!, /файл не найден/);
});
