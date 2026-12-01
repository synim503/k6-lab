#!/bin/sh
# Единый контроллер процесса и автозапуска k6-lab (работает как с systemd / systemd --user, так и полностью без root/sudo).
# Использование:
#   ./ctl.sh start | stop | restart | ensure | status | logs
set -eu

DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="$DIR/run"
LOG_DIR="$DIR/logs"
PIDFILE="$RUN_DIR/k6-lab.pid"
SUP_PIDFILE="$RUN_DIR/supervisor.pid"
STOPFILE="$RUN_DIR/stopped"
LOCKFILE="$RUN_DIR/ctl.lock"
LOGFILE="$LOG_DIR/k6-lab.log"
SERVICE_NAME="k6-lab"

mkdir -p "$RUN_DIR" "$LOG_DIR" "$DIR/config" "$DIR/data"

if [ -f "$DIR/config/env.conf" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$DIR/config/env.conf"
  set +a
fi

HTTP_PORT="${K6LAB_HTTP_PORT:-8080}"
JAVA_OPTS_EFF="${JAVA_OPTS:--Xmx1g}"

resolve_java() {
  if [ -x "$DIR/jre/bin/java" ]; then
    printf '%s\n' "$DIR/jre/bin/java"
  elif command -v java >/dev/null 2>&1; then
    command -v java
  else
    printf '%s\n' ""
  fi
}

has_system_unit() {
  [ "$(id -u)" -eq 0 ] &&
    [ -d /run/systemd/system ] &&
    command -v systemctl >/dev/null 2>&1 &&
    [ -f "/etc/systemd/system/$SERVICE_NAME.service" ] &&
    grep -Fq "WorkingDirectory=$DIR" "/etc/systemd/system/$SERVICE_NAME.service" 2>/dev/null
}

has_user_unit() {
  [ "$(id -u)" -ne 0 ] &&
    command -v systemctl >/dev/null 2>&1 &&
    [ -f "${HOME:-/nonexistent}/.config/systemd/user/$SERVICE_NAME.service" ] &&
    grep -Fq "WorkingDirectory=$DIR" "${HOME:-/nonexistent}/.config/systemd/user/$SERVICE_NAME.service" 2>/dev/null &&
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user show-environment >/dev/null 2>&1
}

user_systemctl() {
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user "$@"
}

pid_alive_with() {
  _pid="$1"
  _needle="$2"
  [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null || return 1
  if [ -r "/proc/$_pid/cmdline" ]; then
    tr '\0' ' ' < "/proc/$_pid/cmdline" 2>/dev/null | grep -Fq "$_needle" || return 1
  fi
  return 0
}

find_orphan_app_pid() {
  if command -v ps >/dev/null 2>&1; then
    ps -eo pid=,args= 2>/dev/null | awk -v jar="$DIR/k6-lab-admin.jar" 'index($0, jar) { print $1; exit }'
  fi
}

is_app_running() {
  if [ -f "$PIDFILE" ]; then
    _p="$(cat "$PIDFILE" 2>/dev/null || true)"
    if pid_alive_with "$_p" "k6-lab-admin.jar"; then
      return 0
    fi
  fi
  _orphan="$(find_orphan_app_pid || true)"
  if [ -n "$_orphan" ] && pid_alive_with "$_orphan" "k6-lab-admin.jar"; then
    printf '%s\n' "$_orphan" > "$PIDFILE"
    return 0
  fi
  return 1
}

is_sup_running() {
  [ -f "$SUP_PIDFILE" ] || return 1
  _sp="$(cat "$SUP_PIDFILE" 2>/dev/null || true)"
  pid_alive_with "$_sp" "daemon-loop"
}

run_daemon_loop() {
  printf '%s\n' "$$" > "$SUP_PIDFILE"
  trap 'rm -f "$SUP_PIDFILE"; exit 0' INT TERM EXIT
  while [ ! -f "$STOPFILE" ]; do
    if ! is_app_running; then
      JAVA_BIN="$(resolve_java)"
      if [ -z "$JAVA_BIN" ]; then
        printf '[%s] ctl.sh: Java 17+ не найдена\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$LOGFILE"
        sleep 10
        continue
      fi
      cd "$DIR"
      # shellcheck disable=SC2086
      "$JAVA_BIN" $JAVA_OPTS_EFF -jar "$DIR/k6-lab-admin.jar" >> "$LOGFILE" 2>&1 < /dev/null &
      _child=$!
      printf '%s\n' "$_child" > "$PIDFILE"
      wait "$_child" 2>/dev/null || true
    else
      sleep 5
      continue
    fi
    [ -f "$STOPFILE" ] && break
    printf '[%s] ctl.sh: процесс k6-lab завершился, перезапуск через 5 с...\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$LOGFILE"
    sleep 5
  done
}

start_direct() {
  rm -f "$STOPFILE"
  JAVA_BIN="$(resolve_java)"
  [ -n "$JAVA_BIN" ] || { echo "✖ Не найдена Java 17+ (положите JRE в $DIR/jre или установите java)" >&2; exit 1; }
  [ -f "$DIR/k6-lab-admin.jar" ] || { echo "✖ Не найден $DIR/k6-lab-admin.jar" >&2; exit 1; }

  if is_sup_running && is_app_running; then
    return 0
  fi

  if ! is_sup_running; then
    if command -v setsid >/dev/null 2>&1; then
      nohup setsid "$DIR/ctl.sh" daemon-loop >/dev/null 2>&1 < /dev/null &
    else
      nohup "$DIR/ctl.sh" daemon-loop >/dev/null 2>&1 < /dev/null &
    fi
  fi

  _w=0
  while [ "$_w" -lt 10 ]; do
    is_app_running && return 0
    sleep 1
    _w=$((_w + 1))
  done
  is_app_running || {
    echo "✖ Не удалось запустить k6-lab (см. $LOGFILE)" >&2
    tail -n 20 "$LOGFILE" 2>/dev/null >&2 || true
    exit 1
  }
}

stop_direct() {
  : > "$STOPFILE"
  if is_sup_running; then
    _sp="$(cat "$SUP_PIDFILE" 2>/dev/null || true)"
    [ -n "$_sp" ] && kill "$_sp" 2>/dev/null || true
  fi
  if is_app_running; then
    _p="$(cat "$PIDFILE" 2>/dev/null || true)"
    [ -n "$_p" ] && kill "$_p" 2>/dev/null || true
    _i=0
    while is_app_running && [ "$_i" -lt 25 ]; do
      sleep 1
      _i=$((_i + 1))
    done
    if is_app_running; then
      _p="$(cat "$PIDFILE" 2>/dev/null || true)"
      [ -n "$_p" ] && kill -9 "$_p" 2>/dev/null || true
    fi
  fi
  rm -f "$PIDFILE" "$SUP_PIDFILE"
}

do_cmd() {
  case "$1" in
    start)
      rm -f "$STOPFILE"
      if has_system_unit; then
        systemctl start "$SERVICE_NAME"
      elif has_user_unit; then
        user_systemctl start "$SERVICE_NAME"
      else
        start_direct
      fi
      ;;
    ensure)
      [ -f "$STOPFILE" ] && return 0
      if has_system_unit; then
        systemctl is-active --quiet "$SERVICE_NAME" || systemctl start "$SERVICE_NAME"
      elif has_user_unit; then
        user_systemctl is-active --quiet "$SERVICE_NAME" || user_systemctl start "$SERVICE_NAME"
      else
        start_direct
      fi
      ;;
    stop)
      if has_system_unit; then
        : > "$STOPFILE"
        systemctl stop "$SERVICE_NAME" || true
      elif has_user_unit; then
        : > "$STOPFILE"
        user_systemctl stop "$SERVICE_NAME" || true
      fi
      stop_direct
      ;;
    restart)
      do_cmd stop
      do_cmd start
      ;;
    status)
      if has_system_unit && systemctl is-active --quiet "$SERVICE_NAME"; then
        echo "running (systemd: $SERVICE_NAME, port $HTTP_PORT)"
        return 0
      fi
      if has_user_unit && user_systemctl is-active --quiet "$SERVICE_NAME"; then
        echo "running (systemd --user: $SERVICE_NAME, port $HTTP_PORT)"
        return 0
      fi
      if is_app_running; then
        _p="$(cat "$PIDFILE" 2>/dev/null || true)"
        echo "running (pid $_p, port $HTTP_PORT, dir $DIR)"
        return 0
      fi
      echo "stopped"
      return 3
      ;;
    logs)
      if has_system_unit; then
        exec journalctl -u "$SERVICE_NAME" -n 100 -f
      elif has_user_unit; then
        exec XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" journalctl --user -u "$SERVICE_NAME" -n 100 -f
      else
        touch "$LOGFILE"
        exec tail -n 100 -f "$LOGFILE"
      fi
      ;;
    *)
      echo "Использование: $0 {start|stop|restart|ensure|status|logs}" >&2
      exit 2
      ;;
  esac
}

CMD="${1:-status}"
if [ "$CMD" = "daemon-loop" ]; then
  run_daemon_loop
  exit 0
fi

if command -v flock >/dev/null 2>&1 && [ "$CMD" != "status" ] && [ "$CMD" != "logs" ]; then
  (
    flock -w 30 9 || { echo "✖ Другой экземпляр ctl.sh уже выполняется" >&2; exit 1; }
    do_cmd "$CMD"
  ) 9>"$LOCKFILE"
else
  do_cmd "$CMD"
fi
