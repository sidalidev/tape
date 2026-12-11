#!/bin/sh
# Tape installer: finds node, yt-dlp and ffmpeg, then registers the helper with your browsers.
# Usage: ./install.sh           (asks before installing anything missing)
#        ./install.sh --quiet   (used by automatic updates, never asks)
set -e

QUIET=0
[ "$1" = "--quiet" ] && QUIET=1
say() { [ $QUIET -eq 1 ] || printf '%s\n' "$*"; }
fail() { printf 'Tape: %s\n' "$*" >&2; exit 1; }

DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_NAME="dev.sidali.tape"
EXT_ID="$(cat "$DIR/host/extension-id")"
OS="$(uname -s)"

# Homebrew is where most Mac users have their tools, but it is not always on PATH for GUI apps.
for p in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do
  case ":$PATH:" in *":$p:"*) ;; *) [ -d "$p" ] && PATH="$p:$PATH" ;; esac
done
export PATH
BREW="$(command -v brew || true)"

missing=""
for tool in node yt-dlp ffmpeg ffprobe; do
  command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
done
if [ -n "$missing" ]; then
  [ $QUIET -eq 1 ] && fail "missing:$missing"
  pkgs="$(printf '%s' "$missing" | sed 's/ffprobe/ffmpeg/g' | tr ' ' '\n' | sort -u | xargs)"
  if [ -n "$BREW" ]; then
    printf 'Tape needs:%s\nInstall with Homebrew now (brew install %s)? [Y/n] ' "$missing" "$pkgs"
    read -r answer
    case "$answer" in n|N) fail "install them, then run ./install.sh again" ;; esac
    "$BREW" install $pkgs
  else
    fail "please install:$missing (on Linux: your package manager, or pipx install yt-dlp)"
  fi
fi

# Optional: aria2 fetches plain video files in 16 pieces at once, much faster on servers that
# cap each connection.
if ! command -v aria2c >/dev/null 2>&1 && [ -n "$BREW" ] && [ $QUIET -eq 0 ]; then
  printf 'Optional: install aria2 for much faster downloads on some sites (brew install aria2)? [Y/n] '
  read -r answer
  case "$answer" in n|N) ;; *) "$BREW" install aria2 ;; esac
fi

NODE="$(command -v node)"
"$NODE" -e 'process.exit(parseInt(process.versions.node) >= 18 ? 0 : 1)' || fail "node 18 or newer is needed ($("$NODE" -v) found)"
# Prefer a node that does not move with nvm switches.
for p in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  if [ -x "$p" ] && "$p" -e 'process.exit(parseInt(process.versions.node) >= 18 ? 0 : 1)' 2>/dev/null; then NODE="$p"; break; fi
done

YTDLP="$(command -v yt-dlp)"
YTDLP_REAL="$(cd "$(dirname "$YTDLP")" && pwd -P)/$(basename "$YTDLP")"
[ -L "$YTDLP" ] && YTDLP_REAL="$(readlink "$YTDLP")"
case "$YTDLP_REAL" in
  *Cellar*|*homebrew*|*linuxbrew*) MANAGER=brew ;;
  *pipx*) MANAGER=pipx ;;
  /usr/bin/*) MANAGER=none ;;   # system package: the system updates it
  *) MANAGER=self ;;
esac

case "$DIR$NODE" in *"'"*) fail "the install path cannot contain a single quote" ;; esac

# Written by node so that any path is encoded safely.
"$NODE" -e '
const [file, ytdlp, ffprobe, aria2c, brew, manager, p] = process.argv.slice(1);
require("fs").writeFileSync(file, JSON.stringify({ ytdlp, ffprobe, aria2c, brew, ytdlpManager: manager, path: p }, null, 2) + "\n");
' "$DIR/host/config.json" "$YTDLP" "$(command -v ffprobe)" "$(command -v aria2c || true)" "$BREW" "$MANAGER" \
  "$(dirname "$YTDLP"):$(dirname "$(command -v ffmpeg)")"

printf "#!/bin/sh\nexec '%s' '%s' \"\$@\"\n" "$NODE" "$DIR/host/tape-host.js" > "$DIR/host/tape-host"
chmod +x "$DIR/host/tape-host"

if [ "$OS" = "Darwin" ]; then
  BASE="$HOME/Library/Application Support"
  DIRS="BraveSoftware/Brave-Browser Google/Chrome Chromium Microsoft_Edge Vivaldi Arc/User_Data com.operasoftware.Opera"
else
  BASE="${XDG_CONFIG_HOME:-$HOME/.config}"
  DIRS="BraveSoftware/Brave-Browser google-chrome chromium microsoft-edge vivaldi"
fi

count=0
for d in $DIRS; do
  d="$(printf '%s' "$d" | tr '_' ' ')"
  # Always register for Chrome and Chromium: some Chromium browsers look there.
  case "$d" in "Google/Chrome"|"google-chrome"|"Chromium"|"chromium") ;; *) [ -d "$BASE/$d" ] || continue ;; esac
  mkdir -p "$BASE/$d/NativeMessagingHosts"
  cat > "$BASE/$d/NativeMessagingHosts/$HOST_NAME.json" <<JSON
{
  "name": "$HOST_NAME",
  "description": "Tape download helper",
  "path": "$DIR/host/tape-host",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
JSON
  count=$((count + 1))
done

say "Tape helper ready ($count browser locations, yt-dlp $("$YTDLP" --version), updates via $MANAGER)."
say ""
say "Last step, in your browser:"
say "  1. Open the extensions page (brave://extensions or chrome://extensions)"
say "  2. Turn on Developer mode"
say "  3. Load unpacked, and pick: $DIR/extension"
