#!/usr/bin/env bash
# Points a reviewer at changes to existing tests in a pull request:  flag-test-changes.sh <base-ref>
# Only warns: changing a test is sometimes right, but it should never slip past unnoticed.
set -euo pipefail
range="$1...HEAD"
flag() { echo "::warning file=$1::$2"; }

# Frontend tests, and test tooling under tests/: any edit or removal (new files are fine).
while IFS=$'\t' read -r status file; do
  case "$file" in
    *.test.ts | *.test.tsx | tests/*) flag "$file" "Existing test file changed ($status). Check why." ;;
  esac
done < <(git diff --no-renames --diff-filter=MD --name-status "$range")

# Rust tests live beside the code, so look for removed assertions or tests, and new #[ignore]s.
while read -r file; do
  diff="$(git diff --no-renames -U0 "$range" -- "$file")"
  removed="$(grep -cE '^-[^-].*(assert|#\[(tokio::)?test)|^-(assert|#\[(tokio::)?test)' <<<"$diff" || true)"
  ignored="$(grep -cE '^\+[[:space:]]*#\[ignore' <<<"$diff" || true)"
  if [ "$removed" -gt 0 ]; then flag "$file" "$removed assertion or test line(s) removed or changed. Check why."; fi
  if [ "$ignored" -gt 0 ]; then flag "$file" "$ignored test(s) newly marked #[ignore]. Check why."; fi
done < <(git diff --no-renames --diff-filter=MD --name-only "$range" -- 'src-tauri/*.rs')
