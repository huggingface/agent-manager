#!/usr/bin/env bash
set -euo pipefail
if [[ -z "$MAC_CERTIFICATE_P12_BASE64$MAC_CERTIFICATE_PASSWORD" ]]; then
  echo 'Unsigned macOS dry run'
  CSC_IDENTITY_AUTO_DISCOVERY=false npm run package -- --mac -c.mac.identity=null -c.mac.notarize=false
  exit 0
fi

: "${MAC_CERTIFICATE_P12_BASE64:?}" "${MAC_CERTIFICATE_PASSWORD:?}" "${APPLE_ID:?}" "${APPLE_APP_SPECIFIC_PASSWORD:?}" "${APPLE_TEAM_ID:?}"
export CSC_LINK="$MAC_CERTIFICATE_P12_BASE64" CSC_KEY_PASSWORD="$MAC_CERTIFICATE_PASSWORD"
npm pkg set --json signedRelease=true
npm run package -- --mac -c.forceCodeSigning=true -c.dmg.sign=true
for app in release/mac*/*.app; do
  codesign --verify --deep --strict "$app"
  xcrun stapler validate "$app"
done
# electron-builder notarizes and staples the .app before creating archives.
# Submit the distribution images as well.
for image in release/*.dmg; do
  xcrun notarytool submit "$image" --wait --apple-id "$APPLE_ID" \
    --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID"
  xcrun stapler staple "$image"
  xcrun stapler validate "$image"
done
