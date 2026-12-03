#!/usr/bin/env bash
# Builds the Routecast Android TV app on this server (no GitHub build needed).
# Run as root:  bash deploy/build-app.sh      Result: /root/routecast-player.apk
# The first run downloads Java, the Android build tools and Gradle (about 1 GB) and makes the signing key.
set -euo pipefail
SDK=/opt/android-sdk
GRADLE=/opt/gradle-8.7
SRC=/root/routecast-src
KEYS=/root/routecast-keys
say() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

say "Java and tools"
apt-get update -qq
apt-get install -y -qq openjdk-17-jdk-headless unzip git curl >/dev/null
export JAVA_HOME=$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")

if [ ! -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then
  say "Android build tools"
  mkdir -p "$SDK/cmdline-tools" /tmp/rc-sdk
  curl -fsSL -o /tmp/rc-sdk/tools.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
  unzip -q -o /tmp/rc-sdk/tools.zip -d /tmp/rc-sdk
  rm -rf "$SDK/cmdline-tools/latest" && mv /tmp/rc-sdk/cmdline-tools "$SDK/cmdline-tools/latest"
  rm -rf /tmp/rc-sdk
fi
export ANDROID_HOME=$SDK ANDROID_SDK_ROOT=$SDK
yes | "$SDK/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null 2>&1 || true
"$SDK/cmdline-tools/latest/bin/sdkmanager" "platforms;android-34" "build-tools;34.0.0" "platform-tools" >/dev/null

if [ ! -x "$GRADLE/bin/gradle" ]; then
  say "Gradle"
  curl -fsSL -o /tmp/gradle.zip https://services.gradle.org/distributions/gradle-8.7-bin.zip
  unzip -q -o /tmp/gradle.zip -d /opt && rm -f /tmp/gradle.zip
fi

say "Code"
if [ -d "$SRC/.git" ]; then git -C "$SRC" pull -q --ff-only; else git clone -q --depth 1 https://github.com/Rapportme/routecast "$SRC"; fi

# One signing key, kept on this server, so every later build installs over the earlier one.
if [ ! -f "$KEYS/routecast-release.jks" ]; then
  say "Signing key (made once, kept in $KEYS: include this folder in your backups)"
  mkdir -p "$KEYS" && chmod 700 "$KEYS"
  head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 28 > "$KEYS/password.txt"
  chmod 600 "$KEYS/password.txt"
  keytool -genkeypair -keystore "$KEYS/routecast-release.jks" -storetype PKCS12 -alias routecast -keyalg RSA -keysize 2048 \
    -validity 10950 -dname "CN=Routecast, O=Routecast, L=Kochi, C=IN" \
    -storepass "$(cat "$KEYS/password.txt")" -keypass "$(cat "$KEYS/password.txt")" >/dev/null 2>&1
fi
export RC_KEYSTORE_FILE="$KEYS/routecast-release.jks" RC_KEY_ALIAS=routecast
export RC_KEYSTORE_PASSWORD="$(cat "$KEYS/password.txt")" RC_KEY_PASSWORD="$(cat "$KEYS/password.txt")"
N=$(( $(cat "$KEYS/build-number" 2>/dev/null || echo 100) + 1 )); echo "$N" > "$KEYS/build-number"
export RC_VERSION_CODE=$N

say "Building app version 1.1.$N (a few minutes)"
"$GRADLE/bin/gradle" -p "$SRC/android" --no-daemon -q assembleRelease
cp "$SRC"/android/app/build/outputs/apk/release/*.apk /root/routecast-player.apk

say "Done"
ls -la /root/routecast-player.apk
echo "On your Mac:  scp root@$(hostname -I | cut -d" " -f1):/root/routecast-player.apk ~/Downloads/"
