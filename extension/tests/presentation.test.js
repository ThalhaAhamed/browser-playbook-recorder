import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findTestChrome } from '../../tests/helpers/chrome.js';

const extension = fileURLToPath(new URL('../', import.meta.url));
const highlight = '[data-playbook-highlight]';
const testOptions = { timeout: 45_000 };

async function setupRunner(t, html) {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const browser = await chrome.puppeteer.launch({
    executablePath: chrome.executablePath, headless: true, pipe: true, enableExtensions: true,
    timeout: 15_000, args: ['--disable-frame-rate-limit', '--host-resolver-rules=MAP api.meetstream.ai ~NOTFOUND']
  });
  t.after(() => browser.close());
  const { id } = await browser.installExtension(extension);

  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const panel = await browser.newPage();
  await panel.goto('chrome-extension://' + id + '/panel.html');
  const tab = await browser.newPage();
  await tab.goto('http://127.0.0.1:' + server.address().port);
  await tab.bringToFront();

  async function start(step) {
    const result = await panel.evaluate(step => chrome.runtime.sendMessage({
      kind: 'runner.start',
      playbook: { name: 'presentation', description: 'Local presentation test', steps: [step] }
    }), step);
    assert.deepEqual(result, { ok: true });
  }
  async function waitForStatus(text) {
    await panel.waitForFunction(text => document.querySelector('#run-status').textContent.endsWith(text),
      { polling: 50, timeout: 10_000 }, text);
  }
  return { panel, tab, start, waitForStatus };
}

const movingTarget = `
  <!doctype html>
  <button id="target" onclick="this.dataset.clicked = 'yes'">Move and click</button>
  <script>
    const target = document.getElementById('target');
    window.samples = {};
    const rect = element => {
      const { top, left, width, height } = element.getBoundingClientRect();
      return [top, left, width, height];
    };
    const observer = new MutationObserver(() => {
      const overlay = document.querySelector('[data-playbook-highlight]');
      if (!overlay) return;
      observer.disconnect();
      const start = performance.now();
      setTimeout(() => {
        Object.assign(target.style, { marginLeft: '200px', marginTop: '25px', width: '170px', height: '40px' });
      }, 100);
      function sample() {
        if (!overlay.isConnected) return;
        const elapsed = performance.now() - start;
        if (elapsed >= 200 && elapsed < 400 && !samples.middle) {
          samples.middle = { overlay: rect(overlay), target: rect(target) };
        }
        if (elapsed >= 460) {
          samples.end = { overlay: rect(overlay), target: rect(target) };
        } else {
          requestAnimationFrame(sample);
        }
      }
      requestAnimationFrame(sample);
    });
    observer.observe(document.documentElement, { childList: true });
  </script>`;

test('the presentation highlight tracks a moving and resizing target until it is removed', testOptions, async t => {
  const run = await setupRunner(t, movingTarget);
  if (!run) return;
  const { tab, start, waitForStatus } = run;
  const originalLeft = await tab.$eval('#target', target => target.getBoundingClientRect().left);
  await start({ type: 'click', selector: '#target' });
  await waitForStatus('Finished');

  const samples = await tab.evaluate(() => window.samples);
  for (const phase of ['middle', 'end']) {
    const sample = samples[phase];
    assert.ok(sample, 'the highlight is visible at the ' + phase + ' sample');
    assert.ok(sample.target[1] - originalLeft >= 199, 'the target moved before the ' + phase + ' sample');
    for (const [index, dimension] of ['top', 'left', 'width', 'height'].entries()) {
      const delta = Math.abs(sample.overlay[index] - sample.target[index]);
      assert.ok(delta <= 2, dimension + ' differs by ' + delta + 'px');
    }
  }
  assert.equal(await tab.$(highlight), null);
  assert.equal(await tab.$eval('#target', target => target.dataset.clicked), 'yes');
});

test('a malformed CSS selector is shown in the failed walkthrough status', testOptions, async t => {
  const run = await setupRunner(t, '<!doctype html><input data-testid="a b">');
  if (!run) return;
  const selector = 'input[data-testid=a b]';
  await run.start({ type: 'click', selector });
  await run.waitForStatus('Invalid selector: ' + selector);
  const state = await run.panel.$eval('#run-status', status => status.dataset.state);
  assert.equal(state, 'error');
});

test('pacing saved before the highlight switch keeps the highlight on', async () => {
  const { normalizePacing } = await import('../lib/runner.js');
  assert.deepEqual(normalizePacing({ enabled: true, seconds: 2 }), { enabled: true, seconds: 2, highlight: true });
  assert.deepEqual(normalizePacing(undefined), { enabled: true, seconds: 1.5, highlight: true });
  assert.equal(normalizePacing({ enabled: true, seconds: 1, highlight: false }).highlight, false);
});
