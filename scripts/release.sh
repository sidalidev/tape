#!/bin/sh
# Builds the release archive from the current tag, signs it, and publishes the GitHub release.
# Usage: scripts/release.sh            (version read from extension/manifest.json)
# Needs: the Ed25519 private key in $TAPE_RELEASE_KEY (default ~/.tape/release-key.pem), gh.
set -e
cd "$(dirname "$0")/.."
VERSION="$(node -p "require('./extension/manifest.json').version")"
KEY="${TAPE_RELEASE_KEY:-$HOME/.tape/release-key.pem}"
[ -f "$KEY" ] || { echo "Signing key not found: $KEY" >&2; exit 1; }
git diff --quiet && git diff --cached --quiet || { echo "Commit your changes first" >&2; exit 1; }
grep -q "^## $VERSION" CHANGELOG.md || { echo "CHANGELOG.md has no entry for $VERSION" >&2; exit 1; }

OUT="$(mktemp -d)"
ARCHIVE="$OUT/tape-$VERSION.tar.gz"
git tag -f "v$VERSION" >/dev/null
git archive --format=tar.gz --prefix="tape-$VERSION/" -o "$ARCHIVE" "v$VERSION"
node -e "
const c = require('crypto'), fs = require('fs');
const sig = c.sign(null, fs.readFileSync(process.argv[1]), fs.readFileSync(process.argv[2]));
fs.writeFileSync(process.argv[1] + '.sig', sig.toString('base64') + '\n');
" "$ARCHIVE" "$KEY"
shasum -a 256 "$ARCHIVE" | sed "s#$OUT/##" > "$OUT/SHA256SUMS"

NOTES="$(awk -v v="## $VERSION" '$0 ~ "^"v {on=1; next} /^## / && on {exit} on' CHANGELOG.md)"
git push origin main "v$VERSION" --force
gh release create "v$VERSION" "$ARCHIVE" "$ARCHIVE.sig" "$OUT/SHA256SUMS" --title "Tape $VERSION" --notes "$NOTES"
echo "Released Tape $VERSION"
