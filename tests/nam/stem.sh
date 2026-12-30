P=com.lobotone.app
adb install -r -g $(find android/app/build/outputs/apk -name '*debug.apk' | head -1)
js() { adb forward tcp:9222 localabstract:webview_devtools_remote_$(adb shell pidof $P | tr -d '\r') >/dev/null; timeout 60 node tests/nam/ev.js "$1"; }
adb shell am start -n $P/com.brainjar.fx.MainActivity >/dev/null; for i in $(seq 1 30); do sleep 4; S=$(js 'document.readyState + " " + (typeof StudioUI)'); [ "$S" = "complete object" ] && break; done; sleep 3; echo "SK page $S"
js 'document.getElementById("btnStart").click()' >/dev/null; sleep 6; js 'document.getElementById("btnStudio").click()' >/dev/null; sleep 4; js 'document.getElementById("stKeysBtn").click(); setBpm(100)' >/dev/null; sleep 25
I='(()=>{const S=StudioUI._S,t=S.tracks[S.arm],s=StudioUI._state;return JSON.stringify({q:t.q,keys:t.keys&&t.keys.map(r=>r.n.map(e=>+(e[0]/r.step/4).toFixed(2))),lens:s.lens.slice(0,2),undo:s.undo,st:s.st,peaks:StudioUI._peaks[0].slice(0,60),toast:document.getElementById("toast").textContent})})()'
echo "SK piano loaded: $(js 'NativeAudio.kbLoaded(0)')"
js 'document.getElementById("stRec").click()' >/dev/null
js 'window.__d=0;(async()=>{const N=[0.1,1.15,1.9,3.1],spb=ctx.sampleRate*0.6;let i=0,on=false;while(i<4){await new Promise(r=>setTimeout(r,5));const s=StudioUI._state;if(s.st!==2)continue;const b=s.pos/spb;if(!on&&b>=N[i]){StudioUI.midiNote(60+i*4,100);on=true}else if(on&&b>=N[i]+0.4){StudioUI.midiNote(60+i*4,0);on=false;i++}}window.__d=1})()' >/dev/null
sleep 16; echo "SK played $(js '__d')"; js 'document.getElementById("stPlay").click()' >/dev/null; sleep 4; echo "SK take $(js "$I")"
js 'const e=document.getElementById("kbQ");e.value="4";e.dispatchEvent(new Event("change"))' >/dev/null; sleep 5; echo "SK quantized $(js "$I")"
js 'document.getElementById("stUndo").click()' >/dev/null; sleep 3; echo "SK undone $(js "$I")"
js 'document.getElementById("stSong").click();document.getElementById("stTracks").click()' >/dev/null; sleep 15; echo "SK saved $(js 'document.getElementById("toast").textContent')"; adb shell 'find /sdcard/Music -type f -exec ls -l {} \;' | sed 's/^/SK file /'
adb logcat -d | grep -E "FATAL|AndroidRuntime|libbrainjar|SIGSEGV" | head -8 | cut -c1-200 | sed 's/^/SK log /'; echo "SK diary $(js 'NativeAudio.diary()' | cut -c1-300)"
