#!/bin/sh
# Полностью отключает автозапуск и ГАРАНТИРОВАННО останавливает все запущенные экземпляры k6-lab
# (включая процессы из <каталог>.prev и зависшие супервизоры старых сборок).
# Данные в config/ и data/ НЕ удаляются.
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
MY_UID="$(id -u)"

echo "== Остановка сервисов и удаление автозапуска k6-lab"

# 1. Сначала убираем crontab, чтобы минутный cron не перезапустил процесс во время остановки
if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -Fq "k6-lab"; then
    (crontab -l 2>/dev/null | grep -Fv "# k6-lab-admin" | grep -Fv "/ctl.sh ensure" | grep -Fv "/ctl.sh start" || true) | crontab - 2>/dev/null || true
    echo "✔ Записи автозапуска k6-lab удалены из crontab."
  fi
fi

# 2. Отключаем пользовательский systemd --user юнит (если был)
if [ -n "${HOME:-}" ] && [ -f "$HOME/.config/systemd/user/k6-lab.service" ]; then
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}"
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

# 3. Отключаем системный systemd юнит (если запущено от root)
if [ -f /etc/systemd/system/k6-lab.service ]; then
  if [ "$MY_UID" -eq 0 ]; then
    systemctl disable --now k6-lab 2>/dev/null || true
    rm -f /etc/systemd/system/k6-lab.service
    systemctl daemon-reload 2>/dev/null || true
    systemctl reset-failed k6-lab 2>/dev/null || true
    echo "✔ Системный сервис /etc/systemd/system/k6-lab.service удалён."
  else
    echo "⚠ Обнаружен /etc/systemd/system/k6-lab.service (создан от root — для его удаления запустите от root)."
  fi
fi

# 4. Гарантированно останавливаем ВСЕ процессы k6-lab текущего пользователя (основной каталог, .prev и старые daemon-loop)
if [ -x "$DIR/ctl.sh" ]; then
  "$DIR/ctl.sh" stop-all
else
  pkill -TERM -u "$(id -un)" -f "ctl.sh (daemon|watchdog)-loop" 2>/dev/null || true
  pkill -TERM -u "$(id -un)" -f "k6-lab-admin.jar" 2>/dev/null || true
  sleep 2
  pkill -KILL -u "$(id -un)" -f "ctl.sh (daemon|watchdog)-loop" 2>/dev/null || true
  pkill -KILL -u "$(id -un)" -f "k6-lab-admin.jar" 2>/dev/null || true
fi

echo "Готово: все экземпляры k6-lab остановлены, автозапуск отключён (config/ и data/ сохранены)."
