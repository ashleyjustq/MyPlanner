#!/usr/bin/env bash
# Builds FamilyBoard.apk with the plain Android SDK tools (no Gradle).
# Needs ANDROID_HOME with a platform (android-3x) and build-tools installed;
# GitHub's ubuntu runners have both. Output: out/FamilyBoard.apk
set -euo pipefail
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
PLATFORM="$(ls -d "$SDK"/platforms/android-* | sort -V | tail -1)"
echo "build-tools: $BT"; echo "platform: $PLATFORM"
rm -rf out && mkdir -p out/res out/classes out/dex
"$BT/aapt2" compile --dir res -o out/res/
"$BT/aapt2" link -o out/unsigned.apk -I "$PLATFORM/android.jar" --manifest AndroidManifest.xml \
  --min-sdk-version 21 --target-sdk-version 34 out/res/*.flat
javac -source 8 -target 8 -bootclasspath "$PLATFORM/android.jar" -classpath "$PLATFORM/android.jar" \
  -d out/classes $(find src -name '*.java')
"$BT/d8" --min-api 21 --output out/dex $(find out/classes -name '*.class') --lib "$PLATFORM/android.jar"
(cd out/dex && zip -q ../unsigned.apk classes.dex)
"$BT/zipalign" -f -p 4 out/unsigned.apk out/aligned.apk
# The keystore is committed on purpose so every build has the same signature
# (lets `adb install -r` update in place). It is not a secret: installing
# anything on the screen already requires adb access on the home network.
"$BT/apksigner" sign --ks release.keystore --ks-pass pass:familyboard --key-pass pass:familyboard \
  --ks-key-alias board --out out/FamilyBoard.apk out/aligned.apk
"$BT/apksigner" verify --print-certs out/FamilyBoard.apk | head -3
ls -la out/FamilyBoard.apk
