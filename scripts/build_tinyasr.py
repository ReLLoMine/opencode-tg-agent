#!/usr/bin/env python3
"""Cross-platform builder/downloader for TinyASR native CLI + models (Linux/Windows/macOS).

TinyASR source/models are GPL-3.0-or-later and are NOT stored in this repo: they are fetched
into .tools/tinyasr (gitignored). Requires Python 3.10+, Rust/cargo, a C compiler (gcc /
MinGW gcc on Windows), curl not needed (urllib used).

Usage: python scripts/build_tinyasr.py [--force-src] [--force-build] [--ref main]
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

IS_WIN = os.name == "nt"
CLI_NAME = "tinyasr_cli.exe" if IS_WIN else "tinyasr_cli"
TOOLS_ROOT = Path(os.environ.get("MEDIA_TOOLS_DIR") or (Path.cwd() / ".tools")).expanduser().resolve()
T = TOOLS_ROOT / "tinyasr"
SRC = T / "repo"
MODELS = T / "models"
CLI = T / CLI_NAME
HF_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models"

CLI_C = r"""#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include "tinyasr.h"

int main(int argc, char **argv) {
    const char *model = NULL, *vad = NULL, *para = NULL, *lang = "en", *pcm = NULL;
    uint32_t beam = 0, threads = 0;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--model") && i + 1 < argc) model = argv[++i];
        else if (!strcmp(argv[i], "--vad") && i + 1 < argc) vad = argv[++i];
        else if (!strcmp(argv[i], "--para") && i + 1 < argc) para = argv[++i];
        else if (!strcmp(argv[i], "--lang") && i + 1 < argc) lang = argv[++i];
        else if (!strcmp(argv[i], "--pcm") && i + 1 < argc) pcm = argv[++i];
        else if (!strcmp(argv[i], "--beam") && i + 1 < argc) beam = (uint32_t)atoi(argv[++i]);
        else if (!strcmp(argv[i], "--threads") && i + 1 < argc) threads = (uint32_t)atoi(argv[++i]);
        else { fprintf(stderr, "unknown arg: %s\n", argv[i]); return 2; }
    }
    if (!model || !vad || !pcm) {
        fprintf(stderr, "usage: tinyasr_cli --model file.tzf --vad silero_vad.onnx --pcm audio.f32 [--lang en] [--para tinypar.tpar] [--beam 4] [--threads N]\n");
        return 2;
    }
    char err[512] = {0};
    tinyasr_models *m = tinyasr_load_file(model, vad, err, sizeof err);
    if (!m) { fprintf(stderr, "tinyasr_load_file failed: %s\n", err); return 3; }
    if (para && tinyasr_set_para_file(m, para, err, sizeof err) != 1) {
        fprintf(stderr, "tinyasr_set_para_file failed: %s\n", err);
        tinyasr_free(m);
        return 3;
    }
    if (threads > 0) tinyasr_set_threads(m, threads);
    tinyasr_file *f = tinyasr_file_new(m, lang, beam, err, sizeof err);
    if (!f) { fprintf(stderr, "tinyasr_file_new failed: %s\n", err); tinyasr_free(m); return 3; }
    FILE *in = (!strcmp(pcm, "-")) ? stdin : fopen(pcm, "rb");
    if (!in) { fprintf(stderr, "cannot open pcm: %s\n", pcm); tinyasr_file_free(f); tinyasr_free(m); return 2; }
    float buf[4096];
    size_t n;
    const char *js;
    while ((n = fread(buf, sizeof(float), 4096, in)) > 0) {
        tinyasr_file_push(f, buf, n);
        while ((js = tinyasr_file_next(f)) != NULL) printf("%s\n", js);
    }
    if (in != stdin) fclose(in);
    tinyasr_file_finish(f);
    while ((js = tinyasr_file_next(f)) != NULL) printf("%s\n", js);
    fflush(stdout);
    tinyasr_file_free(f);
    tinyasr_free(m);
    return 0;
}
"""


def need(tool: str) -> str:
    found = shutil.which(tool)
    if not found:
        print(f"ERROR: need '{tool}' in PATH", file=sys.stderr)
        sys.exit(1)
    return found


def run(cmd: list[str], cwd: Path | None = None, timeout: int | None = None) -> None:
    print("[tinyasr]", " ".join(cmd))
    r = subprocess.run(cmd, cwd=str(cwd) if cwd else None, timeout=timeout)
    if r.returncode != 0:
        sys.exit(r.returncode)


def fetch_source(ref: str) -> None:
    print(f"[tinyasr] fetching source ({ref})...")
    api = f"https://api.github.com/repos/dkaraush/tinyasr/git/trees/{ref}?recursive=1"
    req = urllib.request.Request(api, headers={"User-Agent": "opencode-tg-agent"})
    tree = json.load(urllib.request.urlopen(req, timeout=60))["tree"]
    want = [
        x["path"]
        for x in tree
        if x["type"] == "blob"
        and (x["path"].startswith("src/") or x["path"].startswith("include/") or x["path"] in ("Cargo.toml", "LICENSE"))
    ]
    base = f"https://raw.githubusercontent.com/dkaraush/tinyasr/{ref}/"
    if SRC.exists():
        shutil.rmtree(SRC)
    for p in want:
        out = SRC / p
        out.parent.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(base + p, headers={"User-Agent": "opencode-tg-agent"})
        out.write_bytes(urllib.request.urlopen(req, timeout=90).read())
    print(f"[tinyasr] fetched {len(want)} files")


def find_compiler() -> str:
    for c in ("gcc", "cc", "clang"):
        w = shutil.which(c)
        if w:
            return w
    print(
        "ERROR: no C compiler found (need gcc; on Windows install MSYS2/MinGW-w64 and add gcc to PATH)",
        file=sys.stderr,
    )
    sys.exit(1)


def build_cli() -> None:
    print("[tinyasr] compiling CLI...")
    lib_a = SRC / "target" / "release" / "libtinyasr.a"
    if not lib_a.exists():
        print(
            f"ERROR: {lib_a} not found. On Windows build with the GNU toolchain (rustup target x86_64-pc-windows-gnu + MinGW gcc).",
            file=sys.stderr,
        )
        sys.exit(1)
    cc = find_compiler()
    (T / "cli.c").write_text(CLI_C, encoding="utf-8")
    cmd = [cc, "-O2", "-I", str(SRC / "include"), str(T / "cli.c"), str(lib_a)]
    if IS_WIN:
        cmd += ["-lws2_32", "-luserenv", "-lbcrypt", "-lntdll"]
    else:
        cmd += ["-lm", "-ldl", "-lpthread"]
    cmd += ["-o", str(CLI)]
    run(cmd)


def fetch_model(gz_name: str, out_name: str) -> None:
    out = MODELS / out_name
    if out.exists():
        return
    MODELS.mkdir(parents=True, exist_ok=True)
    url = f"{HF_BASE}/{gz_name}"
    gz_path = MODELS / gz_name
    print(f"[tinyasr] downloading {gz_name}...")
    req = urllib.request.Request(url, headers={"User-Agent": "opencode-tg-agent"})
    with urllib.request.urlopen(req, timeout=180) as resp, open(gz_path, "wb") as f:
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            f.write(chunk)
    with gzip.open(gz_path, "rb") as src, open(out, "wb") as dst:
        shutil.copyfileobj(src, dst)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", default=os.environ.get("TINYASR_REF", "main"))
    ap.add_argument("--force-src", action="store_true")
    ap.add_argument("--force-build", action="store_true")
    ap.add_argument("--tools-dir", default="", help="Directory for .tools (default: $MEDIA_TOOLS_DIR or ./.tools)")
    args = ap.parse_args()

    if args.tools_dir:
        global T, SRC, MODELS, CLI
        T = Path(args.tools_dir).expanduser().resolve() / "tinyasr"
        SRC = T / "repo"
        MODELS = T / "models"
        CLI = T / CLI_NAME

    T.mkdir(parents=True, exist_ok=True)
    MODELS.mkdir(parents=True, exist_ok=True)

    if args.force_src or not (SRC / "Cargo.toml").exists():
        fetch_source(args.ref)

    if args.force_build or not (SRC / "target" / "release" / "libtinyasr.a").exists():
        cargo = need("cargo")
        run([cargo, "build", "--release", "--features", "c-api"], cwd=SRC)

    if args.force_build or not CLI.exists():
        build_cli()

    fetch_model("en-ru-uk.tzf.gz", "en-ru-uk.tzf")
    fetch_model("silero_vad.onnx.gz", "silero_vad.onnx")
    fetch_model("tinypar.tpar.gz", "tinypar.tpar")

    print("[tinyasr] OK:")
    print(f"  cli:    {CLI}")
    print(f"  model:  {MODELS / 'en-ru-uk.tzf'}")
    print(f"  vad:    {MODELS / 'silero_vad.onnx'}")
    print(f"  para:   {MODELS / 'tinypar.tpar'}")


if __name__ == "__main__":
    main()
