#!/bin/sh
# Полностью отключает автозапуск и ГАРАНТИРОВАННО останавливает запущенные экземпляры k6-lab текущего каталога
# (системный systemd, пользовательский systemd --user, crontab, процессы из <каталог> и <каталог>.prev).
# Автоматически использует sudo при необходимости. Данные в config/ и data/ НЕ удаляются.
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
MY_UID="$(id -u)"
SERVICE_NAME="${K6LAB_SERVICE_NAME:-k6-lab}"
ORIG_USER="${K6LAB_ORIG_USER:-${SUDO_USER:-$(id -un)}}"
ORIG_UID="${K6LAB_ORIG_UID:-${SUDO_UID:-$MY_UID}}"
ORIG_HOME="${K6LAB_ORIG_HOME:-${HOME:-}}"

is_under_home() {
  _p="$1"
  [ -n "${HOME:-}" ] && [ "$HOME" != "/" ] || return 1
  case "$_p" in
    "$HOME"|"$HOME"/*|"~"|~/*) return 0 ;;
    *) return 1 ;;
  esac
}

user_has_sudo_group() {
  id -Gn 2>/dev/null | tr ' ' '\n' | grep -Eq '^(sudo|wheel|admin)$'
}

systemd_escape_wd() {
  printf '%s' "$1" | sed 's/%/%%/g'
}

unit_matches_dir() {
  _ufile="$1"
  _udir="$2"
  [ -f "$_ufile" ] || return 1
  _esc_udir="$(systemd_escape_wd "$_udir")"
  awk -v d1="WorkingDirectory=$_udir" \
      -v d2="WorkingDirectory=$_esc_udir" \
      -v d3="WorkingDirectory=\"$_udir\"" \
      -v d4="WorkingDirectory=\"$_esc_udir\"" '
    {
      sub(/\r$/, "")
      if ($0 == d1 || $0 == d2 || $0 == d3 || $0 == d4) { found = 1; exit }
    }
    END { exit(found ? 0 : 1) }
  ' "$_ufile" 2>/dev/null
}

read_unit_user() {
  _ufile="$1"
  [ -f "$_ufile" ] || return 0
  awk '
    {
      sub(/\r$/, "")
      line = $0
      sub(/^[[:space:]]+/, "", line)
      if (line ~ /^[#;]/) next
      if (line ~ /^User[[:space:]]*=/) {
        sub(/^User[[:space:]]*=[[:space:]]*/, "", line)
        sub(/[[:space:]]+$/, "", line)
        gsub(/^["'\'']|["'\'']$/, "", line)
        if (line != "") val = line
      }
    }
    END { if (val != "") printf "%s", val }
  ' "$_ufile" 2>/dev/null || true
}

SYS_UNIT_FILE="/etc/systemd/system/$SERVICE_NAME.service"
HAS_MATCHING_SYS_UNIT=0
if unit_matches_dir "$SYS_UNIT_FILE" "$DIR" || unit_matches_dir "$SYS_UNIT_FILE" "${DIR}.prev"; then
  HAS_MATCHING_SYS_UNIT=1
fi

# Автоматическое использование sudo, только если есть системный юнит для $DIR, root-файлы в run/, либо каталог вне $HOME и у пользователя есть права sudo
if [ "$MY_UID" -ne 0 ] && [ "${K6LAB_NO_SUDO:-0}" != "1" ] && [ "${K6LAB_SUDO_TRIED:-0}" != "1" ] && command -v sudo >/dev/null 2>&1; then
  _sys_unit_here="$HAS_MATCHING_SYS_UNIT"
  _unwritable_run=0
  [ -e "$DIR/run" ] && [ ! -w "$DIR/run" ] && _unwritable_run=1

  if [ "$_sys_unit_here" -eq 1 ] || [ "$_unwritable_run" -eq 1 ] || ! is_under_home "$DIR"; then
    if LC_ALL=C sudo -n true >/dev/null 2>&1; then
      exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
    elif [ -t 0 ] && [ -t 1 ] && user_has_sudo_group && { [ "$_sys_unit_here" -eq 1 ] || [ "$_unwritable_run" -eq 1 ]; }; then
      echo "== Обнаружен системный сервис sudo — запрашиваем права администратора для полной остановки системного сервиса..."
      if sudo -v; then
        exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
      elif [ "$_sys_unit_here" -eq 0 ]; then
        echo "⚠ Права sudo недоступны — останавливаем только пользовательские сервисы $ORIG_USER."
      fi
    fi
  fi
fi

if [ "$MY_UID" -ne 0 ] && [ "$HAS_MATCHING_SYS_UNIT" -eq 1 ]; then
  echo "✖ Обнаружен системный сервис $SYS_UNIT_FILE для $DIR, но скрипт запущен без прав root (пользователь $(id -un))." >&2
  echo "  Без sudo системный systemd немедленно перезапустит процесс. Выполните: sudo \"$DIR/uninstall-service.sh\"" >&2
  exit 1
fi

SVC_USER=""
if [ "$HAS_MATCHING_SYS_UNIT" -eq 1 ]; then
  SVC_USER="$(read_unit_user "$SYS_UNIT_FILE")"
fi

if [ "$MY_UID" -eq 0 ] && [ -z "$ORIG_HOME" ] && [ -n "$ORIG_USER" ]; then
  ORIG_HOME="$(awk -F: -v u="$ORIG_USER" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
fi

echo "== Остановка сервисов и удаление автозапуска k6-lab ($DIR)"

# 1. Убираем crontab ТОЛЬКО для текущего $DIR (у текущего пользователя, исходного пользователя sudo и User= из systemd unit)
filter_crontab_for_dir() {
  _fdir="$1"
  _fesc="$(printf '%s/ctl.sh' "$_fdir" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/\\%/g')"
  _fprev="${_fdir}.prev/ctl.sh"
  _fprev_esc="$(printf '%s/ctl.sh' "${_fdir}.prev" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/\\%/g')"
  grep -Fv "$_fdir/ctl.sh" | grep -Fv "$_fesc" | grep -Fv "$_fprev" | grep -Fv "$_fprev_esc" || true
}

clean_user_crontab() {
  _u="$1"
  command -v crontab >/dev/null 2>&1 || return 0
  if [ "$MY_UID" -eq 0 ] && [ -n "$_u" ]; then
    if crontab -u "$_u" -l 2>/dev/null | grep -Fq "$DIR/ctl.sh"; then
      (crontab -u "$_u" -l 2>/dev/null | filter_crontab_for_dir "$DIR") | crontab -u "$_u" - 2>/dev/null || true
      echo "✔ Записи автозапуска k6-lab ($DIR) удалены из crontab пользователя $_u."
    fi
  else
    if crontab -l 2>/dev/null | grep -Fq "$DIR/ctl.sh"; then
      (crontab -l 2>/dev/null | filter_crontab_for_dir "$DIR") | crontab - 2>/dev/null || true
      echo "✔ Записи автозапуска k6-lab ($DIR) удалены из crontab."
    fi
  fi
}

clean_user_crontab ""
if [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
  clean_user_crontab "$ORIG_USER"
fi
if [ "$MY_UID" -eq 0 ] && [ -n "$SVC_USER" ] && [ "$SVC_USER" != "root" ] && [ "$SVC_USER" != "$ORIG_USER" ]; then
  clean_user_crontab "$SVC_USER"
fi

# 2. Отключаем пользовательский systemd --user юнит (в текущем HOME, у исходного пользователя ORIG_USER и у User= из systemd unit)
clean_user_systemd() {
  _uhome="$1"
  _uuser="$2"
  _uuid="$3"
  _ufile="$_uhome/.config/systemd/user/$SERVICE_NAME.service"
  [ -n "$_uhome" ] && [ -f "$_ufile" ] || return 0
  if ! unit_matches_dir "$_ufile" "$DIR" && ! unit_matches_dir "$_ufile" "${DIR}.prev"; then
    return 0
  fi
  if [ "$MY_UID" -eq 0 ] && [ -n "$_uuser" ] && [ "$_uuser" != "root" ]; then
    [ -n "$_uuid" ] || _uuid="$(id -u "$_uuser" 2>/dev/null || true)"
    if [ -n "$_uuid" ] && [ -d "/run/user/$_uuid" ] && command -v su >/dev/null 2>&1; then
      su -s /bin/sh "$_uuser" -c "XDG_RUNTIME_DIR=/run/user/$_uuid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$_uuid/bus systemctl --user disable --now $SERVICE_NAME" >/dev/null 2>&1 || true
      rm -f "$_ufile" "$_uhome/.config/systemd/user/default.target.wants/$SERVICE_NAME.service" 2>/dev/null || true
      su -s /bin/sh "$_uuser" -c "XDG_RUNTIME_DIR=/run/user/$_uuid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$_uuid/bus systemctl --user daemon-reload; XDG_RUNTIME_DIR=/run/user/$_uuid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$_uuid/bus systemctl --user reset-failed $SERVICE_NAME" >/dev/null 2>&1 || true
    else
      rm -f "$_ufile" "$_uhome/.config/systemd/user/default.target.wants/$SERVICE_NAME.service" 2>/dev/null || true
    fi
  else
    export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}"
    export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$MY_UID/bus}"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now "$SERVICE_NAME" 2>/dev/null || true
      rm -f "$_ufile" "$_uhome/.config/systemd/user/default.target.wants/$SERVICE_NAME.service" 2>/dev/null || true
      systemctl --user daemon-reload 2>/dev/null || true
      systemctl --user reset-failed "$SERVICE_NAME" 2>/dev/null || true
    else
      rm -f "$_ufile" "$_uhome/.config/systemd/user/default.target.wants/$SERVICE_NAME.service" 2>/dev/null || true
    fi
  fi
  echo "✔ Пользовательский сервис systemd --user ($SERVICE_NAME) удалён."
}

clean_user_systemd "${HOME:-}" "$(id -un)" "$MY_UID"
if [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_HOME" ] && [ "$ORIG_HOME" != "${HOME:-}" ]; then
  clean_user_systemd "$ORIG_HOME" "$ORIG_USER" "$ORIG_UID"
fi
if [ "$MY_UID" -eq 0 ] && [ -n "$SVC_USER" ] && [ "$SVC_USER" != "root" ] && [ "$SVC_USER" != "$ORIG_USER" ]; then
  _svc_home="$(awk -F: -v u="$SVC_USER" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
  _svc_uid="$(id -u "$SVC_USER" 2>/dev/null || true)"
  if [ -n "$_svc_home" ] && [ "$_svc_home" != "${HOME:-}" ] && [ "$_svc_home" != "$ORIG_HOME" ]; then
    clean_user_systemd "$_svc_home" "$SVC_USER" "$_svc_uid"
  fi
fi

# 3. Отключаем системный systemd юнит, относящийся к $DIR / $DIR.prev
if [ "$HAS_MATCHING_SYS_UNIT" -eq 1 ]; then
  systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
  rm -f "$SYS_UNIT_FILE"
  systemctl daemon-reload 2>/dev/null || true
  systemctl reset-failed "$SERVICE_NAME" 2>/dev/null || true
  echo "✔ Системный сервис $SYS_UNIT_FILE удалён."
fi

# 4. Останавливаем процессы k6-lab текущего $DIR и $DIR.prev в текущем PID namespace
if [ -f "$DIR/ctl.sh" ]; then
  K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" sh "$DIR/ctl.sh" stop-all
else
  _esc_dir="$(printf '%s' "$DIR" | sed 's/[.[\\*^$()+?{|]/\\&/g')"
  if [ "$MY_UID" -eq 0 ]; then
    pkill -TERM -f "${_esc_dir}(\\.prev)?/(ctl\\.sh|k6-lab-admin\\.jar)" 2>/dev/null || true
    sleep 2
    pkill -KILL -f "${_esc_dir}(\\.prev)?/(ctl\\.sh|k6-lab-admin\\.jar)" 2>/dev/null || true
  else
    pkill -TERM -u "$(id -un)" -f "${_esc_dir}(\\.prev)?/(ctl\\.sh|k6-lab-admin\\.jar)" 2>/dev/null || true
    sleep 2
    pkill -KILL -u "$(id -un)" -f "${_esc_dir}(\\.prev)?/(ctl\\.sh|k6-lab-admin\\.jar)" 2>/dev/null || true
  fi
fi

# Возвращаем права на run/ и logs/ владельцу каталога, чтобы без sudo больше не возникало Permission denied
if [ "$MY_UID" -eq 0 ]; then
  _dir_owner="$(stat -c %U "$DIR" 2>/dev/null || true)"
  if [ -z "$_dir_owner" ] || [ "$_dir_owner" = "root" ]; then
    if [ -n "$SVC_USER" ] && [ "$SVC_USER" != "root" ]; then
      _dir_owner="$SVC_USER"
    else
      _dir_owner="$ORIG_USER"
    fi
  fi
  if [ -n "$_dir_owner" ] && [ "$_dir_owner" != "root" ]; then
    [ -d "$DIR/run" ] && chown -R "$_dir_owner" "$DIR/run" 2>/dev/null || true
    [ -d "$DIR/logs" ] && chown -R "$_dir_owner" "$DIR/logs" 2>/dev/null || true
  fi
fi

echo "Готово: экземпляры k6-lab в $DIR остановлены, автозапуск отключён (config/ и data/ сохранены)."
