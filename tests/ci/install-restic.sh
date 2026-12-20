#!/usr/bin/env bash
# Installs a pinned restic release on a Linux amd64 runner:  install-restic.sh <version> <sha256>
# The checksum is pinned in the workflow (from that release's SHA256SUMS), not fetched here.
set -euo pipefail
version="$1"
sha256="$2"
dir="${RUNNER_TEMP:-/tmp}/restic-$version"
mkdir -p "$dir"
curl -sSfL --retry 3 -o "$dir/restic.bz2" \
  "https://github.com/restic/restic/releases/download/v$version/restic_${version}_linux_amd64.bz2"
echo "$sha256  $dir/restic.bz2" | sha256sum -c -
bunzip2 -f "$dir/restic.bz2"
chmod +x "$dir/restic"
echo "$dir" >> "$GITHUB_PATH"
"$dir/restic" version
