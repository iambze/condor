#!/usr/bin/env bash
# Replay our patch stack on top of a newer upstream, safely.
#
#   fork/sync-upstream.sh            check only: rebase in a scratch worktree, run tests, change nothing
#   fork/sync-upstream.sh --apply    on success, move stack/* and rebuild deploy/local
#   fork/sync-upstream.sh --apply --push   also push main, stack/*, deploy/local to the fork (never origin)
#
# Env: UPSTREAM (default origin/main), SKIP_TESTS=1, WORK (scratch worktree path)
set -euo pipefail

APPLY=0; PUSH=0
for a in "$@"; do case $a in --apply) APPLY=1;; --push) PUSH=1;; *) echo "unknown: $a"; exit 2;; esac; done

REPO=$(git rev-parse --show-toplevel)
cd "$REPO"
UPSTREAM=${UPSTREAM:-origin/main}
WORK=${WORK:-$REPO/../condor-sync}
mapfile -t STACK < <(grep -v '^#' "$REPO/fork/STACK" | sed '/^$/d')
OPS=ops/fork-tooling
STAMP=$(date +%Y-%m-%d-%H%M)

say() { printf '\n== %s\n' "$*"; }

[ "$UPSTREAM" = origin/main ] && { say "fetch origin"; git fetch origin --quiet; }

BASE_OLD=$(git rev-parse main)
BASE_NEW=$(git rev-parse "$UPSTREAM")
if [ "$BASE_OLD" = "$BASE_NEW" ]; then say "main already at $UPSTREAM ($(git rev-parse --short main)) — nothing new upstream"; fi
git merge-base --is-ancestor "$BASE_OLD" "$BASE_NEW" || { echo "main is not an ancestor of $UPSTREAM (upstream history rewritten?) — stop"; exit 1; }
echo "upstream: $(git rev-parse --short "$BASE_OLD") -> $(git rev-parse --short "$BASE_NEW") ($(git rev-list --count "$BASE_OLD..$BASE_NEW") new commits)"

say "snapshot"
git tag -f "snapshot/pre-sync-$STAMP" deploy/local >/dev/null
echo "tag snapshot/pre-sync-$STAMP -> deploy/local (restore with: git branch -f deploy/local <tag>)"

# scratch worktree, reused between runs so node_modules/.venv stay cached
if [ ! -d "$WORK" ]; then git worktree add -q --detach "$WORK" "$BASE_NEW"; fi
cd "$WORK"
git reset -q --hard; git clean -qfd -e node_modules -e .venv -e frontend/node_modules 2>/dev/null || true
git checkout -q --detach "$BASE_NEW"

say "rebase the stack"
prev_new=$BASE_NEW; prev_old=$BASE_OLD
declare -A NEWTIP; FAILED=""
for b in "${STACK[@]}"; do
  n="next/${b#stack/}"
  git checkout -q -B "$n" "$b"
  git rebase --onto "$prev_new" "$prev_old" "$n" >/dev/null 2>&1 || true
  # rerere may have resolved a replayed conflict: keep going while nothing is left unmerged
  while [ -d "$(git rev-parse --git-path rebase-merge)" ] && [ -z "$(git diff --name-only --diff-filter=U)" ]; do
    GIT_EDITOR=true git rebase --continue >/dev/null 2>&1 || true
  done
  if [ -d "$(git rev-parse --git-path rebase-merge)" ]; then
    echo "CONFLICT $b : $(git diff --name-only --diff-filter=U | tr '\n' ' ')"
    git rebase --abort; FAILED=$b; break
  fi
  echo "ok       $b  ($(git rev-list --count "$prev_new..$n") commits)"
  prev_old=$(git rev-parse "$b"); prev_new=$(git rev-parse "$n"); NEWTIP[$b]=$prev_new
done
if [ -n "$FAILED" ]; then
  echo; echo "Stopped at $FAILED. Nothing was changed in stack/*, main or deploy/local."
  echo "Resolve it once by hand in $WORK:"
  echo "  git checkout -B next/${FAILED#stack/} $FAILED && git rebase --onto $prev_new $prev_old next/${FAILED#stack/}"
  echo "  (fix the files, git add, git rebase --continue). rerere records the fix; then re-run this script."
  exit 1
fi

if [ "${SKIP_TESTS:-0}" != 1 ]; then
  say "tests on the new tip"
  git checkout -q "next/${STACK[-1]#stack/}"
  git merge -q --no-edit "$OPS" >/dev/null 2>&1 || true
  uv sync --dev -q
  uv run pytest -q -x 2>&1 | tail -3
  ( cd frontend && { [ -d node_modules ] || npm ci --silent; } && npx tsc -b && npx vitest run 2>&1 | tail -4 )
  git reset -q --hard "next/${STACK[-1]#stack/}"
fi

if [ $APPLY = 0 ]; then
  say "check passed — nothing applied (re-run with --apply)"; exit 0
fi

say "apply"
cd "$REPO"
if [ "$UPSTREAM" = origin/main ]; then git branch -f main "$BASE_NEW"; fi
for b in "${STACK[@]}"; do git branch -f "$b" "${NEWTIP[$b]}"; done
# deploy/local = last stack branch + our tooling branch; rebuilt, never edited by hand
tmp=$(mktemp -u deploy-build.XXXX)
git worktree add -q -B "$tmp" "$WORK-deploy" "${STACK[-1]}" 2>/dev/null || { git worktree remove --force "$WORK-deploy"; git worktree add -q -B "$tmp" "$WORK-deploy" "${STACK[-1]}"; }
( cd "$WORK-deploy" && git merge -q --no-edit "$OPS" -m "chore: add fork tooling" )
if [ "$(git branch --show-current)" = deploy/local ]; then
  git diff --quiet && git diff --cached --quiet || { echo "working tree not clean — deploy/local left untouched"; exit 1; }
  git reset -q --hard "$tmp"
else
  git branch -f deploy/local "$tmp"
fi
git worktree remove --force "$WORK-deploy"; git branch -D -q "$tmp"
echo "stack/* and deploy/local rebuilt. The running tree needs a restart to load it."

if [ $PUSH = 1 ]; then
  say "push to fork"
  git push --force-with-lease fork main "${STACK[@]}" "$OPS" deploy/local "snapshot/pre-sync-$STAMP"
fi
