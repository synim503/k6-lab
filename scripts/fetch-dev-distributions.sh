#!/bin/sh
# Скачивает дистрибутивы k6 (linux-amd64 / linux-arm64) и при наличии Go собирает статический Go-агент
# для ручной загрузки в раздел «Дистрибутивы» (на машине с интернетом). JRE на генераторах не требуется.
# Использование: scripts/fetch-dev-distributions.sh [K6_VERSION] [OUT_DIR]
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
K6_VERSION="${1:-v1.7.1}"
OUT="${2:-./dist}"
mkdir -p "$OUT"
OUT_ABS="$(cd "$OUT" && pwd)"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

for arch in amd64 arm64; do
  echo "k6 $K6_VERSION linux-$arch"
  mkdir -p "$TMP_DIR/$arch"
  curl -fsSL "https://github.com/grafana/k6/releases/download/${K6_VERSION}/k6-${K6_VERSION}-linux-${arch}.tar.gz" \
    | tar -xz -C "$TMP_DIR/$arch" --strip-components=1 "k6-${K6_VERSION}-linux-${arch}/k6"
  mv "$TMP_DIR/$arch/k6" "$OUT_ABS/k6-${K6_VERSION}-linux-${arch}"
done

if command -v go >/dev/null 2>&1 && [ -f "$REPO_ROOT/agent-go/go.mod" ]; then
  for arch in amd64 arm64; do
    echo "k6-agent (Go) linux-$arch"
    (cd "$REPO_ROOT/agent-go" && GOFLAGS=-mod=vendor GOOS=linux GOARCH="$arch" CGO_ENABLED=0 \
      go build -trimpath -ldflags "-s -w" -o "$OUT_ABS/k6-agent-linux-${arch}" .)
  done
fi

(
  cd "$OUT_ABS"
  set -- k6-*
  if [ -e "$1" ]; then
    sha256sum "$@" 2>/dev/null || shasum -a 256 "$@"
  fi
)
echo "Готово: загрузите файлы из $OUT в UI -> Дистрибутивы (архитектура определяется по суффиксу linux-amd64 / linux-arm64)."
