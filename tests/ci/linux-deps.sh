#!/usr/bin/env bash
# The system packages Tauri needs to compile on Linux, with one retry for a hung apt.
for i in 1 2; do
  sudo dpkg --configure -a || true
  if timeout 240 bash -c "sudo apt update && sudo apt install -y libwebkit2gtk-4.1-dev libssl-dev \
    libayatana-appindicator3-dev librsvg2-dev patchelf xdg-utils"; then
    exit 0
  fi
  echo "apt attempt $i failed or timed out, retrying..."
  sleep 10
done
echo "apt install failed after all attempts" >&2
exit 1
