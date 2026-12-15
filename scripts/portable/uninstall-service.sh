#!/bin/sh
# Полностью отключает автозапуск и ГАРАНТИРОВАННО останавливает все запущенные экземпляры k6-lab
# (системный systemd, пользовательский systemd --user, crontab, процессы из <каталог>.prev и старые супервизоры).
# Автоматически использует sudo, если он доступен на хосте. Данные в config/ и data/ НЕ удаляются.
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
MY_UID="$(id -u)"
ORIG_USER="${K6LAB_ORIG_USER:-${SUDO_USER:-$(id -un)}}"
ORIG_UID="${K6LAB_ORIG_UID:-${SUDO_UID:-$MY_UID}}"
ORIG_HOME="${K6LAB_ORIG_HOME:-${HOME:-}}"

# Автоматическое использование sudo, если скрипт запущен от обычного пользователя и sudo доступен на сервере
if [ "$MY_UID" -ne 0 ] && [ "${K6LAB_NO_SUDO:-0}" != "1" ] && [ "${K6LAB_SUDO_TRIED:-0}" != "1" ] && command -v sudo >/dev/null 2>&1; then
  if sudo -n true >/dev/null 2>&1; then
    exec sudo K6LAB_SUDO_TRIED=1 K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
  elif [ -t 0 ] && [ -t 1 ]; then
    if [ -f /etc/systemd/system/k6-lab.service ] || { [ -e "$DIR/run" ] && [ ! -w "$DIR/run" ]; } ||
       id -Gn 2>/dev/null | tr ' ' '\n' | grep -Eq '^(sudo|wheel)$' ||
       LC_ALL=C sudo -n true 2>&1 | grep -qi "password is required"; then
      echo "== Обнаружен sudo — запрашиваем права администратора для полной остановки системного сервиса..."
      if sudo -v; then
        exec sudo K6LAB_SUDO_TRIED=1 K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
      else
        echo "⚠ Права sudo недоступны — останавливаем только пользовательские сервисы $ORIG_USER."
      fi
    fi
  fi
fi

if [ "$MY_UID" -eq 0 ] && [ -z "$ORIG_HOME" ] && [ -n "$ORIG_USER" ]; then
  ORIG_HOME="$(awk -F: -v u="$ORIG_USER" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
fi

echo "== Остановка сервисов и удаление автозапуска k6-lab"

# 1. Убираем crontab (и у текущего пользователя, и у исходного пользователя при запуске через sudo)
clean_user_crontab() {
  _u="$1"
  command -v crontab >/dev/null 2>&1 || return 0
  if [ "$MY_UID" -eq 0 ] && [ -n "$_u" ]; then
    if crontab -u "$_u" -l 2>/dev/null | grep -Fq "k6-lab"; then
      (crontab -u "$_u" -l 2>/dev/null | grep -Fv "# k6-lab-admin" | grep -Fv "/ctl.sh ensure" | grep -Fv "/ctl.sh start" || true) | crontab -u "$_u" - 2>/dev/null || true
      echo "✔ Записи автозапуска k6-lab удалены из crontab пользователя $_u."
    fi
  else
    if crontab -l 2>/dev/null | grep -Fq "k6-lab"; then
      (crontab -l 2>/dev/null | grep -Fv "# k6-lab-admin" | grep -Fv "/ctl.sh ensure" | grep -Fv "/ctl.sh start" || true) | crontab - 2>/dev/null || true
      echo "✔ Записи автозапуска k6-lab удалены из crontab."
    fi
  fi
}

clean_user_crontab ""
if [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
  clean_user_crontab "$ORIG_USER"
fi

# 2. Отключаем пользовательский systemd --user юнит (как в текущем HOME, так и у исходного пользователя ORIG_USER)
clean_user_systemd() {
  _uhome="$1"
  _uuser="$2"
  _uuid="$3"
  [ -n "$_uhome" ] && [ -f "$_uhome/.config/systemd/user/k6-lab.service" ] || return 0
  if [ "$MY_UID" -eq 0 ] && [ -n "$_uuser" ] && [ "$_uuser" != "root" ]; then
    [ -n "$_uuid" ] || _uuid="$(id -u "$_uuser" 2>/dev/null || true)"
    if [ -n "$_uuid" ] && [ -d "/run/user/$_uuid" ] && command -v su >/dev/null 2>&1; then
      su -s /bin/sh "$_uuser" -c "XDG_RUNTIME_DIR=/run/user/$_uuid systemctl --user disable --now k6-lab" >/dev/null 2>&1 || true
      rm -f "$_uhome/.config/systemd/user/k6-lab.service" "$_uhome/.config/systemd/user/default.target.wants/k6-lab.service" 2>/dev/null || true
      su -s /bin/sh "$_uuser" -c "XDG_RUNTIME_DIR=/run/user/$_uuid systemctl --user daemon-reload; XDG_RUNTIME_DIR=/run/user/$_uuid systemctl --user reset-failed k6-lab" >/dev/null 2>&1 || true
    else
      rm -f "$_uhome/.config/systemd/user/k6-lab.service" "$_uhome/.config/systemd/user/default.target.wants/k6-lab.service" 2>/dev/null || true
    fi
  else
    export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now k6-lab 2>/dev/null || true
      rm -f "$_uhome/.config/systemd/user/k6-lab.service" "$_uhome/.config/systemd/user/default.target.wants/k6-lab.service" 2>/dev/null || true
      systemctl --user daemon-reload 2>/dev/null || true
      systemctl --user reset-failed k6-lab 2>/dev/null || true
    else
      rm -f "$_uhome/.config/systemd/user/k6-lab.service" "$_uhome/.config/systemd/user/default.target.wants/k6-lab.service" 2>/dev/null || true
    fi
  fi
  echo "✔ Пользовательский сервис systemd --user (k6-lab) удалён."
}

clean_user_systemd "${HOME:-}" "$(id -un)" "$MY_UID"
if [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_HOME" ] && [ "$ORIG_HOME" != "${HOME:-}" ]; then
  clean_user_systemd "$ORIG_HOME" "$ORIG_USER" "$ORIG_UID"
fi

# 3. Отключаем системный systemd юнит
if [ -f /etc/systemd/system/k6-lab.service ]; then
  if [ "$MY_UID" -eq 0 ]; then
    systemctl disable --now k6-lab 2>/dev/null || true
    rm -f /etc/systemd/system/k6-lab.service
    systemctl daemon-reload 2>/dev/null || true
    systemctl reset-failed k6-lab 2>/dev/null || true
    echo "✔ Системный сервис /etc/systemd/system/k6-lab.service удалён."
  else
    echo "⚠ Обнаружен /etc/systemd/system/k6-lab.service, но права sudo у пользователя $(id -un) отсутствуют."
  fi
fi

# 4. Гарантированно останавливаем ВСЕ процессы k6-lab
if [ -f "$DIR/ctl.sh" ]; then
  K6LAB_NO_SUDO=1 sh "$DIR/ctl.sh" stop-all
else
  if [ "$MY_UID" -eq 0 ]; then
    pkill -TERM -f "ctl.sh (daemon|watchdog)-loop" 2>/dev/null || true
    pkill -TERM -f "k6-lab-admin.jar" 2>/dev/null || true
    sleep 2
    pkill -KILL -f "ctl.sh (daemon|watchdog)-loop" 2>/dev/null || true
    pkill -KILL -f "k6-lab-admin.jar" 2>/dev/null || true
  else
    pkill -TERM -u "$(id -un)" -f "ctl.sh (daemon|watchdog)-loop" 2>/dev/null || true
    pkill -TERM -u "$(id -un)" -f "k6-lab-admin.jar" 2>/dev/null || true
    sleep 2
    pkill -KILL -u "$(id -un)" -f "ctl.sh (daemon|watchdog)-loop" 2>/dev/null || true
    pkill -KILL -u "$(id -un)" -f "k6-lab-admin.jar" 2>/dev/null || true
  fi
fi

# Возвращаем права на run/ и logs/ владельцу каталога, чтобы без sudo больше никогда не возникало Permission denied
if [ "$MY_UID" -eq 0 ]; then
  _dir_owner="$(stat -c %U "$DIR" 2>/dev/null || true)"
  if [ -z "$_dir_owner" ] || [ "$_dir_owner" = "root" ]; then
    _dir_owner="$ORIG_USER"
  fi
  if [ -n "$_dir_owner" ] && [ "$_dir_owner" != "root" ]; then
    chown -R "$_dir_owner" "$DIR/run" "$DIR/logs" 2>/dev/null || true
  fi
fi

echo "Готово: все экземпляры k6-lab остановлены, автозапуск отключён (config/ и data/ сохранены)."
