#!/usr/bin/env bash
# Чистая локальная сборка k6-lab БЕЗ git clone / fetch / pull / git-lfs.
# Работает как внутри уже склонированного каталога, так и из обычного распакованного архива исходников (.zip / .tar.gz).
#
# Использование:
#   bash scripts/build-only.sh                        # соберёт k6-lab-linux-amd64.tar.gz и k6-lab-admin.jar в текущий каталог
#   bash scripts/build-only.sh --out /data            # положит готовые артефакты в /data
#   bash scripts/build-only.sh --jar-only             # соберёт только k6-lab-admin.jar (Go и бинари k6/JRE не нужны, только JDK 17+)
#   bash scripts/build-only.sh --src /path/to/k6-lab  # путь к распакованным исходникам (по умолчанию определяется автоматически)
#   bash scripts/build-only.sh --online               # брать зависимости Maven из сети / ~/.m2 вместо vendor/maven
#   bash scripts/build-only.sh --offline              # строгий офлайн-режим Maven (-o, только vendor/maven или локальный ~/.m2)
#   bash scripts/build-only.sh --rebuild-ui           # пересобрать фронтенд через npm (по умолчанию берётся уже собранный static/app)
#   bash scripts/build-only.sh --installed /data/k6-lab # взять бинари k6/xk6/JRE из уже установленной версии, если vendor/* не скачаны
set -euo pipefail

OUT_DIR="$(pwd)"
SRC_DIR=""
INSTALLED_DIR=""
JAR_ONLY=0
ONLINE=0
OFFLINE=0
REBUILD_UI=0
APP_BUILD_OVERRIDE=""
K6_VERSION="v1.7.1"

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT_DIR="$2"; shift 2 ;;
    --src|--work-dir) SRC_DIR="$2"; shift 2 ;;
    --installed) INSTALLED_DIR="$2"; shift 2 ;;
    --jar-only) JAR_ONLY=1; shift ;;
    --online) ONLINE=1; shift ;;
    --offline) OFFLINE=1; shift ;;
    --rebuild-ui) REBUILD_UI=1; shift ;;
    --version) APP_BUILD_OVERRIDE="$2"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "Неизвестный аргумент: $1 (см. --help)" >&2; exit 2 ;;
  esac
done

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -z "$SRC_DIR" ]; then
  if [ -f "./pom.xml" ] && [ -d "./admin-server" ]; then
    SRC_DIR="$(pwd)"
  elif [ -f "$SCRIPT_DIR/../pom.xml" ] && [ -d "$SCRIPT_DIR/../admin-server" ]; then
    SRC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
  else
    echo "✖ Не найден pom.xml. Запустите скрипт из каталога проекта или укажите --src /путь/к/исходникам" >&2
    exit 1
  fi
fi
SRC_DIR="$(cd "$SRC_DIR" && pwd)"
cd "$SRC_DIR"

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "✖ Не найден $1: $2" >&2
    exit 1
  fi
}

is_real_binary() {
  [ -f "$1" ] && [ "$(wc -c < "$1")" -ge 1000000 ]
}

need javac "установите JDK 17+ (нужен компилятор javac)"
JAVA_VER="$(javac -version 2>&1 | sed -n 's/.* \([0-9][0-9]*\).*/\1/p' | head -n1)"
if [ -n "$JAVA_VER" ] && [ "$JAVA_VER" -lt 17 ]; then
  echo "✖ Найдена JDK $JAVA_VER, требуется JDK 17 или новее" >&2
  exit 1
fi

# Определяем метку версии полностью локально (без обращения к сети)
POM_VERSION="$(awk '/<artifactId>k6-lab<\/artifactId>/{f=1} f && /<version>/{gsub(/.*<version>|<\/version>.*/,""); print; exit}' pom.xml)"
POM_VERSION="${POM_VERSION:-0.1.0}"
if [ -n "$APP_BUILD_OVERRIDE" ]; then
  APP_BUILD="$APP_BUILD_OVERRIDE"
elif [ -d .git ] && command -v git >/dev/null 2>&1; then
  APP_BUILD="$(git describe --tags --always 2>/dev/null || echo "$POM_VERSION")"
else
  APP_BUILD="$POM_VERSION"
fi

# ---------------------------------------------------------------- 1. Фронтенд (по умолчанию уже собран в static/app)
if [ "$REBUILD_UI" -eq 1 ]; then
  need npm "для --rebuild-ui нужен Node.js и npm"
  echo "== Пересборка React SPA (frontend -> static/app/)"
  (cd frontend && npm run build)
elif [ ! -f admin-server/src/main/resources/static/app/index.html ]; then
  if [ -d frontend/node_modules ] && command -v npm >/dev/null 2>&1; then
    echo "== Сборка React SPA (frontend -> static/app/)"
    (cd frontend && npm run build)
  else
    echo "✖ Не найден собранный фронтенд admin-server/src/main/resources/static/app/index.html" >&2
    exit 1
  fi
fi

# ---------------------------------------------------------------- 2. Подготовка команды Maven (vendor/maven -> .m2-vendor -> mvn -> ./mvnw)
setup_maven() {
  local vm_zip="vendor/maven/apache-maven-3.9.11-bin.zip"
  local vm_repo="vendor/maven/m2-repo.tar.gz"

  if [ "$ONLINE" -eq 0 ]; then
    if [ -f .tools/apache-maven-3.9.11/bin/mvn ] && [ -f .m2-vendor/.ready ]; then
      echo "== Используется готовый офлайн-репозиторий .m2-vendor"
      local host_pwd
      host_pwd="$(pwd -W 2>/dev/null || pwd)"
      [ -f .m2-vendor/empty-settings.xml ] || printf '<settings/>\n' > .m2-vendor/empty-settings.xml
      MVN=(bash .tools/apache-maven-3.9.11/bin/mvn -o -Dmaven.legacyLocalRepo=true -s "$host_pwd/.m2-vendor/empty-settings.xml" "-Dmaven.repo.local=$host_pwd/.m2-vendor")
      return
    fi

    if is_real_binary "$vm_repo" && is_real_binary "$vm_zip"; then
      echo "== Распаковка офлайн Maven из vendor/maven (без интернета)"
      if [ ! -f .tools/apache-maven-3.9.11/bin/mvn ]; then
        mkdir -p .tools && (cd .tools && jar xf "../$vm_zip")
      fi
      if [ ! -f .m2-vendor/.ready ]; then
        rm -rf .m2-vendor
        mkdir -p .m2-vendor && tar -xzf "$vm_repo" -C .m2-vendor
        find .m2-vendor \( -name "_remote.repositories" -o -name "resolver-status.properties" \) -delete 2>/dev/null || true
        while IFS= read -r -d '' f; do
          dir="${f%/*}"
          [ -f "$dir/maven-metadata-central.xml" ] || cp "$f" "$dir/maven-metadata-central.xml"
          [ -f "$dir/maven-metadata-local.xml" ] || cp "$f" "$dir/maven-metadata-local.xml"
        done < <(find .m2-vendor -name "maven-metadata-central-https.xml" -print0 2>/dev/null)
        printf '<settings/>\n' > .m2-vendor/empty-settings.xml
        touch .m2-vendor/.ready
      fi
      [ -f .m2-vendor/empty-settings.xml ] || printf '<settings/>\n' > .m2-vendor/empty-settings.xml
      local host_pwd
      host_pwd="$(pwd -W 2>/dev/null || pwd)"
      MVN=(bash .tools/apache-maven-3.9.11/bin/mvn -o -Dmaven.legacyLocalRepo=true -s "$host_pwd/.m2-vendor/empty-settings.xml" "-Dmaven.repo.local=$host_pwd/.m2-vendor")
      return
    fi
  fi

  chmod +x mvnw 2>/dev/null || true
  if command -v mvn >/dev/null 2>&1; then
    MVN=(mvn)
  else
    MVN=(./mvnw)
  fi
  if [ "$OFFLINE" -eq 1 ]; then
    MVN+=(-o)
  fi
}

MVN=()
setup_maven

# ---------------------------------------------------------------- 3. Проверка возможности полной сборки (Go + бинари k6/JRE)
TMP_WORK=""
cleanup_tmp() {
  if [ -n "$TMP_WORK" ] && [ -d "$TMP_WORK" ]; then
    rm -rf "$TMP_WORK" 2>/dev/null || true
  fi
}
trap cleanup_tmp EXIT

K6_DIR="vendor/k6"
XK6_DIR="vendor/xk6"
JRE_DIR="vendor/jre"

if [ "$JAR_ONLY" -eq 0 ]; then
  if ! command -v go >/dev/null 2>&1; then
    echo "⚠ Go не найден — переключаюсь в режим --jar-only (соберу k6-lab-admin.jar)."
    JAR_ONLY=1
  elif ! is_real_binary "$K6_DIR/k6-linux-amd64"; then
    # Пробуем подхватить бинари k6/xk6/JRE из уже установленной на сервере копии (/data/k6-lab или /opt/k6-lab),
    # если исходники скачаны обычным ZIP-архивом без Git LFS.
    CANDIDATES=()
    [ -n "$INSTALLED_DIR" ] && CANDIDATES+=("$INSTALLED_DIR")
    CANDIDATES+=("/data/k6-lab" "/opt/k6-lab")
    FOUND_INST=""
    for c in "${CANDIDATES[@]}"; do
      if is_real_binary "$c/dist/k6/linux-amd64/k6"; then
        FOUND_INST="$c"
        break
      fi
    done

    if [ -n "$FOUND_INST" ]; then
      echo "== Бинари vendor/k6 не скачаны (LFS), беру готовые k6/xk6/JRE из $FOUND_INST"
      TMP_WORK="$(mktemp -d)"
      K6_DIR="$TMP_WORK/k6"
      XK6_DIR="$TMP_WORK/xk6"
      mkdir -p "$K6_DIR" "$XK6_DIR"
      cp "$FOUND_INST/dist/k6/linux-amd64/k6" "$K6_DIR/k6-linux-amd64"
      if is_real_binary "$FOUND_INST/dist/k6/linux-arm64/k6"; then
        cp "$FOUND_INST/dist/k6/linux-arm64/k6" "$K6_DIR/k6-linux-arm64"
      fi
      if is_real_binary "$FOUND_INST/dist/xk6/full/linux-amd64/k6"; then
        cp "$FOUND_INST/dist/xk6/full/linux-amd64/k6" "$XK6_DIR/xk6-linux-amd64"
      fi
      if is_real_binary "$FOUND_INST/dist/xk6/full/linux-arm64/k6"; then
        cp "$FOUND_INST/dist/xk6/full/linux-arm64/k6" "$XK6_DIR/xk6-linux-arm64"
      fi
      if ! is_real_binary "$JRE_DIR/temurin-jre17-linux-amd64.tar.gz" && [ -d "$FOUND_INST/jre/bin" ]; then
        JRE_DIR="$TMP_WORK/jre"
        mkdir -p "$JRE_DIR"
        tar -czf "$JRE_DIR/temurin-jre17-linux-amd64.tar.gz" -C "$FOUND_INST" jre
      fi
    else
      echo "⚠ Бинари vendor/k6 отсутствуют (заглушки Git LFS), а установленный k6-lab не найден — переключаюсь в режим --jar-only."
      echo "  (Если k6-lab установлен в нестандартном пути, укажите --installed /путь/к/k6-lab)"
      JAR_ONLY=1
    fi
  fi
fi

# ---------------------------------------------------------------- 4. Сборка JAR админки
echo "== Сборка k6-lab-admin.jar (версия сборки: $APP_BUILD)"
"${MVN[@]}" -q -DskipTests "-Dapp.build=$APP_BUILD" -pl admin-server -am package

copy_if_different() {
  local src="$1"
  local dst="$2"
  local src_abs dst_abs
  src_abs="$(cd "$(dirname "$src")" && pwd)/$(basename "$src")"
  dst_abs="$(cd "$(dirname "$dst")" && pwd)/$(basename "$dst")"
  if [ "$src_abs" != "$dst_abs" ]; then
    cp -f "$src" "$dst"
  fi
}

if [ "$JAR_ONLY" -eq 1 ]; then
  copy_if_different "admin-server/target/k6-lab-admin.jar" "$OUT_DIR/k6-lab-admin.jar"
  echo
  echo "Готово: $OUT_DIR/k6-lab-admin.jar"
  command -v sha256sum >/dev/null 2>&1 && sha256sum "$OUT_DIR/k6-lab-admin.jar" || true
  echo "Для быстрого обновления замените k6-lab-admin.jar в каталоге установки и перезапустите сервис."
  exit 0
fi

# ---------------------------------------------------------------- 5. Сборка Go-агента и упаковка полного портативного архива
OUT="portable/k6-lab"
DIST="$OUT/dist"
rm -rf portable
mkdir -p "$DIST/agent/linux-amd64" "$DIST/agent/linux-arm64" "$DIST/k6/linux-amd64" "$DIST/k6/linux-arm64"
cp "admin-server/target/k6-lab-admin.jar" "$OUT/"

echo "== Сборка Go-агента (статический бинарь из agent-go/vendor)"
GIT_ID="local"
if [ -d .git ] && command -v git >/dev/null 2>&1; then
  GIT_ID="$(git rev-parse --short HEAD 2>/dev/null || echo local)"
fi
AGENT_VERSION="${POM_VERSION}+${GIT_ID}"

ARCHES=(amd64)
if is_real_binary "$K6_DIR/k6-linux-arm64"; then
  ARCHES+=(arm64)
fi

for arch in "${ARCHES[@]}"; do
  (cd agent-go && GOFLAGS=-mod=vendor GOOS=linux GOARCH="$arch" CGO_ENABLED=0 go build -trimpath \
     -ldflags "-s -w -X main.version=$AGENT_VERSION" -o "../$DIST/agent/linux-$arch/k6-agent" .)
  cp "$K6_DIR/k6-linux-$arch" "$DIST/k6/linux-$arch/k6"
  if is_real_binary "$XK6_DIR/xk6-linux-$arch"; then
    mkdir -p "$DIST/xk6/full/linux-$arch"
    cp "$XK6_DIR/xk6-linux-$arch" "$DIST/xk6/full/linux-$arch/k6"
  elif [ -f "$XK6_DIR/xk6-linux-$arch" ]; then
    echo "  ⚠ $XK6_DIR/xk6-linux-$arch - заглушка Git LFS (< 1 МБ), пропускаю"
  fi
done

cp scripts/portable/install.sh scripts/portable/ctl.sh \
   scripts/portable/upgrade.sh scripts/portable/upgrade.bat \
   scripts/portable/start.sh scripts/portable/start.bat \
   scripts/portable/install-service.sh scripts/portable/uninstall-service.sh \
   scripts/portable/install-service.bat scripts/portable/uninstall-service.bat \
   scripts/portable/README-PORTABLE.txt "$OUT/"
chmod +x "$OUT/"*.sh 2>/dev/null || true

K6_NUM="${K6_VERSION#v}"
echo "== Упаковка архива"
for jre_arch in amd64 arm64; do
  jre_cand="$JRE_DIR/temurin-jre17-linux-$jre_arch.tar.gz"
  if [ -f "$jre_cand" ] && ! is_real_binary "$jre_cand"; then
    echo "  ⚠ $jre_cand - заглушка Git LFS (< 1 МБ), полная сборка с JRE для $jre_arch будет пропущена"
  fi
done
if is_real_binary "$JRE_DIR/temurin-jre17-linux-amd64.tar.gz" || is_real_binary "$JRE_DIR/temurin-jre17-linux-arm64.tar.gz"; then
  JRE_ABS="$(cd "$JRE_DIR" && (pwd -W 2>/dev/null || pwd))"
  (cd agent-go && GOFLAGS=-mod=vendor go run ./tools/pack "../portable" "$K6_NUM" "$AGENT_VERSION" "$JRE_ABS")
else
  (cd agent-go && GOFLAGS=-mod=vendor go run ./tools/pack "../portable" "$K6_NUM" "$AGENT_VERSION")
fi

copy_if_different "portable/k6-lab/k6-lab-admin.jar" "$OUT_DIR/k6-lab-admin.jar"
if [ -f "portable/k6-lab-linux-amd64-slim.tar.gz" ]; then
  copy_if_different "portable/k6-lab-linux-amd64-slim.tar.gz" "$OUT_DIR/k6-lab-linux-amd64-slim.tar.gz"
fi
if [ -f "portable/k6-lab-linux-amd64.tar.gz" ]; then
  copy_if_different "portable/k6-lab-linux-amd64.tar.gz" "$OUT_DIR/k6-lab-linux-amd64.tar.gz"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum k6-lab-linux-amd64*.tar.gz > SHA256SUMS)
  fi
  echo
  echo "Готово:"
  ls -lh "$OUT_DIR"/k6-lab-linux-amd64*.tar.gz "$OUT_DIR/k6-lab-admin.jar"
  [ -f "$OUT_DIR/SHA256SUMS" ] && cat "$OUT_DIR/SHA256SUMS"
else
  copy_if_different "portable/k6-lab-portable.zip" "$OUT_DIR/k6-lab-portable.zip"
  echo
  echo "Готово (без встроенной JRE, т.к. архив JRE не найден):"
  ls -lh "$OUT_DIR"/k6-lab-* "$OUT_DIR/k6-lab-admin.jar"
fi
