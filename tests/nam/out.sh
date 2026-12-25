P=com.lobotone.app
adb install -r -g $(find android/app/build/outputs/apk -name '*debug.apk' | head -1)
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 30 node tests/nam/ev.js "$1"; }
for i in $(seq 1 40); do sleep 4; S=$(js 'document.readyState + " " + !!document.getElementById("selOut") + " " + (typeof isPro)'); case "$S" in "complete true function") break;; esac; done; sleep 4; echo "OUT page $S"
js 'document.getElementById("btnStart").click()' >/dev/null; sleep 8
T='(()=>{const m=JSON.parse(NativeAudio.poll());return JSON.stringify({route:NativeAudio.outputRoute(),run:m.running,rate:m.sampleRate,ext:m.extIn,input:m.input,hush:params.hush,mic:micMode,toast:document.getElementById("toast").textContent})})()'
echo "OUT automatic: $(js "$T")"
js 'const s=document.getElementById("selOut"); s.value="1"; s.dispatchEvent(new Event("change"));' >/dev/null; sleep 3
echo "OUT speaker: $(js "$T") $(js 'document.getElementById("outInfo").textContent')"
js 'NativeAudio.namTest(); window.__pk=0; setInterval(()=>{window.__pk=Math.max(window.__pk,JSON.parse(NativeAudio.poll()).outPeak)},50)' >/dev/null; sleep 3; echo "OUT riff peak: $(js '__pk')"
js 'var d=document.getElementById("selDevice"); d.value="mic"; d.dispatchEvent(new Event("change"))' >/dev/null; sleep 4; echo "OUT mic on: $(js "$T")"
js 'd.value=""; d.dispatchEvent(new Event("change"))' >/dev/null; sleep 3; echo "OUT mic off: $(js "$T")"
adb shell pidof $P >/dev/null && echo "OUT app still running"
timeout 30 adb logcat -d | grep -E "BrainJarFX|FATAL" | tail -14 | cut -c1-200 | sed 's/^/OUT log /'
