#!/bin/sh
set -eu

# Debian removal runs as root. Remove only regular, non-symlink manifests
# that still point to this exact packaged launcher and pinned extension.
for home_root in /home /root; do
  [ -d "$home_root" ] || continue
  find "$home_root" -type f \
    -path '*/google-chrome/NativeMessagingHosts/com.continue.desktop.json' \
    -exec sh -c '
      manifest=$1
      [ ! -L "$manifest" ] || exit 0
      grep -Fq '"'"'"name": "com.continue.desktop"'"'"' "$manifest" || exit 0
      grep -Fq '"'"'"path": "/opt/Continue Desktop/resources/native-host/launcher.sh"'"'"' "$manifest" || exit 0
      grep -Fq '"'"'"chrome-extension://pjnnfabgdliijhdadaiaagbagjgehfnf/"'"'"' "$manifest" || exit 0
      rm -f -- "$manifest"
    ' sh {} \; 2>/dev/null || true
done

if command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}' || true
else
  rm -f '/usr/bin/${executable}'
fi

apparmor_profile='/etc/apparmor.d/${executable}'
if [ -f "$apparmor_profile" ]; then
  if command -v apparmor_parser >/dev/null 2>&1; then
    apparmor_parser --remove "$apparmor_profile" >/dev/null 2>&1 || true
  fi
  rm -f "$apparmor_profile"
fi

exit 0
