#!/bin/sh
# Полностью отключает автозапуск и ГАРАНТИРОВАННО останавливает все запущенные экземпляры k6-lab на хосте
# (системный systemd, пользовательский systemd --user, crontab, процессы k6-lab-admin.jar из любого каталога),
# даже если скрипт запущен из свежего распакованного архива. Данные в config/ и data/ НЕ удаляются.
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
MY_UID="$(id -u)"
SERVICE_NAME="${K6LAB_SERVICE_NAME:-k6-lab}"
ORIG_USER="${K6LAB_ORIG_USER:-${SUDO_USER:-$(id -un)}}"
ORIG_UID="${K6LAB_ORIG_UID:-${SUDO_UID:-$MY_UID}}"
ORIG_HOME="${K6LAB_ORIG_HOME:-${HOME:-}}"

read_unit_wd() {
  _ufile="$1"
  [ -f "$_ufile" ] || return 0
  sed -n 's/^[[:space:]]*WorkingDirectory[[:space:]]*=[[:space:]]*//p' "$_ufile" 2>/dev/null |
    head -n 1 | tr -d '\r' | sed 's/^"//; s/"$//; s/%%/%/g'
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

find_all_k6lab_sys_units() {
  for _uf in "/etc/systemd/system/$SERVICE_NAME.service" /etc/systemd/system/*.service; do
    [ -f "$_uf" ] || continue
    if [ "$_uf" = "/etc/systemd/system/$SERVICE_NAME.service" ] ||
       grep -Eq '(k6-lab-admin\.jar|/k6-lab[^/]*/start\.sh)' "$_uf" 2>/dev/null; then
      printf '%s\n' "$_uf"
    fi
  done | awk '!seen[$0]++'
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

find_running_k6lab_dirs() {
  [ -d /proc ] || return 0
  for _pd in /proc/[0-9]*; do
    _pp="${_pd#/proc/}"
    [ -r "/proc/$_pp/cmdline" ] || continue
    _pcmd="$(tr '\0' ' ' < "/proc/$_pp/cmdline" 2>/dev/null || true)"
    case "$_pcmd" in
      *"k6-lab-admin.jar"*)
        _pdir="$(printf '%s\n' "$_pcmd" | sed -n 's|.*[[:space:]]\(/[^[:space:]]*\)/k6-lab-admin\.jar.*|\1|p' | head -n 1)"
        if [ -z "$_pdir" ] && command -v readlink >/dev/null 2>&1; then
          _pdir="$(readlink "/proc/$_pp/cwd" 2>/dev/null || true)"
        fi
        [ -n "$_pdir" ] && [ -d "$_pdir" ] && printf '%s\n' "$_pdir"
        ;;
    esac
  done
}

SYS_UNITS="$(find_all_k6lab_sys_units)"
SYS_UNIT_FILE="/etc/systemd/system/$SERVICE_NAME.service"
if [ ! -f "$SYS_UNIT_FILE" ] && [ -n "$SYS_UNITS" ]; then
  SYS_UNIT_FILE="$(printf '%s\n' "$SYS_UNITS" | head -n 1)"
fi
HAS_SYS_UNIT=0
[ -n "$SYS_UNITS" ] && HAS_SYS_UNIT=1

# Повышаем привилегии через sudo, если есть системный systemd-юнит k6-lab, чужой процесс k6-lab-admin.jar или недоступный run/
if [ "$MY_UID" -ne 0 ] && [ "${K6LAB_NO_SUDO:-0}" != "1" ] && [ "${K6LAB_SUDO_TRIED:-0}" != "1" ] && command -v sudo >/dev/null 2>&1; then
  _unwritable_run=0
  [ -e "$DIR/run" ] && [ ! -w "$DIR/run" ] && _unwritable_run=1
  _other_proc=0
  has_other_uid_k6lab_proc && _other_proc=1

  if [ "$HAS_SYS_UNIT" -eq 1 ] || [ "$_other_proc" -eq 1 ] || [ "$_unwritable_run" -eq 1 ]; then
    if LC_ALL=C sudo -n true >/dev/null 2>&1; then
      exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
    elif [ -t 0 ] && [ -t 1 ]; then
      echo "== Обнаружен системный сервис k6-lab — запрашиваем права sudo для полной остановки..."
      if sudo -v; then
        exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
      fi
    fi
  fi
fi

if [ "$MY_UID" -eq 0 ] && [ -z "$ORIG_HOME" ] && [ -n "$ORIG_USER" ]; then
  ORIG_HOME="$(awk -F: -v u="$ORIG_USER" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
fi

SVC_USER=""
SYS_WD=""
if [ "$HAS_SYS_UNIT" -eq 1 ] && [ -f "$SYS_UNIT_FILE" ]; then
  SVC_USER="$(read_unit_user "$SYS_UNIT_FILE")"
  SYS_WD="$(read_unit_wd "$SYS_UNIT_FILE")"
fi

USR_WD=""
if [ -n "$ORIG_HOME" ] && [ -f "$ORIG_HOME/.config/systemd/user/$SERVICE_NAME.service" ]; then
  USR_WD="$(read_unit_wd "$ORIG_HOME/.config/systemd/user/$SERVICE_NAME.service")"
elif [ -n "${HOME:-}" ] && [ -f "$HOME/.config/systemd/user/$SERVICE_NAME.service" ]; then
  USR_WD="$(read_unit_wd "$HOME/.config/systemd/user/$SERVICE_NAME.service")"
fi

save_target_markers() {
  _picked="$1"
  if [ -w "$DIR" ] || [ "$MY_UID" -eq 0 ]; then
    ( printf '%s\n' "$_picked" > "$DIR/.k6lab-target-dir" ) 2>/dev/null || true
    [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ] && chown "$ORIG_USER" "$DIR/.k6lab-target-dir" 2>/dev/null || true
    if [ "$HAS_SYS_UNIT" -eq 1 ]; then
      ( printf '1\n' > "$DIR/.k6lab-was-sys-unit" ) 2>/dev/null || true
      [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ] && chown "$ORIG_USER" "$DIR/.k6lab-was-sys-unit" 2>/dev/null || true
    fi
  fi
  ( printf '%s\n' "$_picked" > "/tmp/.k6lab-last-target-${ORIG_UID:-$MY_UID}" ) 2>/dev/null || true
  [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ] && chown "$ORIG_USER" "/tmp/.k6lab-last-target-${ORIG_UID:-$MY_UID}" 2>/dev/null || true
  if [ "$HAS_SYS_UNIT" -eq 1 ]; then
    ( printf '1\n' > "/tmp/.k6lab-was-sys-unit-${ORIG_UID:-$MY_UID}" ) 2>/dev/null || true
    [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ] && chown "$ORIG_USER" "/tmp/.k6lab-was-sys-unit-${ORIG_UID:-$MY_UID}" 2>/dev/null || true
  fi
}

# Запоминаем настроенный рабочий каталог (в первую очередь — активный процесс / сервис с config/k6lab.properties),
# чтобы последующий запуск ./install.sh обновил именно боевой стенд!
remember_configured_dir() {
  for _cand in $(find_running_k6lab_dirs) "$SYS_WD" "$USR_WD" "$DIR" "$(dirname "$DIR")" "/opt/k6-lab" "${ORIG_HOME:+$ORIG_HOME/k6-lab}" "${HOME:+$HOME/k6-lab}" "/data/k6-lab"; do
    [ -n "$_cand" ] && [ -d "$_cand" ] || continue
    case "$_cand" in *.prev|*.new|*.stage.new) continue ;; esac
    if [ -f "$_cand/config/k6lab.properties" ]; then
      save_target_markers "$_cand"
      return 0
    fi
  done
  for _cand in $(find_running_k6lab_dirs) "$SYS_WD" "$USR_WD"; do
    [ -n "$_cand" ] && [ -d "$_cand" ] || continue
    case "$_cand" in *.prev|*.new|*.stage.new) continue ;; esac
    if [ -f "$_cand/k6-lab-admin.jar" ]; then
      save_target_markers "$_cand"
      return 0
    fi
  done
}
remember_configured_dir

echo "== Остановка сервисов и удаление автозапуска k6-lab"

# 1. Удаляем автозапуск k6-lab из crontab (для любых каталогов установки k6-lab)
filter_all_k6lab_crontab() {
  grep -Ev '(# k6-lab-admin|/k6-lab[^"]*/ctl\.sh[[:space:]"]*(start|ensure))' || true
}

clean_user_crontab() {
  _u="$1"
  command -v crontab >/dev/null 2>&1 || return 0
  if [ "$MY_UID" -eq 0 ] && [ -n "$_u" ]; then
    if crontab -u "$_u" -l 2>/dev/null | grep -Eq '(# k6-lab-admin|/ctl\.sh)'; then
      (crontab -u "$_u" -l 2>/dev/null | filter_all_k6lab_crontab) | crontab -u "$_u" - 2>/dev/null || true
      echo "✔ Записи автозапуска k6-lab удалены из crontab пользователя $_u."
    fi
  else
    if crontab -l 2>/dev/null | grep -Eq '(# k6-lab-admin|/ctl\.sh)'; then
      (crontab -l 2>/dev/null | filter_all_k6lab_crontab) | crontab - 2>/dev/null || true
      echo "✔ Записи автозапуска k6-lab удалены из crontab."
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

# 2. Отключаем и удаляем пользовательский systemd --user сервис k6-lab (независимо от того, на какой каталог он указывал)
run_user_systemctl_for() {
  _uhome="$1"
  _uuser="$2"
  _uuid="$3"
  shift 3
  if [ "$MY_UID" -eq 0 ] && [ -n "$_uuser" ] && [ "$_uuser" != "root" ]; then
    [ -n "$_uuid" ] || _uuid="$(id -u "$_uuser" 2>/dev/null || true)"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --machine="${_uuser}@.host" --user "$@" >/dev/null 2>&1 && return 0
    fi
    if [ -n "$_uuid" ] && [ -d "/run/user/$_uuid" ] && command -v su >/dev/null 2>&1; then
      if [ -S "/run/user/$_uuid/bus" ]; then
        su -s /bin/sh "$_uuser" -c "XDG_RUNTIME_DIR=/run/user/$_uuid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$_uuid/bus systemctl --user $*" >/dev/null 2>&1 && return 0
      else
        su -s /bin/sh "$_uuser" -c "XDG_RUNTIME_DIR=/run/user/$_uuid systemctl --user $*" >/dev/null 2>&1 && return 0
      fi
    fi
    return 1
  else
    _xdir="${XDG_RUNTIME_DIR:-/run/user/$MY_UID}"
    if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
      XDG_RUNTIME_DIR="$_xdir" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" systemctl --user "$@" >/dev/null 2>&1
    elif [ -S "$_xdir/bus" ]; then
      XDG_RUNTIME_DIR="$_xdir" DBUS_SESSION_BUS_ADDRESS="unix:path=$_xdir/bus" systemctl --user "$@" >/dev/null 2>&1
    else
      XDG_RUNTIME_DIR="$_xdir" systemctl --user "$@" >/dev/null 2>&1
    fi
  fi
}

clean_user_systemd() {
  _uhome="$1"
  _uuser="$2"
  _uuid="$3"
  [ -n "$_uhome" ] || return 0
  _ufile="$_uhome/.config/systemd/user/$SERVICE_NAME.service"
  _uwant="$_uhome/.config/systemd/user/default.target.wants/$SERVICE_NAME.service"
  _had_unit=0
  [ -f "$_ufile" ] || [ -L "$_uwant" ] && _had_unit=1
  if command -v systemctl >/dev/null 2>&1; then
    if run_user_systemctl_for "$_uhome" "$_uuser" "$_uuid" is-active --quiet "$SERVICE_NAME"; then
      _had_unit=1
    fi
  fi
  [ "$_had_unit" -eq 1 ] || return 0
  _old_wd="$(read_unit_wd "$_ufile")"
  run_user_systemctl_for "$_uhome" "$_uuser" "$_uuid" disable --now "$SERVICE_NAME" || true
  run_user_systemctl_for "$_uhome" "$_uuser" "$_uuid" stop "$SERVICE_NAME" || true
  rm -f "$_ufile" "$_uwant" 2>/dev/null || true
  run_user_systemctl_for "$_uhome" "$_uuser" "$_uuid" daemon-reload || true
  run_user_systemctl_for "$_uhome" "$_uuser" "$_uuid" reset-failed "$SERVICE_NAME" || true
  echo "✔ Пользовательский сервис systemd --user ($SERVICE_NAME${_old_wd:+: $_old_wd}) остановлен и удалён."
}

clean_user_systemd "${HOME:-}" "$(id -un)" "$MY_UID"
if [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_HOME" ] && [ "$ORIG_HOME" != "${HOME:-}" ]; then
  clean_user_systemd "$ORIG_HOME" "$ORIG_USER" "$ORIG_UID"
fi
if [ "$MY_UID" -eq 0 ]; then
  for _uh in /home/*; do
    [ -d "$_uh" ] || continue
    [ "$_uh" = "${HOME:-}" ] || [ "$_uh" = "$ORIG_HOME" ] && continue
    if [ -f "$_uh/.config/systemd/user/$SERVICE_NAME.service" ]; then
      _uu="$(basename "$_uh")"
      _uid_u="$(id -u "$_uu" 2>/dev/null || true)"
      clean_user_systemd "$_uh" "$_uu" "$_uid_u"
    fi
  done
fi

# 3. Отключаем и удаляем системные systemd сервисы k6-lab (независимо от WorkingDirectory или имени юнита)
if [ "$HAS_SYS_UNIT" -eq 1 ] && [ "$MY_UID" -eq 0 ]; then
  for _uf in $SYS_UNITS; do
    _uname="$(basename "$_uf")"
    _uwd="$(read_unit_wd "$_uf")"
    systemctl disable --now "$_uname" 2>/dev/null || true
    systemctl stop "$_uname" 2>/dev/null || true
    rm -f "$_uf" "/etc/systemd/system/multi-user.target.wants/$_uname" 2>/dev/null || true
    systemctl reset-failed "$_uname" 2>/dev/null || true
    echo "✔ Системный сервис $_uf${_uwd:+ ($_uwd)} остановлен и удалён."
  done
  systemctl daemon-reload 2>/dev/null || true
fi

# 4. Останавливаем ВСЕ процессы k6-lab-admin.jar и watchdog на хосте (включая старые каталоги)
if [ -f "$DIR/ctl.sh" ]; then
  K6LAB_NO_SUDO=1 K6LAB_RAW_DIR=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" sh "$DIR/ctl.sh" stop-host
else
  if [ "$MY_UID" -eq 0 ]; then
    pkill -TERM -f "ctl\\.sh (watchdog-loop|daemon-loop)|k6-lab-admin\\.jar" 2>/dev/null || true
    sleep 2
    pkill -KILL -f "ctl\\.sh (watchdog-loop|daemon-loop)|k6-lab-admin\\.jar" 2>/dev/null || true
  else
    pkill -TERM -u "$(id -un)" -f "ctl\\.sh (watchdog-loop|daemon-loop)|k6-lab-admin\\.jar" 2>/dev/null || true
    sleep 2
    pkill -KILL -u "$(id -un)" -f "ctl\\.sh (watchdog-loop|daemon-loop)|k6-lab-admin\\.jar" 2>/dev/null || true
  fi
fi

# Возвращаем права на run/ и logs/ во всех известных каталогах владельцу, чтобы без sudo не возникало Permission denied
if [ "$MY_UID" -eq 0 ]; then
  for _fix_dir in "$DIR" "$SYS_WD" "$USR_WD"; do
    [ -n "$_fix_dir" ] && [ -d "$_fix_dir" ] || continue
    _dir_owner="$(stat -c %U "$_fix_dir" 2>/dev/null || true)"
    if [ -z "$_dir_owner" ] || [ "$_dir_owner" = "root" ]; then
      if [ -n "$SVC_USER" ] && [ "$SVC_USER" != "root" ]; then
        _dir_owner="$SVC_USER"
      else
        _dir_owner="$ORIG_USER"
      fi
    fi
    if [ -n "$_dir_owner" ] && [ "$_dir_owner" != "root" ]; then
      [ -d "$_fix_dir/run" ] && chown -R "$_dir_owner" "$_fix_dir/run" 2>/dev/null || true
      [ -d "$_fix_dir/logs" ] && chown -R "$_dir_owner" "$_fix_dir/logs" 2>/dev/null || true
    fi
  done
fi

if [ "$MY_UID" -ne 0 ] && [ "$HAS_SYS_UNIT" -eq 1 ]; then
  echo "⚠ Системный сервис $SYS_UNIT_FILE создан от root (пользовательские сервисы и процессы $(id -un) остановлены)." >&2
  if ( command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "$(basename "$SYS_UNIT_FILE")" 2>/dev/null ) || has_other_uid_k6lab_proc; then
    echo "✖ Системный экземпляр k6-lab всё ещё запущен от другого пользователя. Выполните: sudo \"$DIR/uninstall-service.sh\"" >&2
    exit 1
  fi
fi

echo "Готово: все сервисы и процессы k6-lab остановлены, автозапуск отключён (config/ и data/ сохранены)."
