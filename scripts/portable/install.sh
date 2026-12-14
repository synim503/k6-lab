#!/bin/sh
# Штатная установка или обновление портативной сборки k6-lab ОДНОЙ КОМАНДОЙ — с root/sudo или полностью БЕЗ sudo.
# Гарантированно останавливает прежние экземпляры (включая <каталог>.prev) перед запуском новой версии.
set -eu

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_DIR=""
FORCE_USER=0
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
Штатная установка / обновление k6-lab (работает с root/sudo и БЕЗ sudo/root):

  ./install.sh [параметры]

Параметры:
  --dir ПУТЬ           Каталог установки (по умолчанию: ~/k6-lab без root, /opt/k6-lab от root)
  --in-place           Установить прямо в текущем распакованном каталоге без копирования
  --user               Пользовательский режим без системного systemd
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

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) TARGET_DIR="$2"; shift 2 ;;
    --in-place) IN_PLACE=1; shift ;;
    --user) FORCE_USER=1; shift ;;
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

[ -f "$SRC_DIR/k6-lab-admin.jar" ] || {
  echo "✖ В каталоге $SRC_DIR не найден k6-lab-admin.jar. Запускайте install.sh из распакованного архива k6-lab." >&2
  exit 1
}
chmod +x "$SRC_DIR"/*.sh 2>/dev/null || true

IS_ROOT=0
[ "$(id -u)" -eq 0 ] && [ "$FORCE_USER" -eq 0 ] && IS_ROOT=1

is_writable_target() {
  _probe="$1"
  while [ ! -e "$_probe" ]; do
    _next="$(dirname "$_probe")"
    [ "$_next" = "$_probe" ] && break
    _probe="$_next"
  done
  [ -w "$_probe" ]
}

if [ "$IN_PLACE" -eq 1 ]; then
  TARGET_DIR="$SRC_DIR"
elif [ -z "$TARGET_DIR" ]; then
  if [ "$IS_ROOT" -eq 1 ]; then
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

mkdir -p "$(dirname "$TARGET_DIR")"
if [ -d "$TARGET_DIR" ]; then
  TARGET_ABS="$(cd "$TARGET_DIR" && pwd)"
else
  TARGET_ABS="$(cd "$(dirname "$TARGET_DIR")" && pwd)/$(basename "$TARGET_DIR")"
fi

echo "== Установка k6-lab"
if [ "$IS_ROOT" -eq 1 ]; then
  echo "   Режим: системный (root)"
else
  echo "   Режим: пользовательский (БЕЗ root / sudo, от пользователя $(id -un))"
fi
echo "   Каталог: $TARGET_ABS"

# ВАЖНО: Сначала временно убираем cron-автозапуск и останавливаем ВСЕ старые процессы k6-lab (и в $TARGET_ABS, и в .prev!)
# через НОВЫЙ ctl.sh из архива (в котором нет зависания на flock старой версии!).
if command -v crontab >/dev/null 2>&1; then
  if crontab -l 2>/dev/null | grep -Fq "k6-lab"; then
    (crontab -l 2>/dev/null | grep -Fv "# k6-lab-admin" | grep -Fv "/ctl.sh ensure" | grep -Fv "/ctl.sh start" || true) | crontab - 2>/dev/null || true
  fi
fi
"$SRC_DIR/ctl.sh" stop-all

if [ "$SRC_DIR" != "$TARGET_ABS" ]; then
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
    # Помечаем .prev остановленным и убираем PID/lock файлы внутри .prev, чтобы оттуда никогда ничего не поднималось
    rm -rf "$PREV_DIR/run" 2>/dev/null || true
    mkdir -p "$PREV_DIR/run" 2>/dev/null || true
    : > "$PREV_DIR/run/stopped" 2>/dev/null || true
    chmod -x "$PREV_DIR/ctl.sh" "$PREV_DIR/start.sh" 2>/dev/null || true
    echo "   Резервная копия данных сохранена в $PREV_DIR (запуск из .prev заблокирован)"
  fi
  rm -rf "$NEW_DIR/run"
  mv "$NEW_DIR" "$TARGET_ABS"
else
  rm -f "$TARGET_ABS/run/k6-lab.pid" "$TARGET_ABS/run/supervisor.pid" "$TARGET_ABS/run/watchdog.pid" "$TARGET_ABS/run/ctl.lock" 2>/dev/null || true
fi

mkdir -p "$TARGET_ABS/config" "$TARGET_ABS/data" "$TARGET_ABS/logs" "$TARGET_ABS/run"
chmod +x "$TARGET_ABS"/*.sh 2>/dev/null || true
[ -d "$TARGET_ABS/jre/bin" ] && chmod +x "$TARGET_ABS/jre/bin/"* 2>/dev/null || true
find "$TARGET_ABS/dist" -type f \( -name "k6-agent" -o -name "k6" \) -exec chmod +x {} + 2>/dev/null || true

ENV_FILE="$TARGET_ABS/config/env.conf"
set_env_var() {
  _k="$1"
  _v="$2"
  [ -n "$_v" ] || return 0
  touch "$ENV_FILE"
  chmod 600 "$ENV_FILE" 2>/dev/null || true
  _tmp="$ENV_FILE.tmp"
  grep -v "^${_k}=" "$ENV_FILE" > "$_tmp" 2>/dev/null || true
  printf "%s='%s'\n" "$_k" "$(printf '%s' "$_v" | sed "s/'/'\\\\''/g")" >> "$_tmp"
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

SVC_ARGS=""
[ "$FORCE_USER" -eq 1 ] && SVC_ARGS="--user"
if [ "$NO_START" -eq 1 ]; then
  if [ -n "$SVC_ARGS" ]; then
    "$TARGET_ABS/install-service.sh" --user --no-start
  else
    "$TARGET_ABS/install-service.sh" --no-start
  fi
  echo
  echo "Готово (без запуска). Для старта выполните: $TARGET_ABS/ctl.sh start"
  exit 0
fi

if [ -n "$SVC_ARGS" ]; then
  "$TARGET_ABS/install-service.sh" --user
else
  "$TARGET_ABS/install-service.sh"
fi

if [ "$NO_WAIT" -eq 0 ] && command -v curl >/dev/null 2>&1; then
  echo "== Ожидание готовности веб-интерфейса на порту $EFF_PORT..."
  _ok=0
  _i=0
  while [ "$_i" -lt 45 ]; do
    if [ -f "$TARGET_ABS/config/k6lab.properties" ] || [ -n "${K6LAB_DB_URL:-}" ]; then
      if curl -fsS "http://127.0.0.1:$EFF_PORT/actuator/health" 2>/dev/null | grep -q '"UP"'; then
        _ok=1
        break
      fi
    else
      _code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$EFF_PORT/" 2>/dev/null || echo 000)"
      if [ "$_code" = "200" ] || [ "$_code" = "302" ] || [ "$_code" = "303" ]; then
        _ok=1
        break
      fi
    fi
    sleep 1
    _i=$((_i + 1))
  done
  if [ "$_ok" -eq 1 ]; then
    echo "✔ Веб-сервер отвечает на порту $EFF_PORT"
  else
    echo "⚠ Сервер ещё запускается (проверьте лог: $TARGET_ABS/ctl.sh logs)"
  fi
fi

echo
echo "====================================================================="
echo " k6-lab установлен: $TARGET_ABS"
echo " Статус процесса:   $("$TARGET_ABS/ctl.sh" status || true)"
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
