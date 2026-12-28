P=com.lobotone.app
adb root; sleep 3; adb wait-for-device
adb install -r -g $(find android/app/build/outputs/apk -name '*debug.apk' | head -1)
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 30 node tests/nam/ev.js "$1"; }
ready() { for i in $(seq 1 30); do sleep 4; S=$(js 'document.readyState + " " + !!document.getElementById("diarySec") + " " + (typeof isPro)'); case "$S" in "complete true function") break;; esac; done; sleep 3; }
T='JSON.stringify({mark:window.__mark||"NEW PAGE",startScreen:!document.getElementById("intro").hidden,sound:!!ctx})'
top() { adb shell dumpsys activity activities | grep -m1 topResumedActivity | grep -o 'com[^ ]*/[^ ]*'; }
begin() { adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; ready; js 'window.__mark="same page"; if(!document.getElementById("intro").hidden) document.getElementById("btnStart").click()' >/dev/null; sleep 5; adb logcat -b events -c; }
ev() { adb logcat -b events -d | grep -E "$P" | grep -oE "wm_(relaunch|on_destroy|finish|destroy)[a-z_]*" | sort | uniq -c | tr '\n' ' '; }
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; sleep 15; adb shell settings put secure immersive_mode_confirmations confirmed
begin; echo "CL start $(js "$T") config: $(adb shell am get-config | head -1 | grep -oE '(nokeys|qwerty|12key)[^ ]*')"
# a pedal or adapter that also counts as a keyboard comes and goes
cat > /tmp/kb.json <<'J'
{"id":1,"command":"register","name":"Pedal","vid":9025,"pid":4660,"bus":"bluetooth","configuration":[{"type":100,"data":[1]},{"type":101,"data":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,103,105,106,108]}]}
{"id":1,"command":"delay","duration":15000}
J
adb push /tmp/kb.json /data/local/tmp/kb.json >/dev/null; (adb shell uinput /data/local/tmp/kb.json 2>&1 | head -3 &) ; sleep 9
echo "CL keyboard-type device connected: config $(adb shell am get-config | head -1 | grep -oE '(nokeys|qwerty|12key)[^ ]*') $(js "$T") events: $(ev)"; sleep 12
echo "CL device gone: $(js "$T") events: $(ev)"
B() { adb shell input keyevent BACK; sleep ${1:-3}; }
begin; js 'document.getElementById("btnMenu").click()' >/dev/null; sleep 1; echo "CL menu open: $(js 'document.getElementById("drawer").classList.contains("open")')"; adb shell screencap -p /sdcard/a.png; B; echo "CL back closes menu: open=$(js 'document.getElementById("drawer").classList.contains("open")') top=$(top)"
js 'document.getElementById("tuner").hidden=false' >/dev/null; B; echo "CL back closes tuner: hidden=$(js 'document.getElementById("tuner").hidden')"
js 'StudioUI.open&&StudioUI.open()' >/dev/null; sleep 1; S0=$(js 'document.getElementById("studio").hidden'); B; echo "CL studio hidden before=$S0 after=$(js 'document.getElementById("studio").hidden')"
js 'Holo.setPreview(true)' >/dev/null; sleep 1; B 1; B 1; echo "CL hologram + 2 backs: top=$(top)"; sleep 3
B 1; echo "CL one back: top=$(top) toast=$(js 'document.getElementById("toast").textContent') events: $(ev)"; sleep 4; B 1; echo "CL one more, later: top=$(top)"; sleep 4
for z in "settings put system font_scale 1.15" "wm density 480" "settings put system font_scale 1.0" "wm density reset"; do adb shell $z; sleep 5; echo "CL after '$z': $(js "$T") $(js 'JSON.parse(NativeAudio.poll()).running')"; done
adb logcat -b events -c; adb shell cmd overlay enable com.android.theme.font.notoserifsource >/dev/null 2>&1; adb shell cmd overlay list | grep -m3 '\[ \]'; sleep 5; echo "CL theme change: $(js "$T") events: $(ev)"
adb shell input keyevent HOME; sleep 6; begin; echo "CL home and back: $(js "$T") $(js 'JSON.parse(NativeAudio.poll()).running')"
adb shell input keyevent BACK; adb shell input keyevent BACK; sleep 4; echo "CL two quick backs: top=$(top)"
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; ready; echo "CL list: $(js 'document.getElementById("diaryText").textContent.replace(/\n/g," / ")')"
