#!/usr/bin/env bash
# Checks the restic behaviour "Purge Excluded Files" depends on (docs/restic.md, "Purging
# excluded files"). Run by hand against a new restic version:  RESTIC=/path/to/restic ./verify.sh
# Uses a throwaway repository; skips (exit 0) when restic is missing.
set -u

RESTIC="${RESTIC:-restic}"
command -v "$RESTIC" >/dev/null 2>&1 || { echo "restic not found; skipping"; exit 0; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export RESTIC_REPOSITORY="$work/repo" RESTIC_PASSWORD=x RESTIC_CACHE_DIR="$work/cache"
unset RESTIC_HOST
failures=0
check() { # check <description> <command...>
  local what="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "ok    $what"; else echo "FAIL  $what"; failures=$((failures + 1)); fi
}
ids() { "$RESTIC" snapshots --no-lock --json --tag "$1" | grep -o '"id":"[0-9a-f]\{64\}"' | cut -d'"' -f4; }

"$RESTIC" version
mkdir -p "$work/src/proj/node_modules/a" "$work/src/proj/app/cache" "$work/src/varred"
echo dep > "$work/src/proj/node_modules/a/i.js"
echo c > "$work/src/proj/app/cache/c.bin"
echo log > "$work/src/proj/app/x.log"
echo q > "$work/src/proj/app/q\"uote.log"
echo m > "$work/src/proj/app/main"
echo v > "$work/src/varred/v"
export PURGEVAR=varred
printf '# comment\n\n**/cache\n  *.log  \n$PURGEVAR\n' > "$work/ex.txt"
rules=(--exclude node_modules --exclude-file "$work/ex.txt")

"$RESTIC" init >/dev/null
"$RESTIC" backup "$work/src" --tag t >/dev/null
"$RESTIC" backup "$work/src" --tag t >/dev/null
"$RESTIC" backup "$work/src" --tag b "${rules[@]}" >/dev/null
kept="$("$RESTIC" ls latest --tag b | grep "^$work/src" | sort)"

# shellcheck disable=SC2046
"$RESTIC" rewrite --forget -vv --dry-run "${rules[@]}" $(ids t) > "$work/dry.txt"
check "dry run prints one header per snapshot" test "$(grep -c '^snapshot [0-9a-f]* of ' "$work/dry.txt")" = 2
check "dry run lists excluded paths, for each snapshot" test "$(grep -c '^excluding .*node_modules' "$work/dry.txt")" = 2
check "dry run prints the modify summary" grep -q '^would modify 2 snapshots' "$work/dry.txt"
check "dry run leaves no lock" test -z "$(ls "$work/repo/locks")"

(sleep 6; echo x) | "$RESTIC" backup --stdin >/dev/null 2>&1 &
holder=$!; sleep 3
check "dry run works while a backup holds a lock" "$RESTIC" rewrite --dry-run --exclude node_modules "$(ids t | head -1)"
"$RESTIC" rewrite --forget --exclude node_modules "$(ids t | head -1)" > "$work/locked.txt" 2>&1
check "real run refuses with 'already locked' while a backup runs" grep -q 'already locked' "$work/locked.txt"
wait "$holder"

# shellcheck disable=SC2046
"$RESTIC" rewrite --forget -vv "${rules[@]}" $(ids t) > "$work/real.txt"
check "real run reports what it saved" test "$(grep -c '^saved new snapshot' "$work/real.txt")" = 2
for id in $(ids t); do
  check "rewrite keeps exactly what backup keeps (${id:0:8})" test "$("$RESTIC" ls "$id" | grep "^$work/src" | sort)" = "$kept"
done
echo up > "$work/src/proj/app/SHOUT.DAT"
"$RESTIC" backup "$work/src" --tag i >/dev/null
printf '*.dat\n' > "$work/iex.txt"
"$RESTIC" rewrite --forget -vv --dry-run --iexclude-file "$work/iex.txt" $(ids i) > "$work/idry.txt"
check "--iexclude-file ignores case" grep -q '^excluding .*SHOUT.DAT' "$work/idry.txt"

before="$(ids t)"
# shellcheck disable=SC2086
"$RESTIC" rewrite --forget -vv "${rules[@]}" $before > "$work/again.txt"
check "a second run changes nothing" test "$(ids t)" = "$before"
check "prune --max-unused 0 succeeds" "$RESTIC" prune --max-unused 0

echo
[ "$failures" = 0 ] && echo "all checks passed" || echo "$failures check(s) failed"
exit "$failures"
