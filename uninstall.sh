#!/bin/sh
# Removes the Tape helper registration and its state. Your downloaded videos are kept.
HOST_NAME="dev.sidali.tape"
if [ "$(uname -s)" = "Darwin" ]; then
  BASE="$HOME/Library/Application Support"
  STATE="$BASE/Tape"
else
  BASE="${XDG_CONFIG_HOME:-$HOME/.config}"
  STATE="${XDG_DATA_HOME:-$HOME/.local/share}/tape"
fi
find "$BASE" -maxdepth 4 -path "*NativeMessagingHosts/$HOST_NAME.json" -exec rm -f {} \; 2>/dev/null
rm -rf "$STATE"
echo "Tape helper removed. Remove the extension from your browser's extensions page, then delete this folder."
echo "Your videos stay in ~/Downloads/Tape."
