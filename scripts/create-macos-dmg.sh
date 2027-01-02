#!/usr/bin/env bash
# Both architecture-specific and universal releases use this path.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=${1:?expected Koryphaios.app}
output=${2:?expected output.dmg}
[[ "$output" == *.dmg && $(basename "$app") == Koryphaios.app ]]
codesign --verify --deep --strict "$app"
outdir=$(cd "$(dirname "$output")" && pwd)
work=$(mktemp -d "$outdir/.kory-dmg.XXXXXXXX")
mount="$work/volume"
attached=false
cleanup() {
  if $attached; then
    hdiutil detach "$mount" -force || return 1
  fi
  rm -rf "$work"
}
trap cleanup EXIT
mkdir "$work/stage" "$mount"
ditto "$app" "$work/stage/Koryphaios.app"
ln -s /Applications "$work/stage/Applications"
# Reserve space for the guide resource fork and the volume icon.
mkfile 8m "$work/stage/.reserve"
hdiutil create -volname Koryphaios -fs HFS+ -srcfolder "$work/stage" -format UDRW "$work/edit.dmg"
attach() {
  hdiutil attach -nobrowse -noautoopen -mountpoint "$mount" "$@"
  attached=true
}
detach() {
  hdiutil detach "$mount"
  attached=false
}
attach "$work/edit.dmg"
rm "$mount/.reserve"
bash "$here/install/macos-volume.sh" decorate "$mount"
detach
hdiutil convert "$work/edit.dmg" -format UDZO -o "$work/final.dmg"
mkdir -p "$mount"
attach -readonly "$work/final.dmg"
bash "$here/install/macos-volume.sh" verify "$mount"
[[ $(readlink "$mount/Applications") == /Applications ]]
codesign --verify --deep --strict --verbose=2 "$mount/Koryphaios.app"
detach
mv -f "$work/final.dmg" "$output"
