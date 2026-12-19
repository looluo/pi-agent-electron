#!/bin/bash
# Stop hook: scripts/check.sh has to pass before Claude may stop. A failure
# sends Claude back with the output; after three failed tries the session may
# stop. State lives in the temp folder, one set of files per checkout, so
# sessions in other worktrees do not count against each other.

# The tree that holds the check for a folder: the folder's own when it is a
# checkout, or the root of its worktree. Prints nothing when there is none.
find_root() { # find_root <folder>
  local top
  cd "$1" 2>/dev/null || return 1
  top=$(git rev-parse --show-toplevel 2>/dev/null) || return 1
  [ -f "$top/scripts/check.sh" ] || return 1
  printf '%s\n' "$top"
}

# Check the tree Claude is working in. In a worktree session CLAUDE_PROJECT_DIR
# is where the session started, a different tree; the hook input's cwd follows
# Claude. Without a hook input (run by hand), the script's own checkout is used.
cwd=""
if [ ! -t 0 ]; then
  cwd=$(awk '{ i = index($0, "\"cwd\":"); if (i) { rest = substr($0, i + 6); sub(/^[ ]*"/, "", rest); split(rest, parts, "\""); print parts[1]; } }' | head -n 1)
fi
root=$(find_root "$cwd")
[ -n "$root" ] || root=$(find_root "${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}")
[ -n "$root" ] || exit 0
cd "$root" || exit 2

state="${TMPDIR:-/tmp}/pi-agent-check.$(printf '%s' "$root" | cksum | cut -d' ' -f1)"
log="$state.log"
tries="$state.tries"
passed="$state.passed"

# The working tree as it stands, tracked and untracked files alike. The same
# tree as at the last pass has no new failure to find, so skip the checks.
index="$state.index"
rm -f "$index"
tree=$(GIT_INDEX_FILE="$index" git add -A -- . >/dev/null 2>&1 && GIT_INDEX_FILE="$index" git write-tree 2>/dev/null)
rm -f "$index"
if [ -n "$tree" ] && [ "$tree" = "$(cat "$passed" 2>/dev/null)" ]; then
  rm -f "$tries"
  exit 0
fi

# Your checks pass, so Claude can stop
if bash scripts/check.sh > "$log" 2>&1 < /dev/null; then
  rm -f "$tries"
  echo "$tree" > "$passed" 2>/dev/null
  exit 0
fi

# Still failing after three tries, so let Claude stop
echo try >> "$tries"
if [ "$(wc -l < "$tries")" -gt 3 ]; then
  rm -f "$tries"
  echo '{"systemMessage": "scripts/check.sh is still failing after three tries"}'
  exit 0
fi

# Show Claude what failed, and send it back
echo "scripts/check.sh failed:" >&2
tail -n 80 "$log" | tail -c 8000 >&2
echo "If a check is wrong or you can't reach something, don't work around it. Say what's blocking you." >&2
echo "Checks failed" >&2
# A non-empty stdout keeps output such as "no such file" in a failing test from
# reading as a missing hook script, which would let Claude stop.
echo "Checks failed"
exit 2
