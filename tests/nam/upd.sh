P=com.lobotone.app
ver() { adb shell dumpsys package $P | grep -m1 versionCode | tr -d '\r'; }
top() { adb shell dumpsys activity activities | grep -m1 -E 'topResumedActivity|ResumedActivity' | tr -d '\r'; }
adb install -r -g $(find android/app/build/outputs/apk -name '*debug.apk' | head -1)
echo "UPD android $(adb shell getprop ro.build.version.release) start: $(ver)"
adb logcat -c
echo "UPD --- 1: permission not given: must not install on its own"
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null
adb forward tcp:9222 localabstract:x >/dev/null 2>&1
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 30 node tests/nam/ev.js "$1"; }
for i in $(seq 1 24); do sleep 5; S=$(js 'NativeAudio.updState()'); echo "UPD $S"; case "$S" in *'"ready"'*|*'"wifi"'*|*'"error"'*|*'"latest"'*) break;; esac; done
case "$S" in *wifi*) js 'NativeAudio.updCheck()'; for i in $(seq 1 24); do sleep 5; S=$(js 'NativeAudio.updState()'); echo "UPD $S"; case "$S" in *'"ready"'*|*'"error"'*) break;; esac; done;; esac
echo "UPD bar shown: $(js '!document.getElementById("updBar").hidden')"
adb shell input keyevent HOME; sleep 15; echo "UPD left the app without permission: $(ver)"
echo "UPD --- 2: permission given, but a loop exists: must wait"
adb shell appops set $P REQUEST_INSTALL_PACKAGES allow
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; sleep 8
echo "UPD $(js 'NativeAudio.updState()')"
js 'document.getElementById("lClear").disabled = false' ; sleep 2; adb shell input keyevent HOME; sleep 15; echo "UPD left with a loop: $(ver)"
echo "UPD --- 3: nothing to lose: must install silently"
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; sleep 6
js 'document.getElementById("lClear").disabled = true'; sleep 2; adb shell input keyevent HOME
for i in $(seq 1 12); do sleep 5; V=$(ver); echo "UPD after $((i*5)) s: $V | $(top)"; case "$V" in *versionCode=1\ *) ;; *versionCode*) break;; esac; done
timeout 30 adb logcat -d | grep -E "BrainJarFX|update:|PackageInstaller|FATAL" | tail -25 | cut -c1-220 | sed 's/^/UPD log /'
