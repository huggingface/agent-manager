# Agent Manager for desktop and mobile

These clients open your existing Hugging Face Space. Your agents still run on the Space. Teammates need access to that Space and should use their own Hugging Face accounts. Only open a deployment you trust with shell access.

## Apple setup for the first release

1. Confirm active Apple Developer Program membership, accept outstanding agreements and copy the ten-character Team ID. In Certificates, Identifiers & Profiles register the explicit iOS App ID `co.huggingface.agentmanager`. Create the matching iOS app in App Store Connect with a unique SKU. The desktop app uses `co.huggingface.agentmanager.desktop` and is distributed outside the Mac App Store.
2. On a Mac, create certificate signing requests in Keychain Access. Issue a [Developer ID Application certificate](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/) for macOS and an **Apple Distribution** certificate for iOS. Install both, then export each identity **including its private key** from My Certificates to its own password-protected .p12. Keep secure backups.
3. Create an [App Store Connect distribution profile](https://developer.apple.com/help/account/provisioning-profiles/create-an-app-store-provisioning-profile) for the iOS App ID and that Apple Distribution certificate. Download the .mobileprovision. Leave push off initially. Confirm the profile's application identifier matches the team and bundle ID.
4. Enable two-factor authentication and create an app-specific password at [account.apple.com](https://account.apple.com/) for notarization. In App Store Connect → Users and Access → Integrations → [App Store Connect API](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api), request access if necessary. Generate a **team key** with Developer access for uploads, copy Key ID and Issuer ID and save the private .p8 immediately. Apple offers it for download once.
5. In the repository's **Settings → Secrets and variables → Actions**, add the following repository secrets. Encode each binary file separately on macOS with `base64 -i path/to/file | tr -d '\n' | pbcopy`. Paste the .p8 as raw multiline text. Keep all credentials outside this repository. Protect release tags and only run releases on reviewed commits.

| GitHub Actions secret | Value |
| --- | --- |
| `APPLE_TEAM_ID` | Developer team ID shared by both builds |
| `MAC_CERTIFICATE_P12_BASE64` | Base64 Developer ID Application identity |
| `MAC_CERTIFICATE_PASSWORD` | Password used to export that .p12 |
| `APPLE_ID` | Apple Account email used for notarization |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for notarytool |
| `IOS_CERTIFICATE_P12_BASE64` | Base64 Apple Distribution identity |
| `IOS_CERTIFICATE_PASSWORD` | Password used to export the iOS .p12 |
| `IOS_PROFILE_BASE64` | Base64 App Store Connect .mobileprovision |
| `APP_STORE_CONNECT_API_KEY_ID` | Team API Key ID |
| `APP_STORE_CONNECT_API_ISSUER_ID` | Issuer ID from the API page |
| `APP_STORE_CONNECT_API_KEY_P8` | Complete PEM, including BEGIN and END lines |

Optional Android signing uses `ANDROID_KEYSTORE_BASE64` (base64 upload keystore), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Back up this identity for future updates. With all four set, the job produces a signed release APK and a signed AAB for manual Play Console internal testing. With all four absent it produces a debug APK.

## Build and distribute

- **Preflight.** Apps CI runs on app and workflow changes without signing secrets. It tests both packages, builds the unpacked Linux app, macOS and Windows installers, the mobile web bundle, an Android debug APK and an unsigned iOS app.
- **Manual build.** Once [the workflow is on the default branch](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow), choose Actions → Apps release → Run workflow. Select a reviewed ref and platform. First run `macos` and `ios` with upload off. Download the workflow artifacts and check notarization and the archive export. Missing certificate sets produce unsigned dry runs. Incomplete signing sets fail. Unsigned Apple builds are for validation only.
- **TestFlight.** Run again with `platform=ios` and `upload_testflight=true`. The job uses a temporary keychain, manual signing and [altool](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) to upload the IPA. Wait for processing, answer export compliance questions, create an internal TestFlight group, add the processed build and invite App Store Connect users. External testers may require Beta App Review.
- **Tags.** Pushing `app-v1.2.3` builds every platform as version `1.2.3` and creates a **draft** GitHub release with desktop artifacts and any release APK. Manual builds use the desktop package version. Build numbers use workflow run number × 100 plus run attempt. A tag alone never uploads to TestFlight. Review the draft, remove unsigned Apple dry runs and verify a clean install before publishing. Keep both architecture ZIPs, blockmaps and `latest-mac.yml` together and mark the signed release latest for updates. IPAs and Play bundles stay in Actions artifacts.

## Install and connect

Get installers from the team's approved [GitHub release](https://github.com/huggingface/agent-manager/releases). Check the source and signing status before opening anything.

| Device | Steps |
| --- | --- |
| macOS | Choose arm64 for Apple silicon or x64 for Intel. Open the notarized DMG, drag Agent Manager to Applications and launch it there. |
| Linux | Pick x86_64/amd64 or arm64. Run `chmod +x Agent-Manager-*.AppImage` and open it, or install the matching .deb with `sudo apt install ./Agent-Manager-*.deb` from a folder with only that package. |
| Windows | Open the x64 NSIS .exe and follow the prompts. Windows signing is not configured. Follow your organization's policy for unsigned installers. |
| iOS | Install TestFlight, accept the invitation and tap Install. An archive exported for the App Store cannot be sideloaded directly. |
| Android | Use the Play internal testing link or open the signed .apk from the approved release. Allow installation from that source only if policy permits, then turn the permission back off. Debug builds can require uninstalling before moving to another signing key. |

Enter the direct root URL, for example `https://you-agent-manager.hf.space`, an optional label, then **Save and open**. Paths, ports, embedded credentials, query strings and fragments are rejected. A standard name maps to the owner's `agent-manager` Hub page. For a custom name, sign in on the Hub and navigate to the actual Space there. A private Space can appear as a 404 before login.

**Desktop.** Use **Spaces → Sign in on Hugging Face**, then **Open direct URL** if needed. Switch via the tray or Cmd/Ctrl+Shift+S. Cmd+W hides the Mac workspace. Cmd/Ctrl+F finds text. The badge counts rendered attention rows and Windows shows an overlay. A separate persistent browser partition holds each Space's cookies. **Forget** clears the partition and removes the entry. To replace or clear a token, save the same URL with the new token or a blank field.

**Mobile.** Tap **Sign in** for Hub login, **Direct** for a top-level Space or **Switch Space** to return. The native views share a browser cookie store within the app. Sign out on the Hub when changing accounts. **Forget** removes the label, address and wake token. WKWebView and Android cookie policies can limit embedded Hub or external Msgboard sessions. If an embedded login loops, try Direct after Hub sign-in or open the Hub page in your normal browser. The clients leave browser and board cookie protections in place.

Offline or waking Spaces retry after 2, 4, 8, 16 and then 30 seconds. **Retry** and app resume retry immediately while waiting. An already open AM page handles its own socket reconnect. A link such as `agentmanager://open?space=https%3A%2F%2Fyou-agent-manager.hf.space` only fills the form. Confirm the destination before opening it.

## Trust boundaries and updates

- Both apps load the deployed web UI. The web build, PWA, cookies, request admission, framing CSP, visibility lock and Web Push remain unchanged. Remote content runs outside the launcher. The Electron workspace is sandboxed with context isolation and Node integration disabled. Board frames retain their original origins. Hub sign-in windows use the same partition, and ordinary HTTP(S) links go to the system browser.
- Use a fine-grained token restricted to your own Space if needed. The desktop main process uses Electron [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) and refuses Linux's plaintext fallback. Only encrypted token data goes into spaces.json. The request hook checks the active workspace and exact HTTPS origin or matching WSS endpoint on every hop. It preserves app authorization and withholds the injected token from board frames, popups and external destinations.
- On mobile, only the bundled launcher has the Capacitor bridge. Preferences contains labels and origins. **Wake token** opens a native prompt and uses Keychain on iOS or Keystore-backed encrypted preferences on Android. It authorizes only a native `GET /api/health` with redirects disabled. The remote view and WebSocket use interactive HF login. **A wake token alone cannot sign you into the web view.** Leave the prompt blank to remove the token.
- Signed macOS release builds check GitHub Releases with electron-updater at startup. Uncheck **Agent Manager → Check for updates on startup** to opt out. Development and unsigned builds skip update checks. Install new Windows and Linux releases manually.

## Native projects and local verification

Use Node 24 and `npm ci` inside each client. In desktop run `npm test`, `npm run typecheck`, `npm start`, `npm run pack` or `npm run package` for the host OS. In mobile run `npm test` and `npm run build`. Both sync commands build first.

| Target | Local build |
| --- | --- |
| Android | JDK 21, Android SDK 35. Run `npm run sync:android`, then `cd android && ./gradlew assembleDebug`. AndroidManifest.xml declares Internet access and the agentmanager open intent. Cleartext traffic and app backups are disabled. |
| iOS | Xcode 26 with Swift Package Manager. Run `npm run sync:ios`, open `ios/App/App.xcodeproj`, select the App scheme and your development team for local device builds. Info.plist registers agentmanager. The [Preferences privacy manifest](https://capacitorjs.com/docs/v7/apis/preferences) declares UserDefaults reason CA92.1. |

Before distributing, test a real private Space on each device. Confirm Hub login survives restart, a second Space opens, a terminal streams over WSS, board login and external links behave correctly, and airplane mode recovers. Check that signing, stapling, updates and TestFlight processing succeed with the actual team credentials.

## Optional native push

Push is off by default. For a future rollout, enable Push Notifications on the iOS App ID and target and regenerate the profile. Supply Android's Firebase google-services.json locally or through CI. Only then build with `VITE_ENABLE_PUSH=true` and opt in. The plugin handles registration and notification taps. Device registration delivery and the relay still need implementation.

A stateless relay can keep APNs/FCM credentials outside user Spaces. Have each authenticated Space store its own revocable device enrollment. It sends a short-lived signed request containing a device handle, platform, generic alert, expiry and validated Space link to the relay. Verify the sender, expiry and destination, rate limit requests and return invalid-device responses to the owning Space for cleanup. Keep prompts, transcripts, HF tokens and device identifiers out of logs. Existing browser subscriptions continue through server/src/push.js.
