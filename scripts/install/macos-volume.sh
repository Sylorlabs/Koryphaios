#!/usr/bin/env bash
# Finder artwork belongs to the volume and its help document, outside the app.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
icons="$here/../../desktop/src-tauri/icons"
volume=${2:?expected a mounted installer directory}
app="$volume/Koryphaios.app"
guide="$volume/If macOS says the app can't be opened.txt"
icon="$volume/.VolumeIcon.icns"
[[ -d "$app" && ! -L "$app" && ! -L "$guide" && ! -L "$icon" ]] || exit 1

case "$1" in
  decorate)
    cp "$icons/icon.icns" "$icon"
    SetFile -c icnC "$icon"
    SetFile -a C "$volume"
    cp "$here/dmg-readme.txt" "$guide"
    osascript -l JavaScript - "$icons/dock-icon.png" "$guide" <<'JXA'
ObjC.import('AppKit');
function run(args) {
  const image = $.NSImage.alloc.initWithContentsOfFile(args[0]);
  if (image.isNil() || !$.NSWorkspace.sharedWorkspace.setIconForFileOptions(image, args[1], 0))
    throw Error('Could not apply the installer guide icon');
}
JXA
    ;;
  verify) ;;
  *) exit 2 ;;
esac

cmp "$icons/icon.icns" "$icon"
cmp "$here/dmg-readme.txt" "$guide"
for item in "$volume" "$guide"; do
  [[ $(GetFileInfo -a "$item") == *C* ]] || { echo "Missing Finder icon on $item" >&2; exit 1; }
done
[[ -s "$guide/..namedfork/rsrc" ]]
