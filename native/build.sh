#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
app="$PWD/.local/Gemini T3 Task.app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.t3.gemini-task</string>
<key>CFBundleExecutable</key><string>Gemini T3 Task</string>
<key>CFBundleName</key><string>Gemini T3 Task</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
swiftc native/task.swift -o "$app/Contents/MacOS/Gemini T3 Task"
codesign --force --sign - "$app"
