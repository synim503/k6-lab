#!/bin/sh
# Регистрирует автозапуск и запускает ровно ОДИН экземпляр k6-lab (работает КАК от root/sudo, ТАК И БЕЗ sudo).
# Использование:
#   ./install-service.sh                  # без root -> systemd --user / cron / watchdog; от root -> системный systemd
#   sudo ./install-service.sh [юзер]      # системный сервис /etc/systemd/system/k6-lab.service
#   ./install-service.sh --user           # принудительно пользовательский режим
set -eu

DIR="$(cd "$(dirname "$0")" && pwd)"
FORCE_USER=0
NO_START=0
RUN_USER=""

while [ $# -gt 0 ]; do
  case "$1" in
    --user) FORCE_USER=1; shift ;;
    --no-start) NO_START=1; shift ;;
    -h|--help)
      echo "Использование: $0 [--user] [--no-start] [пользователь_для_root]"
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

mkdir -p "$DIR/config" "$DIR/data" "$DIR/logs" "$DIR/run"
chmod +x "$DIR"/*.sh 2>/dev/null || true

JAVA_BIN="$(command -v java 2>/dev/null || true)"
[ -x "$DIR/jre/bin/java" ] && JAVA_BIN="$DIR/jre/bin/java"
[ -n "$JAVA_BIN" ] || {
  echo "✖ Не найдена Java 17+ (положите JRE в $DIR/jre или установите java)" >&2
  exit 1
}

CRON_MARK="# k6-lab-admin"

clear_cron_watchdog() {
  command -v crontab >/dev/null 2>&1 || return 0
  if crontab -l 2>/dev/null | grep -Fq "k6-lab"; then
    (crontab -l 2>/dev/null | grep -Fv "# k6-lab-admin" | grep -Fv "/ctl.sh ensure" | grep -Fv "/ctl.sh start" || true) | crontab - 2>/dev/null || true
  fi
}

install_cron_watchdog() {
  command -v crontab >/dev/null 2>&1 || return 1
  _cur="$(crontab -l 2>/dev/null || true)"
  _filtered="$(printf '%s\n' "$_cur" | grep -Fv "# k6-lab-admin" | grep -Fv "/ctl.sh ensure" | grep -Fv "/ctl.sh start" || true)"
  {
    [ -n "$_filtered" ] && printf '%s\n' "$_filtered"
    printf '@reboot "%s/ctl.sh" start %s\n' "$DIR" "$CRON_MARK"
    printf '* * * * * "%s/ctl.sh" ensure %s\n' "$DIR" "$CRON_MARK"
  } | crontab - 2>/dev/null
}

# 1. Системный режим (от root без --user, если есть systemd)
if [ "$(id -u)" -eq 0 ] && [ "$FORCE_USER" -eq 0 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  clear_cron_watchdog
  if [ -z "$RUN_USER" ]; then
    RUN_USER="$(stat -c %U "$DIR" 2>/dev/null || id -un)"
    [ -n "$RUN_USER" ] || RUN_USER="root"
  fi
  cat > /etc/systemd/system/k6-lab.service <<UNIT
[Unit]
Description=k6-lab admin
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$DIR
EnvironmentFile=-$DIR/config/env.conf
ExecStart=$DIR/start.sh
Restart=always
RestartSec=5
SuccessExitStatus=143
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  if [ "$NO_START" -eq 1 ]; then
    systemctl enable k6-lab
    echo "✔ Системный сервис k6-lab зарегистрирован (автозапуск включён)."
  else
    "$DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
    rm -f "$DIR/run/stopped"
    systemctl enable k6-lab
    systemctl restart k6-lab
    echo "✔ Системный сервис k6-lab запущен (systemd). Логи: journalctl -u k6-lab -f"
  fi
  exit 0
fi

# 2. Беспривилегированный режим (БЕЗ sudo / root)
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
fi

LINGER_YES=0
if command -v loginctl >/dev/null 2>&1; then
  if loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -q "Linger=yes"; then
    LINGER_YES=1
  fi
fi

if [ "$(id -u)" -ne 0 ] && [ "$LINGER_YES" -eq 1 ] && command -v systemctl >/dev/null 2>&1 &&
   systemctl --user show-environment >/dev/null 2>&1; then
  # При активном systemd --user убираем crontab, чтобы НЕ запускать второй процесс параллельно!
  clear_cron_watchdog
  UNIT_DIR="${HOME}/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/k6-lab.service" <<UNIT
[Unit]
Description=k6-lab admin (user)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$DIR
EnvironmentFile=-$DIR/config/env.conf
ExecStart=$DIR/start.sh
Restart=always
RestartSec=5
SuccessExitStatus=143
LimitNOFILE=65536

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  if [ "$NO_START" -eq 1 ]; then
    systemctl --user enable k6-lab
    echo "✔ Пользовательский сервис k6-lab зарегистрирован (systemd --user)."
  else
    "$DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
    rm -f "$DIR/run/stopped"
    systemctl --user enable k6-lab
    systemctl --user restart k6-lab
    echo "✔ Сервис k6-lab запущен без sudo через systemd --user. Логи: $DIR/ctl.sh logs"
  fi
  exit 0
fi

# Если linger выключен, удаляем старый юнит systemd --user (чтобы не было двух способов запуска сразу)
if [ -n "${HOME:-}" ] && [ -f "$HOME/.config/systemd/user/k6-lab.service" ]; then
  systemctl --user disable --now k6-lab 2>/dev/null || true
  rm -f "$HOME/.config/systemd/user/k6-lab.service"
  systemctl --user daemon-reload 2>/dev/null || true
fi

# 3. Автозапуск через crontab (@reboot + минутный ensure) — один чистый процесс java без лишнего shell-демона
if install_cron_watchdog; then
  if [ "$NO_START" -eq 1 ]; then
    echo "✔ Автозапуск k6-lab зарегистрирован без sudo через crontab (@reboot + минутный ensure)."
  else
    "$DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
    "$DIR/ctl.sh" start
    echo "✔ k6-lab запущен без sudo (один процесс java + автозапуск через crontab)."
  fi
  exit 0
fi

# 4. Изолированный хост без systemd --user linger и без доступа к crontab (cron.deny)
if [ "$NO_START" -eq 1 ]; then
  echo "✔ Подготовлен автономный контроллер $DIR/ctl.sh."
else
  "$DIR/ctl.sh" stop-all >/dev/null 2>&1 || true
  "$DIR/ctl.sh" start-watchdog
  echo "✔ k6-lab запущен без sudo под управлением watchdog ($DIR/ctl.sh)."
  echo "  Примечание: на этом хосте выключены linger и crontab, поэтому после перезагрузки ОС запустите: $DIR/ctl.sh start-watchdog"
fi
