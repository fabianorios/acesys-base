#!/usr/bin/env bash
# Wine + MinGit: update.bat staged (bootstrap) + dirty tracked file, full run (not dry-run).
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WINEPREFIX="${WINEPREFIX:-$HOME/.wine-acesys}"
export WINEPREFIX WINEDEBUG=-all
MINGIT="C:\\MinGit\\cmd"
STUBS="C:\\acesys-stubs"
TMP="$(mktemp -d /tmp/acesys-stash-wine.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

to_z() { echo "Z:$(echo "$1" | sed 's|/|\\|g')"; }

echo "TMP=$TMP"

mkdir -p "$WINEPREFIX/drive_c/acesys-stubs"
printf '@echo off\r\nexit /b 0\r\n' > "$WINEPREFIX/drive_c/acesys-stubs/node.cmd"
printf '@echo off\r\nexit /b 0\r\n' > "$WINEPREFIX/drive_c/acesys-stubs/npm.cmd"

git init -b main "$TMP/upstream" >/dev/null
(
  cd "$TMP/upstream"
  cp "$PROJECT_DIR/package.json" .
  cp "$PROJECT_DIR/package-lock.json" . 2>/dev/null || true
  echo "# fixture" > README.md
  git add package.json README.md
  [ -f package-lock.json ] && git add package-lock.json
  git -c user.email=test@example.com -c user.name=test commit -m "base without update.bat" >/dev/null
)
OLD="$(git -C "$TMP/upstream" rev-parse HEAD)"

(
  cd "$TMP/upstream"
  echo "fixture-advance" >> README.md
  git add README.md
  git -c user.email=test@example.com -c user.name=test commit -m "fixture: advance main" >/dev/null
)
NEW="$(git -C "$TMP/upstream" rev-parse HEAD)"
echo "OLD=$OLD NEW=$NEW"

git clone "$TMP/upstream" "$TMP/client" >/dev/null
(
  cd "$TMP/client"
  git checkout -B main "$OLD" >/dev/null
  git reset --hard "$OLD" >/dev/null
  git remote set-url origin "$(to_z "$TMP/upstream")"
  cp "$PROJECT_DIR/update.bat" ./update.bat
  python3 -c "from pathlib import Path; p=Path('update.bat'); p.write_bytes(p.read_text().replace('\r\n','\n').replace('\n','\r\n').encode())"
  git add update.bat
  echo "local-dirty-line" >> README.md
  mkdir -p logs .agent-serve
  echo "LOCAL_ONLY=1" > .env
  echo "keep" > logs/keep.txt
  echo "state" > .agent-serve/state.txt
  echo "--- pre status ---"
  git status --short
  git diff --cached --name-only | grep -q '^update.bat$'
  test -f update.bat
)

CLIENT_WIN="$(to_z "$TMP/client")"
OUT="$TMP/wine-out.txt"
echo "CLIENT_WIN=$CLIENT_WIN"

set +e
wine cmd /c "set PATH=$MINGIT;$STUBS;%PATH% && set HOME=C:\\users\\ubuntu && cd /d $CLIENT_WIN && update.bat" >"$OUT" 2>&1
RC=$?
set -e

echo "----- wine output -----"
cat "$OUT"
echo "----- end output rc=$RC -----"

fail() { echo "FAIL: $*"; exit 1; }

grep -q "Branch atual:" "$OUT" || fail "no branch line"
grep -qi "stash" "$OUT" || fail "no stash activity"
grep -qi "foi inesperado" "$OUT" && fail "cmd parse error"
grep -E -qi "arquivo em lotes|batch file" "$OUT" && fail "batch file disappeared mid-run"
grep -q "OK\." "$OUT" || fail "did not reach OK"
grep -q "nao foi possivel ler git log" "$OUT" && fail "git log unreadable"
test -f "$TMP/client/update.bat" || fail "update.bat missing after run"
grep -q "LOCAL_ONLY=1" "$TMP/client/.env" || fail ".env clobbered"
test -f "$TMP/client/logs/keep.txt" || fail "logs clobbered"

if ! git -C "$TMP/client" stash list | grep -qi acesys-update; then
  fail "named acesys-update stash missing"
fi
echo "stash:"
git -C "$TMP/client" stash list
git -C "$TMP/client" stash show --stat | head -20

if grep -q "local-dirty-line" "$TMP/client/README.md"; then
  fail "dirty README line still in working tree"
fi

HEAD_NOW="$(git -C "$TMP/client" rev-parse HEAD)"
echo "HEAD_NOW=$HEAD_NOW expected=$NEW"
test "$HEAD_NOW" = "$NEW" || fail "HEAD not fast-forwarded to NEW"
test "$RC" -eq 0 || fail "exit code $RC"

echo "PASS: wine stash+bootstrap case"
