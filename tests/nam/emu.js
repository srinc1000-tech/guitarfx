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
  for (let k = 0; k < 7; k++) {
    await J((k) => { window.__t = performance.now(); window.__cb = null; const o = window.onKbLoaded; window.onKbLoaded = (i, ok) => { window.__cb = [i, ok, Math.round(performance.now() - window.__t)]; o(i, ok); }; NativeAudio.kbPrepare(k); }, k);
    for (let n = 0; n < 30; n++) { await wait(500); if (await J(() => !!window.__cb)) break; }
    console.log('KB', k, 'callback [sound, ok, ms]', await J(() => JSON.stringify(window.__cb)), 'loaded', await J((k) => NativeAudio.kbLoaded(k), k));
  }
  process.exit(0);
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });
