const { execSync } = require('child_process');
const sh = (c) => { try { return execSync(c).toString(); } catch (e) { return 'ERR ' + e.message; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const t = (await (await fetch('http://127.0.0.1:9222/json')).json()).find((x) => x.type === 'page');
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, x) => { ws.onopen = r; ws.onerror = x; });
  let id = 0; const pend = new Map(); ws.onclose = () => { console.log('LOST the app connection'); process.exit(2); }; ws.onmessage = (e) => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const cdp = (method, params) => new Promise((r) => { pend.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  const p = { reload: () => cdp('Page.reload', {}) };
  const J = async (f, a) => { const m = await cdp('Runtime.evaluate', { expression: `(${f})(${JSON.stringify(a)})`, returnByValue: true, userGesture: true }); if (m.result && m.result.exceptionDetails) return 'JS ERROR ' + JSON.stringify(m.result.exceptionDetails.exception.description).slice(0, 200); return m.result && m.result.result.value; };
  const peak = async (ms) => { let o = 0, i = 0, n = 0; for (const t = Date.now(); Date.now() - t < ms;) { const m = await J(() => JSON.parse(NativeAudio.poll())); o = Math.max(o, m.outPeak); i = Math.max(i, m.inPeak); n++; await wait(120); } return `in ${i.toFixed(3)} out ${o.toFixed(3)}`; };
  await J(() => { localStorage.setItem('gfx.devPro', 'true'); }); await p.reload();
  for (let i = 0; i < 40; i++) { await wait(1000); if (await J(() => document.readyState === 'complete' && !!window.NamUI) === true) { console.log('page ready after', i + 1, 's'); break; } }
  await wait(3000);
  await J(() => document.getElementById('btnStart').click()); await wait(6000);
  console.log('start again says', await J(() => NativeAudio.start()), 'toast:', await J(() => (document.getElementById('toast') || {}).textContent));
  console.log('ctx', await J(() => !!ctx), 'meters', await J(() => NativeAudio.poll().slice(0, 300)));
  for (const [n, f] of [['calm', 0], ['excited', 1]]) { await J((m) => { setParam('ampModel', m); setParam('ampOn', true); NativeAudio.command && 0; NativeAudio.namTest(); }, f); console.log(n, await peak(2500)); await J(() => NativeAudio.namTest()); await wait(300); }
  await J(() => document.getElementById('namChan').click()); await wait(4000);
  console.log('nam info', await J(() => NativeAudio.namInfo()), 'label', await J(() => document.querySelector('.pedal.amp .psub').textContent));
  await J(() => NativeAudio.namTest()); console.log('NAM full', await peak(3000), await J(() => NativeAudio.namInfo())); await wait(5500);
  await J(() => { NamUI.show(); document.querySelector('#namQ [data-q="1"]').click(); }); await wait(3500);
  await J(() => document.getElementById('namTest').click()); console.log('NAM light', await peak(3000), await J(() => NativeAudio.namInfo()), await J(() => document.getElementById('namStatus').textContent));
  sh('adb exec-out screencap -p > emu-out/nam.png');
  // file picker: opens the system picker?
  await J(() => document.getElementById('namImport').click()); await wait(4000);
  console.log('picker on top:', sh("adb shell dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity'").trim()); sh('adb exec-out screencap -p > emu-out/picker.png');
  sh('adb shell uiautomator dump /sdcard/u.xml'); const x = sh('adb shell cat /sdcard/u.xml'); const m = x.match(/text="Test-amp\.nam"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  console.log('file listed', !!m); if (m) { sh(`adb shell input tap ${(+m[1] + +m[3]) / 2} ${(+m[2] + +m[4]) / 2}`); await wait(6000); console.log('imported', await J(() => NativeAudio.namList()), await J(() => document.getElementById('namStatus').textContent)); } else sh('adb shell input keyevent 4');
  await wait(1000);
  // dialogs: does prompt() really open one?
  J(() => { setTimeout(() => { window.__r = prompt('Preset name', 'abc'); }, 50); }); await wait(2500); sh('adb exec-out screencap -p > emu-out/prompt.png'); sh('adb shell uiautomator dump /sdcard/u.xml');
  console.log('prompt box shown', /Preset name/.test(sh('adb shell cat /sdcard/u.xml')));
  process.exit(0);
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });
