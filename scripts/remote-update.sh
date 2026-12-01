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
  "~/"*) DIR="${HOME:?не задан HOME}/${DIR#\~/}" ;;
esac
DIR="${DIR%/}"
if [ -z "$DIR" ] || [ "$DIR" = "/" ]; then
  echo "Некорректный каталог установки DIR='$DIR'" >&2
  exit 2
fi

NEW="$DIR.new"
PREV="$DIR.prev"

has_system_unit() {
  [ -d /run/systemd/system ] &&
    command -v systemctl >/dev/null 2>&1 &&
    [ -f "/etc/systemd/system/$SERVICE.service" ] &&
    grep -Fq "WorkingDirectory=$DIR" "/etc/systemd/system/$SERVICE.service" 2>/dev/null
}

has_user_unit() {
  [ "$(id -u)" -ne 0 ] &&
    command -v systemctl >/dev/null 2>&1 &&
    [ -f "${HOME:-/nonexistent}/.config/systemd/user/$SERVICE.service" ] &&
    grep -Fq "WorkingDirectory=$DIR" "${HOME:-/nonexistent}/.config/systemd/user/$SERVICE.service" 2>/dev/null &&
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user show-environment >/dev/null 2>&1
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
if [ "$(id -u)" -ne 0 ]; then
  if has_system_unit || ! can_replace_without_sudo; then
    if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
      SUDO="sudo"
    elif has_system_unit; then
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

OWNER="$( [ -d "$DIR" ] && stat -c %U "$DIR" 2>/dev/null || id -un )"

stop_app() {
  if has_system_unit; then
    $SUDO systemctl stop "$SERVICE" || true
  fi
  if [ -z "$SUDO" ] && [ -x "$NEW/ctl.sh" ]; then
    "$NEW/ctl.sh" stop-all || true
  elif [ -z "$SUDO" ] && [ -x "$DIR/ctl.sh" ]; then
    "$DIR/ctl.sh" stop-all || "$DIR/ctl.sh" stop || true
  elif has_user_unit; then
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user stop "$SERVICE" || true
  fi
  $SUDO pkill -f "[c]tl.sh (daemon|watchdog)-loop" 2>/dev/null || true
  $SUDO pkill -f "[k]6-lab-admin.jar" 2>/dev/null || true
  for _ in $(seq 1 15); do
    pgrep -f "[k]6-lab-admin.jar" >/dev/null 2>&1 || break
    sleep 1
  done
  $SUDO pkill -9 -f "[c]tl.sh (daemon|watchdog)-loop" 2>/dev/null || true
  $SUDO pkill -9 -f "[k]6-lab-admin.jar" 2>/dev/null || true
}

start_app() {
  if has_system_unit; then
    $SUDO systemctl start "$SERVICE"
  elif [ -z "$SUDO" ] && [ -x "$DIR/install-service.sh" ]; then
    "$DIR/install-service.sh" --user
  elif [ -z "$SUDO" ] && [ -x "$DIR/ctl.sh" ]; then
    "$DIR/ctl.sh" start
  elif [ -n "$SUDO" ] && [ "$OWNER" != "$(id -un)" ]; then
    $SUDO -u "$OWNER" sh -c "cd $(printf "'%s'" "$DIR") && setsid nohup ./start.sh > k6-lab.log 2>&1 < /dev/null &"
  else
    (cd "$DIR" && setsid nohup ./start.sh > "$DIR/k6-lab.log" 2>&1 < /dev/null &)
  fi
}

healthy() {
  if ! command -v curl >/dev/null 2>&1; then
    echo "⚠ curl не найден на хосте — проверяю статус процесса" >&2
    [ -x "$DIR/ctl.sh" ] && "$DIR/ctl.sh" status >/dev/null 2>&1 && return 0
    return 1
  fi
  local eff_port="$PORT"
  if [ -f "$DIR/config/env.conf" ]; then
    local cfg_port
    cfg_port="$(sed -n "s/^K6LAB_HTTP_PORT=['\"]*\([0-9][0-9]*\)['\"]*$/\1/p" "$DIR/config/env.conf" | tail -n1)"
    [ -n "$cfg_port" ] && eff_port="$cfg_port"
  fi
  for _ in $(seq 1 "$WAIT"); do
    if [ -f "$DIR/config/k6lab.properties" ] || [ -n "${K6LAB_DB_URL:-}" ]; then
      if curl -fsS "http://127.0.0.1:$eff_port/actuator/health" 2>/dev/null | grep -q '"UP"'; then
        return 0
      fi
    else
      local code
      code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$eff_port/" 2>/dev/null || echo 000)"
      if [ "$code" = "200" ] || [ "$code" = "302" ] || [ "$code" = "303" ]; then
        return 0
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
  [ -d "$DIR/config" ] && $SUDO cp -a "$DIR/config" "$NEW/config"
  [ -d "$DIR/data" ] && $SUDO cp -a "$DIR/data" "$NEW/data"
  [ -d "$DIR/logs" ] && $SUDO cp -a "$DIR/logs" "$NEW/logs"
  if [ -n "$SUDO" ] || [ "$(id -u)" -eq 0 ]; then
    $SUDO chown -R --reference="$DIR" "$NEW"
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
  fi
  start_app || true
  exit 1
fi
