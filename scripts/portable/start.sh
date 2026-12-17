#!/bin/sh
# k6-lab: запуск портативной версии в текущем терминале (или как ExecStart для systemd).
# Для фоновой штатной установки с автозапуском (в том числе без sudo) используйте ./install.sh или ./ctl.sh start.
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
rm -f "$DIR/run/stopped" 2>/dev/null || true
if [ -f "$DIR/config/env.conf" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$DIR/config/env.conf"
  set +a
fi
JAVA=java
[ -x "$DIR/jre/bin/java" ] && JAVA="$DIR/jre/bin/java"
FONT_PROP=""
if [ -d "$DIR/fonts" ]; then
  FONT_PROP="-Dsun.java2d.fontpath=$DIR/fonts"
  if [ -z "${FONTCONFIG_FILE:-}" ] && { [ ! -f /etc/fonts/fonts.conf ] || ! command -v fc-list >/dev/null 2>&1 || [ -z "$(fc-list 2>/dev/null | head -n 1)" ]; }; then
    _fc_dir="$DIR/run"
    if ! ( mkdir -p "$_fc_dir/fontconfig-cache" && rm -f "$_fc_dir/fonts.conf" && : > "$_fc_dir/fonts.conf" ) 2>/dev/null; then
      _fc_dir="${TMPDIR:-/tmp}/k6-lab-fontconfig-$(id -u)"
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
# shellcheck disable=SC2086
exec "$JAVA" -Djava.awt.headless=true ${FONT_PROP:+"$FONT_PROP"} ${JAVA_OPTS:--Xmx1g} -jar "$DIR/k6-lab-admin.jar"
