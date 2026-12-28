P=com.lobotone.app
adb root; sleep 3; adb wait-for-device
adb install -r -g $(find android/app/build/outputs/apk -name '*debug.apk' | head -1)
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 30 node tests/nam/ev.js "$1"; }
ready() { for i in $(seq 1 30); do sleep 4; S=$(js 'document.readyState + " " + !!document.getElementById("diarySec") + " " + (typeof isPro)'); case "$S" in "complete true function") break;; esac; done; sleep 3; echo "ST $1 page: $S"; }
T='(()=>{const m=JSON.parse(NativeAudio.poll());return JSON.stringify({run:m.running,rate:m.sampleRate,ext:m.extIn,ctx:ctx&&ctx.state,start:!document.getElementById("intro").hidden,mark:window.__mark||0})})()'
D='JSON.parse(NativeAudio.diary()).map(x=>x.text).join(" | ")'
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; ready first; adb shell settings put secure immersive_mode_confirmations confirmed
js 'document.getElementById("btnStart").click(); window.__mark=1' >/dev/null; sleep 8; A=$(adb shell pidof $P); echo "ST started app=$A: $(js "$T") diary: $(js "$D")"
sleep 20; echo "ST 20 s later, nothing should be noted: $(js "$D")"
R=$(adb shell ps -A | grep -i 'webview.*sandboxed' | awk '{print $2}' | head -1); echo "ST kill screen process $R"; adb shell kill -9 $R; sleep 3; ready rebuilt; sleep 5; echo "ST after: app=$(adb shell pidof $P) $(js "$T") diary: $(js "$D")"
echo "ST kill sound service"; adb shell killall audioserver; sleep 14; echo "ST after: app=$(adb shell pidof $P) $(js "$T") diary: $(js "$D")"
js 'NativeAudio.namTest(); window.__pk=0; setInterval(()=>{window.__pk=Math.max(window.__pk,JSON.parse(NativeAudio.poll()).outPeak)},50)' >/dev/null; sleep 3; echo "ST riff peak $(js '__pk')"
adb shell input keyevent HOME; sleep 4; adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; sleep 6; echo "ST left and back: $(js "$T")"
echo "ST crash it"; adb shell kill -SEGV $(adb shell pidof $P); sleep 6; adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; ready reopened
echo "ST toast: $(js 'document.getElementById("toast").textContent') start screen: $(js '!document.getElementById("intro").hidden')"; echo "ST diary: $(js 'document.getElementById("diaryText").textContent.replace(/\n/g," / ")')"; echo "ST detail: $(js 'JSON.parse(NativeAudio.diary()).pop().detail.slice(0,500).replace(/\n/g," / ")')"
timeout 30 adb logcat -d | grep -E "BrainJarFX|FATAL" | tail -20 | cut -c1-180 | sed 's/^/ST log /'
