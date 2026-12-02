#!/bin/sh
# Builds Linux release artifacts from dist/linux-<arch>/BiliAutoTrans:
#   BiliAutoTrans-<version>-linux-<arch>.tar.gz   (always)
#   BiliAutoTrans-<version>-linux-<arch>.deb      (only when dpkg-deb is available)
# Usage: packaging/linux/package-linux.sh <version>
set -eu

VERSION="${1:?usage: package-linux.sh <version>}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

case "$(uname -m)" in
  x86_64) ARCH=x64; DEB_ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64; DEB_ARCH=arm64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

SRC_PARENT="$ROOT/dist/linux-$ARCH"
SRC="$SRC_PARENT/BiliAutoTrans"
OUT="$ROOT/dist/release"
NAME="BiliAutoTrans-$VERSION-linux-$ARCH"
MAINTAINER="${DEB_MAINTAINER:-bili-autotrans maintainers <noreply@example.invalid>}"

[ -d "$SRC" ] || { echo "Missing $SRC - run 'npm run build:bundle' first." >&2; exit 1; }
mkdir -p "$OUT"

echo "==> $NAME.tar.gz"
tar -C "$SRC_PARENT" -czf "$OUT/$NAME.tar.gz" BiliAutoTrans

if ! command -v dpkg-deb >/dev/null 2>&1; then
  echo "dpkg-deb not found, skipping .deb"
  exit 0
fi

echo "==> $NAME.deb"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/DEBIAN" "$STAGE/opt" "$STAGE/usr/bin" "$STAGE/usr/share/applications"
cp -a "$SRC" "$STAGE/opt/bili-autotrans"
ln -s /opt/bili-autotrans/run.sh "$STAGE/usr/bin/bili-autotrans"
ln -s /opt/bili-autotrans/run-server.sh "$STAGE/usr/bin/bili-autotrans-server"

# Terminal=true keeps a window open; closing it stops the local server.
cat > "$STAGE/usr/share/applications/bili-autotrans.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Bili AutoTrans
Comment=Local Bilibili web player
Exec=bili-autotrans
Terminal=true
Categories=AudioVideo;Video;Player;
EOF

cat > "$STAGE/usr/share/applications/bili-autotrans-server.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Bili AutoTrans (Server Mode)
Comment=Bili AutoTrans LAN / network sharing server
Exec=bili-autotrans-server
Terminal=true
Categories=AudioVideo;Video;Player;
EOF

cp "$STAGE/usr/share/applications/bili-autotrans-server.desktop" "$STAGE/opt/bili-autotrans/BiliAutoTrans-Server.desktop"

SIZE_KB="$(du -sk "$STAGE/opt" | cut -f1)"
cat > "$STAGE/DEBIAN/control" <<EOF
Package: bili-autotrans
Version: $VERSION
Section: video
Priority: optional
Architecture: $DEB_ARCH
Installed-Size: $SIZE_KB
Maintainer: $MAINTAINER
Recommends: xdg-utils
Replaces: pipepipe-biliweb
Conflicts: pipepipe-biliweb
Description: Local Bilibili web player
 Runs a local server on 127.0.0.1 and opens the player in your browser.
 Models and caches are stored per user in ~/.local/share/BiliAutoTrans.
EOF

find "$STAGE" -type d -exec chmod 755 {} +
dpkg-deb --root-owner-group --build "$STAGE" "$OUT/$NAME.deb"
echo "Done."
