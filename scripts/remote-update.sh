#!/bin/bash
# Выполняется НА ХОСТЕ (его запускает scripts/deploy-host.sh или update.sh): устанавливает или заменяет админку новой сборкой.
# Работает КАК с root/sudo (/opt/k6-lab, systemd), ТАК И БЕЗ sudo (~/k6-lab или любой доступный каталог, systemd --user / cron / ctl.sh).
# Настройки (config/) и данные (data/) сохраняются, прежняя версия остаётся в <каталог>.prev; при неудачном старте — откат.
#   ARCHIVE=/tmp/k6-lab-linux-amd64.tar.gz DIR=/opt/k6-lab SERVICE=k6-lab PORT=8080 bash remote-update.sh
set -euo pipefail

ARCHIVE="${ARCHIVE:?не задан ARCHIVE}"
SERVICE="${SERVICE:-k6-lab}"
PORT="${PORT:-8080}"
WAIT="${WAIT:-90}"

# Автовыбор каталога, если DIR не передан явно:
# - root -> /opt/k6-lab
# - обычный пользователь -> ~/k6-lab, если он уже есть или нет системного сервиса в /opt/k6-lab
if [ -z "${DIR:-}" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    DIR="/opt/k6-lab"
  elif [ -d "${HOME:-/nonexistent}/k6-lab" ]; then
    DIR="$HOME/k6-lab"
  elif [ -d "/opt/k6-lab" ] && [ -f "/etc/systemd/system/$SERVICE.service" ]; then
    DIR="/opt/k6-lab"
  else
    DIR="${HOME:?не задан HOME и DIR}/k6-lab"
  fi
fi

case "$DIR" in
  "~") DIR="${HOME:?не задан HOME}" ;;
  "~/"*) DIR="${HOME:?не задан HOME}/${DIR#\~/}" ;;
esac
DIR="${DIR%/}"
if [ -z "$DIR" ] || [ "$DIR" = "/" ]; then
  echo "Некорректный каталог установки DIR='$DIR'" >&2
  exit 2
fi

NEW="$DIR.new"
PREV="$DIR.prev"
MY_UID="$(id -u)"
MY_USER="$(id -un)"

systemd_escape_wd() {
  printf '%s' "$1" | sed 's/%/%%/g'
}

unit_matches_dir() {
  local ufile="$1"
  local udir="$2"
  [ -f "$ufile" ] || return 1
  local esc_udir
  esc_udir="$(systemd_escape_wd "$udir")"
  awk -v d1="WorkingDirectory=$udir" \
      -v d2="WorkingDirectory=$esc_udir" \
      -v d3="WorkingDirectory=\"$udir\"" \
      -v d4="WorkingDirectory=\"$esc_udir\"" '
    {
      sub(/\r$/, "")
      if ($0 == d1 || $0 == d2 || $0 == d3 || $0 == d4) { found = 1; exit }
    }
    END { exit(found ? 0 : 1) }
  ' "$ufile" 2>/dev/null
}

has_system_unit() {
  [ -d /run/systemd/system ] &&
    command -v systemctl >/dev/null 2>&1 &&
    unit_matches_dir "/etc/systemd/system/$SERVICE.service" "$DIR"
}

has_user_unit() {
  [ "$MY_UID" -ne 0 ] &&
    command -v systemctl >/dev/null 2>&1 &&
    unit_matches_dir "${HOME:-/nonexistent}/.config/systemd/user/$SERVICE.service" "$DIR" &&
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" \
    DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$MY_UID/bus}" \
    systemctl --user show-environment >/dev/null 2>&1
}

can_replace_without_sudo() {
  local parent
  parent="$(dirname "$DIR")"
  local probe="$parent"
  while [ ! -e "$probe" ]; do
    local next
    next="$(dirname "$probe")"
    [ "$next" = "$probe" ] && break
    probe="$next"
  done
  [ -w "$probe" ] || return 1
  if [ -e "$DIR" ] && [ ! -w "$DIR" ]; then
    return 1
  fi
  return 0
}

SUDO=""
if [ "$MY_UID" -ne 0 ]; then
  if has_system_unit || ! can_replace_without_sudo; then
    if command -v sudo >/dev/null 2>&1 && LC_ALL=C sudo -n true 2>/dev/null; then
      SUDO="sudo"
    elif has_system_unit && command -v sudo >/dev/null 2>&1; then
      SUDO="sudo"
    elif command -v sudo >/dev/null 2>&1; then
      echo "⚠ Каталог $DIR недоступен для записи без прав администратора — запрашиваю sudo (для работы без sudo укажите --dir ~/k6-lab)"
      SUDO="sudo"
    else
      echo "✖ Нет прав на запись в $DIR и sudo отсутствует. Укажите доступный каталог: --dir ~/k6-lab" >&2
      exit 1
    fi
  fi
fi

read_unit_user() {
  local ufile="$1"
  [ -f "$ufile" ] || return 0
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
  ' "$ufile" 2>/dev/null || true
}

stat_owner() {
  local target="$1"
  [ -e "$target" ] || return 0
  local u
  u="$(stat -c %U "$target" 2>/dev/null || true)"
  if [ -z "$u" ] || [ "$u" = "UNKNOWN" ]; then
    u="$(stat -c %u "$target" 2>/dev/null || true)"
  fi
  [ -n "$u" ] && printf '%s' "$u" || true
}

SVC_USER=""
if [ -f "/etc/systemd/system/$SERVICE.service" ]; then
  SVC_USER="$(read_unit_user "/etc/systemd/system/$SERVICE.service")"
fi
if [ -z "$SVC_USER" ] && [ -d "$DIR/data" ]; then
  SVC_USER="$(stat_owner "$DIR/data")"
fi
if [ -z "$SVC_USER" ] && [ -d "$DIR" ]; then
  SVC_USER="$(stat_owner "$DIR")"
fi

OWNER="$MY_USER"
if [ -n "$SVC_USER" ]; then
  OWNER="$SVC_USER"
elif [ -d "$DIR" ]; then
  _existing_owner="$(stat_owner "$DIR")"
  [ -n "$_existing_owner" ] && OWNER="$_existing_owner"
fi

stop_app() {
  if has_system_unit; then
    $SUDO systemctl stop "$SERVICE" || true
  fi
  if [ -x "$NEW/ctl.sh" ]; then
    $SUDO env K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE" K6LAB_TARGET_DIR="$DIR" K6LAB_ORIG_USER="$MY_USER" K6LAB_ORIG_UID="$MY_UID" K6LAB_ORIG_HOME="${HOME:-}" "$NEW/ctl.sh" stop-all || true
  elif [ -x "$DIR/ctl.sh" ]; then
    $SUDO env K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE" K6LAB_ORIG_USER="$MY_USER" K6LAB_ORIG_UID="$MY_UID" K6LAB_ORIG_HOME="${HOME:-}" "$DIR/ctl.sh" stop-all || true
  elif has_user_unit; then
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" \
    DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$MY_UID/bus}" \
    systemctl --user stop "$SERVICE" || true
  else
    local esc_dir
    esc_dir="$(printf '%s' "$DIR" | sed 's/[.[\\*^$()+?{|]/\\&/g')"
    $SUDO pkill -f "${esc_dir}(\\.prev)?/(ctl\\.sh|k6-lab-admin\\.jar)" 2>/dev/null || true
    sleep 2
    $SUDO pkill -9 -f "${esc_dir}(\\.prev)?/(ctl\\.sh|k6-lab-admin\\.jar)" 2>/dev/null || true
  fi
}

start_app() {
  if has_system_unit; then
    $SUDO systemctl start "$SERVICE"
  elif [ -n "$SUDO" ] || [ "$MY_UID" -eq 0 ]; then
    if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && [ -x "$DIR/install-service.sh" ]; then
      $SUDO env K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE" K6LAB_ORIG_USER="$MY_USER" K6LAB_ORIG_UID="$MY_UID" K6LAB_ORIG_HOME="${HOME:-}" "$DIR/install-service.sh" "$OWNER"
    elif [ -x "$DIR/ctl.sh" ]; then
      if [ -n "$SUDO" ] && [ -n "$OWNER" ] && [ "$OWNER" != "root" ]; then
        $SUDO -u "$OWNER" env K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE" "$DIR/ctl.sh" start
      else
        $SUDO env K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE" "$DIR/ctl.sh" start
      fi
    elif [ -n "$OWNER" ] && [ "$OWNER" != "root" ]; then
      $SUDO -u "$OWNER" sh -c "cd $(printf "'%s'" "$DIR") && setsid nohup ./start.sh > k6-lab.log 2>&1 < /dev/null &"
    else
      $SUDO sh -c "cd $(printf "'%s'" "$DIR") && setsid nohup ./start.sh > k6-lab.log 2>&1 < /dev/null &"
    fi
  elif has_user_unit; then
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" \
    DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$MY_UID/bus}" \
    systemctl --user start "$SERVICE"
  elif [ -x "$DIR/install-service.sh" ]; then
    K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE" "$DIR/install-service.sh" --user
  elif [ -x "$DIR/ctl.sh" ]; then
    K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE" "$DIR/ctl.sh" start
  else
    (cd "$DIR" && setsid nohup ./start.sh > "$DIR/k6-lab.log" 2>&1 < /dev/null &)
  fi
}

read_prop_val() {
  local pfile="$1"
  local pkey="$2"
  [ -f "$pfile" ] || return 0
  awk -v k="$pkey" '
    {
      sub(/\r$/, "")
      line = $0
      sub(/^[[:space:]]+/, "", line)
      if (line ~ /^[#!]/) next
      pos = index(line, "=")
      cpos = index(line, ":")
      if (pos == 0 || (cpos > 0 && cpos < pos)) pos = cpos
      if (pos > 0) {
        key = substr(line, 1, pos - 1)
        sub(/[[:space:]]+$/, "", key)
        if (key == k) {
          val = substr(line, pos + 1)
          sub(/^[[:space:]]+/, "", val)
          sub(/[[:space:]]+$/, "", val)
          gsub(/^["'\'']|["'\'']$/, "", val)
          last = val
        }
      }
    }
    END { if (last != "") printf "%s", last }
  ' "$pfile" 2>/dev/null || true
}

healthy() {
  if ! command -v curl >/dev/null 2>&1; then
    echo "⚠ curl не найден на хосте — проверяю статус процесса" >&2
    [ -x "$DIR/ctl.sh" ] && $SUDO env K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE" "$DIR/ctl.sh" status >/dev/null 2>&1 && return 0
    return 1
  fi
  local eff_port="$PORT"
  local eff_https_port="8443"
  local eff_https_enabled="true"
  if [ -f "$DIR/config/env.conf" ]; then
    local cfg_port cfg_hport cfg_hen
    cfg_port="$(sed -n "s/^K6LAB_HTTP_PORT=['\"]*\([^'\"]*\)['\"]*$/\1/p" "$DIR/config/env.conf" | tail -n1)"
    cfg_hport="$(sed -n "s/^K6LAB_HTTPS_PORT=['\"]*\([^'\"]*\)['\"]*$/\1/p" "$DIR/config/env.conf" | tail -n1)"
    cfg_hen="$(sed -n "s/^K6LAB_HTTPS_ENABLED=['\"]*\([^'\"]*\)['\"]*$/\1/p" "$DIR/config/env.conf" | tail -n1)"
    [ -n "$cfg_port" ] && eff_port="$cfg_port"
    [ -n "$cfg_hport" ] && eff_https_port="$cfg_hport"
    [ -n "$cfg_hen" ] && eff_https_enabled="$cfg_hen"
  fi
  if [ -f "$DIR/config/k6lab.properties" ]; then
    local prop_port prop_hport prop_hen
    prop_port="$(read_prop_val "$DIR/config/k6lab.properties" "server.port")"
    prop_hport="$(read_prop_val "$DIR/config/k6lab.properties" "k6lab.https.port")"
    prop_hen="$(read_prop_val "$DIR/config/k6lab.properties" "k6lab.https.enabled")"
    [ -n "$prop_port" ] && eff_port="$prop_port"
    [ -n "$prop_hport" ] && eff_https_port="$prop_hport"
    [ -n "$prop_hen" ] && eff_https_enabled="$prop_hen"
  fi
  for _ in $(seq 1 "$WAIT"); do
    if [ -f "$DIR/config/k6lab.properties" ] || [ -n "${K6LAB_DB_URL:-}" ]; then
      if [ -n "$eff_port" ] && [ "$eff_port" != "0" ] && [ "$eff_port" != "-1" ]; then
        if curl -fsS "http://127.0.0.1:$eff_port/actuator/health" 2>/dev/null | grep -q '"UP"'; then
          return 0
        fi
        if curl -kfsS "https://127.0.0.1:$eff_port/actuator/health" 2>/dev/null | grep -q '"UP"'; then
          return 0
        fi
      fi
      if [ "$eff_https_enabled" != "false" ] && [ "$eff_https_enabled" != "0" ] && [ -n "$eff_https_port" ]; then
        if curl -kfsS "https://127.0.0.1:$eff_https_port/actuator/health" 2>/dev/null | grep -q '"UP"'; then
          return 0
        fi
      fi
    else
      local code
      if [ -n "$eff_port" ] && [ "$eff_port" != "0" ] && [ "$eff_port" != "-1" ]; then
        code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$eff_port/" 2>/dev/null || echo 000)"
        if [ "$code" = "200" ] || [ "$code" = "302" ] || [ "$code" = "303" ]; then
          return 0
        fi
      fi
      if [ "$eff_https_enabled" != "false" ] && [ "$eff_https_enabled" != "0" ] && [ -n "$eff_https_port" ]; then
        code="$(curl -ks -o /dev/null -w '%{http_code}' "https://127.0.0.1:$eff_https_port/" 2>/dev/null || echo 000)"
        if [ "$code" = "200" ] || [ "$code" = "302" ] || [ "$code" = "303" ]; then
          return 0
        fi
      fi
    fi
    sleep 1
  done
  return 1
}

echo "== Распаковка новой версии ($DIR)"
$SUDO mkdir -p "$(dirname "$DIR")"
$SUDO rm -rf "$NEW"
$SUDO mkdir -p "$NEW"
$SUDO tar -xzf "$ARCHIVE" -C "$NEW" --strip-components=1
[ -f "$NEW/k6-lab-admin.jar" ] || { echo "В архиве нет k6-lab-admin.jar"; exit 1; }
$SUDO chmod +x "$NEW"/*.sh 2>/dev/null || true

echo "== Остановка приложения перед переносом данных"
stop_app

if [ -d "$DIR" ]; then
  echo "== Перенос настроек и данных"
  $SUDO mkdir -p "$NEW/run"
  if [ -n "$SUDO" ] || [ "$MY_UID" -eq 0 ]; then
    $SUDO chown -R --reference="$DIR" "$NEW"
  fi
  [ -d "$DIR/config" ] && $SUDO cp -a "$DIR/config" "$NEW/config"
  [ -d "$DIR/data" ] && $SUDO cp -a "$DIR/data" "$NEW/data"
  [ -d "$DIR/logs" ] && $SUDO cp -a "$DIR/logs" "$NEW/logs"
  $SUDO mkdir -p "$NEW/config" "$NEW/data" "$NEW/logs" "$NEW/run"
  if { [ -n "$SUDO" ] || [ "$MY_UID" -eq 0 ]; } && [ -n "$SVC_USER" ]; then
    $SUDO chown -R "$SVC_USER" "$NEW/config" "$NEW/data" "$NEW/logs" "$NEW/run"
  fi
else
  $SUDO mkdir -p "$NEW/config" "$NEW/data" "$NEW/logs" "$NEW/run"
  if [ -n "$SUDO" ] || [ "$MY_UID" -eq 0 ]; then
    if [ -n "$SVC_USER" ]; then
      $SUDO chown -R "$SVC_USER" "$NEW/config" "$NEW/data" "$NEW/logs" "$NEW/run"
    elif [ -n "$OWNER" ] && [ "$OWNER" != "root" ]; then
      # Первичная установка через sudo: передаём права на каталог целевому пользователю сервиса
      $SUDO chown -R "$OWNER" "$NEW"
    fi
  fi
fi

echo "== Замена и запуск"
$SUDO rm -rf "$PREV"
if [ -d "$DIR" ]; then
  $SUDO mv "$DIR" "$PREV"
  $SUDO rm -rf "$PREV/run" 2>/dev/null || true
  $SUDO mkdir -p "$PREV/run" 2>/dev/null || true
  $SUDO sh -c ": > $(printf "'%s'" "$PREV/run/stopped")" 2>/dev/null || true
  $SUDO chmod -x "$PREV/ctl.sh" "$PREV/start.sh" 2>/dev/null || true
fi
$SUDO mv "$NEW" "$DIR"
start_app
if healthy; then
  echo "Готово: новая версия работает ($DIR, порт $PORT). Прежняя — в $PREV."
  case "$ARCHIVE" in /tmp/*) rm -f "$ARCHIVE" ;; esac
else
  echo "✖ Новая версия не поднялась за ${WAIT} с — откат"
  stop_app
  $SUDO rm -rf "$DIR"
  if [ -d "$PREV" ]; then
    $SUDO mv "$PREV" "$DIR"
    $SUDO chmod +x "$DIR"/*.sh 2>/dev/null || true
    $SUDO rm -f "$DIR/run/stopped" 2>/dev/null || true
    start_app || true
  else
    if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && unit_matches_dir "/etc/systemd/system/$SERVICE.service" "$DIR"; then
      $SUDO systemctl disable --now "$SERVICE" 2>/dev/null || true
      $SUDO rm -f "/etc/systemd/system/$SERVICE.service"
      $SUDO systemctl daemon-reload 2>/dev/null || true
      $SUDO systemctl reset-failed "$SERVICE" 2>/dev/null || true
    fi
    if [ "$MY_UID" -ne 0 ] && [ -n "${HOME:-}" ] && unit_matches_dir "$HOME/.config/systemd/user/$SERVICE.service" "$DIR"; then
      if command -v systemctl >/dev/null 2>&1; then
        XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" \
        DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$MY_UID/bus}" \
        systemctl --user disable --now "$SERVICE" 2>/dev/null || true
      fi
      rm -f "$HOME/.config/systemd/user/$SERVICE.service" \
            "$HOME/.config/systemd/user/default.target.wants/$SERVICE.service" 2>/dev/null || true
      if command -v systemctl >/dev/null 2>&1; then
        XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" \
        DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$MY_UID/bus}" \
        systemctl --user daemon-reload 2>/dev/null || true
        XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" \
        DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$MY_UID/bus}" \
        systemctl --user reset-failed "$SERVICE" 2>/dev/null || true
      fi
    fi
    if [ "$MY_UID" -ne 0 ] && command -v crontab >/dev/null 2>&1; then
      if crontab -l 2>/dev/null | grep -Fq "$DIR/ctl.sh"; then
        _esc_ctl="$(printf '%s/ctl.sh' "$DIR" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/\\%/g')"
        (crontab -l 2>/dev/null | { grep -Fv "$DIR/ctl.sh" | grep -Fv "$_esc_ctl" || true; }) | crontab - 2>/dev/null || true
      fi
    fi
  fi
  exit 1
fi
