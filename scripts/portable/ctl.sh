#!/bin/sh
# Надёжный контроллер процесса k6-lab (работает с systemd, systemd --user и полностью без root/sudo).
# Использование:
#   ./ctl.sh start | stop | stop-all | stop-host | restart | reset-tls | ensure | status | logs
set -u

SCRIPT_SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
_EARLY_CMD="${1:-status}"

# 1. Если внутри текущего каталога есть свежераспакованная подпапка ./k6-lab/ с новым k6-lab-admin.ja
# (пользователь выполнил tar -xzf прямо внутри старой папки и запустил ./ctl.sh restart), применяем обновление автоматически!
if [ -z "${K6LAB_TARGET_DIR:-}" ] && [ "${K6LAB_RAW_DIR:-0}" != "1" ] &&
   { [ "$_EARLY_CMD" = "start" ] || [ "$_EARLY_CMD" = "restart" ]; } &&
   [ -f "$SCRIPT_SELF_DIR/k6-lab/k6-lab-admin.jar" ] && [ -f "$SCRIPT_SELF_DIR/k6-lab/install.sh" ] &&
   [ -f "$SCRIPT_SELF_DIR/k6-lab-admin.jar" ] &&
   [ "$SCRIPT_SELF_DIR/k6-lab/k6-lab-admin.jar" -nt "$SCRIPT_SELF_DIR/k6-lab-admin.jar" ] &&
   ! cmp -s "$SCRIPT_SELF_DIR/k6-lab/k6-lab-admin.jar" "$SCRIPT_SELF_DIR/k6-lab-admin.jar" 2>/dev/null; then
  echo "== Обнаружена новая распакованная сборка во вложенном каталоге $SCRIPT_SELF_DIR/k6-lab — обновляем $SCRIPT_SELF_DIR и перезапускаем..."
  chmod +x "$SCRIPT_SELF_DIR/k6-lab"/*.sh 2>/dev/null || true
  exec "$SCRIPT_SELF_DIR/k6-lab/install.sh" --dir "$SCRIPT_SELF_DIR"
fi

# 2. Если ctl.sh запущен из временного распакованного каталога, из которого уже выполняли ./install.sh в другой каталог:
if [ -z "${K6LAB_TARGET_DIR:-}" ] && [ "${K6LAB_RAW_DIR:-0}" != "1" ] && [ -f "$SCRIPT_SELF_DIR/.installed-target" ]; then
  _redir_dir="$(head -n 1 "$SCRIPT_SELF_DIR/.installed-target" 2>/dev/null | tr -d '\r\n' || true)"
  if [ -n "$_redir_dir" ] && [ "$_redir_dir" != "$SCRIPT_SELF_DIR" ] && [ -f "$_redir_dir/ctl.sh" ]; then
    exec "$_redir_dir/ctl.sh" "$@"
  fi
fi

# 3. Если ctl.sh start/restart запущен из вложенной распакованной подпапки (без config/k6lab.properties), а в родительском каталоге есть стенд:
if [ -z "${K6LAB_TARGET_DIR:-}" ] && [ "${K6LAB_RAW_DIR:-0}" != "1" ] &&
   { [ "$_EARLY_CMD" = "start" ] || [ "$_EARLY_CMD" = "restart" ]; } &&
   [ ! -f "$SCRIPT_SELF_DIR/config/k6lab.properties" ] &&
   [ -f "$(dirname "$SCRIPT_SELF_DIR")/config/k6lab.properties" ] &&
   [ -f "$SCRIPT_SELF_DIR/install.sh" ]; then
  _pstand="$(cd "$(dirname "$SCRIPT_SELF_DIR")" && pwd)"
  echo "== Запуск из вложенной папки архива — обновляем основной стенд $_pstand и перезапускаем..."
  chmod +x "$SCRIPT_SELF_DIR"/*.sh 2>/dev/null || true
  exec "$SCRIPT_SELF_DIR/install.sh" --dir "$_pstand"
fi

DIR="${K6LAB_TARGET_DIR:-$SCRIPT_SELF_DIR}"
RUN_DIR="$DIR/run"
LOG_DIR="$DIR/logs"
PIDFILE="$RUN_DIR/k6-lab.pid"
WD_PIDFILE="$RUN_DIR/watchdog.pid"
STOPFILE="$RUN_DIR/stopped"
LOCKFILE="$RUN_DIR/ctl.lock"
LOGFILE="$LOG_DIR/k6-lab.log"
SERVICE_NAME="${K6LAB_SERVICE_NAME:-k6-lab}"
MY_UID="$(id -u)"
SELF_PID="$$"
CMD="${1:-status}"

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

user_has_sudo_group() {
  id -Gn 2>/dev/null | tr ' ' '\n' | grep -Eq '^(sudo|wheel|admin)$'
}

find_all_k6lab_sys_units() {
  for _uf in "/etc/systemd/system/$SERVICE_NAME.service" /etc/systemd/system/*.service; do
    [ -f "$_uf" ] || continue
    if [ "$_uf" = "/etc/systemd/system/$SERVICE_NAME.service" ] ||
       grep -Eq '(k6-lab-admin\.jar|/k6-lab[^/]*/start\.sh)' "$_uf" 2>/dev/null; then
      printf '%s\n' "$_uf"
    fi
  done | awk '!seen[$0]++'
}

has_any_k6lab_sys_unit() {
  [ -n "$(find_all_k6lab_sys_units | head -n 1)" ]
}

has_other_uid_k6lab_proc() {
  _saw_mine=0
  if [ -d /proc ]; then
    for _pd in /proc/[0-9]*; do
      _pp="${_pd#/proc/}"
      [ -r "/proc/$_pp/cmdline" ] && [ -r "/proc/$_pp/status" ] || continue
      _pcmd="$(tr '\0' ' ' < "/proc/$_pp/cmdline" 2>/dev/null || true)"
      case "$_pcmd" in
        *"k6-lab-admin.jar"*)
          _puid="$(awk '/^Uid:/{print $2; exit}' "/proc/$_pp/status" 2>/dev/null || true)"
          if [ -n "$_puid" ] && [ "$_puid" != "$MY_UID" ]; then
            return 0
          fi
          _saw_mine=1
          ;;
      esac
    done
  fi
  # На серверах с hidepid=2 в /proc чужие процессы скрыты — проверяем, отвечает ли k6-lab на локальных портах
  if [ "$_saw_mine" -eq 0 ] && command -v curl >/dev/null 2>&1; then
    if curl -fsS --max-time 1 "http://127.0.0.1:${K6LAB_HTTP_PORT:-8080}/api/v1/auth/me" 2>/dev/null | grep -q '"buildLabel"'; then
      return 0
    fi
    if curl -kfsS --max-time 1 "https://127.0.0.1:${K6LAB_HTTPS_PORT:-8443}/api/v1/auth/me" 2>/dev/null | grep -q '"buildLabel"'; then
      return 0
    fi
  fi
  return 1
}

# Автоматическое повышение привилегий через sudo при необходимости (учитывает корпоративные sudoers/IPA без группы wheel)
if [ "$MY_UID" -ne 0 ] && [ "${K6LAB_NO_SUDO:-0}" != "1" ] && [ "${K6LAB_SUDO_TRIED:-0}" != "1" ] &&
   [ "$CMD" != "watchdog-loop" ] && [ "$CMD" != "daemon-loop" ] && command -v sudo >/dev/null 2>&1; then
  _need_sudo=0
  case "$CMD" in
    stop-host|stop-all|restart|stop|start|start-watchdog|reset-tls)
      if [ "$CMD" = "stop-host" ] && has_any_k6lab_sys_unit; then
        _need_sudo=1
      elif has_other_uid_k6lab_proc; then
        _need_sudo=1
      elif [ -d /run/systemd/system ] && unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "$DIR"; then
        _need_sudo=1
      fi
      ;;
  esac
  if [ "$_need_sudo" -eq 0 ] && [ -e "$RUN_DIR" ] && [ ! -w "$RUN_DIR" ]; then
    _need_sudo=1
  elif [ "$_need_sudo" -eq 0 ] && [ -e "$STOPFILE" ] && [ ! -w "$STOPFILE" ]; then
    _need_sudo=1
  fi
  if [ "$_need_sudo" -eq 1 ]; then
    if LC_ALL=C sudo -n true >/dev/null 2>&1; then
      exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_TARGET_DIR="$DIR" K6LAB_ORIG_USER="${K6LAB_ORIG_USER:-$(id -un)}" \
        K6LAB_ORIG_UID="${K6LAB_ORIG_UID:-$MY_UID}" K6LAB_ORIG_HOME="${K6LAB_ORIG_HOME:-${HOME:-}}" "$0" "$@"
    elif [ -t 0 ] && [ -t 1 ] && [ "$CMD" != "ensure" ] && [ "$CMD" != "status" ]; then
      if sudo -v; then
        exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_TARGET_DIR="$DIR" K6LAB_ORIG_USER="${K6LAB_ORIG_USER:-$(id -un)}" \
          K6LAB_ORIG_UID="${K6LAB_ORIG_UID:-$MY_UID}" K6LAB_ORIG_HOME="${K6LAB_ORIG_HOME:-${HOME:-}}" "$0" "$@"
      fi
    fi
  fi
fi

HAVE_PID_NS=0
HAVE_TEST_EF=0
MY_PID_NS=""
if [ -e "/proc/$SELF_PID/ns/pid" ]; then
  HAVE_PID_NS=1
  if [ "/proc/$SELF_PID/ns/pid" -ef "/proc/$SELF_PID/ns/pid" ] 2>/dev/null; then
    HAVE_TEST_EF=1
  elif command -v readlink >/dev/null 2>&1; then
    MY_PID_NS="$(readlink "/proc/$SELF_PID/ns/pid" 2>/dev/null || true)"
  fi
fi

proc_same_pid_ns() {
  _p="$1"
  [ "$HAVE_PID_NS" -eq 1 ] || return 0
  [ -e "/proc/$_p/ns/pid" ] || return 0
  if [ "$HAVE_TEST_EF" -eq 1 ]; then
    [ "/proc/$SELF_PID/ns/pid" -ef "/proc/$_p/ns/pid" ] 2>/dev/null
    return $?
  fi
  if [ -n "$MY_PID_NS" ]; then
    [ "$(readlink "/proc/$_p/ns/pid" 2>/dev/null || true)" = "$MY_PID_NS" ]
    return $?
  fi
  return 0
}

ensure_runtime_dirs() {
  for _sd in "$RUN_DIR" "$LOG_DIR"; do
    if [ -d "$_sd" ] && [ ! -w "$_sd" ]; then
      mv "$_sd" "${_sd}.old.$$" 2>/dev/null || true
    fi
  done
  ( mkdir -p "$RUN_DIR" "$LOG_DIR" "$DIR/config" "$DIR/data" ) 2>/dev/null || true
}

safe_write_file() {
  _target_file="$1"
  _content="${2:-}"
  _parent_dir="$(dirname "$_target_file")"
  [ -d "$_parent_dir" ] || ( mkdir -p "$_parent_dir" ) 2>/dev/null || return 0
  rm -f "$_target_file" 2>/dev/null || true
  ( umask 002; printf '%s' "$_content" > "$_target_file" ) 2>/dev/null || true
}

safe_mark_stopped() {
  safe_write_file "$1" ""
}

if [ -f "$DIR/config/env.conf" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$DIR/config/env.conf"
  set +a
fi

SERVICE_NAME="${K6LAB_SERVICE_NAME:-$SERVICE_NAME}"
HTTP_PORT="${K6LAB_HTTP_PORT:-8080}"
HTTPS_PORT="${K6LAB_HTTPS_PORT:-8443}"
HTTPS_ENABLED="${K6LAB_HTTPS_ENABLED:-true}"
if [ -f "$DIR/config/k6lab.properties" ]; then
  _prop_port="$(awk '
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
        if (key == "server.port") {
          val = substr(line, pos + 1)
          sub(/^[[:space:]]+/, "", val)
          sub(/[[:space:]]+$/, "", val)
          gsub(/^["'\'']|["'\'']$/, "", val)
          last = val
        }
      }
    }
    END { if (last != "") printf "%s", last }
  ' "$DIR/config/k6lab.properties" 2>/dev/null || true)"
  [ -n "$_prop_port" ] && HTTP_PORT="$_prop_port"
fi
PORT_SUMMARY="http $HTTP_PORT"
if [ "$HTTP_PORT" = "0" ] || [ "$HTTP_PORT" = "-1" ]; then
  PORT_SUMMARY="http off"
fi
if [ "$HTTPS_ENABLED" != "false" ] && [ "$HTTPS_ENABLED" != "0" ]; then
  if [ "$PORT_SUMMARY" = "http off" ]; then
    PORT_SUMMARY="https $HTTPS_PORT"
  else
    PORT_SUMMARY="http $HTTP_PORT, https $HTTPS_PORT"
  fi
fi
JAVA_OPTS_EFF="-Djava.awt.headless=true ${JAVA_OPTS:--Xmx1g}"
FONT_PROP=""

prepare_fonts() {
  FONT_PROP=""
  if [ -d "$DIR/fonts" ]; then
    FONT_PROP="-Dsun.java2d.fontpath=$DIR/fonts"
    if [ -z "${FONTCONFIG_FILE:-}" ] && { [ ! -f /etc/fonts/fonts.conf ] || ! command -v fc-list >/dev/null 2>&1 || [ -z "$(fc-list 2>/dev/null | head -n 1)" ]; }; then
      _fc_dir="$RUN_DIR"
      if ! ( mkdir -p "$_fc_dir/fontconfig-cache" && rm -f "$_fc_dir/fonts.conf" && : > "$_fc_dir/fonts.conf" ) 2>/dev/null; then
        _fc_dir="${TMPDIR:-/tmp}/k6-lab-fontconfig-$MY_UID"
        mkdir -p "$_fc_dir/fontconfig-cache" 2>/dev/null || true
      fi
      if (
        cat > "$_fc_dir/fonts.conf" <<EOF
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>$DIR/fonts</dir>
  <cachedir>$_fc_dir/fontconfig-cache</cachedir>
</fontconfig>
EOF
      ) 2>/dev/null; then
        export FONTCONFIG_FILE="$_fc_dir/fonts.conf"
      fi
    fi
  fi
}

resolve_java() {
  if [ -x "$DIR/jre/bin/java" ]; then
    printf '%s\n' "$DIR/jre/bin/java"
  elif command -v java >/dev/null 2>&1; then
    command -v java
  else
    printf '%s\n' ""
  fi
}

# Вызов systemctl --user без подстановки несуществующего /run/user/UID/bus (на RHEL/SberLinux работает через /run/user/UID/systemd/private)
user_systemctl() {
  _xdir="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}"
  if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    XDG_RUNTIME_DIR="$_xdir" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" systemctl --user "$@"
  elif [ -S "$_xdir/bus" ]; then
    XDG_RUNTIME_DIR="$_xdir" DBUS_SESSION_BUS_ADDRESS="unix:path=$_xdir/bus" systemctl --user "$@"
  else
    XDG_RUNTIME_DIR="$_xdir" systemctl --user "$@"
  fi
}

other_user_systemctl() {
  _tu="$1"
  _tuid="$2"
  shift 2
  [ -n "$_tu" ] && [ "$_tu" != "root" ] || return 1
  [ -n "$_tuid" ] || _tuid="$(id -u "$_tu" 2>/dev/null || true)"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --machine="${_tu}@.host" --user "$@" >/dev/null 2>&1 && return 0
  fi
  if [ -n "$_tuid" ] && [ -d "/run/user/$_tuid" ] && command -v su >/dev/null 2>&1; then
    if [ -S "/run/user/$_tuid/bus" ]; then
      su -s /bin/sh "$_tu" -c "XDG_RUNTIME_DIR=/run/user/$_tuid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$_tuid/bus systemctl --user $*" >/dev/null 2>&1 && return 0
    else
      su -s /bin/sh "$_tu" -c "XDG_RUNTIME_DIR=/run/user/$_tuid systemctl --user $*" >/dev/null 2>&1 && return 0
    fi
  fi
  return 1
}

has_system_unit() {
  [ -d /run/systemd/system ] &&
    command -v systemctl >/dev/null 2>&1 &&
    unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "$DIR"
}

has_user_unit() {
  [ "$MY_UID" -ne 0 ] &&
    command -v systemctl >/dev/null 2>&1 &&
    unit_matches_dir "${HOME:-/nonexistent}/.config/systemd/user/$SERVICE_NAME.service" "$DIR" &&
    user_systemctl show-environment >/dev/null 2>&1
}

stop_caller_user_unit() {
  _any_dir="${1:-0}"
  [ "$MY_UID" -eq 0 ] || return 0
  _cu="${K6LAB_ORIG_USER:-${SUDO_USER:-}}"
  _cuid="${K6LAB_ORIG_UID:-${SUDO_UID:-}}"
  _chome="${K6LAB_ORIG_HOME:-}"
  [ -n "$_cu" ] && [ "$_cu" != "root" ] || return 0
  [ -n "$_cuid" ] || _cuid="$(id -u "$_cu" 2>/dev/null || true)"
  [ -n "$_chome" ] || _chome="$(awk -F: -v u="$_cu" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
  if [ "$_any_dir" != "1" ] && [ -n "$_chome" ]; then
    _uunit="$_chome/.config/systemd/user/$SERVICE_NAME.service"
    if ! unit_matches_dir "$_uunit" "$DIR" && ! unit_matches_dir "$_uunit" "${DIR}.prev"; then
      return 0
    fi
  fi
  other_user_systemctl "$_cu" "$_cuid" stop "$SERVICE_NAME" || true
}

proc_cmdline() {
  _p="$1"
  if [ -r "/proc/$_p/cmdline" ]; then
    tr '\0' ' ' < "/proc/$_p/cmdline" 2>/dev/null || true
  elif command -v ps >/dev/null 2>&1; then
    ps -p "$_p" -o args= 2>/dev/null || true
  fi
}

descendants_of() {
  _root="$1"
  [ -d /proc ] || return 0
  cat /proc/[0-9]*/stat 2>/dev/null | awk -v root="$_root" -v me="$$" '
    {
      s = $0
      pid = $1
      if (pid ~ /^[0-9]+$/ && sub(/^.*\) [^ ]* /, "", s)) {
        split(s, f, " ")
        if (pid != me && f[1] ~ /^[0-9]+$/) {
          ppid[pid] = f[1]
          pids[++n] = pid
        }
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
  ' 2>/dev/null || true
}

kill_with_children() {
  _sig="$1"
  _target="$2"
  [ -n "$_target" ] || return 0
  proc_same_pid_ns "$_target" || return 0
  _tree="$(descendants_of "$_target")"
  for _ch in $_tree; do
    proc_same_pid_ns "$_ch" && kill "-$_sig" "$_ch" 2>/dev/null || true
  done
  kill "-$_sig" "$_target" 2>/dev/null || true
}

proc_is_mine() {
  _p="$1"
  proc_same_pid_ns "$_p" || return 1
  [ "$MY_UID" -eq 0 ] && return 0
  if [ -r "/proc/$_p/status" ]; then
    _puid="$(awk '/^Uid:/{print $2; exit}' "/proc/$_p/status" 2>/dev/null || true)"
    [ "$_puid" = "$MY_UID" ] && return 0
    return 1
  fi
  return 0
}

proc_has_cwd() {
  _p="$1"
  _target_dir="$2"
  [ -d "$_target_dir" ] && [ -e "/proc/$_p/cwd" ] || return 1
  if [ "$HAVE_TEST_EF" -eq 1 ]; then
    [ "/proc/$_p/cwd" -ef "$_target_dir" ] 2>/dev/null
    return $?
  fi
  if command -v readlink >/dev/null 2>&1; then
    [ "$(readlink "/proc/$_p/cwd" 2>/dev/null || true)" = "$_target_dir" ]
    return $?
  fi
  return 1
}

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

find_jar_pids_for_prefix() {
  _prefix="$1"
  find_pids_matching "$_prefix/k6-lab-admin.jar"
  if [ -d /proc ] && [ -d "$_prefix" ]; then
    for _d in /proc/[0-9]*; do
      _p="${_d#/proc/}"
      [ "$_p" = "$$" ] && continue
      [ "$_p" = "${PPID:-0}" ] && continue
      proc_is_mine "$_p" || continue
      proc_has_cwd "$_p" "$_prefix" || continue
      _cmd="$(proc_cmdline "$_p")"
      case "$_cmd" in
        *"k6-lab-admin.jar"*) printf '%s\n' "$_p" ;;
      esac
    done
  fi
}

is_app_running() {
  if [ -f "$PIDFILE" ]; then
    _p="$(cat "$PIDFILE" 2>/dev/null || true)"
    if [ -n "$_p" ] && proc_same_pid_ns "$_p" && kill -0 "$_p" 2>/dev/null; then
      _cmd="$(proc_cmdline "$_p")"
      case "$_cmd" in
        *"$DIR/k6-lab-admin.jar"*) return 0 ;;
        *"k6-lab-admin.jar"*) proc_has_cwd "$_p" "$DIR" && return 0 ;;
      esac
    fi
  fi
  _found="$(find_jar_pids_for_prefix "$DIR" | head -n 1)"
  if [ -n "$_found" ] && kill -0 "$_found" 2>/dev/null; then
    if ! has_system_unit; then
      safe_write_file "$PIDFILE" "$_found
"
    fi
    return 0
  fi
  return 1
}

is_watchdog_running() {
  if [ -f "$WD_PIDFILE" ]; then
    _wp="$(cat "$WD_PIDFILE" 2>/dev/null || true)"
    if [ -n "$_wp" ] && proc_same_pid_ns "$_wp" && kill -0 "$_wp" 2>/dev/null; then
      _cmd="$(proc_cmdline "$_wp")"
      case "$_cmd" in
        *"$DIR/ctl.sh watchdog-loop"*|*"$DIR/ctl.sh daemon-loop"*) return 0 ;;
      esac
    fi
  fi
  _found_wd="$(find_pids_matching "$DIR/ctl.sh watchdog-loop" | head -n 1)"
  [ -n "$_found_wd" ] && kill -0 "$_found_wd" 2>/dev/null
}

run_watchdog_loop() {
  ensure_runtime_dirs
  safe_write_file "$WD_PIDFILE" "$$
"
  _child=""
  trap '[ -n "$_child" ] && kill "$_child" 2>/dev/null || true; rm -f "$WD_PIDFILE" 2>/dev/null || true; exit 0' INT TERM EXIT
  while [ ! -f "$STOPFILE" ]; do
    if ! is_app_running; then
      JAVA_BIN="$(resolve_java)"
      if [ -z "$JAVA_BIN" ]; then
        ( printf '[%s] ctl.sh: Java 17+ не найдена\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$LOGFILE" ) 2>/dev/null || true
        sleep 15
        continue
      fi
      cd "$DIR" || exit 1
      prepare_fonts
      # shellcheck disable=SC2086
      "$JAVA_BIN" ${FONT_PROP:+"$FONT_PROP"} $JAVA_OPTS_EFF -jar "$DIR/k6-lab-admin.jar" >> "$LOGFILE" 2>&1 < /dev/null &
      _child=$!
      safe_write_file "$PIDFILE" "$_child
"
      wait "$_child" 2>/dev/null || true
      _child=""
    else
      sleep 5
      continue
    fi
    [ -f "$STOPFILE" ] && break
    ( printf '[%s] ctl.sh: процесс k6-lab завершился, перезапуск через 5 с...\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$LOGFILE" ) 2>/dev/null || true
    sleep 5
  done
}

kill_tree_by_prefix() {
  _prefix="$1"
  if [ "$_prefix" != "$DIR" ] || { ! has_system_unit && ! has_user_unit; }; then
    [ -d "$_prefix/run" ] && safe_mark_stopped "$_prefix/run/stopped"
  fi

  _sup_pids="$(
    {
      [ -f "$_prefix/run/supervisor.pid" ] && cat "$_prefix/run/supervisor.pid" 2>/dev/null
      [ -f "$_prefix/run/watchdog.pid" ] && cat "$_prefix/run/watchdog.pid" 2>/dev/null
      find_pids_matching "$_prefix/ctl.sh daemon-loop"
      find_pids_matching "$_prefix/ctl.sh watchdog-loop"
    } | awk 'NF && $1 ~ /^[0-9]+$/ && !seen[$1]++ { print $1 }'
  )"
  _valid_sups=""
  for _sp in $_sup_pids; do
    proc_is_mine "$_sp" || continue
    _scmd="$(proc_cmdline "$_sp")"
    case "$_scmd" in
      *"$_prefix/ctl.sh "*|*"ctl.sh daemon-loop"*|*"ctl.sh watchdog-loop"*)
        kill_with_children TERM "$_sp"
        _valid_sups="$_valid_sups $_sp"
        ;;
    esac
  done
  if [ -n "$_valid_sups" ]; then
    sleep 1
    for _sp in $_valid_sups; do
      kill_with_children KILL "$_sp"
    done
  fi

  _app_pids="$(
    {
      [ -f "$_prefix/run/k6-lab.pid" ] && cat "$_prefix/run/k6-lab.pid" 2>/dev/null
      find_pids_matching "$_prefix/start.sh"
      find_jar_pids_for_prefix "$_prefix"
    } | awk 'NF && $1 ~ /^[0-9]+$/ && !seen[$1]++ { print $1 }'
  )"
  _alive=""
  for _ap in $_app_pids; do
    proc_is_mine "$_ap" || continue
    if kill -0 "$_ap" 2>/dev/null; then
      _cmd="$(proc_cmdline "$_ap")"
      case "$_cmd" in
        *"$_prefix/k6-lab-admin.jar"*|*"$_prefix/start.sh"*)
          kill_with_children TERM "$_ap"
          _alive="$_alive $_ap"
          ;;
        *"k6-lab-admin.jar"*)
          if proc_has_cwd "$_ap" "$_prefix"; then
            kill_with_children TERM "$_ap"
            _alive="$_alive $_ap"
          fi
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

  rm -f "$_prefix/run/k6-lab.pid" "$_prefix/run/supervisor.pid" "$_prefix/run/watchdog.pid" 2>/dev/null || true
}

stop_all_my_instances() {
  if ! has_system_unit && ! has_user_unit; then
    [ -d "$RUN_DIR" ] && safe_mark_stopped "$STOPFILE"
  fi
  [ -d "${DIR}.prev/run" ] && safe_mark_stopped "${DIR}.prev/run/stopped"

  if [ "$MY_UID" -eq 0 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    if unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "$DIR" ||
       unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "${DIR}.prev"; then
      systemctl stop "$SERVICE_NAME" 2>/dev/null || true
    fi
    stop_caller_user_unit 0
  elif [ "$MY_UID" -ne 0 ] && command -v systemctl >/dev/null 2>&1; then
    _uunit="${HOME:-/nonexistent}/.config/systemd/user/$SERVICE_NAME.service"
    if unit_matches_dir "$_uunit" "$DIR" || unit_matches_dir "$_uunit" "${DIR}.prev"; then
      user_systemctl stop "$SERVICE_NAME" 2>/dev/null || true
    fi
  fi

  kill_tree_by_prefix "$DIR"
  if [ -d "${DIR}.prev" ]; then
    kill_tree_by_prefix "${DIR}.prev"
  fi
}

# Останавливает ВСЕ экземпляры k6-lab-admin.jar и сервисы $SERVICE_NAME на хосте (в любых каталогах), чтобы освободить порты 8080/8443/47331
stop_all_host_instances() {
  if [ "$MY_UID" -eq 0 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    for _uf in $(find_all_k6lab_sys_units); do
      _uname="$(basename "$_uf")"
      systemctl stop "$_uname" 2>/dev/null || true
    done
    stop_caller_user_unit 1
    for _uh in /home/* /root; do
      [ -d "$_uh/.config/systemd/user" ] || continue
      [ "$_uh" = "/root" ] && continue
      _uu="$(basename "$_uh")"
      for _uuf in "$_uh/.config/systemd/user/$SERVICE_NAME.service" "$_uh"/.config/systemd/user/*.service; do
        [ -f "$_uuf" ] || continue
        if [ "$_uuf" = "$_uh/.config/systemd/user/$SERVICE_NAME.service" ] ||
           grep -Eq '(k6-lab-admin\.jar|/k6-lab[^/]*/start\.sh)' "$_uuf" 2>/dev/null; then
          other_user_systemctl "$_uu" "" stop "$(basename "$_uuf")" || true
        fi
      done
    done
  elif [ "$MY_UID" -ne 0 ] && command -v systemctl >/dev/null 2>&1; then
    user_systemctl stop "$SERVICE_NAME" 2>/dev/null || true
    if [ -n "${HOME:-}" ] && [ -d "$HOME/.config/systemd/user" ]; then
      for _uuf in "$HOME"/.config/systemd/user/*.service; do
        [ -f "$_uuf" ] || continue
        if grep -Eq '(k6-lab-admin\.jar|/k6-lab[^/]*/start\.sh)' "$_uuf" 2>/dev/null; then
          user_systemctl stop "$(basename "$_uuf")" 2>/dev/null || true
        fi
      done
    fi
  fi

  # Ставим маркер run/stopped и гасим все watchdog-петли ctl.sh на хосте
  _all_sups="$(
    {
      find_pids_matching "ctl.sh watchdog-loop"
      find_pids_matching "ctl.sh daemon-loop"
    } | awk 'NF && $1 ~ /^[0-9]+$/ && !seen[$1]++ { print $1 }'
  )"
  for _sp in $_all_sups; do
    _scmd="$(proc_cmdline "$_sp")"
    _sdir="$(printf '%s\n' "$_scmd" | sed -n 's|.*[[:space:]]\(/[^[:space:]]*\)/ctl\.sh[[:space:]].*|\1|p' | head -n 1)"
    [ -z "$_sdir" ] && _sdir="$(printf '%s\n' "$_scmd" | sed -n 's|^\(/[^[:space:]]*\)/ctl\.sh[[:space:]].*|\1|p' | head -n 1)"
    [ -n "$_sdir" ] && [ -d "$_sdir/run" ] && safe_mark_stopped "$_sdir/run/stopped"
    kill_with_children TERM "$_sp"
  done
  if [ -n "$_all_sups" ]; then
    sleep 1
    for _sp in $_all_sups; do
      kill_with_children KILL "$_sp"
    done
  fi

  # Останавливаем все процессы k6-lab-admin.jar во всех каталогах
  _all_apps="$(find_pids_matching "k6-lab-admin.jar" | awk 'NF && $1 ~ /^[0-9]+$/ && !seen[$1]++ { print $1 }')"
  _alive_apps=""
  for _ap in $_all_apps; do
    if kill -0 "$_ap" 2>/dev/null; then
      _acmd="$(proc_cmdline "$_ap")"
      _adir="$(printf '%s\n' "$_acmd" | sed -n 's|.*[[:space:]]\(/[^[:space:]]*\)/k6-lab-admin\.jar.*|\1|p' | head -n 1)"
      if [ -z "$_adir" ] && command -v readlink >/dev/null 2>&1; then
        _adir="$(readlink "/proc/$_ap/cwd" 2>/dev/null || true)"
      fi
      if [ -n "$_adir" ] && [ -d "$_adir/run" ]; then
        safe_mark_stopped "$_adir/run/stopped"
        rm -f "$_adir/run/k6-lab.pid" "$_adir/run/supervisor.pid" "$_adir/run/watchdog.pid" 2>/dev/null || true
      fi
      kill_with_children TERM "$_ap"
      _alive_apps="$_alive_apps $_ap"
    fi
  done

  _w=0
  while [ "$_w" -lt 15 ]; do
    _still=""
    for _ap in $_alive_apps; do
      kill -0 "$_ap" 2>/dev/null && _still="$_still $_ap"
    done
    [ -z "$_still" ] && break
    sleep 1
    _w=$((_w + 1))
  done

  for _ap in $_alive_apps; do
    kill_with_children KILL "$_ap"
  done

  # Дополнительная зачистка по портам 8080/8443/47331 через ss -tlnp (если старый java запущен под нестандартным именем jar или юнитом)
  if command -v ss >/dev/null 2>&1; then
    _port_pids="$(
      ss -tlnp 2>/dev/null | awk -v p1=":$HTTP_PORT" -v p2=":$HTTPS_PORT" -v p3=":${K6LAB_AGENT_PORT:-47331}" '
        ($4 ~ p1"$" || $4 ~ p2"$" || $4 ~ p3"$") && $0 ~ /"java",pid=[0-9]+/ {
          s = $0
          while (match(s, /"java",pid=[0-9]+/)) {
            frag = substr(s, RSTART, RLENGTH)
            sub(/.*pid=/, "", frag)
            print frag
            s = substr(s, RSTART + RLENGTH)
          }
        }
      ' | awk 'NF && !seen[$1]++ { print $1 }'
    )"
    for _lp in $_port_pids; do
      proc_is_mine "$_lp" || continue
      if [ "$MY_UID" -eq 0 ] && [ -r "/proc/$_lp/cgroup" ] && command -v systemctl >/dev/null 2>&1; then
        _cg_unit="$(sed -n 's|.*/\([^/]*\.service\)$|\1|p' "/proc/$_lp/cgroup" 2>/dev/null | grep -v '^user@' | head -n 1 || true)"
        [ -n "$_cg_unit" ] && systemctl stop "$_cg_unit" 2>/dev/null || true
      fi
      kill_with_children TERM "$_lp"
    done
    if [ -n "$_port_pids" ]; then
      sleep 2
      for _lp in $_port_pids; do
        proc_is_mine "$_lp" && kill_with_children KILL "$_lp"
      done
    fi
  fi

  stop_all_my_instances
}

spawn_watchdog_bg() {
  if ! is_watchdog_running; then
    if command -v setsid >/dev/null 2>&1; then
      ( exec 9>&- 2>/dev/null || true; nohup setsid "$DIR/ctl.sh" watchdog-loop >/dev/null 2>&1 < /dev/null & )
    else
      ( exec 9>&- 2>/dev/null || true; nohup "$DIR/ctl.sh" watchdog-loop >/dev/null 2>&1 < /dev/null & )
    fi
  fi
}

start_direct() {
  if has_system_unit; then
    echo "✖ Каталог $DIR зарегистрирован в системном systemd ($SERVICE_NAME.service). Запуск в обход systemd запрещён (выполните: sudo systemctl start $SERVICE_NAME)." >&2
    exit 1
  fi
  if has_user_unit; then
    echo "✖ Каталог $DIR зарегистрирован в systemd --user ($SERVICE_NAME.service). Запуск в обход systemd запрещён (выполните: systemctl --user start $SERVICE_NAME)." >&2
    exit 1
  fi

  _with_watchdog="${1:-0}"
  ensure_runtime_dirs
  rm -f "$STOPFILE" 2>/dev/null || true

  if [ -d "${DIR}.prev" ]; then
    kill_tree_by_prefix "${DIR}.prev"
  fi

  JAVA_BIN="$(resolve_java)"
  [ -n "$JAVA_BIN" ] || { echo "✖ Не найдена Java 17+ (положите JRE в $DIR/jre или установите java)" >&2; exit 1; }
  [ -f "$DIR/k6-lab-admin.jar" ] || { echo "✖ Не найден $DIR/k6-lab-admin.jar" >&2; exit 1; }

  if is_app_running; then
    if [ "$_with_watchdog" = "1" ]; then
      cd "$DIR" || exit 1
      spawn_watchdog_bg
    fi
    return 0
  fi

  cd "$DIR" || exit 1
  if [ "$_with_watchdog" = "1" ]; then
    spawn_watchdog_bg
  else
    prepare_fonts
    if command -v setsid >/dev/null 2>&1; then
      # shellcheck disable=SC2086
      ( exec 9>&- 2>/dev/null || true; nohup setsid "$JAVA_BIN" ${FONT_PROP:+"$FONT_PROP"} $JAVA_OPTS_EFF -jar "$DIR/k6-lab-admin.jar" >> "$LOGFILE" 2>&1 < /dev/null & safe_write_file "$PIDFILE" "$!
" )
    else
      # shellcheck disable=SC2086
      ( exec 9>&- 2>/dev/null || true; nohup "$JAVA_BIN" ${FONT_PROP:+"$FONT_PROP"} $JAVA_OPTS_EFF -jar "$DIR/k6-lab-admin.jar" >> "$LOGFILE" 2>&1 < /dev/null & safe_write_file "$PIDFILE" "$!
" )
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
  if has_system_unit; then
    echo "✖ Каталог $DIR зарегистрирован в системном systemd ($SERVICE_NAME.service). Остановка в обход systemd запрещена (выполните: sudo systemctl stop $SERVICE_NAME)." >&2
    exit 1
  fi
  if has_user_unit; then
    echo "✖ Каталог $DIR зарегистрирован в systemd --user ($SERVICE_NAME.service). Остановка в обход systemd запрещена (выполните: systemctl --user stop $SERVICE_NAME)." >&2
    exit 1
  fi
  kill_tree_by_prefix "$DIR"
  if [ -d "${DIR}.prev" ]; then
    kill_tree_by_prefix "${DIR}.prev"
  fi
}

do_cmd() {
  case "$1" in
    start)
      rm -f "$STOPFILE" 2>/dev/null || true
      [ -d "${DIR}.prev" ] && kill_tree_by_prefix "${DIR}.prev"
      if has_system_unit; then
        if [ "$MY_UID" -ne 0 ]; then
          echo "✖ Каталог $DIR зарегистрирован как системный сервис systemd ($SERVICE_NAME). Выполните с правами администратора: sudo $0 start" >&2
          exit 1
        fi
        systemctl start "$SERVICE_NAME"
      elif has_user_unit; then
        user_systemctl start "$SERVICE_NAME"
      else
        start_direct 0
      fi
      ;;
    start-watchdog)
      if has_system_unit || has_user_unit; then
        do_cmd start
      else
        rm -f "$STOPFILE" 2>/dev/null || true
        [ -d "${DIR}.prev" ] && kill_tree_by_prefix "${DIR}.prev"
        start_direct 1
      fi
      ;;
    ensure)
      [ -f "$STOPFILE" ] && return 0
      if has_system_unit; then
        [ "$MY_UID" -eq 0 ] || return 0
        systemctl is-active --quiet "$SERVICE_NAME" || systemctl start "$SERVICE_NAME"
      elif has_user_unit; then
        user_systemctl is-active --quiet "$SERVICE_NAME" || user_systemctl start "$SERVICE_NAME"
      else
        start_direct 0
      fi
      ;;
    stop)
      if has_system_unit; then
        if [ "$MY_UID" -ne 0 ]; then
          echo "✖ Каталог $DIR зарегистрирован как системный сервис systemd ($SERVICE_NAME). Выполните с правами администратора: sudo $0 stop" >&2
          exit 1
        fi
        systemctl stop "$SERVICE_NAME"
        [ -d "${DIR}.prev" ] && kill_tree_by_prefix "${DIR}.prev"
      elif has_user_unit; then
        user_systemctl stop "$SERVICE_NAME"
        [ -d "${DIR}.prev" ] && kill_tree_by_prefix "${DIR}.prev"
      else
        ensure_runtime_dirs
        safe_mark_stopped "$STOPFILE"
        stop_direct
      fi
      ;;
    stop-all)
      stop_all_my_instances
      echo "✔ Процессы k6-lab для $DIR остановлены."
      ;;
    stop-host)
      stop_all_host_instances
      echo "✔ Все активные процессы k6-lab на хосте остановлены."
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
      if is_app_running || (has_system_unit && systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null) || (has_user_unit && user_systemctl is-active --quiet "$SERVICE_NAME"); then
        do_cmd restart
      fi
      ;;
    status)
      if has_system_unit && systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
        echo "running (systemd: $SERVICE_NAME, $PORT_SUMMARY, dir $DIR)"
        return 0
      fi
      if has_user_unit && user_systemctl is-active --quiet "$SERVICE_NAME"; then
        echo "running (systemd --user: $SERVICE_NAME, $PORT_SUMMARY, dir $DIR)"
        return 0
      fi
      if is_app_running; then
        _p="$(cat "$PIDFILE" 2>/dev/null || find_jar_pids_for_prefix "$DIR" | head -n 1)"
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
        XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}"
        export XDG_RUNTIME_DIR
        if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
          DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
          export DBUS_SESSION_BUS_ADDRESS
        fi
        exec journalctl --user -u "$SERVICE_NAME" -n 100 -f
      else
        ensure_runtime_dirs
        ( touch "$LOGFILE" ) 2>/dev/null || true
        exec tail -n 100 -f "$LOGFILE"
      fi
      ;;
    *)
      echo "Использование: $0 {start|stop|stop-all|stop-host|restart|reset-tls|ensure|status|logs}" >&2
      exit 2
      ;;
  esac
}

if [ "$CMD" = "watchdog-loop" ] || [ "$CMD" = "daemon-loop" ]; then
  run_watchdog_loop
  exit 0
fi

resolve_lockfile() {
  if [ -d "$RUN_DIR" ] && ( ( umask 002; printf '' >> "$LOCKFILE" ) 2>/dev/null ); then
    if [ "$MY_UID" -eq 0 ]; then
      _ro="$(stat -c %U "$RUN_DIR" 2>/dev/null || true)"
      [ -n "$_ro" ] && [ "$_ro" != "root" ] && chown "$_ro" "$LOCKFILE" 2>/dev/null || true
    fi
    printf '%s\n' "$LOCKFILE"
    return 0
  fi
  _dhash="$(printf '%s' "$DIR" | cksum 2>/dev/null | awk '{print $1}')"
  printf '/tmp/k6-lab-ctl-%s-%s.lock\n' "${_dhash:-0}" "$MY_UID"
}

case "$CMD" in
  ensure)
    if command -v flock >/dev/null 2>&1; then
      _eff_lock="$(resolve_lockfile)"
      (
        flock -n 9 || exit 0
        do_cmd "$CMD"
      ) 9>>"$_eff_lock"
    else
      do_cmd "$CMD"
    fi
    ;;
  start|start-watchdog|stop|stop-all|stop-host|restart|reset-tls)
    if command -v flock >/dev/null 2>&1; then
      _eff_lock="$(resolve_lockfile)"
      (
        if ! flock -w 60 9 2>/dev/null; then
          flock 9 || exit 1
        fi
        do_cmd "$CMD"
      ) 9>>"$_eff_lock"
    else
      do_cmd "$CMD"
    fi
    ;;
  *)
    do_cmd "$CMD"
    ;;
esac
