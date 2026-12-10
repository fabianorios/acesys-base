#!/usr/bin/env bash
# Simula a logica git de update.bat em clones temporarios (Linux CI / smoke).
# Nao executa .bat; valida fetch / stash / ff-only / merge / conflito / abort.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/acesys-update-flow.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

pass=0
fail=0
assert() {
  local name="$1"
  shift
  if "$@"; then
    echo "PASS: $name"
    pass=$((pass + 1))
  else
    echo "FAIL: $name"
    fail=$((fail + 1))
  fi
}

echo "TMP=$TMP"
echo "Creating bare upstream from current repo..."

# Bare remote mirroring current origin/main tip + a "future" main commit we can pull.
git clone --bare "$REPO" "$TMP/upstream.git" >/dev/null 2>&1
# Work from a throwaway clone of bare to push fixture commits
git clone "$TMP/upstream.git" "$TMP/seed" >/dev/null 2>&1
(
  cd "$TMP/seed"
  git checkout -B main
  # Ensure PR#1 branch exists on upstream for non-main scenario
  if git ls-remote --heads "$REPO" "cursor/acesys-windows-service-6bea" | grep -q .; then
    git fetch "$REPO" "cursor/acesys-windows-service-6bea:cursor/acesys-windows-service-6bea" >/dev/null 2>&1 || true
  fi
  echo "fixture-$(date +%s)" >> README.md
  git add README.md
  git -c user.email=test@example.com -c user.name=test commit -m "fixture: advance main for update test" >/dev/null
  git push origin main >/dev/null
)

OLD_MAIN="$(git -C "$TMP/seed" rev-parse HEAD~1)"
NEW_MAIN="$(git -C "$TMP/seed" rev-parse HEAD)"
echo "OLD_MAIN=$OLD_MAIN"
echo "NEW_MAIN=$NEW_MAIN"

# --- Case 1: clone on main behind upstream ---
echo
echo "== Case 1: main atrasado + ff-only =="
git clone "$TMP/upstream.git" "$TMP/c1" >/dev/null 2>&1
(
  cd "$TMP/c1"
  git checkout -B main "$OLD_MAIN" >/dev/null
  git reset --hard "$OLD_MAIN" >/dev/null
  # simulate update.bat on main
  git fetch origin
  git stash push -m "should-be-noop" >/dev/null 2>&1 || true
  git pull --ff-only origin main
  test "$(git rev-parse HEAD)" = "$NEW_MAIN"
)
assert "main atrasado faz ff-only ate tip" true

# --- Case 2: clone on PR#1-like branch, merge origin/main ---
echo
echo "== Case 2: branch != main, merge origin/main =="
git clone "$TMP/upstream.git" "$TMP/c2" >/dev/null 2>&1
(
  cd "$TMP/c2"
  git checkout -B cursor/acesys-windows-service-6bea "$OLD_MAIN" >/dev/null
  echo "local-branch-only" > local-feature.txt
  git add local-feature.txt
  git -c user.email=test@example.com -c user.name=test commit -m "local feature on PR branch" >/dev/null
  git fetch origin
  # tracked dirty? none
  git merge origin/main -m "merge origin/main"
  test "$(git merge-base --is-ancestor origin/main HEAD && echo yes)" = "yes"
  test -f local-feature.txt
)
assert "branch PR mergeia origin/main sem perder commit local" true

# --- Case 3: local tracked edits -> stash, then pull ---
echo
echo "== Case 3: alteracoes locais rastreadas -> stash =="
git clone "$TMP/upstream.git" "$TMP/c3" >/dev/null 2>&1
(
  cd "$TMP/c3"
  git checkout -B main "$OLD_MAIN" >/dev/null
  echo "my local edit" >> README.md
  # ignored paths must survive untouched
  mkdir -p logs .agent-serve
  echo "LOCAL_ONLY=1" > .env
  echo "keep-log" > logs/keep.txt
  echo "serve-state" > .agent-serve/state.txt
  git fetch origin
  dirty=0
  git diff --quiet || dirty=1
  test "$dirty" = "1"
  git stash push -m "acesys-update auto test"
  test -f .env
  test -f logs/keep.txt
  test -f .agent-serve/state.txt
  git pull --ff-only origin main
  test "$(git rev-parse HEAD)" = "$NEW_MAIN"
  git stash list | grep -q "acesys-update auto test"
  # .env still present and unchanged
  grep -q "LOCAL_ONLY=1" .env
)
assert "stash + pull preserva .env/logs/.agent-serve" true

# --- Case 4: conflict -> merge --abort, nothing lost ---
echo
echo "== Case 4: conflito -> abort =="
git clone "$TMP/upstream.git" "$TMP/c4" >/dev/null 2>&1
(
  cd "$TMP/c4"
  git checkout -B feature-conflict "$OLD_MAIN" >/dev/null
  # create conflicting change on same line region as fixture commit (README.md)
  echo "CONFLICT-SIDE-LOCAL" > README.md
  git add README.md
  git -c user.email=test@example.com -c user.name=test commit -m "local conflicting README" >/dev/null
  BEFORE="$(git rev-parse HEAD)"
  git fetch origin
  set +e
  git merge origin/main >/tmp/acesys-merge-out.txt 2>&1
  merge_rc=$?
  set -e
  test "$merge_rc" != "0"
  git merge --abort
  test "$(git rev-parse HEAD)" = "$BEFORE"
  test "$(git status --porcelain)" = ""
  grep -q "CONFLICT-SIDE-LOCAL" README.md
)
assert "conflito aborta merge e preserva branch" true

# --- Case 5: auto mode offline-ish (fetch fail should not destroy tree) ---
echo
echo "== Case 5: fetch falha nao altera HEAD =="
git clone "$TMP/upstream.git" "$TMP/c5" >/dev/null 2>&1
(
  cd "$TMP/c5"
  git checkout -B main "$OLD_MAIN" >/dev/null
  BEFORE="$(git rev-parse HEAD)"
  set +e
  git -c http.lowSpeedLimit=1 -c http.lowSpeedTime=1 fetch https://127.0.0.1:1/does-not-exist.git 2>/dev/null
  fetch_rc=$?
  set -e
  test "$fetch_rc" != "0"
  test "$(git rev-parse HEAD)" = "$BEFORE"
)
assert "fetch falho deixa HEAD intacto (modo auto)" true

echo
echo "Result: $pass passed, $fail failed"
test "$fail" -eq 0
