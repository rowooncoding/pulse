#!/bin/sh
# Pulse 메뉴바 앱을 빌드해 ~/Applications/Pulse.app 으로 설치한다(앱 ID는 예전 이름 그대로 local.ai-status.menubar: 알림 권한·자동 실행·Thaw 설정 유지).
# Node 경로는 빌드할 때의 node로 고정된다(nvm에서 그 버전을 지우면 다시 빌드).
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
APP="$HOME/Applications/Pulse.app"
NODE=$(node -p 'process.execPath')
CLI="$ROOT/dist/cli.js"

[ -f "$CLI" ] || { echo "dist/cli.js가 없어요. 먼저 pnpm build를 실행하세요." >&2; exit 1; }

# 실행 중이면 먼저 종료
osascript -e 'tell application id "local.ai-status.menubar" to quit' >/dev/null 2>&1 || true

mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
# 앱 아이콘(없으면 만든다)
[ -f "$ROOT/menubar/icon/AppIcon.icns" ] || sh "$ROOT/menubar/icon/build-icon.sh"
cp "$ROOT/menubar/icon/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
swiftc -O -swift-version 5 \
  -o "$APP/Contents/MacOS/AIStatus" \
  "$ROOT/menubar/main.swift" "$ROOT/menubar/StatusWindow.swift" "$ROOT/menubar/WebWindow.swift" \
  -framework AppKit -framework UserNotifications -framework SwiftUI -framework WebKit

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>local.ai-status.menubar</string>
  <key>CFBundleName</key><string>Pulse</string>
  <key>CFBundleDisplayName</key><string>Pulse</string>
  <key>CFBundleExecutable</key><string>AIStatus</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.5.0</string>
  <key>CFBundleVersion</key><string>5</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSAppleEventsUsageDescription</key><string>CLI 세션을 클릭했을 때 Ghostty에서 그 터미널 탭으로 이동하려고 사용해요.</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>AIStatusNode</key><string>$NODE</string>
  <key>AIStatusCLI</key><string>$CLI</string>
</dict>
</plist>
PLIST

codesign --force --sign - "$APP" >/dev/null
echo "설치됨: $APP"
