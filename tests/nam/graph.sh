P=com.lobotone.graph
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 30 node tests/nam/ev.js "$1"; }
ST='JSON.stringify({name:Graph.name,t:Graph.cur.currentTime,err:Graph.cur.error&&Graph.cur.error.message,have:Graph.have.length,getting:Graph.getting,next:Graph.upNext,live:document.querySelectorAll("video.live").length,ask:!document.getElementById("ask").hidden,w:innerWidth,h:innerHeight,flip:getComputedStyle(document.getElementById("stage")).transform})'
adb install -r graph/android/app/build/outputs/apk/debug/app-debug.apk; adb logcat -c
adb shell am start -n $P/.MainActivity; sleep 12; echo "GR first $(js "$ST")"
js 'document.querySelector("[data-flip=\"1\"]").click()'; echo "GR upd $(js 'GraphApp.updState()')"
for i in 1 2 3 4 5 6; do sleep 10; echo "GR $(js "$ST")"; done
js 'Graph.cur.currentTime=Graph.cur.duration-1'; sleep 10; echo "GR next $(js "$ST")"
echo "GR focus $(adb shell dumpsys window | grep -m1 mCurrentFocus)"; echo "GR awake $(adb shell dumpsys window | grep -c -i KEEP_SCREEN_ON) bright $(adb shell dumpsys window windows | grep -m1 -o 'sbrt=[0-9.]*')"
adb shell input keyevent HOME; sleep 3; adb shell am start -n $P/.MainActivity; sleep 5; echo "GR back $(js "$ST")"; sleep 3; echo "GR back $(js "$ST")"
adb shell am force-stop $P; adb shell svc wifi disable; adb shell svc data disable; sleep 2; adb shell am start -n $P/.MainActivity; sleep 12; echo "GR offline restart $(js "$ST")"
adb logcat -d | grep -E "FATAL|LobotoGraph|AndroidRuntime" | tail -12 | cut -c1-200 | sed 's/^/GR log /'
