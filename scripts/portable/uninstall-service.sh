#!/bin/sh
# Отключает автозапуск и останавливает сервис k6-lab (работает с root/sudo и БЕЗ sudo; данные config/ и data/ сохраняются).
set -eu

DIR="$(cd "$(dirname "$0")" && pwd)"

if [ -x "$DIR/ctl.sh" ]; then
  "$DIR/ctl.sh" stop 2>/dev/null || true
fi

# 1. Пользовательский systemd --user
if [ -n "${HOME:-}" ] && [ -f "$HOME/.config/systemd/user/k6-lab.service" ]; then
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now k6-lab 2>/dev/null || true
    rm -f "$HOME/.config/systemd/user/k6-lab.service"
    systemctl --user daemon-reload 2>/dev/null || true
    systemctl --user reset-failed k6-lab 2>/dev/null || true
  else
    rm -f "$HOME/.config/systemd/user/k6-lab.service"
  fi
  echo "✔ Пользовательский сервис systemd --user (k6-lab) удалён."
fi

# 2. Записи в crontab текущего пользователя
if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -Fq "# k6-lab-admin"; then
    (crontab -l 2>/dev/null | grep -Fv "# k6-lab-admin" || true) | crontab - 2>/dev/null || true
    echo "✔ Записи автозапуска k6-lab удалены из crontab."
  fi
fi

# 3. Системный сервис (если запущено от root)
if [ -f /etc/systemd/system/k6-lab.service ]; then
  if [ "$(id -u)" -eq 0 ]; then
    systemctl disable --now k6-lab 2>/dev/null || true
    rm -f /etc/systemd/system/k6-lab.service
    systemctl daemon-reload 2>/dev/null || true
    systemctl reset-failed k6-lab 2>/dev/null || true
    echo "✔ Системный сервис /etc/systemd/system/k6-lab.service удалён."
  else
    echo "⚠ Обнаружен системный юнит /etc/systemd/system/k6-lab.service (для его удаления нужны права root)."
  fi
fi

echo "Готово: автозапуск k6-lab отключён (настройки config/ и данные data/ сохранены)."
