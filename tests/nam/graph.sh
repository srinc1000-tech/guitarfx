P=com.lobotone.graph
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 30 node tests/nam/ev.js "$1"; }
V='Graph.name+" t="+Graph.cur.currentTime.toFixed(1)+" live="+document.querySelectorAll("video.live").length'
adb install -r graph/android/app/build/outputs/apk/debug/app-debug.apk; adb logcat -c
adb shell am start -n $P/.MainActivity; sleep 12; adb shell settings put secure immersive_mode_confirmations confirmed; js 'document.querySelector("[data-flip=\"0\"]").click()'
echo "GR apps $(js 'JSON.stringify(JSON.parse(GraphApp.musicApps()).map(a=>[a.id,a.name,a.icon.length]))') on=$(js 'GraphApp.musicOn()')"
adb shell am start-foreground-service -n $P/.FakeMusic; sleep 4
echo "GR music started on=$(js 'GraphApp.musicOn()') $(js "$V")"
js 'Graph.step(1)'; sleep 8; echo "GR changed video on=$(js 'GraphApp.musicOn()') $(js "$V")"
js 'Graph.music(true)'; for k in toggle toggle next prev; do js "document.querySelector('[data-key=$k]').click()" >/dev/null; sleep 2; echo "GR after $k on=$(js 'GraphApp.musicOn()')"; done
adb shell input keyevent BACK; sleep 3; echo "GR back closes music: $(js 'document.getElementById("mus").hidden')"
I=$(js 'JSON.parse(GraphApp.musicApps())[0]?.id'); js "GraphApp.musicOpen('$I')"; sleep 5; echo "GR opened $I: $(adb shell dumpsys activity activities | grep -m1 -E 'topResumedActivity')"
adb shell am start -n $P/.MainActivity; sleep 6; echo "GR returned on=$(js 'GraphApp.musicOn()') $(js "$V")"
echo "GR focus: $(adb shell dumpsys audio | grep -A8 'Audio Focus stack' | grep source | tr '\n' '|' | cut -c1-400)"
js 'GraphApp.setMusicAuto(true)'; js 'GraphApp.musicKey("toggle")'; sleep 2; echo "GR paused on=$(js 'GraphApp.musicOn()')"
js 'document.getElementById("mus").hidden=true;document.getElementById("bar").hidden=true'; adb shell input keyevent BACK; sleep 4; echo "GR left: $(adb shell dumpsys activity activities | grep -m1 topResumedActivity)"
adb shell am start -n $P/.MainActivity; sleep 10; echo "GR auto start on=$(js 'GraphApp.musicOn()') $(js "$V")"
adb logcat -d | grep -E "FATAL|FakeMusic|LobotoGraph" | tail -25 | cut -c1-200 | sed 's/^/GR log /'
