#!/usr/bin/env bash
# Creates a disposable phone, starts it without a window and waits until it is quiet: emulator.sh [1 to 4]
# The number is a trial: which way the Wi-Fi goes, and how many dots are drawn.
set -euo pipefail
export ANDROID_AVD_HOME="$RUNNER_TEMP/lab-avd"
tools="$ANDROID_HOME/cmdline-tools/latest/bin"
adb="$ANDROID_HOME/platform-tools/adb"
image='system-images;android-35;google_apis;x86_64'
"$tools/sdkmanager" 'platform-tools' 'emulator' "$image" > "$RUNNER_TEMP/sdkmanager.log" || { tail -n 40 "$RUNNER_TEMP/sdkmanager.log"; exit 1; }
mkdir -p "$ANDROID_AVD_HOME"
echo no | "$tools/avdmanager" create avd --name NativeLab --package "$image" --device pixel_6
sudo chmod 666 /dev/kvm
wifi=(); small=
case "${1:-1}" in 2) small=1 ;; 3) small=1; wifi=(-feature -WiFiPacketStream) ;; 4) wifi=(-feature -WiFiPacketStream) ;; esac
# With the older swiftshader renderer the emulator itself crashes as soon as the wallet's home is drawn.
(
  code=0
  "$ANDROID_HOME/emulator/emulator" -avd NativeLab -port 5554 -no-window -no-audio -no-boot-anim -no-snapshot -gpu swangle_indirect -memory 4096 -cores 4 ${wifi[@]+"${wifi[@]}"} || code=$?
  echo "the emulator ended with $code at $(date -u +%T)"
  sudo dmesg | tail -n 12
) > "$RUNNER_TEMP/emulator.log" 2>&1 &
timeout 300 "$adb" -s emulator-5554 wait-for-device
for _ in $(seq 1 150); do
  [[ "$("$adb" -s emulator-5554 shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]] && break
  sleep 2
done
[[ "$("$adb" -s emulator-5554 shell getprop sys.boot_completed | tr -d '\r')" == 1 ]] || { tail -n 80 "$RUNNER_TEMP/emulator.log"; exit 1; }
"$adb" -s emulator-5554 shell 'svc power stayon true; settings put system screen_off_timeout 1800000; wm dismiss-keyguard'
[[ -z $small ]] || "$adb" -s emulator-5554 shell 'wm size 540x1200; wm density 210; wm size; wm density'
# A phone that has just booted is still busy with itself, and would make the first start look slow.
for _ in $(seq 1 24); do
  load="$("$adb" -s emulator-5554 shell cat /proc/loadavg | cut -d' ' -f1)"
  echo "load $load"
  awk "BEGIN{exit !($load < 1.5)}" && break
  sleep 5
done
