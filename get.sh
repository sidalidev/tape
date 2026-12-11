#!/bin/sh
# Tape one-line installer:
#   curl -fsSL https://raw.githubusercontent.com/sidalidev/tape/main/get.sh | sh
#
# Downloads the latest signed release, checks its signature, installs the helper and its tools,
# then shows you where the extension is. Nothing is sent anywhere but GitHub and your package
# manager.
set -e

REPO="sidalidev/tape"
PUBKEY="MCowBQYDK2VwAyEAlfjwQpYOTyk8rvvCnGg49J9U+w8bQR+nFO8LVZP14io="

say() { printf '%s\n' "$*"; }
fail() { printf '\nTape: %s\n' "$*" >&2; exit 1; }
ask() {
  # Reads from the terminal even when this script is piped into sh.
  printf '%s [Y/n] ' "$1"
  if [ -r /dev/tty ]; then read -r a < /dev/tty; else a=y; fi
  case "$a" in n|N) return 1 ;; *) return 0 ;; esac
}

OS="$(uname -s)"
case "$OS" in
  Darwin) DEST="$HOME/Library/Application Support/Tape/app" ;;
  Linux) DEST="${XDG_DATA_HOME:-$HOME/.local/share}/tape/app" ;;
  *) fail "Tape runs on macOS and Linux." ;;
esac

for p in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do
  [ -d "$p" ] && PATH="$p:$PATH"
done
export PATH

say "Tape installer"
say ""

# 1. Tools Tape needs. On a Mac, Homebrew installs them.
missing=""
for t in node yt-dlp ffmpeg; do command -v "$t" >/dev/null 2>&1 || missing="$missing $t"; done
command -v aria2c >/dev/null 2>&1 || optional="aria2"
if [ -n "$missing$optional" ]; then
  if command -v brew >/dev/null 2>&1; then
    pkgs="$missing"
    [ -n "$optional" ] && pkgs="$pkgs aria2"
    ask "Install with Homebrew:$pkgs ?" && brew install $pkgs || [ -z "$missing" ] || fail "Tape needs:$missing"
  elif [ "$OS" = "Darwin" ]; then
    fail "Tape needs:$missing. Install Homebrew first (https://brew.sh), then run this again."
  else
    [ -n "$missing" ] && fail "Tape needs:$missing. Install them with your package manager (yt-dlp is best from pipx), then run this again."
  fi
fi

# 2. Latest release, checked against Tape's signing key before anything is unpacked.
say "Downloading the latest release..."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
VERSION="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | node -e '
let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s).tag_name.replace(/^v/, "")));
')"
[ -n "$VERSION" ] || fail "could not reach GitHub."
BASE="https://github.com/$REPO/releases/download/v$VERSION"
curl -fsSL -o "$TMP/tape.tar.gz" "$BASE/tape-$VERSION.tar.gz"
curl -fsSL -o "$TMP/tape.tar.gz.sig" "$BASE/tape-$VERSION.tar.gz.sig"
node -e '
const c = require("crypto"), fs = require("fs");
const [file, sigFile, pub] = process.argv.slice(1);
const key = c.createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" });
const ok = c.verify(null, fs.readFileSync(file), key, Buffer.from(fs.readFileSync(sigFile, "utf8").trim(), "base64"));
process.exit(ok ? 0 : 1);
' "$TMP/tape.tar.gz" "$TMP/tape.tar.gz.sig" "$PUBKEY" || fail "the download's signature is not valid. Nothing was installed."
say "Signature checked (Tape $VERSION)."

# 3. Unpack and register the helper with your browsers.
mkdir -p "$DEST"
tar -xzf "$TMP/tape.tar.gz" -C "$DEST" --strip-components 1
sh "$DEST/install.sh" --quiet

# 4. The one step only you can do: load the extension in your browser.
EXT="$DEST/extension"
say ""
say "Almost done. Load the extension in your browser:"
say "  1. Open the extensions page: brave://extensions or chrome://extensions"
say "  2. Turn on Developer mode (top right)"
say "  3. Click Load unpacked, press Cmd+Shift+G (Ctrl+L on Linux), paste, press Enter, then Select"
if [ "$OS" = "Darwin" ]; then
  printf '%s' "$EXT" | pbcopy
  say ""
  say "The folder path is already in your clipboard:"
elif command -v xclip >/dev/null 2>&1; then
  printf '%s' "$EXT" | xclip -selection clipboard
  say ""
  say "The folder path is already in your clipboard:"
else
  say ""
  say "The folder to pick:"
fi
say "  $EXT"
say ""
# Open the extensions page of the browser in use, when we can tell which one it is.
if [ "$OS" = "Darwin" ]; then
  for b in "Brave Browser:brave" "Google Chrome:chrome" "Microsoft Edge:edge" "Vivaldi:vivaldi" "Arc:chrome"; do
    app="${b%%:*}"; scheme="${b##*:}"
    if [ -d "/Applications/$app.app" ]; then open -a "$app" "$scheme://extensions" 2>/dev/null && break; fi
  done
fi
say "Tape keeps itself and yt-dlp up to date. To remove it: sh \"$DEST/uninstall.sh\""
