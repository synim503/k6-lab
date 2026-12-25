#!/bin/sh
# Штатная установка или обновление портативной сборки k6-lab ОДНОЙ КОМАНДОЙ — автоматически находит существующий каталог
# установки (systemd, systemd --user, запущенный процесс, родительский каталог, /opt/k6-lab, ~/k6-lab), останавливает ВСЕ
# старые экземпляры k6-lab-admin.jar на хосте, обновляет бинарники с сохранением config/ и data/ и запускает новую версию.
set -eu

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_DIR=""
FORCE_USER=0
FORCE_SUDO=0
IN_PLACE=0
NO_START=0
NO_WAIT=0
HTTP_PORT=""
HTTPS_PORT=""
HTTPS_ENABLED=""
TLS_SANS=""
AGENT_PORT=""
SETUP_HOST=""
STORAGE_DIR=""
JAVA_OPTS_ARG=""

usage() {
  cat <<'EOF'
Штатная установка / обновление k6-lab (автоматически видит существующую установку и sudo, либо работает БЕЗ sudo):

  ./install.sh [параметры]

Параметры:
  --dir ПУТЬ           Каталог установки (по умолчанию: автопоиск существующей установки, /opt/k6-lab с sudo/root, ~/k6-lab без sudo)
  --in-place           Установить прямо в текущем распакованном каталоге без копирования
  --sudo               Принудительно запросить установку через sudo (системный systemd)
  --user               Принудительно пользовательский режим БЕЗ sudo / системного systemd
  --port ПОРТ          HTTP-порт веб-интерфейса (по умолчанию 8080)
  --https-port ПОРТ    HTTPS-порт с автогенерацией сертификатов на сервере (по умолчанию 8443)
  --no-https           Отключить встроенный HTTPS-коннектор
  --tls-sans СПИСОК    Дополнительные DNS/IP в SAN сертификата через запятую
  --agent-port ПОРТ    Порт подключения генераторов (по умолчанию 47331)
  --setup-host ХОСТ    Хост мастера первичной настройки БД (например 0.0.0.0 для доступа по сети)
  --storage-dir ПУТЬ   Внешний каталог хранения скриптов и артефактов (K6LAB_STORAGE_DIR)
  --java-opts ОПЦИИ    Параметры JVM (по умолчанию "-Xmx1g")
  --no-start           Только установить файлы и автозапуск, не запускать процесс сейчас
  --no-wait            Не ждать готовности HTTP-порта после старта
  -h, --help           Показать эту справку
EOF
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --dir) TARGET_DIR="$2"; shift 2 ;;
      --in-place) IN_PLACE=1; shift ;;
      --user) FORCE_USER=1; shift ;;
      --sudo) FORCE_SUDO=1; shift ;;
      --port) HTTP_PORT="$2"; shift 2 ;;
      --https-port) HTTPS_PORT="$2"; HTTPS_ENABLED="true"; shift 2 ;;
      --no-https) HTTPS_ENABLED="false"; shift ;;
      --tls-sans) TLS_SANS="$2"; shift 2 ;;
      --agent-port) AGENT_PORT="$2"; shift 2 ;;
      --setup-host) SETUP_HOST="$2"; shift 2 ;;
      --storage-dir) STORAGE_DIR="$2"; shift 2 ;;
      --java-opts) JAVA_OPTS_ARG="$2"; shift 2 ;;
      --no-start) NO_START=1; shift ;;
      --no-wait) NO_WAIT=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) echo "✖ Неизвестный параметр: $1 (см. ./install.sh --help)" >&2; exit 2 ;;
    esac
  done
}

parse_args "$@"

case "$TARGET_DIR" in
  "~") TARGET_DIR="${HOME:-$TARGET_DIR}" ;;
  "~/"*) [ -n "${HOME:-}" ] && TARGET_DIR="$HOME/${TARGET_DIR#\~/}" ;;
esac

[ -f "$SRC_DIR/k6-lab-admin.jar" ] || {
  echo "✖ В каталоге $SRC_DIR не найден k6-lab-admin.jar. Запускайте install.sh из распакованного архива k6-lab." >&2
  exit 1
}
# Если пользователь распаковал архив прямо ВНУТРИ старого каталога (появилась вложенная папка ./k6-lab/ с более свежим jar)
# и по привычке запустил ./install.sh в верхнем каталоге — автоматически передаём управление свежему ./k6-lab/install.sh!
if [ "$IN_PLACE" -eq 0 ] && [ -z "$TARGET_DIR" ] &&
   [ -f "$SRC_DIR/k6-lab/k6-lab-admin.jar" ] && [ -f "$SRC_DIR/k6-lab/install.sh" ] &&
   [ "$SRC_DIR/k6-lab/k6-lab-admin.jar" -nt "$SRC_DIR/k6-lab-admin.jar" ] &&
   ! cmp -s "$SRC_DIR/k6-lab/k6-lab-admin.jar" "$SRC_DIR/k6-lab-admin.jar" 2>/dev/null; then
  echo "== Обнаружена более свежая распакованная сборка в $SRC_DIR/k6-lab — запускаем обновление $SRC_DIR..."
  chmod +x "$SRC_DIR/k6-lab"/*.sh 2>/dev/null || true
  exec "$SRC_DIR/k6-lab/install.sh" --dir "$SRC_DIR" "$@"
fi

chmod +x "$SRC_DIR"/*.sh 2>/dev/null || true
MY_UID="$(id -u)"
SERVICE_NAME="${K6LAB_SERVICE_NAME:-k6-lab}"
ORIG_USER="${K6LAB_ORIG_USER:-${SUDO_USER:-$(id -un)}}"
ORIG_UID="${K6LAB_ORIG_UID:-${SUDO_UID:-$MY_UID}}"
ORIG_HOME="${K6LAB_ORIG_HOME:-${HOME:-}}"

if [ "$MY_UID" -eq 0 ] && [ -z "$ORIG_HOME" ] && [ -n "$ORIG_USER" ]; then
  ORIG_HOME="$(awk -F: -v u="$ORIG_USER" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
fi

read_unit_wd() {
  _ufile="$1"
  [ -f "$_ufile" ] || return 0
  sed -n 's/^[[:space:]]*WorkingDirectory[[:space:]]*=[[:space:]]*//p' "$_ufile" 2>/dev/null |
    head -n 1 | tr -d '\r' | sed 's/^"//; s/"$//; s/%%/%/g'
}

read_prop_val() {
  _pfile="$1"
  _pkey="$2"
  [ -f "$_pfile" ] || return 0
  awk -v k="$_pkey" '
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
  ' "$_pfile" 2>/dev/null || true
}

filter_all_k6lab_crontab() {
  grep -Ev '(# k6-lab-admin|/k6-lab[^"]*/ctl\.sh[[:space:]"]*(start|ensure))' || true
}

is_under_home() {
  _p="$1"
  _h="${ORIG_HOME:-${HOME:-}}"
  [ -n "$_h" ] && [ "$_h" != "/" ] || return 1
  case "$_p" in
    "$_h"|"$_h"/*|"~"|~/*) return 0 ;;
    *) return 1 ;;
  esac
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

find_cron_k6lab_dirs() {
  command -v crontab >/dev/null 2>&1 || return 0
  {
    crontab -l 2>/dev/null || true
    if [ "$MY_UID" -eq 0 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
      crontab -u "$ORIG_USER" -l 2>/dev/null || true
    fi
  } | sed -n 's|.*"\(/[^"]*\)/ctl\.sh".*|\1|p; s|.*[[:space:]]\(/[^[:space:]"]*\)/ctl\.sh[[:space:]].*|\1|p'
}

# Ищет уже настроенный каталог установки k6-lab на хосте (в первую очередь — активный процесс/сервис с config/k6lab.properties)
detect_existing_install_dir() {
  _sys_wd="$(read_unit_wd "/etc/systemd/system/$SERVICE_NAME.service")"
  if [ -z "$_sys_wd" ]; then
    _first_sys_u="$(find_all_k6lab_sys_units | head -n 1)"
    [ -n "$_first_sys_u" ] && _sys_wd="$(read_unit_wd "$_first_sys_u")"
  fi
  _usr_wd=""
  if [ -n "$ORIG_HOME" ] && [ -f "$ORIG_HOME/.config/systemd/user/$SERVICE_NAME.service" ]; then
    _usr_wd="$(read_unit_wd "$ORIG_HOME/.config/systemd/user/$SERVICE_NAME.service")"
  elif [ -n "${HOME:-}" ] && [ -f "$HOME/.config/systemd/user/$SERVICE_NAME.service" ]; then
    _usr_wd="$(read_unit_wd "$HOME/.config/systemd/user/$SERVICE_NAME.service")"
  fi
  _saved_local=""
  [ -f "$SRC_DIR/.k6lab-target-dir" ] && _saved_local="$(head -n 1 "$SRC_DIR/.k6lab-target-dir" 2>/dev/null | tr -d '\r\n' || true)"
  _saved_tmp=""
  [ -f "/tmp/.k6lab-last-target-${ORIG_UID:-$MY_UID}" ] && _saved_tmp="$(head -n 1 "/tmp/.k6lab-last-target-${ORIG_UID:-$MY_UID}" 2>/dev/null | tr -d '\r\n' || true)"
  _parent_dir="$(dirname "$SRC_DIR")"

  # Проход 1: каталог активного сервиса / процесса или известного стенда с реальным config/k6lab.properties
  for _cand in "$_saved_local" $(find_running_k6lab_dirs) "$_sys_wd" "$_usr_wd" $(find_cron_k6lab_dirs) "$SRC_DIR" "$_parent_dir" "$_saved_tmp" "/opt/k6-lab" "${ORIG_HOME:+$ORIG_HOME/k6-lab}" "${HOME:+$HOME/k6-lab}" "/data/k6-lab"; do
    [ -n "$_cand" ] && [ -d "$_cand" ] || continue
    case "$_cand" in *.prev|*.new|*.stage.new) continue ;; esac
    if [ -f "$_cand/config/k6lab.properties" ]; then
      printf '%s\n' "$_cand"
      return 0
    fi
  done

  # Проход 2: каталог с config/env.conf или зарегистрированный в активном сервисе / процессе
  for _cand in "$_saved_local" $(find_running_k6lab_dirs) "$_sys_wd" "$_usr_wd" $(find_cron_k6lab_dirs) "$SRC_DIR" "$_parent_dir"; do
    [ -n "$_cand" ] && [ -d "$_cand" ] || continue
    case "$_cand" in *.prev|*.new|*.stage.new) continue ;; esac
    if [ -f "$_cand/config/env.conf" ]; then
      printf '%s\n' "$_cand"
      return 0
    fi
    if [ "$_cand" != "$SRC_DIR" ] && [ "$_cand" != "$_parent_dir" ] && [ -f "$_cand/k6-lab-admin.jar" ]; then
      printf '%s\n' "$_cand"
      return 0
    fi
  done

  return 1
}

is_writable_target() {
  _probe="$1"
  while [ ! -e "$_probe" ]; do
    _next="$(dirname "$_probe")"
    [ "$_next" = "$_probe" ] && break
    _probe="$_next"
  done
  [ -w "$_probe" ]
}

DETECTED_EXISTING_DIR=""
if [ "$IN_PLACE" -eq 0 ] && [ -z "$TARGET_DIR" ]; then
  DETECTED_EXISTING_DIR="$(detect_existing_install_dir || true)"
fi

_eff_cand_dir="$TARGET_DIR"
[ "$IN_PLACE" -eq 1 ] && _eff_cand_dir="$SRC_DIR"
[ -z "$_eff_cand_dir" ] && _eff_cand_dir="$DETECTED_EXISTING_DIR"

HAS_SYS_UNIT=0
[ -n "$(find_all_k6lab_sys_units | head -n 1)" ] && HAS_SYS_UNIT=1
WAS_SYS_UNIT=0
if [ -f "$SRC_DIR/.k6lab-was-sys-unit" ] || [ -f "/tmp/.k6lab-was-sys-unit-${ORIG_UID:-$MY_UID}" ]; then
  WAS_SYS_UNIT=1
fi

MUST_TRY_SUDO=0
if [ "$FORCE_SUDO" -eq 1 ] || [ "$HAS_SYS_UNIT" -eq 1 ] || [ "$WAS_SYS_UNIT" -eq 1 ] || has_other_uid_k6lab_proc; then
  MUST_TRY_SUDO=1
elif [ -e "$SRC_DIR/run" ] && [ ! -w "$SRC_DIR/run" ]; then
  MUST_TRY_SUDO=1
elif [ -n "$_eff_cand_dir" ] && ! is_writable_target "$_eff_cand_dir"; then
  MUST_TRY_SUDO=1
elif [ -n "$_eff_cand_dir" ] && [ -e "$_eff_cand_dir/run" ] && [ ! -w "$_eff_cand_dir/run" ]; then
  MUST_TRY_SUDO=1
fi

# Если уже найдена пользовательская установка внутри $HOME с правами записи и не было системного systemd-юнита — обновляем её без лишнего запроса sudo
SKIP_OPTIONAL_SUDO=0
if [ "$MUST_TRY_SUDO" -eq 0 ] && [ -n "$_eff_cand_dir" ] && is_under_home "$_eff_cand_dir" && is_writable_target "$_eff_cand_dir"; then
  SKIP_OPTIONAL_SUDO=1
fi

if [ "$MY_UID" -ne 0 ] && [ "$FORCE_USER" -eq 0 ] && [ "${K6LAB_NO_SUDO:-0}" != "1" ] &&
   [ "${K6LAB_SUDO_TRIED:-0}" != "1" ] && command -v sudo >/dev/null 2>&1; then
  if [ "$MUST_TRY_SUDO" -eq 1 ] || [ "$SKIP_OPTIONAL_SUDO" -eq 0 ]; then
    if LC_ALL=C sudo -n true >/dev/null 2>&1; then
      exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
    elif [ -t 0 ] && [ -t 1 ] && { [ "$MUST_TRY_SUDO" -eq 1 ] || ! is_under_home "${_eff_cand_dir:-/opt/k6-lab}" || LC_ALL=C sudo -n -l >/dev/null 2>&1 || user_has_sudo_group; }; then
      echo "== Обнаружен sudo — запрашиваем права администратора для системной установки (для режима без sudo укажите --user)..."
      if sudo -v; then
        exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
      elif [ "$FORCE_SUDO" -eq 1 ]; then
        echo "✖ Не удалось получить права sudo." >&2
        exit 1
      else
        echo "⚠ Права sudo для $ORIG_USER недоступны — продолжаем установку в пользовательском режиме без sudo."
      fi
    elif [ "$FORCE_SUDO" -eq 1 ]; then
      echo "✖ Запрошен --sudo, но sudo без пароля (NOPASSWD) недоступен в неинтерактивной сессии." >&2
      exit 1
    fi
  fi
fi

IS_ROOT=0
[ "$(id -u)" -eq 0 ] && [ "$FORCE_USER" -eq 0 ] && IS_ROOT=1

if [ "$IS_ROOT" -eq 1 ] && [ -z "$ORIG_HOME" ] && [ -n "$ORIG_USER" ]; then
  ORIG_HOME="$(awk -F: -v u="$ORIG_USER" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
fi

if [ "$IN_PLACE" -eq 1 ]; then
  TARGET_DIR="$SRC_DIR"
elif [ -z "$TARGET_DIR" ]; then
  [ -z "$DETECTED_EXISTING_DIR" ] && DETECTED_EXISTING_DIR="$(detect_existing_install_dir || true)"
  if [ -n "$DETECTED_EXISTING_DIR" ] && is_writable_target "$DETECTED_EXISTING_DIR"; then
    TARGET_DIR="$DETECTED_EXISTING_DIR"
  elif [ "$IS_ROOT" -eq 1 ]; then
    TARGET_DIR="/opt/k6-lab"
  else
    DEFAULT_HOME_DIR="${HOME:-}/k6-lab"
    if [ -n "${HOME:-}" ] && is_writable_target "$DEFAULT_HOME_DIR"; then
      TARGET_DIR="$DEFAULT_HOME_DIR"
    elif is_writable_target "$SRC_DIR"; then
      TARGET_DIR="$SRC_DIR"
    else
      echo "✖ Нет прав на запись в ${DEFAULT_HOME_DIR:-~/k6-lab}. Укажите доступный каталог: ./install.sh --dir /путь/к/k6-lab" >&2
      exit 1
    fi
  fi
fi

TARGET_DIR="${TARGET_DIR%/}"
if [ -z "$TARGET_DIR" ] || [ "$TARGET_DIR" = "/" ]; then
  echo "✖ Недопустимый каталог установки: '$TARGET_DIR'" >&2
  exit 2
fi

if ! is_writable_target "$TARGET_DIR"; then
  echo "✖ Нет прав на запись в каталог '$TARGET_DIR' (пользователь $(id -un), без sudo)." >&2
  echo "  Укажите доступный для записи каталог, например: ./install.sh --dir \"\$HOME/k6-lab\"" >&2
  exit 1
fi

[ -d "$(dirname "$TARGET_DIR")" ] || mkdir -p "$(dirname "$TARGET_DIR")"
if [ -d "$TARGET_DIR" ]; then
  TARGET_ABS="$(cd "$TARGET_DIR" && pwd)"
else
  TARGET_ABS="$(cd "$(dirname "$TARGET_DIR")" && pwd)/$(basename "$TARGET_DIR")"
fi

EFF_SVC_USER=""
if [ "$IS_ROOT" -eq 1 ]; then
  _owner_cand=""
  [ -d "$TARGET_ABS" ] && _owner_cand="$(stat -c %U "$TARGET_ABS" 2>/dev/null || true)"
  if [ -n "$_owner_cand" ] && [ "$_owner_cand" != "root" ]; then
    EFF_SVC_USER="$_owner_cand"
  elif [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
    case "$TARGET_ABS" in
      /root/*) EFF_SVC_USER="root" ;;
      *) EFF_SVC_USER="$ORIG_USER" ;;
    esac
  else
    EFF_SVC_USER="root"
  fi
fi

echo "== Установка / обновление k6-lab"
if [ "$IS_ROOT" -eq 1 ]; then
  if [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
    echo "   Режим: системный (через sudo от $ORIG_USER, сервис работает от $EFF_SVC_USER)"
  else
    echo "   Режим: системный (root, сервис работает от $EFF_SVC_USER)"
  fi
else
  echo "   Режим: пользовательский (БЕЗ root / sudo, от пользователя $(id -un))"
fi
echo "   Источник: $SRC_DIR"
echo "   Каталог:  $TARGET_ABS"

# 1. Очищаем старый cron-автозапуск и останавливаем ВСЕ старые процессы k6-lab-admin.jar на хосте, чтобы освободить порты
if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -Eq '(# k6-lab-admin|/ctl\.sh)'; then
    (crontab -l 2>/dev/null | filter_all_k6lab_crontab) | crontab - 2>/dev/null || true
  fi
  if [ "$IS_ROOT" -eq 1 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
    if crontab -u "$ORIG_USER" -l 2>/dev/null | grep -Eq '(# k6-lab-admin|/ctl\.sh)'; then
      (crontab -u "$ORIG_USER" -l 2>/dev/null | filter_all_k6lab_crontab) | crontab -u "$ORIG_USER" - 2>/dev/null || true
    fi
  fi
fi

K6LAB_NO_SUDO=1 K6LAB_RAW_DIR=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_TARGET_DIR="$TARGET_ABS" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$SRC_DIR/ctl.sh" stop-host

# Проверяем, что старый экземпляр k6-lab действительно освободил порт (не остался висеть под чужим пользователем без sudo)
check_port_still_occupied_by_k6lab() {
  command -v curl >/dev/null 2>&1 || return 1
  _chk_http="${HTTP_PORT:-8080}"
  _chk_https="${HTTPS_PORT:-8443}"
  if [ -f "$TARGET_ABS/config/k6lab.properties" ]; then
    _p1="$(read_prop_val "$TARGET_ABS/config/k6lab.properties" "server.port")"
    _p2="$(read_prop_val "$TARGET_ABS/config/k6lab.properties" "k6lab.https.port")"
    [ -n "$_p1" ] && _chk_http="$_p1"
    [ -n "$_p2" ] && _chk_https="$_p2"
  fi
  _stuck_resp=""
  if [ -n "$_chk_http" ] && [ "$_chk_http" != "0" ] && [ "$_chk_http" != "-1" ]; then
    _stuck_resp="$(curl -fsS --max-time 1 "http://127.0.0.1:$_chk_http/api/v1/auth/me" 2>/dev/null || true)"
  fi
  if [ -z "$_stuck_resp" ] && [ -n "$_chk_https" ]; then
    _stuck_resp="$(curl -kfsS --max-time 1 "https://127.0.0.1:$_chk_https/api/v1/auth/me" 2>/dev/null || true)"
  fi
  case "$_stuck_resp" in
    *'"buildLabel"'*)
      _stuck_ver="$(printf '%s\n' "$_stuck_resp" | sed -n 's/.*"buildLabel"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
      echo "✖ Порт k6-lab ($_chk_http / $_chk_https) всё ещё занят старым запущенным процессом k6-lab${_stuck_ver:+ (версия $_stuck_ver)}!" >&2
      echo "  Текущий пользователь ($(id -un)) не имеет прав остановить чужой процесс без sudo." >&2
      echo "  Выполните обновление с правами администратора: sudo \"$SRC_DIR/install.sh\" --dir \"$TARGET_ABS\"" >&2
      exit 1
      ;;
  esac
  return 0
}
check_port_still_occupied_by_k6lab

if [ "$SRC_DIR" != "$TARGET_ABS" ]; then
  TARGET_PARENT="$(dirname "$TARGET_ABS")"
  PREV_DIR="${TARGET_ABS}.prev"
  CAN_SIBLING_SWAP=0
  if [ -w "$TARGET_PARENT" ] &&
     { [ ! -e "$PREV_DIR" ] || [ -w "$PREV_DIR" ]; } &&
     { ! command -v mountpoint >/dev/null 2>&1 || ! mountpoint -q "$TARGET_ABS" 2>/dev/null; }; then
    CAN_SIBLING_SWAP=1
  fi
  # КРИТИЧЕСКАЯ ЗАЩИТА: если архив распакован ВНУТРИ целевого каталога (например /data/k6-lab/k6-lab внутри /data/k6-lab),
  # нельзя делать mv /data/k6-lab /data/k6-lab.prev, иначе текущая shell-сессия пользователя останется внутри .prev!
  case "$SRC_DIR/" in
    "$TARGET_ABS/"*) CAN_SIBLING_SWAP=0 ;;
  esac

  if [ "$CAN_SIBLING_SWAP" -eq 1 ]; then
    NEW_DIR="${TARGET_ABS}.new"
    rm -rf "$NEW_DIR"
    mkdir -p "$NEW_DIR"
    for _src_item in "$SRC_DIR"/*; do
      [ -e "$_src_item" ] || continue
      _base="$(basename "$_src_item")"
      case "$_base" in
        run|.stage.new|.k6lab-target-dir|.k6lab-was-sys-unit|.installed-target) continue ;;
        config|data|logs)
          [ -d "$TARGET_ABS" ] && continue
          ;;
      esac
      cp -a "$_src_item" "$NEW_DIR/$_base"
    done

    if [ -d "$TARGET_ABS" ]; then
      echo "== Перенос настроек (config/) и данных (data/) из прежней установки"
      for keep in config data logs; do
        if [ -d "$TARGET_ABS/$keep" ]; then
          mkdir -p "$NEW_DIR/$keep"
          cp -a "$TARGET_ABS/$keep/." "$NEW_DIR/$keep/"
        fi
      done
      rm -rf "$PREV_DIR"
      mv "$TARGET_ABS" "$PREV_DIR"
      rm -rf "$PREV_DIR/run" 2>/dev/null || true
      mkdir -p "$PREV_DIR/run" 2>/dev/null || true
      ( umask 002; printf '' > "$PREV_DIR/run/stopped" ) 2>/dev/null || true
      chmod -x "$PREV_DIR/ctl.sh" "$PREV_DIR/start.sh" 2>/dev/null || true
      echo "   Резервная копия данных сохранена в $PREV_DIR (запуск из .prev заблокирован)"
    fi
    rm -rf "$NEW_DIR/run" "$NEW_DIR/.k6lab-target-dir" "$NEW_DIR/.k6lab-was-sys-unit" "$NEW_DIR/.installed-target" 2>/dev/null || true
    mv "$NEW_DIR" "$TARGET_ABS"
  else
    echo "== Безопасное обновление на месте в $TARGET_ABS (сохраняются config/, data/, logs/)"
    mkdir -p "$TARGET_ABS"
    STAGE_DIR="$TARGET_ABS/.stage.new"
    rm -rf "$STAGE_DIR"
    mkdir -p "$STAGE_DIR"
    for _src_item in "$SRC_DIR"/*; do
      [ -e "$_src_item" ] || continue
      _base="$(basename "$_src_item")"
      case "$_base" in
        config|config.prev|data|logs|run|.stage.new|.k6lab-target-dir|.k6lab-was-sys-unit|.installed-target) continue ;;
      esac
      cp -a "$_src_item" "$STAGE_DIR/$_base"
    done
    if [ -d "$TARGET_ABS/config" ]; then
      rm -rf "$TARGET_ABS/config.prev"
      cp -a "$TARGET_ABS/config" "$TARGET_ABS/config.prev"
      echo "   Резервная копия настроек сохранена в $TARGET_ABS/config.prev"
    fi
    rm -rf "$TARGET_ABS/dist" "$TARGET_ABS/fonts" "$TARGET_ABS/k6-lab-admin.jar" "$TARGET_ABS/README-PORTABLE.txt"
    rm -f "$TARGET_ABS"/*.sh "$TARGET_ABS"/*.bat 2>/dev/null || true
    [ -d "$STAGE_DIR/jre" ] && rm -rf "$TARGET_ABS/jre"
    [ -d "$STAGE_DIR/examples" ] && rm -rf "$TARGET_ABS/examples"
    for _staged_item in "$STAGE_DIR"/*; do
      [ -e "$_staged_item" ] || continue
      _base="$(basename "$_staged_item")"
      [ -n "$_base" ] || continue
      rm -rf "$TARGET_ABS/$_base"
      mv "$_staged_item" "$TARGET_ABS/$_base"
    done
    rm -rf "$STAGE_DIR"
    rm -f "$TARGET_ABS/run/k6-lab.pid" "$TARGET_ABS/run/supervisor.pid" "$TARGET_ABS/run/watchdog.pid" "$TARGET_ABS/run/stopped" "$TARGET_ABS/.k6lab-target-dir" "$TARGET_ABS/.k6lab-was-sys-unit" "$TARGET_ABS/.installed-target" 2>/dev/null || true
  fi

  # Записываем ссылку на целевой каталог в распакованную папку-источник: если пользователь следом запустит ./install-service.sh или ./ctl.sh оттуда, они сработают для $TARGET_ABS!
  if [ -d "$SRC_DIR" ] && [ -w "$SRC_DIR" ]; then
    rm -f "$SRC_DIR/.installed-target" "$SRC_DIR/.k6lab-target-dir" "$SRC_DIR/.k6lab-was-sys-unit" 2>/dev/null || true
    ( printf '%s\n' "$TARGET_ABS" > "$SRC_DIR/.installed-target" ) 2>/dev/null || true
    if [ "$IS_ROOT" -eq 1 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
      chown "$ORIG_USER" "$SRC_DIR/.installed-target" 2>/dev/null || true
    fi
  fi
else
  rm -f "$TARGET_ABS/run/k6-lab.pid" "$TARGET_ABS/run/supervisor.pid" "$TARGET_ABS/run/watchdog.pid" "$TARGET_ABS/run/stopped" "$TARGET_ABS/.k6lab-target-dir" "$TARGET_ABS/.k6lab-was-sys-unit" "$TARGET_ABS/.installed-target" 2>/dev/null || true
fi
rm -f "/tmp/.k6lab-last-target-${ORIG_UID:-$MY_UID}" "/tmp/.k6lab-was-sys-unit-${ORIG_UID:-$MY_UID}" 2>/dev/null || true

for _sd in "$TARGET_ABS/run" "$TARGET_ABS/logs"; do
  if [ -d "$_sd" ] && [ ! -w "$_sd" ]; then
    mv "$_sd" "${_sd}.old.$$" 2>/dev/null || true
  fi
done
mkdir -p "$TARGET_ABS/config" "$TARGET_ABS/data" "$TARGET_ABS/logs" "$TARGET_ABS/run"
chmod +x "$TARGET_ABS"/*.sh 2>/dev/null || true
[ -d "$TARGET_ABS/jre/bin" ] && chmod +x "$TARGET_ABS/jre/bin/"* 2>/dev/null || true
find "$TARGET_ABS/dist" -type f \( -name "k6-agent" -o -name "k6" \) -exec chmod +x {} + 2>/dev/null || true

ENV_FILE="$TARGET_ABS/config/env.conf"
set_env_var() {
  _k="$1"
  _v="$2"
  [ -n "$_v" ] || return 0
  _clean_v="$(printf '%s' "$_v" | tr -d '\r\n' | sed 's/\\/\\\\/g; s/"/\\"/g; s/\$/\\$/g; s/`/\\`/g')"
  touch "$ENV_FILE"
  chmod 600 "$ENV_FILE" 2>/dev/null || true
  _tmp="$ENV_FILE.tmp"
  grep -v "^${_k}=" "$ENV_FILE" > "$_tmp" 2>/dev/null || true
  printf '%s="%s"\n' "$_k" "$_clean_v" >> "$_tmp"
  mv "$_tmp" "$ENV_FILE"
}

set_env_var "K6LAB_HTTP_PORT" "$HTTP_PORT"
set_env_var "K6LAB_HTTPS_PORT" "$HTTPS_PORT"
set_env_var "K6LAB_HTTPS_ENABLED" "$HTTPS_ENABLED"
set_env_var "K6LAB_TLS_SANS" "$TLS_SANS"
set_env_var "K6LAB_AGENT_PORT" "$AGENT_PORT"
set_env_var "K6LAB_SETUP_HOST" "$SETUP_HOST"
set_env_var "K6LAB_STORAGE_DIR" "$STORAGE_DIR"
set_env_var "JAVA_OPTS" "$JAVA_OPTS_ARG"

if [ "$IS_ROOT" -eq 1 ] && [ -n "$EFF_SVC_USER" ] && [ "$EFF_SVC_USER" != "root" ]; then
  chown -R "$EFF_SVC_USER" "$TARGET_ABS" 2>/dev/null || chown -R "$EFF_SVC_USER" "$TARGET_ABS/config" "$TARGET_ABS/data" "$TARGET_ABS/logs" "$TARGET_ABS/run" 2>/dev/null || true
  [ -d "$SRC_DIR/run" ] && chown -R "$EFF_SVC_USER" "$SRC_DIR/run" 2>/dev/null || true
  [ -d "$SRC_DIR/logs" ] && chown -R "$EFF_SVC_USER" "$SRC_DIR/logs" 2>/dev/null || true
fi

if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

EFF_PORT="${K6LAB_HTTP_PORT:-8080}"
EFF_HTTPS_PORT="${K6LAB_HTTPS_PORT:-8443}"
EFF_HTTPS_ENABLED="${K6LAB_HTTPS_ENABLED:-true}"
EFF_AGENT_PORT="${K6LAB_AGENT_PORT:-47331}"
if [ -f "$TARGET_ABS/config/k6lab.properties" ]; then
  _prop_port="$(read_prop_val "$TARGET_ABS/config/k6lab.properties" "server.port")"
  _prop_hport="$(read_prop_val "$TARGET_ABS/config/k6lab.properties" "k6lab.https.port")"
  _prop_hen="$(read_prop_val "$TARGET_ABS/config/k6lab.properties" "k6lab.https.enabled")"
  [ -n "$_prop_port" ] && EFF_PORT="$_prop_port"
  [ -n "$_prop_hport" ] && EFF_HTTPS_PORT="$_prop_hport"
  [ -n "$_prop_hen" ] && EFF_HTTPS_ENABLED="$_prop_hen"
fi

export K6LAB_NO_SUDO=1
export K6LAB_SERVICE_NAME="$SERVICE_NAME"
export K6LAB_ORIG_USER="$ORIG_USER"
export K6LAB_ORIG_UID="$ORIG_UID"
export K6LAB_ORIG_HOME="$ORIG_HOME"

if [ "$NO_START" -eq 1 ]; then
  if [ "$FORCE_USER" -eq 1 ]; then
    "$TARGET_ABS/install-service.sh" --here --user --no-start
  elif [ "$IS_ROOT" -eq 1 ] && [ -n "$EFF_SVC_USER" ]; then
    "$TARGET_ABS/install-service.sh" --here --no-start "$EFF_SVC_USER"
  else
    "$TARGET_ABS/install-service.sh" --here --no-start
  fi
  echo
  echo "Готово (без запуска). Для старта выполните: $TARGET_ABS/ctl.sh start"
  exit 0
fi

if [ "$FORCE_USER" -eq 1 ]; then
  "$TARGET_ABS/install-service.sh" --here --use
elif [ "$IS_ROOT" -eq 1 ] && [ -n "$EFF_SVC_USER" ]; then
  "$TARGET_ABS/install-service.sh" --here "$EFF_SVC_USER"
else
  "$TARGET_ABS/install-service.sh" --here
fi

LIVE_BUILD_LABEL=""
extract_build_label() {
  sed -n 's/.*"buildLabel"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

if [ "$NO_WAIT" -eq 0 ] && command -v curl >/dev/null 2>&1; then
  echo "== Ожидание готовности веб-интерфейса..."
  _ok=0
  _i=0
  while [ "$_i" -lt 45 ]; do
    # Принимаем ответ порта ТОЛЬКО если жив именно наш процесс из $TARGET_ABS
    if ! K6LAB_NO_SUDO=1 K6LAB_RAW_DIR=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$TARGET_ABS/ctl.sh" status >/dev/null 2>&1; then
      [ "$_i" -ge 8 ] && break
      sleep 1
      _i=$((_i + 1))
      continue
    fi
    if [ -f "$TARGET_ABS/config/k6lab.properties" ] || [ -n "${K6LAB_DB_URL:-}" ]; then
      if [ -n "$EFF_PORT" ] && [ "$EFF_PORT" != "0" ] && [ "$EFF_PORT" != "-1" ]; then
        if curl -fsS "http://127.0.0.1:$EFF_PORT/actuator/health" 2>/dev/null | grep -q '"UP"'; then
          LIVE_BUILD_LABEL="$(curl -fsS "http://127.0.0.1:$EFF_PORT/api/v1/auth/me" 2>/dev/null | extract_build_label || true)"
          _ok=1
          break
        fi
      fi
      if [ "$EFF_HTTPS_ENABLED" != "false" ] && [ "$EFF_HTTPS_ENABLED" != "0" ] && [ -n "$EFF_HTTPS_PORT" ]; then
        if curl -kfsS "https://127.0.0.1:$EFF_HTTPS_PORT/actuator/health" 2>/dev/null | grep -q '"UP"'; then
          LIVE_BUILD_LABEL="$(curl -kfsS "https://127.0.0.1:$EFF_HTTPS_PORT/api/v1/auth/me" 2>/dev/null | extract_build_label || true)"
          _ok=1
          break
        fi
      fi
    else
      if [ -n "$EFF_PORT" ] && [ "$EFF_PORT" != "0" ] && [ "$EFF_PORT" != "-1" ]; then
        _code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$EFF_PORT/" 2>/dev/null || echo 000)"
        if [ "$_code" = "200" ] || [ "$_code" = "302" ] || [ "$_code" = "303" ]; then
          _ok=1
          break
        fi
      fi
      if [ "$EFF_HTTPS_ENABLED" != "false" ] && [ "$EFF_HTTPS_ENABLED" != "0" ] && [ -n "$EFF_HTTPS_PORT" ]; then
        _code="$(curl -ks -o /dev/null -w '%{http_code}' "https://127.0.0.1:$EFF_HTTPS_PORT/" 2>/dev/null || echo 000)"
        if [ "$_code" = "200" ] || [ "$_code" = "302" ] || [ "$_code" = "303" ]; then
          _ok=1
          break
        fi
      fi
    fi
    sleep 1
    _i=$((_i + 1))
  done
  if [ "$_ok" -eq 1 ]; then
    echo "✔ Веб-сервер отвечает${LIVE_BUILD_LABEL:+ (версия: $LIVE_BUILD_LABEL)}"
  else
    echo "⚠ Сервер ещё не ответил или завершился с ошибкой. Последние строки лога:"
    if [ "$IS_ROOT" -eq 1 ] && [ -f "/etc/systemd/system/$SERVICE_NAME.service" ] && command -v journalctl >/dev/null 2>&1; then
      journalctl -u "$SERVICE_NAME" -n 25 --no-pager 2>/dev/null || true
    elif [ -f "$TARGET_ABS/logs/k6-lab.log" ]; then
      tail -n 25 "$TARGET_ABS/logs/k6-lab.log" 2>/dev/null || true
    fi
  fi
fi

echo
echo "====================================================================="
echo " k6-lab установлен: $TARGET_ABS"
[ -n "$LIVE_BUILD_LABEL" ] && echo " Версия сборки:     $LIVE_BUILD_LABEL"
echo " Статус процесса:   $(K6LAB_NO_SUDO=1 K6LAB_RAW_DIR=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$TARGET_ABS/ctl.sh" status || true)"
if [ "$EFF_HTTPS_ENABLED" != "false" ] && [ "$EFF_HTTPS_ENABLED" != "0" ]; then
  echo " HTTPS интерфейс:   https://127.0.0.1:$EFF_HTTPS_PORT  (MCP: https://<хост>:$EFF_HTTPS_PORT/mcp)"
  echo " Сертификат RootCA: $TARGET_ABS/config/tls/k6-lab-root-ca.crt"
fi
echo " HTTP интерфейс:    http://127.0.0.1:$EFF_PORT  (порт агентов: $EFF_AGENT_PORT)"
if [ ! -f "$TARGET_ABS/config/k6lab.properties" ] && [ -z "${K6LAB_DB_URL:-}" ]; then
  echo " Первичная настройка PostgreSQL:"
  if [ "${K6LAB_SETUP_HOST:-127.0.0.1}" = "127.0.0.1" ]; then
    echo "   - локально или через SSH-туннель (ssh -L $EFF_PORT:127.0.0.1:$EFF_PORT): http://127.0.0.1:$EFF_PORT"
    echo "   - чтобы открыть мастер по сети напрямую: $TARGET_ABS/install.sh --in-place --setup-host 0.0.0.0"
  else
    echo "   - откройте в браузере http://<адрес-хоста>:$EFF_PORT"
  fi
fi
echo " Управление:        $TARGET_ABS/ctl.sh status | restart | stop | stop-all | logs"
echo " Полная остановка:  $TARGET_ABS/uninstall-service.sh"
echo "====================================================================="
