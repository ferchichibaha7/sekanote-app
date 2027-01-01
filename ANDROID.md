# sekanote for Android (phone + tablet)

Built with Tauri 2 mobile from the same frontend and Rust core as the desktop app.

## Build
```bash
export ANDROID_HOME=/opt/android-sdk NDK_HOME=$ANDROID_HOME/ndk/28.2.13676358
npx tauri android build --apk          # universal APK (arm64, armv7, x86, x86_64)
# The generated gradle project outputs an unsigned release APK; align + sign it:
BT=$ANDROID_HOME/build-tools/36.0.0
APK=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
$BT/zipalign -f -p 4 $APK /tmp/aligned.apk
$BT/apksigner sign --ks your-key.jks --ks-key-alias your-alias \
  --ks-pass file:/path/to/password.txt --out sekanote-android.apk /tmp/aligned.apk
```

## Moving from MyMind
sekanote has a new app id (`app.sekadev.sekanote`), so it installs next to MyMind instead of replacing it. Sync MyMind to
Google Drive, connect sekanote to the same account and get the vault from there. Uninstall MyMind only after that.

## Signing key
Use your own key. Keep it and its password out of git (both are git-ignored) and back them up: Android only installs updates signed with the same key.

## Install
Copy `sekanote-android.apk` to the phone or tablet, open it, and allow "Install unknown apps" for your file manager or browser.

## Where notes live
The default vault is in the app's private storage (`/data/data/app.sekadev.sekanote`). Use Google Drive sync (cloud icon in the sidebar) to keep it in sync with the desktop.

## Google sign-in on Android
Sign-in opens your browser. After you approve, Google redirects to `http://127.0.0.1:<port>`, which the app listens on; then switch back to sekanote.
Caveats:
- It uses the same "Desktop app" OAuth client as the desktop build (Google's loopback flow). If Android kills the app while you're in the browser (rare, low-memory devices), tap Sign in again.
- Google could at some point require a native Android OAuth client for mobile; that would need an app-link or custom-scheme redirect instead.

## Touch layout
- Phones (narrower than 900px): the sidebar is a drawer (swipe from the left edge or tap the top-left button; tap outside or swipe left to close), a single title bar, a bottom dock with 44px targets, dialogs as bottom sheets, long-press for context menus.
- Tablets: the desktop layout with touch-sized targets.
