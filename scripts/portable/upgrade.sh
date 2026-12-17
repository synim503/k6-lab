#!/bin/sh
# k6-lab: перенос настроек и данных из прежней установки в новую (при переустановке из нового архива).
# Админка хранит в своём каталоге: config/ (подключение к PostgreSQL и КЛЮЧ ШИФРОВАНИЯ секретов), data/ (файлы версий
# скриптов, архивы запусков) и logs/. Если их не перенести, записи о скриптах в базе останутся, а файлов не будет.
#
#   ./upgrade.sh /путь/к/старому/k6-lab
set -eu
OLD="${1:-}"
[ -n "$OLD" ] || { echo "Использование: $0 /путь/к/старому/k6-lab"; exit 2; }
[ -d "$OLD" ] || { echo "Каталог $OLD не найден"; exit 2; }
OLD="$(cd "$OLD" && pwd)"
cd "$(dirname "$0")"
NEW="$(pwd)"
[ "$OLD" != "$NEW" ] || { echo "Старая и новая установки - один каталог, переносить нечего"; exit 0; }
if [ -x "$OLD/ctl.sh" ]; then
  "$OLD/ctl.sh" stop-all || true
elif [ -f "$OLD/ctl.sh" ]; then
  sh "$OLD/ctl.sh" stop-all || true
fi
if [ -f "$NEW/config/k6lab.properties" ] && [ -d "$OLD/config" ]; then
  BAK="config.bak.$(date +%Y%m%d%H%M%S)"
  cp -a "$NEW/config" "$NEW/$BAK"
  echo "Внимание: существующий config/ сохранён в $BAK/"
fi
for d in config data logs; do
  if [ -d "$OLD/$d" ]; then
    mkdir -p "$d"
    cp -a "$OLD/$d/." "$d/"
    echo "Перенесено: $d/"
  else
    echo "В $OLD нет $d/ - пропускаем"
  fi
done
echo "Готово. Прежний экземпляр остановлен; запустите ./install.sh --in-place или ./ctl.sh start в этом каталоге."
