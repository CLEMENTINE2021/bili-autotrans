#!/bin/sh
# Builds BiliAutoTrans-<version>-macos-<arch>.dmg from dist/darwin-<arch>/BiliAutoTrans.
# Usage: packaging/macos/package-macos.sh <version>   (run on macOS)
#
# The app is NOT notarized. Executable code is signed ad hoc, which Apple Silicon requires
# for any native binary to run. Users still have to approve the first launch (right-click >
# Open), or run: xattr -dr com.apple.quarantine /Applications/BiliAutoTrans.app
set -eu

VERSION="${1:?usage: package-macos.sh <version>}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

case "$(uname -m)" in
  arm64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

SRC="$ROOT/dist/darwin-$ARCH/BiliAutoTrans"
OUT="$ROOT/dist/release"
NAME="BiliAutoTrans-$VERSION-macos-$ARCH"

[ -d "$SRC" ] || { echo "Missing $SRC - run 'npm run build:bundle' first." >&2; exit 1; }
mkdir -p "$OUT"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/dmg/BiliAutoTrans.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp -R "$SRC" "$APP/Contents/Resources/app"

echo "==> Ad-hoc signing native code"
find "$APP/Contents/Resources/app" -type f \( -name '*.node' -o -name '*.dylib' -o -name 'ffmpeg' \) \
  -exec codesign --force --sign - {} \;

cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>BiliAutoTrans</string>
  <key>CFBundleDisplayName</key><string>Bili AutoTrans</string>
  <key>CFBundleIdentifier</key><string>local.bili-autotrans</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>13.5</string>
</dict>
</plist>
EOF

# The app has no window of its own: it opens Terminal running the server, and closing that
# Terminal window stops it. A .command file opens in Terminal without any permission prompt.
cat > "$APP/Contents/Resources/BiliAutoTrans.command" <<'EOF'
#!/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)/app"
exec "$DIR/runtime/node" "$DIR/src/launcher.js"
EOF
cat > "$APP/Contents/Resources/BiliAutoTrans-Server.command" <<'EOF'
#!/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)/app"
exec "$DIR/runtime/node" "$DIR/src/launcher.js" --server
EOF
cat > "$APP/Contents/MacOS/launcher" <<'EOF'
#!/bin/sh
RES="$(cd "$(dirname "$0")/../Resources" && pwd)"
exec open -a Terminal "$RES/BiliAutoTrans.command"
EOF
chmod +x "$APP/Contents/MacOS/launcher" "$APP/Contents/Resources/BiliAutoTrans.command" "$APP/Contents/Resources/BiliAutoTrans-Server.command"

cat > "$STAGE/dmg/BiliAutoTrans-Server.command" <<'EOF'
#!/bin/sh
HERE="$(cd "$(dirname "$0")" && pwd)"
for CAND in \
  "$HERE/BiliAutoTrans.app/Contents/Resources/app" \
  "$HERE/Contents/Resources/app" \
  "/Applications/BiliAutoTrans.app/Contents/Resources/app" \
  "$HOME/Applications/BiliAutoTrans.app/Contents/Resources/app"; do
  if [ -x "$CAND/run-server.sh" ]; then
    exec "$CAND/run-server.sh" "$@"
  fi
done
echo "Could not locate BiliAutoTrans.app" >&2
exit 1
EOF
chmod +x "$STAGE/dmg/BiliAutoTrans-Server.command"

ln -s /Applications "$STAGE/dmg/Applications"

echo "==> $NAME.dmg"
hdiutil create -volname "Bili AutoTrans" -srcfolder "$STAGE/dmg" -ov -format UDZO "$OUT/$NAME.dmg"
echo "Done."
