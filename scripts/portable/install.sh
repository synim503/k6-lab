#!/bin/sh
# Штатная установка или обновление портативной сборки k6-lab ОДНОЙ КОМАНДОЙ — автоматически определяет и использует sudo (либо работает полностью БЕЗ sudo).
# Гарантированно останавливает прежние экземпляры целевого каталога перед запуском новой версии.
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
Штатная установка / обновление k6-lab (автоматически видит sudo, либо работает БЕЗ sudo):

  ./install.sh [параметры]

Параметры:
  --dir ПУТЬ           Каталог установки (по умолчанию: существующий каталог при обновлении, /opt/k6-lab с sudo/root, ~/k6-lab без sudo)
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

# Разбираем аргументы в функции, чтобы сохранить исходный массив "$@" без разбиения пробелов при перезапуске через sudo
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
chmod +x "$SRC_DIR"/*.sh 2>/dev/null || true

MY_UID="$(id -u)"
SERVICE_NAME="${K6LAB_SERVICE_NAME:-k6-lab}"
ORIG_USER="${K6LAB_ORIG_USER:-${SUDO_USER:-$(id -un)}}"
ORIG_UID="${K6LAB_ORIG_UID:-${SUDO_UID:-$MY_UID}}"
ORIG_HOME="${K6LAB_ORIG_HOME:-${HOME:-}}"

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

filter_crontab_for_dir() {
  _fdir="$1"
  _fesc="$(printf '%s/ctl.sh' "$_fdir" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/\\%/g')"
  _fprev="${_fdir}.prev/ctl.sh"
  _fprev_esc="$(printf '%s/ctl.sh' "${_fdir}.prev" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/\\%/g')"
  grep -Fv "$_fdir/ctl.sh" | grep -Fv "$_fesc" | grep -Fv "$_fprev" | grep -Fv "$_fprev_esc" || true
}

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

# Определяем, устанавливается ли пакет явно внутрь $HOME (в этом случае sudo без --sudo вызывать не нужно)
INSTALL_IN_HOME=0
if [ -n "$TARGET_DIR" ] && is_under_home "$TARGET_DIR"; then
  INSTALL_IN_HOME=1
elif [ "$IN_PLACE" -eq 1 ] && is_under_home "$SRC_DIR"; then
  INSTALL_IN_HOME=1
elif [ -z "$TARGET_DIR" ] && { [ -f "$SRC_DIR/config/k6lab.properties" ] || [ -f "$SRC_DIR/config/env.conf" ]; } && is_under_home "$SRC_DIR"; then
  INSTALL_IN_HOME=1
fi

NEED_ROOT_FOR_PERMS=0
_cand_dir=""
if [ "$IN_PLACE" -eq 1 ]; then
  _cand_dir="$SRC_DIR"
elif [ -n "$TARGET_DIR" ]; then
  if [ -d "$TARGET_DIR" ]; then
    _cand_dir="$(cd "$TARGET_DIR" && pwd)"
  else
    _cand_dir="${TARGET_DIR%/}"
  fi
elif [ -f "$SRC_DIR/config/k6lab.properties" ] || [ -f "$SRC_DIR/config/env.conf" ]; then
  _cand_dir="$SRC_DIR"
elif [ -n "${HOME:-}" ]; then
  _cand_dir="${HOME%/}/k6-lab"
fi

if [ -e "$SRC_DIR/run" ] && [ ! -w "$SRC_DIR/run" ]; then
  NEED_ROOT_FOR_PERMS=1
elif [ -n "$TARGET_DIR" ] && [ -e "$TARGET_DIR" ] && [ ! -w "$TARGET_DIR" ]; then
  NEED_ROOT_FOR_PERMS=1
elif unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "$SRC_DIR" ||
     unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "${SRC_DIR}.prev"; then
  NEED_ROOT_FOR_PERMS=1
elif [ -n "$_cand_dir" ] && { unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "$_cand_dir" ||
     unit_matches_dir "/etc/systemd/system/$SERVICE_NAME.service" "${_cand_dir}.prev"; }; then
  NEED_ROOT_FOR_PERMS=1
fi

# Автоматическое повышение привилегий через sudo (не вызываем sudo -v для пользователей без прав sudo или при установке в $HOME без системного юнита)
if [ "$MY_UID" -ne 0 ] && [ "$FORCE_USER" -eq 0 ] && [ "${K6LAB_NO_SUDO:-0}" != "1" ] &&
   [ "${K6LAB_SUDO_TRIED:-0}" != "1" ] && command -v sudo >/dev/null 2>&1; then
  if [ "$FORCE_SUDO" -eq 1 ] || [ "$NEED_ROOT_FOR_PERMS" -eq 1 ] || [ "$INSTALL_IN_HOME" -eq 0 ]; then
    if LC_ALL=C sudo -n true >/dev/null 2>&1; then
      exec sudo K6LAB_SUDO_TRIED=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$0" "$@"
    elif [ -t 0 ] && [ -t 1 ] && { [ "$FORCE_SUDO" -eq 1 ] || user_has_sudo_group; }; then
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

is_writable_target() {
  _probe="$1"
  while [ ! -e "$_probe" ]; do
    _next="$(dirname "$_probe")"
    [ "$_next" = "$_probe" ] && break
    _probe="$_next"
  done
  [ -w "$_probe" ]
}

# Умный выбор каталога установки/обновления:
# 1) если архив распакован поверх уже настроенного каталога (есть config/k6lab.properties или config/env.conf) — обновляем прямо на месте ($SRC_DIR);
# 2) если уже существует системный /etc/systemd/system/k6-lab.service — обновляем его WorkingDirectory;
# 3) иначе для root/sudo -> /opt/k6-lab, для обычного пользователя без sudo -> ~/k6-lab.
if [ "$IN_PLACE" -eq 1 ]; then
  TARGET_DIR="$SRC_DIR"
elif [ -z "$TARGET_DIR" ]; then
  if [ -f "$SRC_DIR/config/k6lab.properties" ] || [ -f "$SRC_DIR/config/env.conf" ]; then
    TARGET_DIR="$SRC_DIR"
  elif [ "$IS_ROOT" -eq 1 ]; then
    _sys_wd=""
    if [ -f "/etc/systemd/system/$SERVICE_NAME.service" ]; then
      _sys_wd="$(sed -n 's/^WorkingDirectory=//p' "/etc/systemd/system/$SERVICE_NAME.service" 2>/dev/null | head -n 1 | tr -d '\r' | sed 's/^"//; s/"$//; s/%%/%/g')"
    fi
    if [ -n "$_sys_wd" ] && [ -d "$_sys_wd" ]; then
      TARGET_DIR="$_sys_wd"
    else
      TARGET_DIR="/opt/k6-lab"
    fi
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

# Определяем пользователя, от которого будет работать сервис при установке через sudo/root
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

echo "== Установка k6-lab"
if [ "$IS_ROOT" -eq 1 ]; then
  if [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
    echo "   Режим: системный (через sudo от $ORIG_USER, сервис работает от $EFF_SVC_USER)"
  else
    echo "   Режим: системный (root, сервис работает от $EFF_SVC_USER)"
  fi
else
  echo "   Режим: пользовательский (БЕЗ root / sudo, от пользователя $(id -un))"
fi
echo "   Каталог: $TARGET_ABS"

# 1. Временно убираем cron-автозапуск и останавливаем старые процессы k6-lab ТОЛЬКО целевого каталога
if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -Fq "$TARGET_ABS/ctl.sh"; then
    (crontab -l 2>/dev/null | filter_crontab_for_dir "$TARGET_ABS") | crontab - 2>/dev/null || true
  fi
  if [ "$IS_ROOT" -eq 1 ] && [ -n "$ORIG_USER" ] && [ "$ORIG_USER" != "root" ]; then
    if crontab -u "$ORIG_USER" -l 2>/dev/null | grep -Fq "$TARGET_ABS/ctl.sh"; then
      (crontab -u "$ORIG_USER" -l 2>/dev/null | filter_crontab_for_dir "$TARGET_ABS") | crontab -u "$ORIG_USER" - 2>/dev/null || true
    fi
  fi
fi

K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_TARGET_DIR="$TARGET_ABS" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$SRC_DIR/ctl.sh" stop-all
if [ "$SRC_DIR" != "$TARGET_ABS" ]; then
  K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" K6LAB_ORIG_USER="$ORIG_USER" K6LAB_ORIG_UID="$ORIG_UID" K6LAB_ORIG_HOME="$ORIG_HOME" "$SRC_DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
fi

if [ "$SRC_DIR" != "$TARGET_ABS" ]; then
  TARGET_PARENT="$(dirname "$TARGET_ABS")"
  CAN_SIBLING_SWAP=0
  if [ -w "$TARGET_PARENT" ] && { ! command -v mountpoint >/dev/null 2>&1 || ! mountpoint -q "$TARGET_ABS" 2>/dev/null; }; then
    CAN_SIBLING_SWAP=1
  fi
  if [ "$CAN_SIBLING_SWAP" -eq 1 ]; then
    NEW_DIR="${TARGET_ABS}.new"
    PREV_DIR="${TARGET_ABS}.prev"
    rm -rf "$NEW_DIR"
    mkdir -p "$NEW_DIR"
    cp -a "$SRC_DIR/." "$NEW_DIR/"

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
    rm -rf "$NEW_DIR/run"
    mv "$NEW_DIR" "$TARGET_ABS"
  else
    echo "== Безопасное обновление на месте в $TARGET_ABS (сохраняются config/, data/, logs/, run/)"
    mkdir -p "$TARGET_ABS"
    STAGE_DIR="$TARGET_ABS/.stage.new"
    rm -rf "$STAGE_DIR"
    mkdir -p "$STAGE_DIR"
    for _src_item in "$SRC_DIR"/*; do
      [ -e "$_src_item" ] || continue
      _base="$(basename "$_src_item")"
      case "$_base" in
        config|config.prev|data|logs|run|.stage.new) continue ;;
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
    rm -f "$TARGET_ABS/run/k6-lab.pid" "$TARGET_ABS/run/supervisor.pid" "$TARGET_ABS/run/watchdog.pid" "$TARGET_ABS/run/stopped" 2>/dev/null || true
  fi
else
  # НИКОГДА не удаляем ctl.lock
  rm -f "$TARGET_ABS/run/k6-lab.pid" "$TARGET_ABS/run/supervisor.pid" "$TARGET_ABS/run/watchdog.pid" "$TARGET_ABS/run/stopped" 2>/dev/null || true
fi

mkdir -p "$TARGET_ABS/config" "$TARGET_ABS/data" "$TARGET_ABS/logs" "$TARGET_ABS/run"
chmod +x "$TARGET_ABS"/*.sh 2>/dev/null || true
[ -d "$TARGET_ABS/jre/bin" ] && chmod +x "$TARGET_ABS/jre/bin/"* 2>/dev/null || true
find "$TARGET_ABS/dist" -type f \( -name "k6-agent" -o -name "k6" \) -exec chmod +x {} + 2>/dev/null || true

# Записываем env.conf в двойных кавычках с C-экранированием: формат совместим ОДНОВРЕМЕННО с systemd EnvironmentFile и с POSIX sh (. env.conf)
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

# Назначаем владельца каталога при установке через sudo, чтобы у пользователя не возникало Permission denied на run/ и логах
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
    "$TARGET_ABS/install-service.sh" --user --no-start
  elif [ "$IS_ROOT" -eq 1 ] && [ -n "$EFF_SVC_USER" ]; then
    "$TARGET_ABS/install-service.sh" --no-start "$EFF_SVC_USER"
  else
    "$TARGET_ABS/install-service.sh" --no-start
  fi
  echo
  echo "Готово (без запуска). Для старта выполните: $TARGET_ABS/ctl.sh start"
  exit 0
fi

if [ "$FORCE_USER" -eq 1 ]; then
  "$TARGET_ABS/install-service.sh" --user
elif [ "$IS_ROOT" -eq 1 ] && [ -n "$EFF_SVC_USER" ]; then
  "$TARGET_ABS/install-service.sh" "$EFF_SVC_USER"
else
  "$TARGET_ABS/install-service.sh"
fi

if [ "$NO_WAIT" -eq 0 ] && command -v curl >/dev/null 2>&1; then
  echo "== Ожидание готовности веб-интерфейса..."
  _ok=0
  _i=0
  while [ "$_i" -lt 45 ]; do
    if [ -f "$TARGET_ABS/config/k6lab.properties" ] || [ -n "${K6LAB_DB_URL:-}" ]; then
      if [ -n "$EFF_PORT" ] && [ "$EFF_PORT" != "0" ] && [ "$EFF_PORT" != "-1" ]; then
        if curl -fsS "http://127.0.0.1:$EFF_PORT/actuator/health" 2>/dev/null | grep -q '"UP"'; then
          _ok=1
          break
        fi
        if curl -kfsS "https://127.0.0.1:$EFF_PORT/actuator/health" 2>/dev/null | grep -q '"UP"'; then
          _ok=1
          break
        fi
      fi
      if [ "$EFF_HTTPS_ENABLED" != "false" ] && [ "$EFF_HTTPS_ENABLED" != "0" ] && [ -n "$EFF_HTTPS_PORT" ]; then
        if curl -kfsS "https://127.0.0.1:$EFF_HTTPS_PORT/actuator/health" 2>/dev/null | grep -q '"UP"'; then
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
    echo "✔ Веб-сервер отвечает"
  else
    echo "⚠ Сервер ещё запускается (проверьте лог: $TARGET_ABS/ctl.sh logs)"
  fi
fi

echo
echo "====================================================================="
echo " k6-lab установлен: $TARGET_ABS"
echo " Статус процесса:   $(K6LAB_NO_SUDO=1 K6LAB_SERVICE_NAME="$SERVICE_NAME" "$TARGET_ABS/ctl.sh" status || true)"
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
