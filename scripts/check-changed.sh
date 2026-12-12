#!/usr/bin/env bash
# check-changed: run the unit tests before a push unless the change is docs only.
#
# Usage: scripts/check-changed.sh [--print] [--files <path>...]
#   --print   show what would run and why, run nothing
#   --files   decide for these paths instead of the git diff (implies --print)
#
# The whole unit lane takes about 20 seconds here, so nothing is narrowed: a
# change that is only documentation runs nothing, anything else runs every unit
# test (the test steps of CI's "quality" job). When the change cannot be worked
# out, the unit tests run.
#
# A pass is recorded against the exact working tree, so a repeat is instant.
# The conformance and smoke lanes need the built sibling registrar and run in CI
# only. CI still runs everything on every pull request.
set -euo pipefail

# A git hook exports GIT_DIR, GIT_INDEX_FILE and other variables that bind every
# child git command to this repository. Tests that create their own repositories
# would then commit to and reconfigure this one. Drop them before anything runs.
# Absolute path of this file, taken before any directory change.
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

# shellcheck disable=SC2046
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX \
  GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES \
  $(git rev-parse --local-env-vars 2>/dev/null || true)

BASE_REF="${CHECK_CHANGED_BASE:-origin/main}"

# Paths that cannot change a unit-test result.
IGNORE='^(000-docs/|assets/|[^/]+\.md$|LICENSE$|\.gitignore$)'

UNIT_CMDS=(
  'pnpm exec vitest run'
  'node --test scripts/verify-anchors.test.mjs'
  'node --test scripts/recovery-cli.test.mjs smoke/check-lock.test.mjs'
)

say() { printf 'check-changed: %s\n' "$*"; }

cd "$(git rev-parse --show-toplevel)"

mode=run
explicit=0
files=()
while (($#)); do
  case "$1" in
    --print) mode=print ;;
    --files)
      shift
      mode=print
      explicit=1
      files=("$@")
      break
      ;;
    -h | --help)
      sed -n '2,15p' "$SELF" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "check-changed: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

reason=''
base=''
if ((explicit == 0)); then
  # Each git command is checked: a failed listing must never read as "no change".
  # --no-renames lists both ends of a move, so moving a file into an ignored
  # directory still shows the path it left.
  if ! base="$(git merge-base "$BASE_REF" HEAD 2>/dev/null)"; then
    reason="cannot find a merge base with $BASE_REF"
  elif ! tracked="$(git diff --name-only --no-renames "$base" 2>/dev/null)" ||
    ! untracked="$(git ls-files --others --exclude-standard 2>/dev/null)"; then
    reason="git could not list the changed files"
  else
    mapfile -t files < <(printf '%s\n%s\n' "$tracked" "$untracked" | sed '/^$/d' | sort -u)
  fi
fi

considered=0
for f in "${files[@]}"; do
  [[ -n "$f" ]] || continue
  considered=$((considered + 1))
  if [[ "$f" =~ $IGNORE ]]; then
    continue
  fi
  reason="${reason:-$f is not documentation}"
done

if [[ -n "$reason" ]]; then
  verdict=unit
  detail="$reason"
else
  verdict=none
  detail="$considered changed path(s), all documentation"
fi

say "verdict: $verdict"
say "reason: $detail"
if [[ "$verdict" == unit ]]; then
  for c in "${UNIT_CMDS[@]}"; do say "tests: $c"; done
fi

[[ "$mode" == print ]] && exit 0

git_common="$(git rev-parse --git-common-dir)"
state_dir="$git_common/check-changed"
log_file="$git_common/check-changed.log"
branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo detached)"

record() { # verdict exit detail
  printf '%s\t%s\t%s\t%s\t%s\n' "$(date -u +%FT%TZ)" "$branch" "$1" "$2" "$3" >>"$log_file" 2>/dev/null || true
}

if [[ "$verdict" == none ]]; then
  record none 0 "$detail"
  exit 0
fi

# Key the pass on the exact working tree (tracked, staged and untracked files),
# the base it was decided against and this script.
key=''
tmp_index="$(mktemp)"
if cp "$(git rev-parse --git-path index)" "$tmp_index" 2>/dev/null &&
  GIT_INDEX_FILE="$tmp_index" git add -A . >/dev/null 2>&1 &&
  tree="$(GIT_INDEX_FILE="$tmp_index" git write-tree 2>/dev/null)"; then
  key="$(printf '%s %s %s' "$tree" "$base" "$(git hash-object "$SELF")" | git hash-object --stdin)"
fi
rm -f "$tmp_index"

if [[ -n "$key" && -f "$state_dir/$key" ]]; then
  say "this exact tree already passed ($(cat "$state_dir/$key")); nothing to run"
  record cached 0 "$verdict: $detail"
  exit 0
fi

rc=0
for c in "${UNIT_CMDS[@]}"; do
  # Each entry is a fixed command line from the list above.
  # shellcheck disable=SC2086
  $c || {
    rc=$?
    break
  }
done
record "$verdict" "$rc" "$detail"
if ((rc != 0)); then
  say "FAILED (exit $rc)"
  exit "$rc"
fi
if [[ -n "$key" ]]; then
  mkdir -p "$state_dir"
  date -u +%FT%TZ >"$state_dir/$key"
fi
say "passed"
