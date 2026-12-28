# Agent Manager for desktop and mobile

These clients open or create a private Hugging Face Space. Your agents still run on the Space. Teammates need access to that Space and should use their own Hugging Face accounts. Only open a deployment you trust with shell access.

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

### Sign in

1. Select **Sign in with Hugging Face**. Use your usual browser, password manager or passkey. The default build uses the [Hugging Face device client](https://github.com/huggingface/huggingface_hub/blob/main/src/huggingface_hub/utils/_oauth_device.py) also used by [Reachy](https://github.com/pollen-robotics/reachy_mini/blob/main/src/reachy_mini/apps/sources/hf_auth.py). No OAuth registration is needed. The browser may identify this client as the HF CLI.
2. Return to the launcher to see the short code if the browser covers it. Tap the code to copy it or type it on the Hugging Face device page. Approve only the request you initiated with that exact code. Return to Agent Manager. A registered PKCE build skips the code entry.
3. If the grant cannot read your Space, choose **Sign out** and expand **Or paste an HF access token**. Use **Create a token** in your browser. Give it read access to your private Space and confirm the permissions before creating it. A fine-grained, repo-specific token is preferable. Paste it only in the launcher. A read-only grant may require browser duplication.

### Open or create a Space

- **Use an existing Agent Manager** shows Docker Spaces in your personal namespace with an Agent Manager name or card title. Choose **All Docker Spaces** for custom names. Only private Docker Spaces can open. Check the deployment before granting it access. Enter `owner/name` for a team Space or paste its Hub link. The launcher also resolves root `https://…hf.space` addresses from your personal or organization listings. For unlisted hosts use the repository ID. Organization access may require an additional grant.
- **Create a new Agent Manager** duplicates [the template](https://huggingface.co/spaces/lvwerra/agent-manager-template) under your username with private visibility and CPU Basic. With insufficient creation permissions, choose **Duplicate in browser**, use the same account and exact name, choose **Private**, then return. Check that a private read-write bucket is mounted at `/data` before signing in to agents. Duplication alone does not ensure durable storage.
- The launcher checks Hub runtime status every five seconds, wakes sleeping Spaces, and opens after RUNNING and an authenticated health check. Cancel stops waiting and leaves any created repo intact. Check the Hub logs after a build error, a pause or a 20-minute timeout. An already open AM handles its own socket reconnects. Reopen when the Space session expires.
- On **desktop**, use the tray or Cmd/Ctrl+Shift+S to switch. Cmd+W hides the Mac workspace. Cmd/Ctrl+F finds text. The badge shows the total unread message count across the tab bar. On **mobile**, tap **Switch Space** to return. A link such as `agentmanager://open?space=you%2Fagent-manager` only fills the form. Confirm the destination before opening.
- **Sign out** removes the launcher grant locally. Your browser may still be signed in. Revoke access separately in [connected applications](https://huggingface.co/settings/connected-applications) or [access tokens](https://huggingface.co/settings/tokens) when needed.

### Optional Agent Manager OAuth branding

Register one [public OAuth application](https://huggingface.co/docs/hub/oauth) in Hugging Face Settings → Connected Applications with the redirect URIs `http://127.0.0.1/callback` and `agentmanager://oauth/callback`. Allow `openid profile read-repos contribute-repos`. Set the repository **Actions variable** `HF_OAUTH_CLIENT_ID` to the public client ID for release builds or export it before `npm start` or `npm run sync:ios` / `npm run sync:android` locally. Rebuild. No client secret belongs in either app. The desktop callback binds only to loopback on an ephemeral port. Mobile uses the registered custom scheme. Both validate state and use S256 PKCE. If the OS kills the app before the callback, start again.

## Trust boundaries and updates

- Both clients bundle the launcher from `apps/`. The existing web build, PWA, framing rules, request admission, visibility lock and Web Push are unchanged. Credentials never enter links or remote JavaScript. The launcher sends an account Bearer only to the Hub API, with redirects disabled. OAuth forms go to fixed Hub endpoints. The launcher honors returned expiry and rotates refresh credentials when issued. Sign in again if a grant expires without refresh.
- The launcher checks identity, private Docker metadata, canonical host, the Hub [Space JWT endpoint](https://huggingface.co/.well-known/openapi.json) and health before opening. A [Space-specific token](https://github.com/gradio-app/gradio/blob/main/client/js/src/helpers/init_helpers.ts) keeps the account credential away from the deployment. The edge cookie is an observed HF convention. A refused session returns to the launcher. Never disable request admission to work around it.
- Electron stores the encrypted grant with [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage). Systems without secure storage, including Linux with a plaintext backend, run in memory only. Each Space has a separate persistent sandboxed partition. Sign-out clears these partitions. The request hook checks the active view, initiating origin and exact HTTPS or WSS destination on each hop. It preserves existing application authorization and withholds the injected Space Bearer from boards, popups and other origins.
- Only the bundled mobile launcher has the Capacitor bridge. It reads and writes the grant through iOS Keychain or Android Keystore-backed preferences. The separate remote view receives a Secure, HttpOnly, host-only `spaces-jwt` cookie before its first navigation through [WKHTTPCookieStore](https://developer.apple.com/documentation/webkit/wkhttpcookiestore) or [Android CookieManager](https://developer.android.com/reference/android/webkit/CookieManager). iOS uses an ephemeral store. Android removes the Space cookie on close. System browser login does not automatically populate either web view. Third-party board sign-in still depends on OS cookie policy and may require the external browser. External board origins never get the Space credential.
- Signed macOS release builds check GitHub Releases with electron-updater at startup. Uncheck **Agent Manager → Check for updates on startup** to opt out. Development and unsigned builds skip update checks. Install new Windows and Linux releases manually.

## Native projects and local verification

Use Node 24 and `npm ci` inside each client. In desktop run `npm test`, `npm run typecheck`, `npm start`, `npm run pack` or `npm run package` for the host OS. In mobile run `npm test` and `npm run build`. Both sync commands build first.

| Target | Local build |
| --- | --- |
| Android | JDK 21, Android SDK 35. Run `npm run sync:android`, then `cd android && ./gradlew assembleDebug`. AndroidManifest.xml declares Internet access and the agentmanager open and OAuth callback intents. Cleartext traffic and app backups are disabled. |
| iOS | Xcode 26 with Swift Package Manager. Run `npm run sync:ios`, open `ios/App/App.xcodeproj`, select the App scheme and your development team for local device builds. Info.plist registers agentmanager. The [Preferences privacy manifest](https://capacitorjs.com/docs/v7/apis/preferences) declares UserDefaults reason CA92.1. |

Before distributing, use a test account and a private Space on actual iOS, Android and desktop hardware. Complete device consent, confirm the granted scopes and check refresh after expiry. Test PKCE separately if configured. Verify password manager and passkey behavior in the system browser. Run a disposable private duplication and confirm the storage mount. Linux Chromium and WebKit tests cannot certify device AutoFill or browser return. Confirm Hub login survives restart, a second Space opens, a terminal streams over WSS, board login and external links behave correctly, and airplane mode recovers. Check that signing, stapling, updates and TestFlight processing succeed with the actual team credentials.

## Optional native push

Push is off by default. For a future rollout, enable Push Notifications on the iOS App ID and target and regenerate the profile. Supply Android's Firebase google-services.json locally or through CI. Only then build with `VITE_ENABLE_PUSH=true` and opt in. The plugin handles registration and notification taps. Device registration delivery and the relay still need implementation.

A stateless relay can keep APNs/FCM credentials outside user Spaces. Have each authenticated Space store its own revocable device enrollment. It sends a short-lived signed request containing a device handle, platform, generic alert, expiry and validated Space link to the relay. Verify the sender, expiry and destination, rate limit requests and return invalid-device responses to the owning Space for cleanup. Keep prompts, transcripts, HF tokens and device identifiers out of logs. Existing browser subscriptions continue through server/src/push.js.
