#!/bin/sh
# Надёжный контроллер процесса k6-lab (работает с systemd, systemd --user и полностью без root/sudo).
# Использование:
#   ./ctl.sh start | stop | stop-all | restart | ensure | status | logs
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="$DIR/run"
LOG_DIR="$DIR/logs"
PIDFILE="$RUN_DIR/k6-lab.pid"
WD_PIDFILE="$RUN_DIR/watchdog.pid"
STOPFILE="$RUN_DIR/stopped"
LOCKFILE="$RUN_DIR/ctl.lock"
LOGFILE="$LOG_DIR/k6-lab.log"
SERVICE_NAME="k6-lab"
MY_UID="$(id -u)"

mkdir -p "$RUN_DIR" "$LOG_DIR" "$DIR/config" "$DIR/data" 2>/dev/null || true

if [ -f "$DIR/config/env.conf" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$DIR/config/env.conf"
  set +a
fi

HTTP_PORT="${K6LAB_HTTP_PORT:-8080}"
HTTPS_PORT="${K6LAB_HTTPS_PORT:-8443}"
HTTPS_ENABLED="${K6LAB_HTTPS_ENABLED:-true}"
PORT_SUMMARY="http $HTTP_PORT"
if [ "$HTTPS_ENABLED" != "false" ] && [ "$HTTPS_ENABLED" != "0" ]; then
  PORT_SUMMARY="http $HTTP_PORT, https $HTTPS_PORT"
fi
JAVA_OPTS_EFF="-Djava.awt.headless=true ${JAVA_OPTS:--Xmx1g}"
FONT_PROP=""
if [ -d "$DIR/fonts" ]; then
  FONT_PROP="-Dsun.java2d.fontpath=$DIR/fonts"
  if [ -z "${FONTCONFIG_FILE:-}" ] && { [ ! -f /etc/fonts/fonts.conf ] || ! command -v fc-list >/dev/null 2>&1 || [ -z "$(fc-list 2>/dev/null | head -n 1)" ]; }; then
    mkdir -p "$RUN_DIR/fontconfig-cache" 2>/dev/null || true
    cat > "$RUN_DIR/fonts.conf" <<EOF
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>$DIR/fonts</dir>
  <cachedir>$RUN_DIR/fontconfig-cache</cachedir>
</fontconfig>
EOF
    export FONTCONFIG_FILE="$RUN_DIR/fonts.conf"
  fi
fi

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
  [ "$MY_UID" -eq 0 ] &&
    [ -d /run/systemd/system ] &&
    command -v systemctl >/dev/null 2>&1 &&
    [ -f "/etc/systemd/system/$SERVICE_NAME.service" ] &&
    grep -Fq "WorkingDirectory=$DIR" "/etc/systemd/system/$SERVICE_NAME.service" 2>/dev/null
}

has_user_unit() {
  [ "$MY_UID" -ne 0 ] &&
    command -v systemctl >/dev/null 2>&1 &&
    [ -f "${HOME:-/nonexistent}/.config/systemd/user/$SERVICE_NAME.service" ] &&
    grep -Fq "WorkingDirectory=$DIR" "${HOME:-/nonexistent}/.config/systemd/user/$SERVICE_NAME.service" 2>/dev/null &&
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" systemctl --user show-environment >/dev/null 2>&1
}

user_systemctl() {
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" systemctl --user "$@"
}

# Возвращает строку командной строки процесса $1
proc_cmdline() {
  _p="$1"
  if [ -r "/proc/$_p/cmdline" ]; then
    tr '\0' ' ' < "/proc/$_p/cmdline" 2>/dev/null || true
  elif command -v ps >/dev/null 2>&1; then
    ps -p "$_p" -o args= 2>/dev/null || true
  fi
}

# Возвращает всё дерево потомков процесса $1 (внуки -> дети) за один проход по /proc/[0-9]*/stat без рекурсии shell
descendants_of() {
  _root="$1"
  [ -d /proc ] || return 0
  awk -v root="$_root" -v me="$$" '
    {
      s = $0
      sub(/^[^)]*\) [^ ]* /, "", s)
      split(s, f, " ")
      pid = FILENAME
      sub(/^\/proc\//, "", pid)
      sub(/\/stat$/, "", pid)
      if (pid != me && f[1] ~ /^[0-9]+$/) {
        ppid[pid] = f[1]
        pids[++n] = pid
      }
    }
    END {
      mark[root] = 1
      changed = 1
      while (changed) {
        changed = 0
        for (i = 1; i <= n; i++) {
          p = pids[i]
          if (!mark[p] && mark[ppid[p]]) {
            mark[p] = mark[ppid[p]] + 1
            if (mark[p] > maxd) maxd = mark[p]
            changed = 1
          }
        }
      }
      for (d = maxd; d >= 2; d--) {
        for (i = 1; i <= n; i++) {
          p = pids[i]
          if (mark[p] == d) print p
        }
      }
    }
  ' /proc/[0-9]*/stat 2>/dev/null || true
}

kill_with_children() {
  _sig="$1"
  _target="$2"
  [ -n "$_target" ] || return 0
  _tree="$(descendants_of "$_target")"
  for _ch in $_tree; do
    kill "-$_sig" "$_ch" 2>/dev/null || true
  done
  kill "-$_sig" "$_target" 2>/dev/null || true
}
# Проверяет, принадлежит ли процесс текущему пользователю (или мы root)
proc_is_mine() {
  _p="$1"
  [ "$MY_UID" -eq 0 ] && return 0
  if [ -r "/proc/$_p/status" ]; then
    _puid="$(awk '/^Uid:/{print $2; exit}' "/proc/$_p/status" 2>/dev/null || true)"
    [ "$_puid" = "$MY_UID" ] && return 0
    return 1
  fi
  return 0
}

# Ищет PID процессов по подстроке в cmdline (среди процессов текущего пользователя, исключая текущий shell)
find_pids_matching() {
  _pattern="$1"
  if [ -d /proc ] && [ -r "/proc/$$/cmdline" ]; then
    for _d in /proc/[0-9]*; do
      _p="${_d#/proc/}"
      [ "$_p" = "$$" ] && continue
      [ "$_p" = "${PPID:-0}" ] && continue
      proc_is_mine "$_p" || continue
      _cmd="$(proc_cmdline "$_p")"
      case "$_cmd" in
        *"$_pattern"*) printf '%s\n' "$_p" ;;
      esac
    done
  elif command -v ps >/dev/null 2>&1; then
    if [ "$MY_UID" -eq 0 ]; then
      ps -eo pid=,args= 2>/dev/null | awk -v pat="$_pattern" -v me="$$" -v pp="${PPID:-0}" \
        '$1 != me && $1 != pp && index($0, pat) && !index($0, "awk -v pat=") { print $1 }'
    else
      ps -u "$(id -un)" -o pid=,args= 2>/dev/null | awk -v pat="$_pattern" -v me="$$" -v pp="${PPID:-0}" \
        '$1 != me && $1 != pp && index($0, pat) && !index($0, "awk -v pat=") { print $1 }'
    fi
  fi
}

is_app_running() {
  if [ -f "$PIDFILE" ]; then
    _p="$(cat "$PIDFILE" 2>/dev/null || true)"
    if [ -n "$_p" ] && kill -0 "$_p" 2>/dev/null; then
      _cmd="$(proc_cmdline "$_p")"
      case "$_cmd" in
        *"k6-lab-admin.jar"*) return 0 ;;
      esac
    fi
  fi
  _found="$(find_pids_matching "$DIR/k6-lab-admin.jar" | head -n 1)"
  if [ -n "$_found" ] && kill -0 "$_found" 2>/dev/null; then
    printf '%s\n' "$_found" > "$PIDFILE"
    return 0
  fi
  return 1
}

is_watchdog_running() {
  if [ -f "$WD_PIDFILE" ]; then
    _wp="$(cat "$WD_PIDFILE" 2>/dev/null || true)"
    if [ -n "$_wp" ] && kill -0 "$_wp" 2>/dev/null; then
      _cmd="$(proc_cmdline "$_wp")"
      case "$_cmd" in
        *"watchdog-loop"*|*"daemon-loop"*) return 0 ;;
      esac
    fi
  fi
  _found_wd="$(find_pids_matching "$DIR/ctl.sh watchdog-loop" | head -n 1)"
  [ -n "$_found_wd" ] && kill -0 "$_found_wd" 2>/dev/null
}

# Фоновый цикл ТОЛЬКО для изолированных хостов без systemd и без crontab
run_watchdog_loop() {
  printf '%s\n' "$$" > "$WD_PIDFILE"
  _child=""
  trap '[ -n "$_child" ] && kill "$_child" 2>/dev/null || true; rm -f "$WD_PIDFILE"; exit 0' INT TERM EXIT
  while [ ! -f "$STOPFILE" ]; do
    if ! is_app_running; then
      JAVA_BIN="$(resolve_java)"
      if [ -z "$JAVA_BIN" ]; then
        printf '[%s] ctl.sh: Java 17+ не найдена\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$LOGFILE"
        sleep 15
        continue
      fi
      cd "$DIR" || exit 1
      # shellcheck disable=SC2086
      "$JAVA_BIN" ${FONT_PROP:+"$FONT_PROP"} $JAVA_OPTS_EFF -jar "$DIR/k6-lab-admin.jar" >> "$LOGFILE" 2>&1 < /dev/null &
      _child=$!
      printf '%s\n' "$_child" > "$PIDFILE"
      wait "$_child" 2>/dev/null || true
      _child=""
    else
      sleep 5
      continue
    fi
    [ -f "$STOPFILE" ] && break
    printf '[%s] ctl.sh: процесс k6-lab завершился, перезапуск через 5 с...\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$LOGFILE"
    sleep 5
  done
}

# Жёстко останавливает все супервизоры (daemon-loop / watchdog-loop) и JVM для заданного префикса пути
kill_tree_by_prefix() {
  _prefix="$1"
  [ -d "$_prefix/run" ] && : > "$_prefix/run/stopped" 2>/dev/null || true

  # 1. Сначала убиваем все фоновые циклы ctl.sh (daemon-loop из старых версий и watchdog-loop), чтобы они не подняли java заново
  _sup_pids="$(
    {
      [ -f "$_prefix/run/supervisor.pid" ] && cat "$_prefix/run/supervisor.pid" 2>/dev/null
      [ -f "$_prefix/run/watchdog.pid" ] && cat "$_prefix/run/watchdog.pid" 2>/dev/null
      find_pids_matching "$_prefix/ctl.sh daemon-loop"
      find_pids_matching "$_prefix/ctl.sh watchdog-loop"
    } | awk 'NF && !seen[$1]++ { print $1 }'
  )"
  for _sp in $_sup_pids; do
    kill_with_children TERM "$_sp"
  done
  if [ -n "$_sup_pids" ]; then
    sleep 1
    for _sp in $_sup_pids; do
      kill_with_children KILL "$_sp"
    done
  fi

  # 2. Останавливаем start.sh и java k6-lab-admin.jar этого каталога
  _app_pids="$(
    {
      [ -f "$_prefix/run/k6-lab.pid" ] && cat "$_prefix/run/k6-lab.pid" 2>/dev/null
      find_pids_matching "$_prefix/start.sh"
      find_pids_matching "$_prefix/k6-lab-admin.jar"
    } | awk 'NF && !seen[$1]++ { print $1 }'
  )"
  _alive=""
  for _ap in $_app_pids; do
    if kill -0 "$_ap" 2>/dev/null; then
      _cmd="$(proc_cmdline "$_ap")"
      case "$_cmd" in
        *"k6-lab"*|*"start.sh"*|*"java"*)
          kill_with_children TERM "$_ap"
          _alive="$_alive $_ap"
          ;;
      esac
    fi
  done

  _w=0
  while [ "$_w" -lt 15 ]; do
    _still=""
    for _ap in $_alive; do
      kill -0 "$_ap" 2>/dev/null && _still="$_still $_ap"
    done
    [ -z "$_still" ] && break
    sleep 1
    _w=$((_w + 1))
  done

  for _ap in $_alive; do
    kill_with_children KILL "$_ap"
  done

  rm -f "$_prefix/run/k6-lab.pid" "$_prefix/run/supervisor.pid" "$_prefix/run/watchdog.pid" "$_prefix/run/ctl.lock" 2>/dev/null || true
}

# Останавливает ВООБЩЕ ВСЕ процессы k6-lab текущего пользователя (включая .prev, старые каталоги и зависшие daemon-loop)
stop_all_my_instances() {
  : > "$STOPFILE" 2>/dev/null || true
  [ -d "${DIR}.prev/run" ] && : > "${DIR}.prev/run/stopped" 2>/dev/null || true

  # Останавливаем systemd / systemd --user, если есть
  if [ "$MY_UID" -eq 0 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl stop "$SERVICE_NAME" 2>/dev/null || true
  elif [ "$MY_UID" -ne 0 ] && command -v systemctl >/dev/null 2>&1; then
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" systemctl --user stop "$SERVICE_NAME" 2>/dev/null || true
  fi

  # 1. Сначала гасим ВСЕ daemon-loop и watchdog-loop текущего пользователя
  _all_sups="$(
    {
      find_pids_matching "ctl.sh daemon-loop"
      find_pids_matching "ctl.sh watchdog-loop"
    } | awk 'NF && !seen[$1]++ { print $1 }'
  )"
  for _p in $_all_sups; do
    # ставим stopped в их каталогах на случай гонки
    _cmd="$(proc_cmdline "$_p")"
    _sdir="$(printf '%s\n' "$_cmd" | sed -n 's|.* \(/[^ ]*\)/ctl\.sh .*|\1|p' | head -n 1)"
    [ -n "$_sdir" ] && [ -d "$_sdir/run" ] && : > "$_sdir/run/stopped" 2>/dev/null || true
    kill_with_children TERM "$_p"
  done
  [ -n "$_all_sups" ] && sleep 1
  for _p in $_all_sups; do
    kill_with_children KILL "$_p"
  done

  # 2. Гасим ВСЕ процессы k6-lab-admin.jar текущего пользователя (и из k6-lab, и из k6-lab.prev, и запущенные через ./start.sh)
  _all_apps="$(find_pids_matching "k6-lab-admin.jar" | awk 'NF && !seen[$1]++ { print $1 }')"
  for _p in $_all_apps; do
    kill_with_children TERM "$_p"
  done

  _w=0
  while [ "$_w" -lt 15 ]; do
    _rem="$(find_pids_matching "k6-lab-admin.jar" | head -n 1)"
    [ -z "$_rem" ] && break
    sleep 1
    _w=$((_w + 1))
  done

  for _p in $(find_pids_matching "k6-lab-admin.jar"); do
    kill_with_children KILL "$_p"
  done
  for _p in $(find_pids_matching "ctl.sh daemon-loop"); do
    kill_with_children KILL "$_p"
  done
  for _p in $(find_pids_matching "ctl.sh watchdog-loop"); do
    kill_with_children KILL "$_p"
  done

  rm -f "$PIDFILE" "$WD_PIDFILE" "$RUN_DIR/supervisor.pid" "$LOCKFILE" \
        "${DIR}.prev/run/k6-lab.pid" "${DIR}.prev/run/supervisor.pid" "${DIR}.prev/run/watchdog.pid" "${DIR}.prev/run/ctl.lock" 2>/dev/null || true
}

start_direct() {
  _with_watchdog="${1:-0}"
  rm -f "$STOPFILE"

  # Перед запуском гарантированно убираем дубли из <каталог>.prev, если они остались от прошлых версий
  if [ -d "${DIR}.prev" ]; then
    kill_tree_by_prefix "${DIR}.prev"
  fi

  JAVA_BIN="$(resolve_java)"
  [ -n "$JAVA_BIN" ] || { echo "✖ Не найдена Java 17+ (положите JRE в $DIR/jre или установите java)" >&2; exit 1; }
  [ -f "$DIR/k6-lab-admin.jar" ] || { echo "✖ Не найден $DIR/k6-lab-admin.jar" >&2; exit 1; }

  if is_app_running; then
    return 0
  fi

  cd "$DIR" || exit 1
  if [ "$_with_watchdog" = "1" ]; then
    if ! is_watchdog_running; then
      # Закрываем дескриптор 9 (если был открыт flock), чтобы фоновый процесс НИКОГДА не удерживал ctl.lock
      if command -v setsid >/dev/null 2>&1; then
        ( exec 9>&- 2>/dev/null || true; nohup setsid "$DIR/ctl.sh" watchdog-loop >/dev/null 2>&1 < /dev/null & )
      else
        ( exec 9>&- 2>/dev/null || true; nohup "$DIR/ctl.sh" watchdog-loop >/dev/null 2>&1 < /dev/null & )
      fi
    fi
  else
    # Чистый запуск одного процесса java (автоперезапуск обеспечивает crontab ensure раз в минуту)
    if command -v setsid >/dev/null 2>&1; then
      # shellcheck disable=SC2086
      ( exec 9>&- 2>/dev/null || true; nohup setsid "$JAVA_BIN" ${FONT_PROP:+"$FONT_PROP"} $JAVA_OPTS_EFF -jar "$DIR/k6-lab-admin.jar" >> "$LOGFILE" 2>&1 < /dev/null & printf '%s\n' "$!" > "$PIDFILE" )
    else
      # shellcheck disable=SC2086
      ( exec 9>&- 2>/dev/null || true; nohup "$JAVA_BIN" ${FONT_PROP:+"$FONT_PROP"} $JAVA_OPTS_EFF -jar "$DIR/k6-lab-admin.jar" >> "$LOGFILE" 2>&1 < /dev/null & printf '%s\n' "$!" > "$PIDFILE" )
    fi
  fi

  _w=0
  while [ "$_w" -lt 10 ]; do
    is_app_running && return 0
    sleep 1
    _w=$((_w + 1))
  done
  if ! is_app_running; then
    echo "✖ Не удалось запустить k6-lab (последние строки $LOGFILE):" >&2
    tail -n 25 "$LOGFILE" 2>/dev/null >&2 || true
    exit 1
  fi
}

stop_direct() {
  kill_tree_by_prefix "$DIR"
  if [ -d "${DIR}.prev" ]; then
    kill_tree_by_prefix "${DIR}.prev"
  fi
}

do_cmd() {
  case "$1" in
    start)
      rm -f "$STOPFILE"
      [ -d "${DIR}.prev" ] && kill_tree_by_prefix "${DIR}.prev"
      if has_system_unit; then
        systemctl start "$SERVICE_NAME"
      elif has_user_unit; then
        user_systemctl start "$SERVICE_NAME"
      else
        start_direct 0
      fi
      ;;
    start-watchdog)
      rm -f "$STOPFILE"
      [ -d "${DIR}.prev" ] && kill_tree_by_prefix "${DIR}.prev"
      start_direct 1
      ;;
    ensure)
      [ -f "$STOPFILE" ] && return 0
      if has_system_unit; then
        systemctl is-active --quiet "$SERVICE_NAME" || systemctl start "$SERVICE_NAME"
      elif has_user_unit; then
        user_systemctl is-active --quiet "$SERVICE_NAME" || user_systemctl start "$SERVICE_NAME"
      else
        start_direct 0
      fi
      ;;
    stop)
      : > "$STOPFILE" 2>/dev/null || true
      if has_system_unit; then
        systemctl stop "$SERVICE_NAME" 2>/dev/null || true
      elif has_user_unit; then
        user_systemctl stop "$SERVICE_NAME" 2>/dev/null || true
      fi
      stop_direct
      ;;
    stop-all)
      stop_all_my_instances
      echo "✔ Все процессы k6-lab остановлены."
      ;;
    restart)
      do_cmd stop
      do_cmd start
      ;;
    reset-tls)
      rm -f "$DIR/config/tls/tls-mode.txt" \
            "$DIR/config/tls/keystore.p12" \
            "$DIR/config/tls/k6-lab-server.crt" \
            "$DIR/config/tls/k6-lab-server.key" \
            "$DIR/config/tls/k6-lab-root-ca.crt" \
            "$DIR/config/tls/k6-lab-root-ca.key" 2>/dev/null || true
      echo "✔ Пользовательские TLS-сертификаты сброшены (будет перевыпущен встроенный авто-CA k6-lab)."
      if is_app_running || (has_system_unit && systemctl is-active --quiet "$SERVICE_NAME") || (has_user_unit && user_systemctl is-active --quiet "$SERVICE_NAME"); then
        do_cmd restart
      fi
      ;;
    status)
      if has_system_unit && systemctl is-active --quiet "$SERVICE_NAME"; then
        echo "running (systemd: $SERVICE_NAME, $PORT_SUMMARY, dir $DIR)"
        return 0
      fi
      if has_user_unit && user_systemctl is-active --quiet "$SERVICE_NAME"; then
        echo "running (systemd --user: $SERVICE_NAME, $PORT_SUMMARY, dir $DIR)"
        return 0
      fi
      if is_app_running; then
        _p="$(cat "$PIDFILE" 2>/dev/null || true)"
        echo "running (pid $_p, $PORT_SUMMARY, dir $DIR)"
        return 0
      fi
      echo "stopped"
      return 3
      ;;
    logs)
      if has_system_unit; then
        exec journalctl -u "$SERVICE_NAME" -n 100 -f
      elif has_user_unit; then
        exec XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}" journalctl --user -u "$SERVICE_NAME" -n 100 -f
      else
        touch "$LOGFILE"
        exec tail -n 100 -f "$LOGFILE"
      fi
      ;;
    *)
      echo "Использование: $0 {start|stop|stop-all|restart|reset-tls|ensure|status|logs}" >&2
      exit 2
      ;;
  esac
}

CMD="${1:-status}"
if [ "$CMD" = "watchdog-loop" ] || [ "$CMD" = "daemon-loop" ]; then
  run_watchdog_loop
  exit 0
fi

# ВАЖНО: stop, stop-all, restart, status и logs НИКОГДА не ждут flock, чтобы зависший лок от старой версии не блокировал остановку!
case "$CMD" in
  start|start-watchdog|ensure)
    if command -v flock >/dev/null 2>&1; then
      (
        flock -n 9 || exit 0
        do_cmd "$CMD"
      ) 9>"$LOCKFILE"
    else
      do_cmd "$CMD"
    fi
    ;;
  *)
    do_cmd "$CMD"
    ;;
esac
