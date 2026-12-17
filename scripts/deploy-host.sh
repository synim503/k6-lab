#!/bin/bash
# Обновление админки на вашем хосте ОДНОЙ командой, без интернета на хосте: собирает архив (если нужно), копирует его по SSH и
# заменяет установленную версию. Настройки и данные сохраняются, при неудачном старте - автоматический откат.
#
#   ./deploy.sh user@host                       # сборка + установка/обновление (от root: /opt/k6-lab; без sudo: ~/k6-lab)
#   ./deploy.sh user@host --no-build            # взять уже собранный portable/k6-lab-linux-amd64.tar.gz
#   ./deploy.sh user@host --slim                # отправить облегчённую сборку без встроенной JRE (если Java 17+ уже есть на хосте)
#   ./deploy.sh user@host --offline             # передать --offline в ./build.sh (строгий офлайн Maven)
#   ./deploy.sh user@host --dir /data/k6-lab    # произвольный каталог установки (sudo не требуется при правах записи)
#   ./deploy.sh user@host --arch arm64          # хост на ARM64
#   ./deploy.sh user@host --port 8080 --ssh-port 22 --service k6-lab
#
# Нужно на вашей машине: ssh и scp (на Windows - OpenSSH из Windows или Git for Windows).
# Поддерживается как первичная установка с нуля (в т.ч. без sudo), так и обновление с сохранением config/ и data/.
set -euo pipefail
cd "$(dirname "$0")/.."

TARGET=""; DIR=""; ARCH="amd64"; PORT="8080"; SSH_PORT="22"; SERVICE="k6-lab"; BUILD=1; SLIM=0; OFFLINE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --ssh-port) SSH_PORT="$2"; shift 2 ;;
    --service) SERVICE="$2"; shift 2 ;;
    --no-build) BUILD=0; shift ;;
    --slim) SLIM=1; shift ;;
    --offline) OFFLINE=1; shift ;;
    -h|--help) sed -n 2,15p "$0"; exit 0 ;;
    -*) echo "Неизвестный параметр: $1 (см. ./deploy.sh --help)"; exit 2 ;;
    *) TARGET="$1"; shift ;;
  esac
done
[ -n "$TARGET" ] || { echo "Укажите хост: ./deploy.sh user@host"; exit 2; }
for t in ssh scp; do command -v "$t" >/dev/null 2>&1 || { echo "✖ не найден $t"; exit 1; }; done

if [ "$SLIM" -eq 1 ]; then
  ARCHIVE="portable/k6-lab-linux-$ARCH-slim.tar.gz"
else
  ARCHIVE="portable/k6-lab-linux-$ARCH.tar.gz"
fi
if [ "$BUILD" -eq 1 ]; then
  echo "== Сборка"
  if [ "$OFFLINE" -eq 1 ]; then
    ./build.sh --offline
  else
    ./build.sh
  fi
fi
if [ ! -f "$ARCHIVE" ]; then
  if [ "$SLIM" -eq 0 ] && [ -f "portable/k6-lab-linux-$ARCH-slim.tar.gz" ]; then
    echo "✖ Не найден полный архив $ARCHIVE, но собран облегчённый portable/k6-lab-linux-$ARCH-slim.tar.gz." >&2
    echo "  Архив JRE (vendor/jre/temurin-jre17-linux-$ARCH.tar.gz) не скачан из Git LFS." >&2
    echo "  Выполните 'git lfs pull' и повторите сборку, либо укажите '--slim' (если Java 17+ уже установлена на целевом хосте)." >&2
  elif [ "$BUILD" -eq 0 ]; then
    echo "✖ нет $ARCHIVE (запустите без --no-build)" >&2
  else
    echo "✖ нет $ARCHIVE" >&2
  fi
  exit 1
fi

shq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

SSH_OPTS=(-p "$SSH_PORT")
SCP_OPTS=(-P "$SSH_PORT")
SSH_TTY=()
if [ -t 0 ]; then
  SSH_TTY=(-t)
fi

STAMP="$$-$(date +%s)"
REMOTE_ARCHIVE="/tmp/k6-lab-${STAMP}.tar.gz"
REMOTE_SCRIPT="/tmp/k6-lab-remote-update-${STAMP}.sh"
REMOTE_UPLOADED=0
REMOTE_FINISHED=0

cleanup_remote_tmp() {
  if [ "$REMOTE_UPLOADED" -eq 1 ] && [ "$REMOTE_FINISHED" -eq 0 ]; then
    ssh -o BatchMode=yes -o ConnectTimeout=5 "${SSH_OPTS[@]}" "$TARGET" \
      "rm -f $(shq "$REMOTE_SCRIPT") $(shq "$REMOTE_ARCHIVE")" >/dev/null 2>&1 || true
  fi
}
trap cleanup_remote_tmp EXIT INT TERM

echo "== Копирование на $TARGET ($(du -h "$ARCHIVE" | cut -f1))"
REMOTE_UPLOADED=1
scp "${SCP_OPTS[@]}" "$ARCHIVE" "$TARGET:$REMOTE_ARCHIVE"
scp "${SCP_OPTS[@]}" scripts/remote-update.sh "$TARGET:$REMOTE_SCRIPT"

echo "== Установка / обновление на хосте"
REMOTE_CLEAN="rm -f $(shq "$REMOTE_SCRIPT") $(shq "$REMOTE_ARCHIVE")"
REMOTE_CMD="trap $(shq "$REMOTE_CLEAN") EXIT INT TERM HUP; ARCHIVE=$(shq "$REMOTE_ARCHIVE") DIR=$(shq "$DIR") SERVICE=$(shq "$SERVICE") PORT=$(shq "$PORT") bash $(shq "$REMOTE_SCRIPT")"
ssh "${SSH_TTY[@]}" "${SSH_OPTS[@]}" "$TARGET" "$REMOTE_CMD"
REMOTE_FINISHED=1
