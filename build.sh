#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
# Package, sign and install Settee on a Samsung TV in Developer Mode, using the Tizen CLI.
# (No Tizen tools? scripts/package.sh builds an unsigned .wgt that Apps2Samsung can sign and install.)
#
# For your own TV only: it skips package.sh's checks and licence files, and includes app/js/keys.local.js
# if you have one, so don't share its output (dist/Settee-local.wgt).
#
# Usage:  ./build.sh <TV_IP> <certificate_profile_name>
# Example: ./build.sh 192.168.1.40 MyTV
#
# Needs the Tizen CLI (tizen, sdb) on your PATH: it comes with the SDK the VS Code Tizen TV
# extension installs (or an older Tizen Studio), e.g.
#   export PATH="$HOME/tizen-studio/tools:$HOME/tizen-studio/tools/ide/bin:$PATH"
# (Windows: run the same commands from C:\tizen-studio\tools and tools\ide\bin)
set -euo pipefail

TV_IP="${1:?Usage: ./build.sh <TV_IP> <certificate_profile_name>}"
PROFILE="${2:?Usage: ./build.sh <TV_IP> <certificate_profile_name>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HERE/app"
OUT_DIR="$HERE/dist"
WGT="Settee-local.wgt"   # never package.sh's Settee.wgt, so SHA256SUMS.txt stays valid

command -v tizen >/dev/null || { echo "tizen CLI not found on PATH"; exit 1; }
command -v sdb   >/dev/null || { echo "sdb not found on PATH"; exit 1; }

echo "==> Connecting to TV at $TV_IP"
sdb connect "$TV_IP"
DEVICE="$(sdb devices | awk -v ip="$TV_IP" 'index($1, ip ":") == 1 {print $3; exit}')"
if [ -z "$DEVICE" ]; then
  echo "TV not listed by 'sdb devices'. Is Developer Mode on with this computer's IP, and was the TV restarted?"
  exit 1
fi
echo "    device name: $DEVICE"

echo "==> Building"
rm -rf "$OUT_DIR/$WGT" "$APP_DIR/.buildResult"
tizen build-web -- "$APP_DIR"

echo "==> Signing with profile '$PROFILE'"
tizen package -t wgt -s "$PROFILE" -- "$APP_DIR/.buildResult"
mkdir -p "$OUT_DIR"
mv "$APP_DIR/.buildResult/"*.wgt "$OUT_DIR/$WGT"
rm -rf "$APP_DIR/.buildResult"

echo "==> Installing $OUT_DIR/$WGT"
tizen install -n "$WGT" -t "$DEVICE" -- "$OUT_DIR"

echo "==> Launching"
tizen run -p SetteeTV01.Settee -t "$DEVICE" || true
echo "Done. 'Settee' is now in the TV's Apps list."
