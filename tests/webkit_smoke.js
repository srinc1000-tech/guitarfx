// WebKit (Safari engine) smoke test at iPhone 8 size. Runs on GitHub Actions.
const { webkit, devices } = require('playwright');
const fs = require('fs');
(async () => {
  fs.mkdirSync('shots', { recursive: true });
  const b = await webkit.launch();
  const c = await b.newContext({ ...devices['iPhone 8 landscape'] });
  const p = await c.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push('pageerror: ' + e.message)); p.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()); });
  await p.addInitScript(() => localStorage.setItem('gfx.devPro', 'true')); // test the Pro theme too
  await p.goto('http://localhost:8765/index.html'); await p.waitForTimeout(1500);
  const feat = await p.evaluate(() => ({
    ua: navigator.userAgent, worklet: !!window.AudioWorkletNode, gum: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    webgl2: !!document.createElement('canvas').getContext('webgl2'), wakeLock: 'wakeLock' in navigator,
    canvasFilter: typeof document.createElement('canvas').getContext('2d').filter === 'string', vw: innerWidth, vh: innerHeight }));
  console.log('features', JSON.stringify(feat));
  await p.screenshot({ path: 'shots/01_picker.png' });
  await p.click('.tc-bis'); await p.evaluate(() => { document.getElementById('intro').hidden = true; }); await p.waitForTimeout(400);
  await p.screenshot({ path: 'shots/02_board_bismuth.png' });
  await p.evaluate(() => { document.getElementById('board').scrollLeft = 99999; }); await p.waitForTimeout(300);
  await p.screenshot({ path: 'shots/03_board_bismuth_end.png' });
  await p.evaluate(() => Holo.setPreview(true)); await p.waitForTimeout(2500);
  console.log('crystal video ready', await p.evaluate(() => Holo.videoReady));
  await p.screenshot({ path: 'shots/04_holo_bismuth.png' });
  await p.evaluate(() => Holo.setPreview(false));
  await p.evaluate(() => { document.getElementById('intro').hidden = false; }); await p.click('.tc-brain');
  await p.evaluate(() => { document.getElementById('intro').hidden = true; document.getElementById('board').scrollLeft = 0; }); await p.waitForTimeout(400);
  await p.screenshot({ path: 'shots/05_board_brain.png' });
  await p.evaluate(() => Holo.setPreview(true)); await p.waitForTimeout(7000);
  console.log('brain GL ready', await p.evaluate(() => Holo.GLB.ready));
  await p.screenshot({ path: 'shots/06_holo_brain.png' });
  await p.evaluate(() => Holo.setPreview(false));
  // the effects engine, in WebKit's AudioWorklet: a plucked-string-like tone through the whole chain
  const dsp = await p.evaluate(async () => {
    const sr = 48000, oc = new OfflineAudioContext(2, sr * 2, sr);
    await oc.audioWorklet.addModule('engine.js');
    const n = new AudioWorkletNode(oc, 'guitar-engine', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 1, channelCountMode: 'explicit' });
    n.port.postMessage({ type: 'params', params: { ...DEFAULTS, monitor: true, driveOn: true, chorusOn: true, delayOn: true, reverbOn: true } });
    const buf = oc.createBuffer(1, sr * 2, sr), d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) { const t = i / sr; d[i] = 0.3 * Math.exp(-t * 2) * (Math.sin(2 * Math.PI * 110 * t) + 0.5 * Math.sin(2 * Math.PI * 220 * t)); }
    const s = oc.createBufferSource(); s.buffer = buf; s.connect(n); n.connect(oc.destination); s.start();
    const out = await oc.startRendering(), L = out.getChannelData(0);
    let sum = 0, peak = 0, bad = 0; for (const v of L) { if (!isFinite(v)) bad++; sum += v * v; peak = Math.max(peak, Math.abs(v)); }
    return { rms: Math.sqrt(sum / L.length), peak, nonFinite: bad };
  }).catch((e) => ({ error: String(e) }));
  console.log('dsp', JSON.stringify(dsp));
  console.log('errors', JSON.stringify(errs));
  await b.close();
  const ok = !errs.length && dsp.rms > 0.001 && !dsp.nonFinite && !dsp.error;
  console.log(ok ? 'WEBKIT SMOKE: PASS' : 'WEBKIT SMOKE: FAIL');
  process.exit(ok ? 0 : 1);
})();
