#!/bin/zsh
# Runs transcriber.py with the Python inside oMLX. --install / --uninstall: run it every 10 minutes.
set -e
here="${0:A:h}"
label=com.podkit.transcriber
plist="$HOME/Library/LaunchAgents/$label.plist"
case "$1" in
  --install)
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    rm -f "$plist"
    plutil -create xml1 "$plist"
    plutil -insert Label -string "$label" "$plist"
    plutil -insert ProgramArguments -json '[]' "$plist"
    plutil -insert ProgramArguments.0 -string "$here/run.sh" "$plist"
    plutil -insert StartInterval -integer 600 "$plist"
    plutil -insert RunAtLoad -bool true "$plist"
    plutil -insert ProcessType -string Background "$plist"
    plutil -insert StandardOutPath -string "$HOME/Library/Logs/podkit-transcriber.log" "$plist"
    plutil -insert StandardErrorPath -string "$HOME/Library/Logs/podkit-transcriber.log" "$plist"
    launchctl bootout "gui/$UID/$label" 2>/dev/null || true
    launchctl bootstrap "gui/$UID" "$plist"
    echo "Installed. It runs every 10 minutes; log: ~/Library/Logs/podkit-transcriber.log"
    exit ;;
  --uninstall)
    launchctl bootout "gui/$UID/$label" 2>/dev/null || true
    rm -f "$plist"
    echo "Removed."
    exit ;;
esac
omlx="${OMLX_APP:-/Applications/oMLX.app}/Contents/Resources/Python"
site=("$omlx"/framework-mlx-base/lib/python3*/site-packages(N))
py=("$omlx"/cpython-3*/bin/python3(N))
if [[ -z "$py" || -z "$site" ]]; then echo "Can't find oMLX in /Applications. Set OMLX_APP to where it is."; exit 1; fi
export PYTHONPATH="$site[1]" PYTHONDONTWRITEBYTECODE=1
exec caffeinate -i "$py[1]" "$here/transcriber.py" "$@"
