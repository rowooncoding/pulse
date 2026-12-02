#!/bin/sh
# make-icon.swift로 1024px 아이콘을 그리고, 모든 크기로 줄여 menubar/icon/AppIcon.icns 를 만든다.
set -eu
DIR=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
swiftc -swift-version 5 -o "$TMP/make-icon" "$DIR/make-icon.swift" -framework AppKit -framework SwiftUI
"$TMP/make-icon" "$TMP/icon-1024.png" >/dev/null
SET="$TMP/AppIcon.iconset"
mkdir -p "$SET"
for s in 16 32 128 256 512; do
  sips -z $s $s "$TMP/icon-1024.png" --out "$SET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  sips -z $d $d "$TMP/icon-1024.png" --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$SET" -o "$DIR/AppIcon.icns"
echo "아이콘: $DIR/AppIcon.icns"
