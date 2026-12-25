P=com.lobotone.app
adb install -r -g $(find android/app/build/outputs/apk -name '*debug.apk' | head -1)
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 30 node tests/nam/ev.js "$1"; }
for i in $(seq 1 30); do sleep 5; S=$(js 'document.readyState + " " + !!document.getElementById("selOut") + " " + NativeAudio.speaker()'); case "$S" in complete*) break;; esac; done; echo "OUT page $S"
js 'document.getElementById("btnStart").click()'; sleep 6
T='JSON.stringify({route: NativeAudio.outputRoute(), run: JSON.parse(NativeAudio.poll()).running, peak: JSON.parse(NativeAudio.poll()).outPeak})'
echo "OUT automatic: $(js "$T")"
js 'const s=document.getElementById("selOut"); s.value="1"; s.dispatchEvent(new Event("change")); NativeAudio.namTest()'; sleep 2
echo "OUT speaker: $(js "$T") $(js 'document.getElementById("outInfo").textContent')"
js 'NativeAudio.setSpeaker(false)'; sleep 2; echo "OUT back: $(js "$T")"
adb shell pidof $P >/dev/null && echo "OUT app still running"
timeout 30 adb logcat -d | grep -E "BrainJarFX|FATAL" | tail -12 | cut -c1-200 | sed 's/^/OUT log /'
