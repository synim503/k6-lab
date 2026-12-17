#!/bin/sh
# Регистрирует автозапуск и запускает ровно ОДИН экземпляр k6-lab (автоматически использует sudo, если он доступен, либо работает БЕЗ sudo).
# Использование:
#   ./install-service.sh                  # автоопределение sudo -> системный systemd; без sudo / в $HOME -> systemd --user / cron / watchdog
#   ./install-service.sh --user           # принудительно пользовательский режим без sudo
#   ./install-service.sh --sudo [юзер]    # принудительно системный сервис /etc/systemd/system/k6-lab.service
set -eu

DIR="$(cd "$(dirname "$0")" && pwd)"
FORCE_USER=0
FORCE_SUDO=0
NO_START=0
RUN_USER=""

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --user) FORCE_USER=1; shift ;;
      --sudo) FORCE_SUDO=1; shift ;;
      --no-start) NO_START=1; shift ;;
      -h|--help)
        echo "Использование: $0 [--user] [--sudo] [--no-start] [пользователь_для_systemd]"
        exit 0
        ;;
      -*)
        echo "✖ Неизвестный параметр: $1" >&2
        exit 2
        ;;
      *)
        RUN_USER="$1"
        shift
        ;;
    esac
  done
}

parse_args "$@"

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

systemd_escape_envfile() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/%/%%/g; s/ /\\x20/g; s/	/\\x09/g; s/"/\\"/g'
}

systemd_escape_exec() {
  _ep="$1"
  _esc="$(printf '%s' "$_ep" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g; s/\$/$$/g')"
  case "$_ep" in
    *[[:space:]\"\\]*) printf '"%s"' "$_esc" ;;
    *) printf '%s' "$_esc" ;;
  esac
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

# Автоматическое повышение привилегий через sudo (не вызываем при установке в $HOME без --sudo и для пользователей без прав sudo)
if [ "$MY_UID" -ne 0 ] && [ "$FORCE_USER" -eq 0 ] && [ "${K6LAB_NO_SUDO:-0}" != "1" ] &&
   [ "${K6LAB_SUDO_TRIED:-0}" != "1" ] && [ -d /run/systemd/system ] && command -v sudo >/dev/null 2>&1; then
  _sys_unit_here=0
  unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "$DIR" && _sys_unit_here=1
  _unwritable_run=0
  [ -e "$DIR/run" ] && [ ! -w "$DIR/run" ] && _unwritable_run=1

  if [ "$FORCE_SUDO" -eq 1 ] || [ "$_sys_unit_here" -eq 1 ] || [ "$_unwritable_run" -eq 1 ] || ! is_under_home "$DIR"; then
    if LC_ALL=C sudo -n true >/dev/null 2>&1; then
      exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
    elif [ -t 0 ] && [ -t 1 ] && { [ "$FORCE_SUDO" -eq 1 ] || user_has_sudo_group; }; then
      echo "== Обнаружен sudo — запрашиваем права администратора для регистрации системного сервиса systemd (для режима без sudo укажите --user)..."
      if sudo -v; then
        exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
      elif [ "$FORCE_SUDO" -eq 1 ]; then
        echo "✖ Не удалось получить права sudo." >&2
        exit 1
      else
        echo "⚠ Права sudo недоступны — продолжаем регистрацию в пользовательском режиме без sudo."
      fi
    elif [ "$FORCE_SUDO" -eq 1 ]; then
      echo "✖ Запрошен --sudo, но sudo без пароля (NOPASSWD) недоступен в неинтерактивной сессии." >&2
      exit 1
    fi
  fi
fi

if [ "$MY_UID" -eq 0 ] && [ -z "$ORIG_HOME" ] && [ -n "$ORIG_USER" ]; then
  ORIG_HOME="$(awk -F: -v u="$ORIG_USER" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
fi

( mkdir -p "$DIR/config" "$DIR/data" "$DIR/logs" "$DIR/run" ) 2>/dev/null || true
chmod +x "$DIR"/*.sh 2>/dev/null || true

JAVA_BIN="$(command -v java 2>/dev/null || true)"
[ -x "$DIR/jre/bin/java" ] && JAVA_BIN="$DIR/jre/bin/java"
[ -n "$JAVA_BIN" ] || {
  echo "✖ Не найдена Java 17+ (положите JRE в $DIR/jre или установите java)" >&2
  exit 1
}

CRON_MARK="# k6-lab-admin"

filter_crontab_for_dir() {
  _fdir="$1"
  _fesc="$(printf '%s/ctl.sh' "$_fdir" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/\\%/g')"
  _fprev="${_fdir}.prev/ctl.sh"
  _fprev_esc="$(printf '%s/ctl.sh' "${_fdir}.prev" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/\\%/g')"
  grep -Fv "$_fdir/ctl.sh" | grep -Fv "$_fesc" | grep -Fv "$_fprev" | grep -Fv "$_fprev_esc" || true
}

clear_cron_watchdog_for() {
  _cu="${1:-}"
  command -v crontab >/dev/null 2>&1 || return 0
  if [ "$MY_UID" -eq 0 ] && [ -n "$_cu" ]; then
    if crontab -u "$_cu" -l 2>/dev/null | grep -Fq "$DIR/ctl.sh"; then
      (crontab -u "$_cu" -l 2>/dev/null | filter_crontab_for_dir "$DIR") | crontab -u "$_cu" - 2>/dev/null || true
    fi
  else
    if crontab -l 2>/dev/null | grep -Fq "$DIR/ctl.sh"; then
      (crontab -l 2>/dev/null | filter_crontab_for_dir "$DIR") | crontab - 2>/dev/null || true
    fi
  fi
}

disable_user_systemd_unit_for() {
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
  fi
}

install_cron_watchdog() {
  command -v crontab >/dev/null 2>&1 || return 1
  _cur="$(crontab -l 2>/dev/null || true)"
  _filtered="$(printf '%s\n' "$_cur" | filter_crontab_for_dir "$DIR")"
  _cron_ctl="$(printf '%s/ctl.sh' "$DIR" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/\\%/g')"
  {
    [ -n "$_filtered" ] && printf '%s\n' "$_filtered"
    printf '@reboot "%s" start %s\n' "$_cron_ctl" "$CRON_MARK"
    printf '* * * * * "%s" ensure %s\n' "$_cron_ctl" "$CRON_MARK"
  } | crontab - 2>/dev/null
}

WD_SYSTEMD="$(systemd_escape_wd "$DIR")"
ENV_SYSTEMD="$(systemd_escape_envfile "$DIR/config/env.conf")"
EXEC_SYSTEMD="$(systemd_escape_exec "$DIR/start.sh")"

# 1. Системный режим (от root / sudo без --user, если есть systemd)
if [ "$MY_UID" -eq 0 ] && [ "$FORCE_USER" -eq 0 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  clear_cron_watchdog_for ""
  if [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
    clear_cron_watchdog_for "$ORIG_USER"
    disable_user_systemd_unit_for "$ORIG_HOME" "$ORIG_USER" "$ORIG_UID"
  fi

  if [ -z "$RUN_USER" ]; then
    _dir_owner="$(stat -c %U "$DIR" 2>/dev/null || true)"
    if [ -n "$_dir_owner" ] && [ "$_dir_owner" != "root" ]; then
      RUN_USER="$_dir_owner"
    elif [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ] && command -v su >/dev/null 2>&1 &&
         su -s /bin/sh "$ORIG_USER" -c "[ -r \"\$1\" ]" sh "$DIR/k6-lab-admin.jar" 2>/dev/null; then
      RUN_USER="$ORIG_USER"
    else
      RUN_USER="${_dir_owner:-root}"
    fi
  fi

  if [ -n "$RUN_USER" ] && [ "$RUN_USER" != "root" ]; then
    _run_home="$(awk -F: -v u="$RUN_USER" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
    _run_uid="$(id -u "$RUN_USER" 2>/dev/null || true)"
    clear_cron_watchdog_for "$RUN_USER"
    disable_user_systemd_unit_for "$_run_home" "$RUN_USER" "$_run_uid"
    chown -R "$RUN_USER" "$DIR/config" "$DIR/data" "$DIR/logs" "$DIR/run" 2>/dev/null || true
  fi

  cat > "/etc/systemd/system/$SERVICE_NAME.service" <<UNIT
[Unit]
Description=k6-lab admin
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$WD_SYSTEMD
EnvironmentFile=-$ENV_SYSTEMD
ExecStart=$EXEC_SYSTEMD
Restart=always
RestartSec=5
SuccessExitStatus=143
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  if [ "$NO_START" -eq 1 ]; then
    systemctl enable "$SERVICE_NAME"
    echo "✔ Системный сервис $SERVICE_NAME зарегистрирован (User=$RUN_USER, автозапуск включён)."
  else
    K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
    rm -f "$DIR/run/stopped" "$DIR/run/fonts.conf" 2>/dev/null || true
    if [ -n "$RUN_USER" ] && [ "$RUN_USER" != "root" ]; then
      chown -R "$RUN_USER" "$DIR/run" "$DIR/logs" 2>/dev/null || true
    fi
    systemctl enable "$SERVICE_NAME"
    systemctl restart "$SERVICE_NAME"
    echo "✔ Системный сервис $SERVICE_NAME запущен (systemd, User=$RUN_USER). Логи: journalctl -u $SERVICE_NAME -f"
  fi
  exit 0
fi

# 2. Беспривилегированный режим (БЕЗ sudo / root)
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$MY_UID/bus}"
if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
fi

LINGER_YES=0
if command -v loginctl >/dev/null 2>&1; then
  if loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -q "Linger=yes"; then
    LINGER_YES=1
  fi
fi

if [ "$MY_UID" -ne 0 ] && [ "$LINGER_YES" -eq 1 ] && command -v systemctl >/dev/null 2>&1 &&
   systemctl --user show-environment >/dev/null 2>&1; then
  clear_cron_watchdog_for ""
  UNIT_DIR="${HOME}/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/$SERVICE_NAME.service" <<UNIT
[Unit]
Description=k6-lab admin (user)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$WD_SYSTEMD
EnvironmentFile=-$ENV_SYSTEMD
ExecStart=$EXEC_SYSTEMD
Restart=always
RestartSec=5
SuccessExitStatus=143
LimitNOFILE=65536

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  if [ "$NO_START" -eq 1 ]; then
    systemctl --user enable "$SERVICE_NAME"
    echo "✔ Пользовательский сервис $SERVICE_NAME зарегистрирован (systemd --user)."
  else
    K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
    rm -f "$DIR/run/stopped" 2>/dev/null || true
    systemctl --user enable "$SERVICE_NAME"
    systemctl --user restart "$SERVICE_NAME"
    echo "✔ Сервис $SERVICE_NAME запущен без sudo через systemd --user. Логи: $DIR/ctl.sh logs"
  fi
  exit 0
fi

if [ -n "${HOME:-}" ] && [ -f "$HOME/.config/systemd/user/$SERVICE_NAME.service" ]; then
  if unit_matches_dir "$HOME/.config/systemd/user/$SERVICE_NAME.service" "$DIR" ||
     unit_matches_dir "$HOME/.config/systemd/user/$SERVICE_NAME.service" "${DIR}.prev"; then
    systemctl --user disable --now "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$HOME/.config/systemd/user/$SERVICE_NAME.service"
    systemctl --user daemon-reload 2>/dev/null || true
  fi
fi

# 3. Автозапуск через crontab (@reboot + минутный ensure)
if install_cron_watchdog; then
  if [ "$NO_START" -eq 1 ]; then
    echo "✔ Автозапуск k6-lab зарегистрирован без sudo через crontab (@reboot + минутный ensure)."
  else
    K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
    K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$DIR/ctl.sh" start
    echo "✔ k6-lab запущен без sudo (один процесс java + автозапуск через crontab)."
  fi
  exit 0
fi

# 4. Изолированный хост без systemd --user linger и без доступа к crontab
if [ "$NO_START" -eq 1 ]; then
  echo "✔ Подготовлен автономный контроллер $DIR/ctl.sh."
else
  K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
  K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$DIR/ctl.sh" start-watchdog
  echo "✔ k6-lab запущен без sudo под управлением watchdog ($DIR/ctl.sh)."
  echo "  Примечание: на этом хосте выключены linger и crontab, поэтому после перезагрузки ОС запустите: $DIR/ctl.sh start-watchdog"
fi
