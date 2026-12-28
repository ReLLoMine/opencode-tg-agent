#!/usr/bin/env python3
"""Turn a local video/audio file or a video URL into a compact digest.

Output (in --out dir, default <input>.digest):
  digest.md          markdown: metadata + timeline "timecode — phrase — [frame]" + contact sheet link
  contact_sheet.jpg  JPEG grid of sampled frames (video only)
  frames/            sampled frames (interval grid + scene changes), named grid_tNNN.jpg / scene_tNNN.jpg

Pipeline: ffprobe metadata -> frame grid + scene frames -> contact sheet -> optional faster-whisper
transcript (CPU, .tools/venv) -> merged markdown. URL input is downloaded with yt-dlp (bounded by
--max-height / --max-duration). Everything optional degrades gracefully: no whisper / no network /
no yt-dlp just produce a frames-only digest or a clear error for URL input.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
# Tools (venv/tinyasr) live in the pilot project by default: $MEDIA_TOOLS_DIR or ./.tools
TOOLS_DIR = Path(os.environ.get("MEDIA_TOOLS_DIR") or (Path.cwd() / ".tools")).expanduser().resolve()
VENV_DIR = TOOLS_DIR / "venv"
IS_WIN = os.name == "nt"
VENV_PY = VENV_DIR / ("Scripts/python.exe" if IS_WIN else "bin/python")
VENV_YTDLP = VENV_DIR / ("Scripts/yt-dlp.exe" if IS_WIN else "bin/yt-dlp")
TINYASR_DIR = TOOLS_DIR / "tinyasr"
TINYASR_CLI = TINYASR_DIR / ("tinyasr_cli.exe" if IS_WIN else "tinyasr_cli")
TINYASR_MODEL = TINYASR_DIR / "models" / "en-ru-uk.tzf"
TINYASR_VAD = TINYASR_DIR / "models" / "silero_vad.onnx"
TINYASR_PARA = TINYASR_DIR / "models" / "tinypar.tpar"
MAX_BOT_MEDIA_BYTES = 20 * 1024 * 1024


def run(cmd: list[str], timeout: int | None = None, check: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout, check=check)


def ensure_venv() -> bool:
    try:
        if not VENV_PY.exists():
            TOOLS_DIR.mkdir(parents=True, exist_ok=True)
            r = run([sys.executable, "-m", "venv", str(VENV_DIR)], timeout=120)
            if r.returncode != 0:
                return False
        return VENV_PY.exists()
    except Exception:
        return False





def pip_install(pkg: str, timeout: int = 300) -> bool:
    if not ensure_venv():
        return False
    try:
        r = run([str(VENV_PY), "-m", "pip", "install", "--disable-pip-version-check", "-q", pkg], timeout=timeout)
        return r.returncode == 0
    except Exception:
        return False


def has_module(module: str) -> bool:
    if not VENV_PY.exists():
        return False
    try:
        return run([str(VENV_PY), "-c", f"import {module}"], timeout=30).returncode == 0
    except Exception:
        return False


def find_ytdlp(allow_install: bool = True) -> list[str] | None:
    env = os.environ.get("YTDLP")
    if env and Path(env).exists():
        return [env]
    if VENV_YTDLP.exists():
        return [str(VENV_YTDLP)]
    if has_module("yt_dlp"):
        return [str(VENV_PY), "-m", "yt_dlp"]
    which = shutil.which("yt-dlp")
    if which:
        return [which]
    if allow_install and pip_install("yt-dlp", timeout=180) and VENV_YTDLP.exists():
        return [str(VENV_YTDLP)]
    return None


def is_url(s: str) -> bool:
    return bool(re.match(r"^https?://", s.strip(), re.I))


def human_duration(sec: float) -> str:
    sec = int(round(sec))
    h, m, s = sec // 3600, (sec % 3600) // 60, sec % 60
    if h:
        return f"{h} ч {m} мин"
    if m:
        return f"{m} мин {s} с"
    return f"{s} с"


def inspect_url(url: str, max_duration: int, max_size_mb: float) -> tuple[dict | None, str]:
    """Metadata-only pre-check (yt-dlp --simulate --dump-json): refuse before downloading."""
    ytdlp = find_ytdlp()
    if not ytdlp:
        return None, "yt-dlp недоступен (нет в PATH и не установился в .tools/venv)"
    cmd = [*ytdlp, "--no-playlist", "--no-warnings", "--simulate", "--dump-json", "--", url]
    try:
        r = run(cmd, timeout=120)
    except subprocess.TimeoutExpired:
        return None, "yt-dlp: таймаут проверки метаданных"
    except Exception as e:
        return None, f"yt-dlp: ошибка запуска: {e}"
    meta: dict = {}
    for line in r.stdout.splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                meta = json.loads(line)
                break
            except Exception:
                pass
    if not meta:
        err = (r.stderr or "").strip().splitlines()
        reason = err[-1][:200] if err else f"код {r.returncode}"
        return None, f"yt-dlp: не удалось получить метаданные: {reason}"
    duration = meta.get("duration")
    if duration is None and isinstance(meta.get("formats"), list):
        ds = [f.get("duration") for f in meta["formats"] if isinstance(f.get("duration"), (int, float))]
        if ds:
            duration = max(ds)
    size = meta.get("filesize") or meta.get("filesize_approx")
    if size is None and isinstance(meta.get("formats"), list):
        sizes = [f.get("filesize") or f.get("filesize_approx") for f in meta["formats"]]
        sizes = [x for x in sizes if isinstance(x, (int, float))]
        if sizes:
            size = max(sizes)
    if size is None:
        # Direct media URLs (generic extractor) often lack size metadata: cheap HEAD fallback.
        try:
            import urllib.request

            req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                cl = resp.headers.get("Content-Length")
                if cl and cl.isdigit():
                    size = int(cl)
        except Exception:
            pass
    meta["_duration"] = duration
    meta["_size"] = size
    title = meta.get("title") or "?"
    uploader = meta.get("uploader") or "?"
    if duration is not None and duration > max_duration:
        return meta, f"видео слишком длинное ({human_duration(float(duration))}, лимит {human_duration(max_duration)}) — не буду скачивать"
    if size is not None and max_size_mb > 0 and size > max_size_mb * 1024 * 1024:
        return meta, f"видео слишком большое (~{size / 1048576:.1f} МБ, лимит {max_size_mb:g} МБ) — не буду скачивать"
    if duration is None and size is None:
        # Nothing limiting is known from metadata; still bounded by --max-duration in the download step.
        pass
    return meta, ""


def download_url(url: str, out_dir: Path, max_height: int, max_duration: int, max_size_mb: float = 256.0) -> tuple[Path | None, str]:
    ytdlp = find_ytdlp()
    if not ytdlp:
        return None, "yt-dlp недоступен (нет в PATH и не установился в .tools/venv)"
    dl_dir = out_dir / "source"
    dl_dir.mkdir(parents=True, exist_ok=True)
    fmt = (
        f"bestvideo[height<=?{max_height}][ext=mp4]+bestaudio[ext=m4a]/"
        f"best[height<=?{max_height}]/best[height<=?{max_height}]/best"
    )
    cmd = [
        *ytdlp,
        "--no-playlist",
        "--no-warnings",
        "--restrict-filenames",
        "-f",
        fmt,
        "--max-filesize",
        f"{max(0.001, max_size_mb):g}M" if max_size_mb > 0 else "1T",
        "--max-downloads",
        "1",
        "-o",
        str(dl_dir / "%(id)s.%(ext)s"),
        "--print",
        "after_move:filepath",
        "--",
        url,
    ]
    try:
        r = run(cmd, timeout=max(60, min(600, max_duration * 2)))
    except subprocess.TimeoutExpired:
        return None, f"yt-dlp: таймаут скачивания (>{max(60, min(600, max_duration * 2))}с)"
    except Exception as e:
        return None, f"yt-dlp: ошибка запуска: {e}"
    lines = [l.strip().strip("'\"").strip() for l in r.stdout.splitlines() if l.strip()]
    for line in reversed(lines):
        p = Path(line)
        if p.exists() and p.is_file():
            return p, f"yt-dlp скачал {p.name} (лимиты: {max_height}p, {max_duration}с)"
    # fallback: whatever yt-dlp actually placed into the download dir
    produced = [p for p in dl_dir.iterdir() if p.is_file()] if dl_dir.exists() else []
    if produced:
        p = max(produced, key=lambda x: x.stat().st_mtime)
        return p, f"yt-dlp скачал {p.name} (лимиты: {max_height}p, {max_duration}с)"
    err = (r.stderr or "").strip().splitlines()
    reason = err[-1] if err else f"код {r.returncode}"
    if "duration" in reason.lower() and "match" in reason.lower():
        reason = f"видео длиннее лимита {max_duration}с (или не прошло match-filter)"
    return None, f"yt-dlp не скачал видео: {reason[:200]}"


def ffprobe(path: Path) -> dict[str, Any]:
    try:
        r = run(
            [
                "ffprobe",
                "-v",
                "error",
                "-print_format",
                "json",
                "-show_format",
                "-show_streams",
                str(path),
            ],
            timeout=60,
        )
        if r.returncode != 0:
            return {}
        return json.loads(r.stdout or "{}")
    except Exception:
        return {}


def fmt_ts(sec: float) -> str:
    sec = max(0, int(round(sec)))
    return f"{sec // 3600:02d}:{(sec % 3600) // 60:02d}:{sec % 60:02d}" if sec >= 3600 else f"{sec // 60:02d}:{sec % 60:02d}"


def extract_grid_frames(path: Path, frames_dir: Path, duration: float, interval: float, max_frames: int) -> list[dict]:
    frames: list[dict] = []
    if duration <= 0:
        return frames
    times: list[float] = []
    t = 0.0
    while t < max(duration, 0.5) and len(times) < max_frames:
        times.append(min(t, max(0.0, duration - 0.1)))
        t += interval
    if not times:
        times = [0.0]
    for i, ts in enumerate(times):
        out = frames_dir / f"grid_t{fmt_ts(ts).replace(':', '')}.jpg"
        r = run(
            [
                "ffmpeg",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                f"{ts:.3f}",
                "-i",
                str(path),
                "-frames:v",
                "1",
                "-q:v",
                "3",
                str(out),
            ],
            timeout=90,
        )
        if r.returncode == 0 and out.exists():
            frames.append({"file": f"frames/{out.name}", "time": ts, "kind": "grid"})
    return frames


def extract_scene_frames(path: Path, frames_dir: Path, threshold: float, max_scene: int = 12) -> list[dict]:
    try:
        r = run(
            [
                "ffmpeg",
                "-hide_banner",
                "-loglevel",
                "info",
                "-y",
                "-i",
                str(path),
                "-vf",
                f"select='gt(scene,{threshold})',showinfo",
                "-vsync",
                "vfr",
                "-frames:v",
                str(max_scene),
                "-q:v",
                "3",
                str(frames_dir / "scene_%03d.jpg"),
            ],
            timeout=180,
        )
    except Exception:
        return []
    times = [float(x) for x in re.findall(r"pts_time:([0-9.]+)", r.stderr or "")]
    frames: list[dict] = []
    for i, f in enumerate(sorted(frames_dir.glob("scene_*.jpg"))):
        ts = times[i] if i < len(times) else float(i)
        frames.append({"file": f"frames/{f.name}", "time": ts, "kind": "scene"})
    return frames


def build_contact_sheet(input_dir: Path, frames: list[dict], out_path: Path, limit: int = 16) -> bool:
    if not frames:
        return False
    chosen = sorted(frames, key=lambda f: f["time"])
    if len(chosen) > limit:
        step = len(chosen) / limit
        chosen = [chosen[int(i * step)] for i in range(limit)]
    tmp = Path(tempfile.mkdtemp(prefix="seq_", dir=str(out_path.parent)))
    try:
        n = 0
        for fr in chosen:
            src = input_dir / fr["file"]
            if not src.exists():
                continue
            n += 1
            shutil.copyfile(src, tmp / f"img_{n:03d}.jpg")
        if n == 0:
            return False
        cols = min(4, n)
        rows = (n + cols - 1) // cols
        cmd = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-start_number",
            "1",
            "-i",
            str(tmp / "img_%03d.jpg"),
            "-filter_complex",
            f"scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black,tile={cols}x{rows}",
            "-frames:v",
            "1",
            str(out_path),
        ]
        r = run(cmd, timeout=120)
        return r.returncode == 0 and out_path.exists()
    except Exception:
        return False
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


WHISPER_HELPER = r"""
import json, subprocess, sys
audio, out_path, model_name, lang = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
import numpy as np
# Decode via ffmpeg to 16 kHz mono float32 (avoids PyAV version quirks in faster-whisper)
raw = subprocess.run(
    ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", audio, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
    stdout=subprocess.PIPE, check=True,
).stdout
signal = np.frombuffer(raw, dtype=np.float32)
from faster_whisper import WhisperModel
model = WhisperModel(model_name, device="cpu", compute_type="int8")
kwargs = {"vad_filter": True}
if lang and lang != "auto":
    kwargs["language"] = lang
segments, info = model.transcribe(signal, **kwargs)
out = [{"start": float(s.start), "end": float(s.end), "text": s.text.strip()} for s in segments if s.text and s.text.strip()]
json.dump({"language": getattr(info, "language", None), "segments": out}, open(out_path, "w"), ensure_ascii=False)
"""


def tinyasr_available() -> bool:
    return TINYASR_CLI.exists() and TINYASR_MODEL.exists() and TINYASR_VAD.exists()


def words_to_segments(word_groups: list[list[dict]]) -> list[dict]:
    """Group TinyASR word-level results (JSON arrays of {text,start,end}) into timeline segments."""
    words: list[dict] = []
    for group in word_groups:
        for w in group or []:
            text = str(w.get("text", "")).strip()
            if not text:
                continue
            words.append({"text": text, "start": float(w.get("start", 0) or 0), "end": float(w.get("end", 0) or 0)})
    segs: list[dict] = []
    cur: list[dict] = []
    for w in words:
        if cur:
            gap = w["start"] - cur[-1]["end"]
            if gap > 1.2:
                segs.append(_join_words(cur))
                cur = []
        cur.append(w)
        if re.search(r"[.!?…]$", w["text"]):
            segs.append(_join_words(cur))
            cur = []
    if cur:
        segs.append(_join_words(cur))
    return [s for s in segs if s["text"]]


def _join_words(ws: list[dict]) -> dict:
    txt = ""
    for w in ws:
        t = w["text"]
        if not txt:
            txt = t
        elif re.match(r"^[,.;:!?…)\]}]", t):
            txt += t
        else:
            txt += " " + t
    return {"start": ws[0]["start"], "end": ws[-1]["end"], "text": txt.strip()}


def transcribe_tinyasr(
    audio_path: Path, out_dir: Path, lang: str, threads: int, beam: int
) -> tuple[list[dict] | None, str]:
    if not tinyasr_available():
        return None, "tinyasr не собран (запусти scripts/build_tinyasr.sh)"
    raw = out_dir / "_tinyasr.f32"
    try:
        dec = run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(audio_path),
             "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", str(raw)],
            timeout=180,
        )
        if dec.returncode != 0 or not raw.exists():
            return None, f"tinyasr пропущен: ffmpeg decode failed: {(dec.stderr or '')[:150]}"
        cmd = [
            str(TINYASR_CLI), "--model", str(TINYASR_MODEL), "--vad", str(TINYASR_VAD),
            "--lang", lang, "--beam", str(beam), "--threads", str(max(1, threads)), "--pcm", str(raw),
        ]
        if TINYASR_PARA.exists():
            cmd += ["--para", str(TINYASR_PARA)]
        t0 = time.time()
        r = run(cmd, timeout=900)
        dt = time.time() - t0
    except subprocess.TimeoutExpired:
        return None, "tinyasr пропущен: таймаут распознавания"
    except Exception as e:
        return None, f"tinyasr пропущен: {e}"
    finally:
        try:
            raw.unlink()
        except Exception:
            pass
    if r.returncode != 0:
        tail = (r.stderr or "").strip().splitlines()
        return None, f"tinyasr пропущен: {tail[-1][:200] if tail else 'код ' + str(r.returncode)}"
    groups: list[list[dict]] = []
    for line in (r.stdout or "").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            val = json.loads(line)
        except Exception:
            continue
        if isinstance(val, list):
            groups.append(val)
        elif isinstance(val, dict):
            groups.append([val])
    segs = words_to_segments(groups)
    return segs, f"транскрипт: tinyasr en-ru-uk ({lang}, beam {beam}, {dt:.2f} с)"


def transcribe_whisper(audio_path: Path, out_dir: Path, model_name: str, lang: str) -> tuple[list[dict] | None, str]:
    if not ensure_venv():
        return None, "whisper пропущен: не удалось создать .tools/venv"
    if not has_module("faster_whisper"):
        if not pip_install("faster-whisper", timeout=420):
            return None, "whisper пропущен: faster-whisper не установился (нет сети?)"
    helper = out_dir / "_whisper_run.py"
    result = out_dir / "_whisper_result.json"
    helper.write_text(WHISPER_HELPER, encoding="utf-8")
    try:
        t0 = time.time()
        r = run(
            [str(VENV_PY), str(helper), str(audio_path), str(result), model_name, lang],
            timeout=900,
        )
        dt = time.time() - t0
    except subprocess.TimeoutExpired:
        return None, "whisper пропущен: таймаут модели/транскрипции"
    except Exception as e:
        return None, f"whisper пропущен: {e}"
    finally:
        pass
    try:
        if r.returncode != 0 or not result.exists():
            err = (r.stderr or "").strip().splitlines()
            tail = err[-1][:200] if err else f"код {r.returncode}"
            return None, f"whisper пропущен: {tail}"
        data = json.loads(result.read_text(encoding="utf-8"))
        return data.get("segments", []), f"транскрипт: faster-whisper {model_name} (язык: {data.get('language') or '?'}, {dt:.2f} с)"
    except Exception as e:
        return None, f"whisper пропущен: {e}"
    finally:
        for p in (helper, result):
            try:
                p.unlink()
            except Exception:
                pass


def nearest_frame(frames: list[dict], t: float) -> str | None:
    if not frames:
        return None
    best = min(frames, key=lambda f: abs(f["time"] - t))
    return best["file"]


def main() -> int:
    ap = argparse.ArgumentParser(description="Video/voice digest: frames + contact sheet + optional whisper transcript")
    ap.add_argument("source", help="local media file or video URL (youtube etc., downloaded via yt-dlp)")
    ap.add_argument("--out", help="output directory (default: <file>.digest or ./video_digest_<ts>)")
    ap.add_argument("--interval", type=float, default=5.0, help="frame grid interval in seconds (default 5)")
    ap.add_argument("--max-frames", type=int, default=16, help="max grid frames (default 16)")
    ap.add_argument("--scene-threshold", type=float, default=0.2, help="scene change threshold (default 0.2, 0=off)")
    ap.add_argument("--max-height", type=int, default=720, help="yt-dlp max height (default 720)")
    ap.add_argument("--max-duration", type=int, default=900, help="max duration seconds for URL input (default 900 = 15 min)")
    ap.add_argument("--max-size-mb", type=float, default=256.0, help="max approximate size MB for URL input (default 256)")
    ap.add_argument("--asr", choices=["auto", "tinyasr", "whisper", "none"], default="auto",
                    help="ASR backend: auto (tinyasr if built, else whisper), tinyasr, whisper, none (default auto)")
    ap.add_argument("--whisper-model", default="base", help="faster-whisper model: base/small/... (default base)")
    ap.add_argument("--whisper-lang", default="auto", help="whisper language or auto (default auto)")
    ap.add_argument("--tinyasr-lang", default="en", help="tinyasr language: en|ru|uk (default en)")
    ap.add_argument("--tinyasr-threads", type=int, default=min(4, os.cpu_count() or 1), help="tinyasr threads (default min(4, cpu))")
    ap.add_argument("--tinyasr-beam", type=int, default=4, help="tinyasr beam width (default 4, 1=greedy)")
    ap.add_argument("--no-whisper", action="store_true", help="backward-compatible alias for --asr none")
    ap.add_argument("--no-install", action="store_true", help="never pip-install missing tools")
    args = ap.parse_args()

    source = args.source.strip()
    url_mode = is_url(source)
    url_meta: dict = {}
    if not args.out:
        slug_src = source
        if url_mode:
            try:
                from urllib.parse import urlparse

                pu = urlparse(source)
                slug_src = (Path(pu.path).name or pu.hostname or "url")
            except Exception:
                slug_src = "url"
        slug = re.sub(r"[^\w.-]+", "_", Path(slug_src).stem or "media").strip("_")[:40] or "media"
        stamp = time.strftime("%Y%m%d-%H%M%S")
        args.out = str(Path.cwd() / ".media" / "digests" / f"{slug}-{stamp}")
    if url_mode:
        out_dir = Path(args.out).expanduser()
        out_dir.mkdir(parents=True, exist_ok=True)
        meta, refuse = inspect_url(source, args.max_duration, args.max_size_mb)
        if meta:
            url_meta = meta
            print(
                f"метаданные: title={meta.get('title')!r} uploader={meta.get('uploader')!r} "
                f"duration={meta.get('_duration')} size={meta.get('_size')}",
                file=sys.stderr,
            )
        if refuse:
            # Not an error and not a message to the chat: the verdict goes back to the agent,
            # which decides what to tell the user.
            d = meta.get("_duration") if meta else None
            print(
                f"СКИП: {refuse} | title={meta.get('title') if meta else '?'!r} "
                f"duration={human_duration(float(d)) if isinstance(d, (int, float)) else '?'} "
                f"uploader={meta.get('uploader') if meta else '?'!r}"
            )
            return 0
        if meta is None:
            print(f"ОШИБКА: {refuse}", file=sys.stderr)
            return 2
        media, note = download_url(source, out_dir, args.max_height, args.max_duration, args.max_size_mb)
        if media is None:
            print(f"ОШИБКА: {note}", file=sys.stderr)
            return 2
        print(note, file=sys.stderr)
    else:
        media = Path(source).expanduser()
        if not media.exists():
            print(f"ОШИБКА: файл не найден: {media}", file=sys.stderr)
            return 2
        out_dir = Path(args.out).expanduser()
        out_dir.mkdir(parents=True, exist_ok=True)

    frames_dir = out_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    probe = ffprobe(media)
    streams = probe.get("streams", [])
    vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
    astream = next((s for s in streams if s.get("codec_type") == "audio"), None)
    fmt = probe.get("format", {})
    duration = float(fmt.get("duration") or 0)
    size = media.stat().st_size if media.exists() else int(fmt.get("size") or 0)

    frames: list[dict] = []
    warnings: list[str] = []
    if vstream:
        frames += extract_grid_frames(media, frames_dir, duration, max(0.2, args.interval), max(1, args.max_frames))
        if args.scene_threshold > 0:
            frames += extract_scene_frames(media, frames_dir, args.scene_threshold)
    contact = out_dir / "contact_sheet.jpg"
    has_contact = build_contact_sheet(out_dir, frames, contact) if frames else False

    segments: list[dict] | None = None
    asr_note = "ASR отключён"
    asr_mode = "none" if args.no_whisper else args.asr
    if not astream:
        asr_note = "аудиодорожки нет"
    elif asr_mode == "none":
        asr_note = "ASR отключён (--asr none / --no-whisper)"
    elif asr_mode == "auto":
        if tinyasr_available():
            segments, asr_note = transcribe_tinyasr(media, out_dir, args.tinyasr_lang, args.tinyasr_threads, args.tinyasr_beam)
            if segments is None:
                segments, asr_note = transcribe_whisper(media, out_dir, args.whisper_model, args.whisper_lang)
        else:
            segments, asr_note = transcribe_whisper(media, out_dir, args.whisper_model, args.whisper_lang)
    elif asr_mode == "tinyasr":
        segments, asr_note = transcribe_tinyasr(media, out_dir, args.tinyasr_lang, args.tinyasr_threads, args.tinyasr_beam)
    else:
        segments, asr_note = transcribe_whisper(media, out_dir, args.whisper_model, args.whisper_lang)

    lines: list[str] = []
    lines.append("# Видео-дайджест")
    lines.append("")
    lines.append(f"- Источник: `{source}`")
    if url_mode:
        if url_meta.get("title"):
            lines.append(f"- Название: {url_meta.get('title')}")
        if url_meta.get("uploader"):
            lines.append(f"- Автор/канал: {url_meta.get('uploader')}")
        lines.append(f"- Скачано: `{media}` (лимиты: ≤{args.max_height}p, ≤{human_duration(args.max_duration)}, ≤{args.max_size_mb:g} МБ)")
    lines.append(f"- Файл: `{media.name}` ({size / 1048576:.2f} МБ)")
    lines.append(f"- Длительность: {fmt_ts(duration)} ({duration:.1f} с)")
    if vstream:
        lines.append(
            f"- Видео: {vstream.get('codec_name', '?')} {vstream.get('width', '?')}x{vstream.get('height', '?')}"
            + (f" @ {vstream.get('avg_frame_rate')} fps" if vstream.get("avg_frame_rate") else "")
        )
    if astream:
        lines.append(f"- Аудио: {astream.get('codec_name', '?')}, {astream.get('channels', '?')} канал(ов)")
    lines.append(f"- ASR: {asr_note}")
    if has_contact:
        lines.append(f"- Контактный лист: `contact_sheet.jpg` (кадров: {len(frames)})")
        lines.append("")
        lines.append("![contact sheet](contact_sheet.jpg)")
    lines.append("")
    lines.append("## Таймлайн")
    lines.append("")
    if segments:
        for seg in segments:
            t = float(seg["start"])
            frame = nearest_frame(frames, t)
            fr = f" — [кадр {frame}]" if frame else ""
            lines.append(f"- [{fmt_ts(t)}] {seg['text']}{fr}")
    elif frames:
        for fr in sorted(frames, key=lambda f: f["time"]):
            lines.append(f"- [{fmt_ts(fr['time'])}] — [кадр {fr['file']}]")
    else:
        lines.append("- (нет кадров и транскрипта)")
    lines.append("")
    if frames:
        lines.append("## Кадры")
        lines.append("")
        for fr in sorted(frames, key=lambda f: f["time"]):
            lines.append(f"- [{fmt_ts(fr['time'])}] `{fr['file']}` ({fr['kind']})")
        lines.append("")
    if warnings:
        lines.append("## Предупреждения")
        for w in warnings:
            lines.append(f"- {w}")
        lines.append("")

    digest_path = out_dir / "digest.md"
    digest_path.write_text("\n".join(lines), encoding="utf-8")
    print(f"OK: digest={digest_path}")
    if has_contact:
        print(f"OK: contact_sheet={contact}")
    print(f"OK: frames={len(frames)} segments={len(segments or [])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
