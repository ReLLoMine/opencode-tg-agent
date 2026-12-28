#!/usr/bin/env bash
# Builds TinyASR native CLI + downloads the en-ru-uk INT4 model pack into .tools/tinyasr.
# TinyASR source/model code is GPL-3.0-or-later and is NOT vendored into this repo:
# it is fetched at build time into .tools/ (gitignored); this script and its tiny CLI
# wrapper are the only things committed.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$REPO_ROOT/.tools/tinyasr"
SRC="$T/repo"
MODELS="$T/models"
REF="${TINYASR_REF:-main}"
HF_BASE="https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models"

need() { command -v "$1" >/dev/null 2>&1 || { echo "ERROR: need $1" >&2; exit 1; }; }
need python3; need cargo; need rustc; need gcc; need curl; need gzip

mkdir -p "$T" "$MODELS"

if [ ! -f "$SRC/Cargo.toml" ] || [ "${1:-}" = "--force-src" ]; then
  echo "[tinyasr] fetching source ($REF)..."
  rm -rf "$SRC"
  python3 - "$REF" "$SRC" <<'PY'
import json, sys, urllib.request, pathlib
ref, dest = sys.argv[1], pathlib.Path(sys.argv[2])
api = f"https://api.github.com/repos/dkaraush/tinyasr/git/trees/{ref}?recursive=1"
tree = json.load(urllib.request.urlopen(api, timeout=40))["tree"]
want = [x["path"] for x in tree if x["type"] == "blob" and (
    x["path"].startswith("src/") or x["path"].startswith("include/") or x["path"] in ("Cargo.toml", "LICENSE")
)]
base = f"https://raw.githubusercontent.com/dkaraush/tinyasr/{ref}/"
for p in want:
    out = dest / p
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(urllib.request.urlopen(base + p, timeout=90).read())
print(f"[tinyasr] fetched {len(want)} files")
PY
fi

if [ ! -f "$SRC/target/release/libtinyasr.a" ] || [ "${1:-}" = "--force-build" ]; then
  echo "[tinyasr] cargo build --release --features c-api..."
  (cd "$SRC" && cargo build --release --features c-api 2>&1 | tail -3)
fi

if [ ! -x "$T/tinyasr_cli" ] || [ "${1:-}" = "--force-build" ]; then
  echo "[tinyasr] compiling CLI..."
  cat > "$T/cli.c" <<'C'
#include <stdio.h>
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
C
  gcc -O2 -I "$SRC/include" "$T/cli.c" "$SRC/target/release/libtinyasr.a" -lm -ldl -lpthread -o "$T/tinyasr_cli"
fi

fetch_model() {
  local gz="$1" out="$2"
  if [ ! -f "$MODELS/$out" ]; then
    echo "[tinyasr] downloading $gz..."
    curl -fL --retry 2 "$HF_BASE/$gz" -o "$MODELS/$gz"
    gzip -dc "$MODELS/$gz" > "$MODELS/$out"
  fi
}
fetch_model en-ru-uk.tzf.gz en-ru-uk.tzf
fetch_model silero_vad.onnx.gz silero_vad.onnx
fetch_model tinypar.tpar.gz tinypar.tpar

echo "[tinyasr] OK:"
echo "  cli:    $T/tinyasr_cli"
echo "  model:  $MODELS/en-ru-uk.tzf"
echo "  vad:    $MODELS/silero_vad.onnx"
echo "  para:   $MODELS/tinypar.tpar"
