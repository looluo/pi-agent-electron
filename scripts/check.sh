#!/bin/bash
# The acceptance check. Run it by hand; the Stop hook runs it before Claude may
# stop (.claude/hooks/on-stop.sh) and CI runs it on every pull request
# (.github/workflows/check.yml). It exits with an error when any check fails.
#
# It works from a fresh clone and from a worktree whose node_modules was copied
# from an older checkout. Dependencies are compared with package-lock.json
# first, because typecheck and the unit tests go red on their own once they
# drift, and a red check that is nobody's fault gets ignored.

cd "$(dirname "$0")/.." || exit 1
exec < /dev/null

logs=$(mktemp -d "${TMPDIR:-/tmp}/pi-agent-check.XXXXXX")
trap 'rm -rf "$logs"' EXIT
failed=()

# Prints "ok", "stale" (node_modules differs from the lockfile) or "lockfile"
# (package-lock.json differs from package.json, which only a person should fix).
deps_state() {
  node - <<'EOF'
const fs = require("fs");
const sorted = (object) => JSON.stringify(Object.entries(object).sort());
const versionAt = (path) => {
  try { return JSON.parse(fs.readFileSync(`${path}/package.json`, "utf8")).version; } catch { return null; }
};
try {
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")).packages;
  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  if (sorted(declared) !== sorted({ ...lock[""].dependencies, ...lock[""].devDependencies })) {
    console.log("lockfile");
  } else {
    const stale = Object.entries(lock).some(([path, entry]) =>
      path.startsWith("node_modules/") && !entry.optional && !entry.peerOptional && !entry.link &&
      versionAt(path) !== entry.version);
    console.log(stale ? "stale" : "ok");
  }
} catch {
  console.log("stale");
}
EOF
}

tracked_deps_clean() { git diff --quiet -- package.json package-lock.json 2>/dev/null; }

# One line per check: pass with its evidence, or the last of its output.
run() { # run <name> <command...>
  local name="$1" started=$SECONDS
  shift
  "$@" > "$logs/$name.log" 2>&1
  local code=$?
  if [ "$code" -eq 0 ]; then
    local evidence
    evidence=$(grep -E '^(ℹ|#) (tests|pass|fail|skipped) [0-9]+' "$logs/$name.log" | tr '\n' ' ' | sed 's/[ℹ#]//g')
    echo "PASS  $name ($((SECONDS - started))s)${evidence:+  $evidence}"
  else
    echo "FAIL  $name (exit $code, $((SECONDS - started))s)"
    tail -n 40 "$logs/$name.log" | cut -c1-400
    failed+=("$name")
  fi
}

state=$(deps_state)
if [ "$state" = "lockfile" ]; then
  echo "FAIL  deps: package-lock.json does not match package.json. Run npm install, then commit package-lock.json."
  exit 1
fi
if [ "$state" != "ok" ]; then
  if tracked_deps_clean; then was_clean=1; else was_clean=0; fi
  run deps npm install --no-audit --no-fund
  state=$(deps_state)
  if [ "$state" != "ok" ]; then
    echo "FAIL  deps: node_modules still differs from package-lock.json after npm install"
    exit 1
  fi
  # An install that rewrites the lockfile is a change for a person to review.
  if [ "$was_clean" = 1 ] && ! tracked_deps_clean; then
    echo "FAIL  deps: npm install rewrote package-lock.json. Review it and commit it."
    exit 1
  fi
fi

run typecheck npm run typecheck
run lint       npm run lint
run test       npm test
run build      npm run build

if [ "${#failed[@]}" -gt 0 ]; then
  echo "Failed: ${failed[*]}"
  exit 1
fi
echo "All checks passed. Not run: npm run test:e2e, which needs your real pi credentials."
