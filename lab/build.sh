#!/usr/bin/env bash
# Builds the one test binary the lab drives: build.sh <android|windows> <commit>
set -euo pipefail
platform=$1
# The page shows its build number. A high one still asks for updates and is told there is none.
export GITHUB_SHA=$2 GITHUB_RUN_NUMBER=900000
mkdir -p kept
cd version
npm ci
if [[ $platform == android ]]; then
  "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" 'build-tools;36.0.0' 'platforms;android-36'
  rustup target add x86_64-linux-android
  NDK_HOME="$(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)"
  test -n "$NDK_HOME"
  export NDK_HOME
  npm run native:android -- init --ci --skip-targets-install
  node tools/retry-command.mjs node tools/native-build.mjs android build --debug --apk --target x86_64 --ci
  find src-tauri/gen/android/app/build/outputs/apk -name '*.apk' -print
  cp "$(find src-tauri/gen/android/app/build/outputs/apk -name '*.apk' -path '*debug*' | head -1)" ../kept/app.apk
else
  node tools/native-build.mjs icons
  node tools/retry-command.mjs node tools/native-build.mjs desktop build --debug --no-bundle
  find src-tauri/target/debug -maxdepth 1 -name '*.exe' -print
  cp "$(find src-tauri/target/debug -maxdepth 1 -name '*.exe' | head -1)" ../kept/app.exe
fi
ls -l ../kept
