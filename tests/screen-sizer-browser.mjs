import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';

const chrome = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const profile = await mkdtemp(join(tmpdir(), 'screen-sizer-browser-'));
const proc = spawn(chrome, ['--headless', '--no-first-run', '--disable-background-networking',
  '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
let socket;
try {
  let port;
  for (let i = 0; i < 80 && !port; i++) {
    try { port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; }
    catch (error) { if (error.code !== 'ENOENT') throw error; await delay(100); }
  }
  assert.ok(port, 'Chrome DevTools did not start; set CHROME_BIN if needed');
  const [page] = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json());
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const e = JSON.parse(data);
    const call = pending.get(e.id);
    if (call) {
      pending.delete(e.id);
      if (e.error) call.reject(new Error(e.error.message));
      else call.resolve(e.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!exceptionDetails, exceptionDetails?.text);
    return result.value;
  };
  const setup = async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 850, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: new URL('../index.html', import.meta.url).href });
    for (let i = 0; i < 80; i++) {
      if (await evaluate("document.readyState === 'complete' && !!document.getElementById('board')")) {
        await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        return;
      }
      await delay(50);
    }
    assert.fail('Page did not load');
  };
  const click = id => evaluate(`document.getElementById('${id}').click()`);
  const content = id => evaluate(`document.getElementById('${id}').textContent`);
  const pointer = (type, x, y) => send('Input.dispatchMouseEvent', {
    type, x, y, button: type === 'mouseMoved' ? 'none' : 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  });
  const drag = async (x, y, w, h, between = async () => {}) => {
    await pointer('mousePressed', x, y);
    await pointer('mouseMoved', x + w, y + h);
    await between();
    await pointer('mouseReleased', x + w, y + h);
  };

  await setup();
  await drag(100, 160, 200, 100);
  assert.equal(await content('width'), '200 px');
  assert.equal(await content('height'), '100 px');
  await click('calibrate');
  await drag(100, 160, 200, 0);
  assert.equal(await content('width'), '100.0 mm');
  assert.equal(await content('height'), '50.0 mm');
  await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 850, deviceScaleFactor: 1, mobile: false });
  assert.equal(await content('width'), '100.0 mm', 'viewport resize preserves the scale');
  console.log('PASS: draw, calibrate, and resize without losing the measurement');

  await setup();
  await click('calibrate');
  await drag(100, 160, 200, 0, async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 850, deviceScaleFactor: 2, mobile: false });
    assert.equal(await evaluate('devicePixelRatio'), 2);
  });
  assert.match(await content('status'), /screen or zoom changed/i,
    'moving between physical scales during a single drag must reject calibration');
  assert.equal(await evaluate("document.getElementById('cancel').hidden"), false);
  await drag(100, 160, 200, 0);
  assert.match(await content('scaleStatus'), /calibrated/i);
  console.log('PASS: reject a scale change mid-calibration and retry successfully');

  await setup();
  await click('calibrate');
  const setReference = value => evaluate(`document.getElementById('reference').value = '${value}';`);
  await drag(100, 160, 200, 0, () => setReference('50'));
  assert.match(await content('status'), /reference length changed/i,
    'changing the physical reference during a drag must reject calibration');
  await drag(100, 160, 200, 0);
  await drag(100, 160, 200, 100);
  assert.equal(await content('width'), '50.0 mm');
  console.log('PASS: reject reference changes and apply the new choice on retry');
} finally {
  socket?.close();
  if (proc.exitCode === null && proc.signalCode === null) {
    const exit = once(proc, 'exit').catch(() => {});
    proc.kill();
    await exit;
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
