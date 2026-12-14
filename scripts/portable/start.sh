#!/bin/sh
# k6-lab: запуск портативной версии в текущем терминале (или как ExecStart для systemd).
# Для фоновой штатной установки с автозапуском (в том числе без sudo) используйте ./install.sh или ./ctl.sh start.
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
if [ -f "$DIR/config/env.conf" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$DIR/config/env.conf"
  set +a
fi
JAVA=java
[ -x "$DIR/jre/bin/java" ] && JAVA="$DIR/jre/bin/java"
# shellcheck disable=SC2086
exec "$JAVA" -Djava.awt.headless=true ${JAVA_OPTS:--Xmx1g} -jar "$DIR/k6-lab-admin.jar"
