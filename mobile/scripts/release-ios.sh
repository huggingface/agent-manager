#!/usr/bin/env bash
set -euo pipefail
umask 077
tmp=$(mktemp -d)
keychain="$tmp/signing.keychain-db"
profile=""
api_key=""
cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  if [[ -n "$profile" ]]; then rm -f "$profile"; fi
  if [[ -n "$api_key" ]]; then rm -f "$api_key"; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

project=ios/App/App.xcodeproj
settings=(-project "$project" -scheme App -configuration Release -destination 'generic/platform=iOS'
          "CURRENT_PROJECT_VERSION=$BUILD_NUMBER" "MARKETING_VERSION=$APP_VERSION")

if [[ -z "$IOS_CERTIFICATE_P12_BASE64$IOS_CERTIFICATE_PASSWORD$IOS_PROFILE_BASE64" ]]; then
  if [[ "$UPLOAD_TESTFLIGHT" == true ]]; then echo 'Missing iOS signing credentials' >&2; exit 1; fi
  echo 'Unsigned iOS compile check only'
  xcodebuild "${settings[@]}" -derivedDataPath "$tmp/build" CODE_SIGNING_ALLOWED=NO build
  mkdir -p output
  ditto -c -k --keepParent "$tmp/build/Build/Products/Release-iphoneos/App.app" output/unsigned-ios.zip
  exit 0
fi

: "${IOS_CERTIFICATE_P12_BASE64:?}" "${IOS_CERTIFICATE_PASSWORD:?}" "${IOS_PROFILE_BASE64:?}" "${APPLE_TEAM_ID:?}"
if [[ "$UPLOAD_TESTFLIGHT" == true ]]; then
  : "${APP_STORE_CONNECT_API_KEY_ID:?}" "${APP_STORE_CONNECT_API_ISSUER_ID:?}" "${APP_STORE_CONNECT_API_KEY_P8:?}"
fi
password=$(openssl rand -hex 24)
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security list-keychains -d user -s "$keychain" "$HOME/Library/Keychains/login.keychain-db"
printf %s "$IOS_CERTIFICATE_P12_BASE64" | base64 -D > "$tmp/dist.p12"
security import "$tmp/dist.p12" -P "$IOS_CERTIFICATE_PASSWORD" -k "$keychain" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null

printf %s "$IOS_PROFILE_BASE64" | base64 -D > "$tmp/app.mobileprovision"
security cms -D -i "$tmp/app.mobileprovision" > "$tmp/profile.plist"
uuid=$(/usr/libexec/PlistBuddy -c 'Print :UUID' "$tmp/profile.plist")
app_id=$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:application-identifier' "$tmp/profile.plist")
[[ "$app_id" == "$APPLE_TEAM_ID.co.huggingface.agentmanager" ]] || { echo 'Wrong team or bundle ID' >&2; exit 1; }
profiles="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
mkdir -p "$profiles"
profile="$profiles/$uuid.mobileprovision"
cp "$tmp/app.mobileprovision" "$profile"

# Apply manual provisioning to App only, leaving Swift package targets alone.
sed -i '' "s/CODE_SIGN_STYLE = Automatic;/CODE_SIGN_STYLE = Manual; DEVELOPMENT_TEAM = $APPLE_TEAM_ID; CODE_SIGN_IDENTITY = \"Apple Distribution\"; PROVISIONING_PROFILE_SPECIFIER = \"$uuid\";/" "$project/project.pbxproj"
xcodebuild "${settings[@]}" -archivePath "$tmp/App.xcarchive" archive
cat > "$tmp/export.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>signingStyle</key><string>manual</string>
  <key>teamID</key><string>$APPLE_TEAM_ID</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>provisioningProfiles</key><dict>
    <key>co.huggingface.agentmanager</key><string>$uuid</string>
  </dict>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$tmp/App.xcarchive" -exportOptionsPlist "$tmp/export.plist" -exportPath output

if [[ "$UPLOAD_TESTFLIGHT" == true ]]; then
  mkdir -p "$HOME/.appstoreconnect/private_keys"
  api_key="$HOME/.appstoreconnect/private_keys/AuthKey_$APP_STORE_CONNECT_API_KEY_ID.p8"
  printf '%s\n' "$APP_STORE_CONNECT_API_KEY_P8" > "$api_key"
  xcrun altool --upload-app -f output/*.ipa -t ios \
    --apiKey "$APP_STORE_CONNECT_API_KEY_ID" --apiIssuer "$APP_STORE_CONNECT_API_ISSUER_ID"
fi
