set -x
mkdir -p emu-out; P=com.lobotone.app
adb install -r -g $(find android/app/build/outputs/apk/debug -name '*.apk' | head -1)
adb logcat -c
adb push nam/demo.nam /sdcard/Download/Test-amp.nam
adb shell am start -n $P/com.brainjar.fx.MainActivity; sleep 12
adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r')
timeout 240 node tests/nam/emu.js; echo "exit $?"
adb logcat -d | grep -E "brainjar|BrainJar|fast cores|nam:|AndroidRuntime|FATAL|DEBUG  " | tail -60 > emu-out/log.txt; cat emu-out/log.txt
