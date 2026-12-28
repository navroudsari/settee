#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
# Build the unsigned package: dist/Settee.wgt (with --allow-keys: dist/Settee-keys.wgt, no checksum).
#
# A .wgt is a zip of the app folder. These are UNSIGNED: the installer (Apps2Samsung, or the
# Tizen tools via ./build.sh) signs them with your own Samsung certificate for your own TV.
#
# Usage: scripts/package.sh [--allow-keys]
#   --allow-keys   keep app/js/keys.local.js (and allow a filled-in keys.js): a private build for
#                  yourself only, written as Settee-keys.wgt so it isn't mistaken for a release
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/dist"
ALLOW_KEYS=0
[ "${1:-}" = "--allow-keys" ] && ALLOW_KEYS=1

command -v zip >/dev/null || { echo "zip not found" >&2; exit 1; }
command -v node >/dev/null || { echo "node not found" >&2; exit 1; }
if command -v shasum >/dev/null; then SHA256="shasum -a 256"
elif command -v sha256sum >/dev/null; then SHA256="sha256sum"
else echo "shasum or sha256sum not found" >&2; exit 1; fi

echo "==> Checks"
# 1. Never ship API keys in a package that other people download.
#    Runs keys.js and checks every value is empty, whatever the quoting.
if [ "$ALLOW_KEYS" = 0 ]; then
  node -e '
    const w = {}; new Function("window", require("fs").readFileSync(process.argv[1], "utf8"))(w);
    const k = w.SETTEE_KEYS;
    if (!k || typeof k !== "object") { console.error("app/js/keys.js must set window.SETTEE_KEYS"); process.exit(1); }
    const set = Object.keys(k).filter(n => k[n] !== "");
    if (set.length) { console.error("app/js/keys.js contains a key (" + set.join(", ") + "). Empty it and put the key in app/js/keys.local.js (git-ignored), or use --allow-keys for a private build."); process.exit(1); }
  ' "$ROOT/app/js/keys.js"
fi
# 2. Every script parses.
find "$ROOT/app" -name '*.js' -print0 | while IFS= read -r -d '' f; do
  node --check "$f" || { echo "syntax error: $f" >&2; exit 1; }
done
# 2b. The TV app stays ES5 (older TV web engines). Needs the acorn command (npm i -g acorn);
#     skipped, with a note, when it isn't installed. qrcode.js is vendored as is.
if command -v acorn >/dev/null; then
  for f in "$ROOT"/app/js/*.js; do
    [ "$(basename "$f")" = qrcode.js ] && continue
    acorn --ecma5 --silent "$f" || { echo "not ES5: $f" >&2; exit 1; }
  done
  # The service runs on the TV's Node 18: nothing newer than ES2022.
  for f in "$ROOT"/app/service/*.js; do
    acorn --ecma2022 --silent "$f" || { echo "not ES2022 (Node 18): $f" >&2; exit 1; }
  done
else
  echo "    (ES5/ES2022 checks skipped: install acorn to run them)"
fi
# 3. Manifests are well-formed XML (if xmllint is available).
if command -v xmllint >/dev/null; then
  xmllint --noout "$ROOT/app/config.xml"
fi

# Staging folders are removed however the run ends (one may hold a copy of keys.local.js).
STAGES=()
cleanup() { local d; for d in "${STAGES[@]+"${STAGES[@]}"}"; do rm -rf "$d"; done; }
trap cleanup EXIT

version_of() { sed -n 's/.*<widget[^>]* version="\([^"]*\)".*/\1/p' "$1/config.xml" | head -1; }

pack() { # <source dir> <output name>
  local src="$1" name="$2" stage
  stage="$(mktemp -d)"
  STAGES+=("$stage")
  cp -R "$src/." "$stage/"
  # Licence texts travel with the package.
  cp "$ROOT/LICENSE" "$stage/LICENSE.txt"
  cp "$ROOT/NOTICE" "$stage/NOTICE.txt"
  cp "$ROOT/THIRD_PARTY_NOTICES.md" "$stage/THIRD_PARTY_NOTICES.md"
  # Never packaged: local key overrides (kept only with --allow-keys), signing material,
  # build output (see .gitignore).
  local keep_local=""
  [ "$ALLOW_KEYS" = 1 ] && keep_local="keys.local.js"
  find "$stage" \( -name '.DS_Store' -o -name '.buildResult' -o -name '*.wgt' -o -name '*.tpk' \
    -o \( -name '*.local.js' ! -name "${keep_local:-/}" \) \
    -o -name '.env' -o -name '.env.*' -o -name '*.p12' -o -name '*.pfx' -o -name '*.pem' -o -name 'author-signature.xml' \
    -o -name 'signature*.xml' -o -name 'node_modules' \) -prune -exec rm -rf {} +
  rm -f "$OUT/$name"
  (cd "$stage" && zip -qrX "$OUT/$name" . -x '.*' -x '*/.*')
  rm -rf "$stage"
  echo "    $name  v$(version_of "$src")  $(wc -c < "$OUT/$name" | tr -d ' ') bytes"
}

echo "==> Packaging"
mkdir -p "$OUT"
if [ "$ALLOW_KEYS" = 1 ]; then
  pack "$ROOT/app" Settee-keys.wgt
  echo "    Private build (may hold your key): not checksummed. Don't share it."
else
  pack "$ROOT/app" Settee.wgt
  (cd "$OUT" && $SHA256 Settee.wgt > SHA256SUMS.txt)
fi
echo "==> Done: $OUT"
