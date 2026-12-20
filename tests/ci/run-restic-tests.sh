#!/usr/bin/env bash
# Runs the real-restic tests on a Linux amd64 runner, one restic version after the other: the
# minimum the app supports, and the latest release. Each checksum is the linux_amd64 line of
# that release's SHA256SUMS. Needs npm, cargo and the Tauri system packages.
set -euo pipefail

versions=(
  "0.17.3 5097faeda6aa13167aae6e36efdba636637f8741fed89bbf015678334632d4d3"
  "0.20.0 0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7"
)

failed=()
for entry in "${versions[@]}"; do
  read -r version sha256 <<<"$entry"
  dir="${RUNNER_TEMP:-/tmp}/restic-$version"
  mkdir -p "$dir"
  curl -sSfL --retry 3 -o "$dir/restic.bz2" \
    "https://github.com/restic/restic/releases/download/v$version/restic_${version}_linux_amd64.bz2"
  echo "$sha256  $dir/restic.bz2" | sha256sum -c -
  bunzip2 -f "$dir/restic.bz2"
  chmod +x "$dir/restic"

  echo "=== restic $version"
  # PATH as well as RESTIC: live_purge only looks on PATH. A failure doesn't skip the other version.
  (
    export PATH="$dir:$PATH" RESTIC="$dir/restic"
    "$RESTIC" version && npm run test:restic && bash tests/purge/verify.sh
  ) || failed+=("$version")
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "::error::restic tests failed on: ${failed[*]}"
  exit 1
fi
