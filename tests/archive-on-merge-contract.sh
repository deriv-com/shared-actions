#!/usr/bin/env bash
# tests/archive-on-merge-contract.sh
#
# Guards .github/workflows/archive-on-merge.yml. Its callers live in other
# repositories, so a break shows up only when one of their PRs merges.
#
# It pins the caller-facing inputs, and that the archive commit goes through the
# GitHub API and never through `git push`: a commit pushed with GITHUB_TOKEN is
# unsigned and is rejected where signed commits are required (#228).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
fail=0
check() {
  if ! eval "$1"; then
    echo "FAIL: $2"
    fail=1
  else
    echo "PASS: $2"
  fi
}

WF="$ROOT/.github/workflows/archive-on-merge.yml"
SCRIPT=".github/actions/archive_on_merge/commit-archive.cjs"
# Comments explain the old `git push`, so only code lines are checked.
CODE="$(grep -vE '^[[:space:]]*#' "$WF")"

# Line number of the first code line that contains $1, or 0.
line_of() {
  local n
  n="$(grep -nF -- "$1" <<<"$CODE" | head -1 | cut -d: -f1)" || true
  echo "${n:-0}"
}
# True when $1 and $2 both occur and $1 comes first.
before() {
  local a b
  a="$(line_of "$1")"
  b="$(line_of "$2")"
  [[ "$a" -gt 0 && "$b" -gt "$a" ]]
}

for input in base_branch node_version openspec_version action_ref; do
  check 'grep -qE "^      $input:" <<<"$CODE"' "input $input is declared"
done
check '! grep -qE "^    secrets:" <<<"$CODE"' "callers need no secrets"

check '! grep -qE "git (push|commit)" <<<"$CODE"' "no git push or git commit"
check '[[ -f "$SCRIPT" ]]' "commit-archive.cjs exists"
check '[[ "$(grep -c "uses: actions/checkout@" <<<"$CODE")" == "$(grep -c "persist-credentials: false" <<<"$CODE")" ]]' "no checkout keeps git credentials"
check '! grep -qE "gh pr list.*\|\|" <<<"$CODE"' "a failed open-PR lookup fails the step"
check 'before "git add openspec/" "node .shared-actions/$SCRIPT"' "the archive is staged before the API commit"
check 'before "node .shared-actions/$SCRIPT" "gh pr create"' "the API commit comes before gh pr create"
check 'before "gh pr create" "run: rm -rf .shared-actions"' "the shared-actions checkout is removed after its last use"

exit "$fail"
