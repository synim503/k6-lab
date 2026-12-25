#!/bin/sh
# Обновление существующей установки k6-lab до версии из текущего распакованного архива
# с сохранением config/, data/, logs/ и автоматическим перезапуском сервиса.
#
# Использование:
#   ./upgrade.sh                         # автоматически найдёт активный стенд (.., systemd, процесс, /opt/k6-lab, ~/k6-lab)
#   ./upgrade.sh /путь/к/старому/k6-lab   # явно обновить указанный каталог установки и перезапустить сервис
set -eu

NEW_DIR="$(cd "$(dirname "$0")" && pwd)"
[ -f "$NEW_DIR/install.sh" ] && [ -f "$NEW_DIR/k6-lab-admin.jar" ] || {
  echo "✖ В каталоге $NEW_DIR не найдены install.sh и k6-lab-admin.jar. Запускайте upgrade.sh из распакованного архива k6-lab." >&2
  exit 1
}
chmod +x "$NEW_DIR"/*.sh 2>/dev/null || true

if [ $# -eq 0 ]; then
  exec "$NEW_DIR/install.sh"
fi

case "$1" in
  -h|--help)
    cat <<'EOF'
Обновление существующей установки k6-lab с сохранением config/, data/, logs/ и перезапуском сервиса:

  ./upgrade.sh                         Автоматически найти существующий стенд и обновить его
  ./upgrade.sh ..                      Обновить родительский каталог (при распаковке архива внутрь старой папки)
  ./upgrade.sh /путь/к/старому/k6-lab  Обновить указанный каталог установки
EOF
    exit 0
    ;;
  -*)
    exec "$NEW_DIR/install.sh" "$@"
    ;;
  *)
    OLD_TARGET="$1"
    shift
    [ -d "$OLD_TARGET" ] || { echo "✖ Каталог '$OLD_TARGET' не найден." >&2; exit 2; }
    OLD_ABS="$(cd "$OLD_TARGET" && pwd)"
    if [ "$OLD_ABS" = "$NEW_DIR" ]; then
      exec "$NEW_DIR/install.sh" --in-place "$@"
    fi
    exec "$NEW_DIR/install.sh" --dir "$OLD_ABS" "$@"
    ;;
esac
