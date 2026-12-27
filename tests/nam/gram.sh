P=com.lobotone.gram
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 30 node tests/nam/ev.js "$1"; }
V='Gram.name+" t="+Gram.cur.currentTime.toFixed(1)+" live="+document.querySelectorAll("video.live").length'
adb install -r gram/android/app/build/outputs/apk/debug/app-debug.apk; adb logcat -c
adb shell am start -n $P/.MainActivity; sleep 12; adb shell settings put secure immersive_mode_confirmations confirmed; js 'document.querySelector("[data-flip=\"0\"]").click()'
echo "GR apps $(js 'JSON.stringify(JSON.parse(GramApp.musicApps()).map(a=>[a.id,a.name,a.icon.length]))') on=$(js 'GramApp.musicOn()')"
adb shell am start-foreground-service -n $P/.FakeMusic; sleep 4
echo "GR music started on=$(js 'GramApp.musicOn()') $(js "$V")"
js 'Gram.step(1)'; sleep 8; echo "GR changed video on=$(js 'GramApp.musicOn()') $(js "$V")"
js 'Gram.music(true)'; for k in toggle toggle next prev; do js "document.querySelector('[data-key=$k]').click()" >/dev/null; sleep 2; echo "GR after $k on=$(js 'GramApp.musicOn()')"; done
adb shell input keyevent BACK; sleep 3; echo "GR back closes music: $(js 'document.getElementById("mus").hidden')"
js 'GramApp.setMusicAuto(true)'; js 'GramApp.musicKey("toggle")'; sleep 2; echo "GR media button goes to: $(adb shell dumpsys media_session | grep -i -m2 'Media button session')"; echo "GR paused on=$(js 'GramApp.musicOn()')"
js 'document.getElementById("mus").hidden=true;document.getElementById("bar").hidden=true'; adb shell input keyevent BACK; sleep 4; echo "GR left: $(adb shell dumpsys activity activities | grep -m1 topResumedActivity)"
adb shell am start -n $P/.MainActivity; sleep 10; echo "GR A auto start on=$(js 'GramApp.musicOn()') $(js "$V")"
I=$(js 'JSON.parse(GramApp.musicApps())[0]?.id'); js "GramApp.musicOpen('$I')"; sleep 5; echo "GR opened $I: $(adb shell dumpsys activity activities | grep -m1 -E 'topResumedActivity')"
adb shell am start -n $P/.MainActivity; sleep 6; echo "GR returned on=$(js 'GramApp.musicOn()') $(js "$V")"
echo "GR focus: $(adb shell dumpsys audio | grep -A8 'Audio Focus stack' | grep source | tr '\n' '|' | cut -c1-400)"
js 'GramApp.setMusicAuto(true)'; js 'GramApp.musicKey("toggle")'; sleep 2; echo "GR media button goes to: $(adb shell dumpsys media_session | grep -i -m2 'Media button session')"; echo "GR paused on=$(js 'GramApp.musicOn()')"
js 'document.getElementById("mus").hidden=true;document.getElementById("bar").hidden=true'; adb shell input keyevent BACK; sleep 4; echo "GR left: $(adb shell dumpsys activity activities | grep -m1 topResumedActivity)"
adb shell am start -n $P/.MainActivity; sleep 10; echo "GR B auto start after opening another on=$(js 'GramApp.musicOn()') $(js "$V")"
echo "GR media button goes to: $(adb shell dumpsys media_session | grep -i -m2 'Media button session')"
adb logcat -d | grep -E 'MediaSessionService|MediaButton|MediaKeyDispatcher' | tail -12 | cut -c1-220 | sed 's/^/GR ms /'
adb logcat -d | grep -E "FATAL|FakeMusic|LobotoGram" | tail -25 | cut -c1-200 | sed 's/^/GR log /'
