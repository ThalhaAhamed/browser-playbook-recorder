import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkPlaybook } from '../../src/check.js';
import { findTestChrome } from '../../tests/helpers/chrome.js';

const extension = fileURLToPath(new URL('../', import.meta.url));

async function launchExtension(t) {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const { puppeteer, executablePath, branded } = chrome;

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    pipe: true,
    timeout: 15_000,
    enableExtensions: true,
    args: ['--host-resolver-rules=MAP meetstream.ai ~NOTFOUND,MAP *.meetstream.ai ~NOTFOUND,MAP meet.google.com ~NOTFOUND,MAP *.zoom.us ~NOTFOUND,MAP zoom.us ~NOTFOUND,MAP teams.microsoft.com ~NOTFOUND,MAP teams.live.com ~NOTFOUND,MAP vault.test 127.0.0.1',
      '--no-proxy-server',
      ...(branded ? [] : [`--load-extension=${extension}`])]
  });
  t.after(() => browser.close());
  // Branded Chrome 137+ uses Puppeteer's unpacked-install API in place of the flag.
  const worker = branded ? null : await browser.waitForTarget(target =>
    target.type() === 'service_worker' && target.url().startsWith('chrome-extension://'), { timeout: 8_000 });
  const extensionId = worker ? new URL(worker.url()).host : (await browser.installExtension(extension)).id;
  return { browser, extensionId };
}

test('Chrome loads the unpacked extension and records a single tab across navigation', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(request.url === '/next' ? '<button id="next">Next page action</button>' : `
      <!doctype html><meta charset="utf-8">
      <section>
        <label for="user">Email</label><input id="user">
        <label for="entry">Entry</label><input id="entry" type="password">
        <label>Remember me <input type="checkbox"></label>
        <button id="submit" type="button">Sign in</button>
      </section>
      <a id="navigate" href="/next">Open next page</a>
      <div style="height: 1600px"></div>`);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;

  const panel = await browser.newPage();
  const errors = [];
  const writes = [];
  const agents = [{ AgentConfigID: 'fixture-agent', AgentName: 'Fixture', Mode: 'pipeline',
    Model: { provider: 'openai', model: 'fixture' }, Agent: { logins: [{ name: 'local-test-login' }] } },
  { AgentConfigID: 'vision-agent', AgentName: 'Vision', Model: { provider: 'openai', model: 'gpt-4o' } },
  { AgentConfigID: 'unspecified-agent', AgentName: 'Unspecified model' }];
  panel.on('pageerror', error => errors.push(error.message));
  await panel.setRequestInterception(true);
  panel.on('request', async request => {
    if (request.url() !== 'https://api.meetstream.ai/api/v1/mia') return request.continue();
    let body = { agent_configs: agents };
    if (request.method() !== 'GET') {
      const payload = JSON.parse(await request.fetchPostData());
      writes.push({ method: request.method(), payload });
      agents.push({ AgentConfigID: 'created-agent', AgentName: payload.agent_name, Agent: payload.agent });
      body = { agent_config_id: 'created-agent' };
    }
    return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await panel.click('#show-record');
  await panel.waitForSelector('#record', { visible: true });
  assert.equal(await panel.$eval('#save-fields', fields => fields.hidden), true);
  await waitPanelText(panel, '#save-empty', 'Record a walkthrough above, then name it and save it here.');
  const fixture = await browser.newPage();
  await fixture.goto(url);
  await fixture.bringToFront();
  // Every runtime message the side panel receives; sign-in values must never be among them.
  await panel.evaluate(() => {
    globalThis.panelMessages = [];
    chrome.runtime.onMessage.addListener(message => { globalThis.panelMessages.push(message); });
  });
  const started = await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' }));
  assert.deepEqual(started, { ok: true });
  const poll = { polling: 50, timeout: 5_000 };
  await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording one tab'), poll);

  await fixture.click('#user');
  await fixture.type('#user', 'demo@example.test');
  await fixture.keyboard.press('Tab');
  await fixture.type('#entry', 'DUMMY_PASSWORD_DO_NOT_CAPTURE');
  await fixture.$eval('#entry', input => { input.type = 'text'; });
  await fixture.click('#submit');
  await fixture.keyboard.down('Control');
  await fixture.keyboard.press('a');
  await fixture.keyboard.up('Control');
  await fixture.mouse.wheel({ deltaY: 400 });
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps.some(step => step.type === 'scroll'), poll);

  const unrelated = await browser.newPage();
  await unrelated.goto(`${url}/next`);
  await unrelated.click('#next');
  await fixture.bringToFront();
  await Promise.all([fixture.waitForNavigation(), fixture.click('#navigate')]);
  await fixture.click('#next');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps.some(step =>
    step.selectors?.flat().includes('aria/Next page action')), poll);
  await panel.$eval('#stop', button => button.click());
  await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording stopped'), poll);
  assert.equal(await panel.$eval('#save-empty', hint => hint.hidden), true);
  assert.equal(await panel.$eval('#save-fields', fields => fields.hidden), false);
  await waitPanelText(panel, '#save-hint', 'Add a playbook name.');
  assert.equal(await panel.$eval('#conversion-error', message => message.textContent),
    'Choose a login below, or New login…, for the recorded sign-in.');
  await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'local-test-key' }));
  await panel.waitForSelector('#agent option[value="fixture-agent"]', { timeout: 5_000 });
  for (const id of ['vision-agent', 'unspecified-agent']) {
    await panel.select('#agent', id);
    assert.equal(await panel.$eval('#vision-warning', warning => warning.hidden), true);
  }
  await panel.select('#agent', 'fixture-agent');
  const visionWarning = "This agent's model may not be able to see images. MIA needs that to share its screen. You can still save.";
  assert.equal(await panel.$eval('#vision-warning:not([hidden])', warning => warning.textContent), visionWarning);
  await panel.select('#login', 'local-test-login');
  const reviewState = await panel.evaluate(async () => ({
    error: document.querySelector('#conversion-error').textContent,
    eventTypes: (await chrome.storage.session.get('recording')).recording.steps.map(step => [step.type,
      step.selectors?.[0]?.[0] === 'aria/Password' ? 'secret field' : undefined])
  }));
  assert.equal(reviewState.error, '', JSON.stringify(reviewState.eventTypes));
  await panel.bringToFront();
  await panel.waitForSelector('#private-warning:not([hidden])', { timeout: 5_000 });
  await panel.$eval('#add-say', button => button.click());
  await panel.waitForSelector('#steps li:last-child textarea', { timeout: 5_000 });
  assert.equal(await panel.$eval('#destination', select => select.value), 'new');
  assert.equal(await panel.$eval('#restore', button => button.hidden), true);
  await panel.type('#steps li:last-child textarea', 'Hello from the new agent');
  await panel.type('#name', 'Fixture Playbook');
  assert.equal(await panel.$eval('#name-preview:not([hidden])', preview => preview.textContent), 'Saved as: fixture-playbook');
  assert.equal(await panel.$eval('#agent-name', input => input.placeholder), 'fixture-playbook');
  await panel.type('#agent-name', 'New Fixture Agent');
  const setDescription = text => panel.$eval('#description', (field, value) => {
    const before = field.value;
    field.value = value ?? before;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const counter = document.querySelector('#description-count');
    return { before, counter: counter.textContent, state: counter.dataset.state, warning: counter.classList.contains('warning'),
      invalid: field.getAttribute('aria-invalid'), save: document.querySelector('#save').disabled,
      hint: document.querySelector('#save-hint').textContent };
  }, text);
  const tooLong = 'Description is too long: MeetStream accepts up to 500 characters.';
  const over = await setDescription('d'.repeat(501));
  assert.deepEqual({ ...over, before: undefined }, { before: undefined, counter: `501 / 500. ${tooLong}`, state: 'error',
    warning: false, invalid: 'true', save: true, hint: tooLong });
  assert.ok([...over.before].length <= 500, 'the drafted description fits MeetStream');
  assert.deepEqual(await setDescription('d'.repeat(480)).then(({ counter, state, warning, invalid }) => ({ counter, state, warning, invalid })),
    { counter: '480 / 500', state: 'neutral', warning: true, invalid: null });
  await setDescription(over.before);
  assert.equal(await panel.$eval('#description', field => field.getAttribute('aria-invalid')), null);
  assert.equal(await panel.$eval('#save-hint', hint => hint.hidden), true);
  await panel.$eval('#save', button => button.click());
  await panel.waitForSelector('#confirm[open]', { timeout: 5_000 });
  await panel.keyboard.press('Escape');
  await panel.waitForFunction(() => !document.querySelector('#confirm').open &&
    document.activeElement.id === 'save', poll);
  assert.equal(writes.length, 0);
  await panel.$eval('#save', button => button.click());
  await panel.waitForSelector('#confirm[open]', { timeout: 5_000 });
  await panel.click('#confirm-action');
  await panel.waitForFunction(() => document.querySelector('#save-status').dataset.state === 'success', poll);
  assert.match(await panel.$eval('#save-status', status => status.textContent), /Playbook saved and verified/);
  assert.equal(await panel.$eval('#save-status', status => status.dataset.state), 'success');
  await panel.waitForSelector('#login-reminders:not([hidden])', { timeout: 5_000 });
  assert.equal(await panel.$eval('#login-reminders li', item => item.textContent),
    'Save the password for local-test-login once. MIA reuses it on every agent with this login name. Save password to agent');
  const passwordAction = '#login-reminders button';
  const loginState = () => panel.evaluate(async () => {
    const { pendingCredential } = await chrome.storage.session.get('pendingCredential');
    return { tabs: (await chrome.tabs.query({})).map(tab => tab.id), credentialExpiresAt: pendingCredential?.expiresAt };
  });
  const beforeCancel = await loginState();
  assert.ok(beforeCancel.credentialExpiresAt, 'the fixture has a pending credential before confirming');
  await panel.click(passwordAction);
  await panel.waitForSelector('#confirm[open]', poll);
  assert.equal(await panel.$eval('#confirm-title', title => title.textContent),
    `Save the password for "local-test-login" to New Fixture Agent's Logins on the MeetStream dashboard?`);
  assert.equal(await panel.$eval('#confirm-action', button => button.textContent), 'Save');
  await panel.click('#confirm button[value="cancel"]');
  await panel.waitForFunction(selector => !document.querySelector('#confirm').open &&
    document.activeElement.matches(selector), poll, passwordAction);
  assert.deepEqual(await loginState(), beforeCancel);
  await panel.click(passwordAction);
  await panel.waitForSelector('#confirm[open]', poll);
  await panel.keyboard.press('Escape');
  await panel.waitForFunction(selector => !document.querySelector('#confirm').open &&
    document.activeElement.matches(selector), poll, passwordAction);
  assert.deepEqual(await loginState(), beforeCancel);
  await panel.click('#show-run');
  await panel.select('#run-agent', 'fixture-agent');
  await panel.click('#run-from-meet');
  await chooseLocation(panel, 'local');
  await panel.waitForSelector('#setup-run-agent:enabled', { ...poll, visible: true });
  assert.equal(await panel.evaluate(selector => {
    document.querySelector('#setup-run-agent').click();
    document.querySelector('#show-record').click();
    document.querySelector(selector).click();
    const open = document.querySelector('#confirm').open;
    document.querySelector('#show-run').click();
    return open;
  }, passwordAction), false, 'password confirmation cannot open while agent setup starts');
  await panel.waitForSelector('#confirm[open]', poll);
  assert.equal(await panel.$eval('#confirm-action', button => button.textContent), 'Set up agent');
  await panel.keyboard.press('Escape');
  await panel.waitForFunction(() => !document.querySelector('#confirm').open &&
    document.activeElement.id === 'setup-run-agent', poll);
  assert.deepEqual(await loginState(), beforeCancel);
  await panel.evaluate(() => {
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (...args) => args[0].kind === 'login.open' ? Promise.resolve({ ok: true }) : sendMessage(...args);
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 30_000) return schedule(callback, delay, ...args);
      window.finishSaveTimeout = () => callback(...args);
      return 0;
    };
  });
  await panel.click('#show-record');
  await panel.click(passwordAction);
  await panel.waitForSelector('#confirm[open]', poll);
  await panel.click('#confirm-action');
  await panel.waitForSelector('#login-reminders [role="status"]', poll);
  await panel.waitForFunction(() => typeof window.finishSaveTimeout === 'function', poll);
  assert.equal(await panel.$eval(passwordAction, button => button.disabled), true);
  assert.equal(await panel.$eval('#record', button => button.disabled), true);
  assert.equal(await panel.$eval('#discard', button => button.disabled), true);
  await panel.$eval(passwordAction, button => button.click());
  assert.equal(await panel.$eval('#confirm', dialog => dialog.open), false);
  await panel.evaluate(() => window.finishSaveTimeout());
  await waitPanelText(panel, '#login-reminders [role="status"]', ' The save could not be confirmed. Check the Logins tab.');
  assert.equal(await panel.$eval(passwordAction, button => button.disabled), false);
  assert.deepEqual(writes.map(write => write.method), ['POST']);
  assert.equal(writes[0].payload.agent_name, 'New Fixture Agent');
  assert.deepEqual(writes[0].payload.agent.tools, ['screen']);
  assert.deepEqual(writes[0].payload.agent.logins, [{ name: 'local-test-login' }]);
  assert(!JSON.stringify(writes).includes('DUMMY_PASSWORD'));
  const panelMessages = await panel.evaluate(() => JSON.stringify(globalThis.panelMessages));
  assert.match(panelMessages, /recorder\.step/);
  assert(!panelMessages.includes('DUMMY_PASSWORD'));
  await panel.select('#destination', 'existing');
  assert.equal(await panel.$eval('#restore', button => button.hidden), false);
  assert.equal(await panel.$eval('#vision-warning:not([hidden])', warning => warning.textContent), visionWarning);

  const result = await panel.evaluate(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
    return { recording, review: convertForReview(recording, 'local-test-login'), ui: document.body.innerText };
  });
  const { steps } = result.recording;
  assert.deepEqual(steps[0], { type: 'navigate', url: `${url}/` });
  assert(steps.some(step => step.type === 'change' && step.value === 'demo@example.test'));
  assert.deepEqual(steps.filter(step => step.type === 'change' && step.selectors[0][0] === 'aria/Password'),
    [{ type: 'change', selectors: [['aria/Password']], value: '' }]);
  assert(steps.some(step => step.type === 'navigate' && step.url === `${url}/next`));
  assert.equal(steps.filter(step => step.selectors?.flat().includes('aria/Next page action')).length, 1);
  assert(result.review.steps.some(step => step.type === 'login' && step.name === 'local-test-login'));
  assert(result.review.steps.some(step => step.type === 'key' && step.keys === 'Control+a'));
  assert(!JSON.stringify(result).includes('DUMMY_PASSWORD_DO_NOT_CAPTURE'));
  // The sign-in is held only under one session key, for the dashboard prefill.
  const stored = await panel.evaluate(async () => ({
    session: await chrome.storage.session.get(null), local: await chrome.storage.local.get(null)
  }));
  assert.equal(stored.session.pendingCredential?.password, 'DUMMY_PASSWORD_DO_NOT_CAPTURE');
  assert.equal(stored.session.pendingCredential?.username, 'demo@example.test');
  assert.equal(stored.session.pendingCredential?.paired, true);
  assert(!JSON.stringify({ ...stored.session, pendingCredential: undefined }).includes('DUMMY_PASSWORD'));
  assert(!JSON.stringify(stored.local).includes('DUMMY_PASSWORD'));
  assert.deepEqual(errors, []);
});

for (const [group, placement] of [['form', 'outside'], ['section', 'outside'], ['section', 'inside']]) {
  test(`a newsletter email ${placement} the sign-in ${group} leaves the capture unpaired`, { timeout: 45_000 }, async t => {
    const loaded = await launchExtension(t);
    if (!loaded) return;
    const { browser, extensionId } = loaded;
    const newsletter = '<aside><label>Newsletter email <input id="newsletter" type="email"></label></aside>';
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`
        <main>
          <${group}><label>Username <input id="user"></label>
            <label>Password <input id="password" type="password"></label>
            <button type="button" id="sign-in">Sign in</button>
            ${placement === 'inside' ? newsletter : ''}
          </${group}>
          ${placement === 'outside' ? newsletter : ''}
        </main>`);
    });
    server.listen(0, '127.0.0.1');
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    await once(server, 'listening');

    const panel = await browser.newPage();
    await panel.goto(`chrome-extension://${extensionId}/panel.html`);
    const fixture = await browser.newPage();
    await fixture.goto(`http://127.0.0.1:${server.address().port}/`);
    await fixture.bringToFront();
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
    await fixture.type('#user', 'demo@example.test');
    await fixture.type('#newsletter', 'newsletter@example.test');
    await fixture.type('#password', 'fixture-only');
    await fixture.click('#sign-in');

    await panel.waitForFunction(async () => {
      const { pendingCredential } = await chrome.storage.session.get('pendingCredential');
      return pendingCredential?.username === 'newsletter@example.test' && pendingCredential.paired === false;
    }, { polling: 50, timeout: 5_000 });
  });
}

test('records and replays a dashboard with client-side routing, late controls and repeated Edit buttons',
  { timeout: 45_000 }, async t => {
    const loaded = await launchExtension(t);
    if (!loaded) return;
    const { browser, extensionId } = loaded;
    const html = await readFile(new URL('./fixtures/dashboard.html', import.meta.url));
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${server.address().port}/`;
    const panel = await browser.newPage();
    await panel.goto(`chrome-extension://${extensionId}/panel.html`);
    const fixture = await browser.newPage();
    await fixture.goto(url);
    await fixture.bringToFront();
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });

    await fixture.click('#reports');
    await fixture.waitForSelector('#region', { visible: true });
    await fixture.click('#region');
    await fixture.click('[role=option]:nth-child(2) span');
    await fixture.click('#accounts tr:nth-child(2) button');
    const endState = page => page.evaluate(() => ({
      route: location.pathname,
      selected: document.querySelector('#selected').value,
      edited: document.querySelector('#edited').value
    }));
    const expected = { route: '/reports', selected: 'South', edited: 'Account two' };
    assert.deepEqual(await endState(fixture), expected);
    await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
      .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Edit')),
    { polling: 50, timeout: 5_000 });
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    const playbook = await panel.evaluate(async () => {
      const { recording } = await chrome.storage.session.get('recording');
      const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
      return { name: 'reports', description: 'Update account reports', steps: convertForReview(recording).steps };
    });

    // Reuse the browser but keep the fresh replay tab open for end-state assertions.
    const replay = await browser.newPage();
    const messages = [];
    const passed = await checkPlaybook(playbook, {
      launch: async () => ({ newPage: async () => replay, close: async () => {} }),
      log: message => messages.push(message)
    });
    assert.equal(passed, true, messages.join('\n'));
    assert.deepEqual(await endState(replay), expected);
    assert.deepEqual(playbook.steps.filter(step => step.type === 'open'), [{ type: 'open', url }]);
    assert.deepEqual(playbook.steps[2], { type: 'wait_for', text: 'Choose region' });
    assert.deepEqual(playbook.steps[3], { type: 'click', text: 'Choose region' });
    const edit = playbook.steps.at(-1);
    assert.equal(edit.type, 'click');
    assert.equal(edit.text, undefined);
    assert.equal(await fixture.$eval(edit.selector, element => element.closest('tr').rowIndex), 1);
  });

async function startReportsRecording(t) {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const html = await readFile(new URL('./fixtures/reports.html', import.meta.url));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  const fixture = await browser.newPage();
  await fixture.goto(url);
  await fixture.bringToFront();
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });

  await fixture.click('nav a');
  await panel.waitForFunction(async route => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && step.url === route),
  { polling: 50, timeout: 5_000 }, new URL('/reports?tab=all', url).href);
  return { browser, fixture, panel, url };
}

async function stopReportsRecording(panel) {
  return panel.evaluate(async () => {
    const result = await chrome.runtime.sendMessage({ kind: 'recorder.stop' });
    if (!result.ok) throw new Error(result.error);
    const { recording } = await chrome.storage.session.get('recording');
    const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
    return { name: 'export-reports', description: 'Export reports as CSV', steps: convertForReview(recording).steps };
  });
}

test('replays generated-ID controls by text across chained History API updates', { timeout: 45_000 }, async t => {
  const recording = await startReportsRecording(t);
  if (!recording) return;
  const { browser, fixture, panel, url } = recording;
  await fixture.waitForSelector('main button', { visible: true });
  await fixture.click('main button');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Export CSV')),
  { polling: 50, timeout: 5_000 });
  const playbook = await stopReportsRecording(panel);

  const replay = await browser.newPage();
  const messages = [];
  const passed = await checkPlaybook(playbook, {
    launch: async () => ({ newPage: async () => replay, close: async () => {} }),
    log: message => messages.push(message)
  });
  assert.equal(passed, true, JSON.stringify({ steps: playbook.steps, messages }, null, 2));
  assert.equal(replay.url(), new URL('/reports?tab=all', url).href);
  assert.equal(await replay.$eval('output', output => output.value), 'CSV exported');
  for (const selector of ['nav a', 'main button']) {
    assert.notEqual(await replay.$eval(selector, element => element.id),
      await fixture.$eval(selector, element => element.id));
  }
  assert.deepEqual(playbook.steps, [
    { type: 'open', url },
    { type: 'click', text: 'Reports' },
    { type: 'wait_for', text: 'Export CSV' },
    { type: 'click', text: 'Export CSV' }
  ]);
});

test('records a typed address-bar navigation and browser Back as separate opens', { timeout: 45_000 }, async t => {
  const recording = await startReportsRecording(t);
  if (!recording) return;
  const { fixture, panel, url } = recording;
  const destination = new URL('/typed-destination', url).href;
  const session = await fixture.createCDPSession();
  await Promise.all([
    fixture.waitForNavigation(),
    session.send('Page.navigate', { url: destination, transitionType: 'typed' })
  ]);
  await panel.waitForFunction(async next => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && step.url === next), { polling: 50, timeout: 5_000 }, destination);
  const reports = new URL('/reports?tab=all', url).href;
  await fixture.goBack();
  await panel.waitForFunction(async previous => {
    const last = (await chrome.storage.session.get('recording')).recording.steps.at(-1);
    return last.type === 'navigate' && last.url === previous;
  }, { polling: 50, timeout: 5_000 }, reports);
  const playbook = await stopReportsRecording(panel);
  assert.deepEqual(playbook.steps.filter(step => step.type === 'open'), [
    { type: 'open', url },
    { type: 'open', url: destination },
    { type: 'open', url: reports }
  ]);
});

async function startLocalRecording(t, respond, path = '/', host = '127.0.0.1') {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    respond(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = new URL(path, `http://${host}:${server.address().port}`).href;
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  const fixture = await browser.newPage();
  await fixture.goto(url);
  await fixture.bringToFront();
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
  return { browser, fixture, panel, url };
}

const storedStep = { polling: 50, timeout: 5_000 };

test('recording ignores plain key events and continues recording real input', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(
    '<label for="entry">Entry</label><input id="entry"><button>Finish</button>'));
  if (!run) return;
  const { fixture, panel, url } = run;
  const errors = [];
  fixture.on('pageerror', error => errors.push(error.message));
  await fixture.$eval('#entry', input => {
    input.dispatchEvent(new Event('keydown', { bubbles: true }));
    input.dispatchEvent(new Event('keyup', { bubbles: true }));
  });
  await panel.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      // The recorder listens in this same isolated world. Keep Chrome's trusted flag
      // while removing KeyboardEvent methods to exercise its handler's type check.
      for (const type of ['keydown', 'keyup']) {
        window.addEventListener(type, event => {
          if (event.isTrusted && event.key === 'Escape') Object.setPrototypeOf(event, Event.prototype);
        }, { capture: true });
      }
    } });
  }, url);
  await fixture.focus('#entry');
  await fixture.keyboard.press('Escape');
  await fixture.type('#entry', 'recorded after plain keys');
  await fixture.keyboard.press('Tab');
  await fixture.click('button');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Finish')), storedStep);
  const { playbook } = await stopLocalRecording(panel);
  assert.deepEqual(playbook.steps.map(step => step.type), ['open', 'type', 'key', 'click']);
  assert.equal(playbook.steps[1].text, 'recorded after plain keys');
  assert.deepEqual(errors, []);
});

function chooseLocation(panel, value) {
  return panel.$eval(`input[name="run-location"][value="${value}"]`, input => input.click());
}

async function stopWithinTwoSeconds(panel) {
  return panel.evaluate(async () => {
    const started = performance.now();
    let timer;
    try {
      const reply = await Promise.race([
        chrome.runtime.sendMessage({ kind: 'recorder.stop' }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Stop did not reply within 2 seconds')), 2_000);
        })
      ]);
      const elapsed = performance.now() - started;
      const { recording } = await chrome.storage.session.get('recording');
      return { reply, elapsed, active: recording.active,
        routes: recording.steps.filter(step => step.type === 'navigate').map(step => new URL(step.url).pathname) };
    } finally {
      clearTimeout(timer);
    }
  });
}

test('Stop replies after rapid link and direct navigation and retains both destinations', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => {
    response.end('<button id="click">Record click</button><a id="next" href="/next">Open next</a>');
  });
  if (!run) return;
  const { fixture, panel, url } = run;
  await fixture.click('#click');
  await Promise.all([fixture.waitForNavigation(), fixture.click('#next')]);
  await fixture.goto(new URL('/direct', url).href);
  const result = await stopWithinTwoSeconds(panel);
  assert.deepEqual(result.reply, { ok: true });
  assert(result.elapsed < 2_000, 'Stop response took ' + result.elapsed + ' ms');
  assert.equal(result.active, false);
  assert.deepEqual(result.routes, ['/', '/next', '/direct']);
});

test('recording reattaches after a busy page loads and Stop still replies promptly', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (request, response) => {
    response.end(request.url === '/slow' ? `
      <script>
        const end = performance.now() + 2000;
        while (performance.now() < end) {}
      </script>
      <button id="ready">Slow page ready</button>` : '<a id="next" href="/slow">Open slow page</a>');
  });
  if (!run) return;
  const { fixture, panel } = run;
  await Promise.all([fixture.waitForNavigation(), fixture.click('#next')]);
  // Allow Chrome's cross-document activation to finish before clicking.
  await fixture.click('#ready');
  await panel.waitForFunction(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    return recording.active && recording.steps.some(step => step.selectors?.flat().includes('aria/Slow page ready'));
  }, storedStep);
  const stopped = await stopWithinTwoSeconds(panel);
  assert.deepEqual(stopped.reply, { ok: true });
  assert.equal(stopped.active, false);
  assert(stopped.elapsed < 2_000, 'Stop response took ' + stopped.elapsed + ' ms');
});

test('a text input masked on focus before typing becomes a sign-in password', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <form>
      <label>Email <input id="user" type="email"></label>
      <label>Password <input id="entry" type="text" value="Password"
        onfocus="this.type = 'password'; this.value = ''"></label>
      <button type="button">Sign in</button>
    </form>`));
  if (!run) return;
  const { fixture, panel } = run;
  const password = 'fixture-masked-on-focus';
  await fixture.type('#user', 'demo@example.test');
  await fixture.type('#entry', password);
  await fixture.click('button');
  await panel.waitForFunction(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    return recording.steps.some(step => step.type === 'change' && step.selectors?.[0]?.[0] === 'aria/Password');
  }, storedStep);
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  const result = await panel.evaluate(async password => {
    const { recording, pendingCredential } = await chrome.storage.session.get(['recording', 'pendingCredential']);
    return {
      kept: pendingCredential?.paired === true && pendingCredential.password === password &&
        pendingCredential.username === 'demo@example.test',
      leaked: JSON.stringify(recording.steps).includes(password),
      changes: recording.steps.filter(step => step.type === 'change' && step.selectors?.[0]?.[0] === 'aria/Password')
    };
  }, password);
  assert.deepEqual(result, { kept: true, leaked: false, changes: [
    { type: 'change', selectors: [['aria/Password']], value: '' }
  ] });
});

test('adding 500 rows during recording leaves ordinary inputs usable and passwords redacted', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) =>
    response.end('<div id="rows"></div><button id="done">Done</button>'));
  if (!run) return;
  const { fixture, panel } = run;
  const elapsed = await fixture.$eval('#rows', async root => {
    const rows = document.createDocumentFragment();
    for (let index = 0; index < 500; index++) {
      const row = document.createElement('div');
      row.innerHTML = `<label>Shipping address <input name="shipping_address" id="shipping-${index}"></label>
        <label>Entry <input id="entry-${index}"></label>`;
      rows.append(row);
    }
    rows.lastElementChild.querySelector('#entry-499').type = 'password';
    const started = performance.now();
    root.append(rows);
    await new Promise(resolve => setTimeout(resolve, 0));
    return performance.now() - started;
  });
  assert(elapsed < 1_000, 'Recorder took ' + elapsed + ' ms to process inserted rows');
  const password = 'fixture-large-page-secret';
  await fixture.$eval('#entry-499', element => { element.type = 'text'; });
  await fixture.type('#entry-499', password);
  await fixture.type('#shipping-499', '42 Fixture Street');
  await fixture.click('#done');
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  const result = await panel.evaluate(async password => {
    const { recording } = await chrome.storage.session.get('recording');
    return { leaked: JSON.stringify(recording).includes(password),
      changes: recording.steps.filter(step => step.type === 'change').map(step => [step.selectors[0][0], step.value]) };
  }, password);
  assert.deepEqual(result, { leaked: false, changes: [
    ['aria/Password', ''], ['aria/Shipping address', '42 Fixture Street']
  ] });
});

test('only the real password is paired when a recording also contains a one-time code', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <form>
      <input id="user" type="email" aria-label="Email">
      <input id="password" type="password">
      <input id="code" type="password" autocomplete="one-time-code">
      <button type="button">Sign in</button>
    </form>`));
  if (!run) return;
  const { panel, fixture } = run;
  const code = '987654';
  const password = 'local-fixture-password';
  const username = 'fixture@example.test';
  async function stopAndInspect() {
    const reply = await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' }));
    assert.deepEqual(reply, { ok: true });
    await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording stopped'),
      storedStep);
    return panel.evaluate(async ({ code, password, username }) => {
      const { credentialKey, hasSignIn } = await import(chrome.runtime.getURL('lib/logins.js'));
      const values = await chrome.storage.session.get(['recording', credentialKey]);
      const { recording } = values;
      const credential = values[credentialKey];
      const serialized = JSON.stringify(recording);
      return { signIn: hasSignIn(recording), loginSuggested: Boolean(document.querySelector('#login option[value="__new__"]')),
        hasCredential: Boolean(credential), pairsPassword: credential?.paired === true &&
          credential.username === username && credential.password === password,
        hasPlaintext: serialized.includes(code) || serialized.includes(password),
        changes: recording.steps.filter(step => step.type === 'change' && step.value === '')
          .map(step => step.selectors[0][0]) };
    }, { code, password, username });
  }

  await fixture.type('#user', username);
  await fixture.type('#code', code);
  await fixture.click('button');
  assert.deepEqual(await stopAndInspect(), { signIn: false, loginSuggested: false,
    hasCredential: false, pairsPassword: false, hasPlaintext: false, changes: ['aria/Secret'] });

  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
  await fixture.$eval('form', form => form.reset());
  await fixture.type('#user', username);
  await fixture.type('#password', password);
  await fixture.type('#code', code);
  await fixture.$eval('#password', input => {
    input.autocomplete = 'one-time-code';
    input.value = '';
  });
  await fixture.type('#password', code);
  await fixture.click('button');
  assert.deepEqual(await stopAndInspect(), { signIn: true, loginSuggested: true,
    hasCredential: true, pairsPassword: true, hasPlaintext: false, changes: ['aria/Password', 'aria/Secret', 'aria/Secret'] });
});


test('unmasking passwords before typing keeps their values out of recording storage', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <input id="entry" type="password">
    <button id="show" onclick="document.getElementById('entry').type = 'text'">Show password</button>`));
  if (!run) return;
  const { fixture, panel } = run;
  const values = ['fixture-first-value', 'fixture-second-value', 'fixture-third-value'];

  await fixture.click('#show');
  await fixture.type('#entry', values[0]);
  await fixture.click('#show');

  // The mutation batch sees the input as text. The old type identifies it as a password.
  await fixture.evaluate(() => {
    const field = document.createElement('input');
    field.id = 'second-entry';
    field.type = 'password';
    document.body.append(field);
    field.type = 'text';
  });
  await fixture.type('#second-entry', values[1]);
  await fixture.click('#show');

  await fixture.evaluate(() => {
    const host = document.createElement('div');
    host.id = 'widget';
    host.attachShadow({ mode: 'open' });
    document.body.append(host);
  });
  await fixture.evaluate(() => {
    const field = document.createElement('input');
    field.type = 'password';
    document.querySelector('#widget').shadowRoot.append(field);
    field.type = 'text';
  });
  await fixture.type('#widget >>> input', values[2]);
  await fixture.click('#show');

  await panel.waitForFunction(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    return recording.steps.filter(step => step.type === 'change').length === 3;
  }, storedStep);
  const stored = await panel.evaluate(async values => {
    const session = await chrome.storage.session.get(null);
    const local = await chrome.storage.local.get(null);
    const serialized = JSON.stringify({ session, local });
    return { leaked: values.some(value => serialized.includes(value)),
      changes: session.recording.steps.filter(step => step.type === 'change').map(step => [step.selectors, step.value]) };
  }, values);
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  assert.deepEqual(stored, { leaked: false, changes: Array.from({ length: 3 }, () => [[['aria/Password']], '']) });
});

test('password inputs named cvv, otp or pin never pair with a cardholder name', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <form>
      <label>Cardholder name <input id="holder"></label>
      <input id="entry" type="password" name="cvv">
      <button id="toggle-entry" type="button" onclick="const field = document.getElementById('entry');
        field.type = field.type === 'password' ? 'text' : 'password';
        field.removeAttribute('name');
        field.removeAttribute('autocomplete');">Toggle visibility</button>
      <button id="continue" type="button">Continue</button>
    </form>`));
  if (!run) return;
  const { fixture, panel } = run;
  const code = '987654';
  for (const scenario of [
    { name: 'cvv' }, { name: 'otp' }, { name: 'pin' }, { name: 'otpCode' }, { name: 'otp', toggle: true },
    { name: 'otp', autocomplete: 'one-time-code', type: 'text', toggle: true }
  ]) {
    if (scenario.name !== 'cvv') {
      await fixture.$eval('form', (form, { name, type = 'password', autocomplete = '' }) => {
        form.reset();
        const field = form.querySelector('#entry');
        field.name = name;
        field.type = type;
        field.autocomplete = autocomplete;
      }, scenario);
      assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
    }
    await fixture.type('#holder', 'Fixture Name');
    if (scenario.toggle) await fixture.click('#toggle-entry');
    await fixture.click('#entry');
    await fixture.type('#entry', code);
    await fixture.click('#continue');
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording stopped'),
      storedStep);
    const result = await panel.evaluate(async code => {
      const { credentialKey, hasSignIn } = await import(chrome.runtime.getURL('lib/logins.js'));
      const values = await chrome.storage.session.get(null);
      return { hasCredential: Boolean(values[credentialKey]), hasPlaintext: JSON.stringify(values).includes(code),
        signIn: hasSignIn(values.recording), loginSuggested: Boolean(document.querySelector('#login option[value="__new__"]')),
        focus: values.recording.steps.find(step => step.type === 'click' && step.redacted === true)?.selectors,
        changes: values.recording.steps.filter(step => step.type === 'change' && step.redacted === true) };
    }, code);
    assert.deepEqual(result, { hasCredential: false, hasPlaintext: false, signIn: false, loginSuggested: false,
      focus: [['aria/Secret'], ['form > input:not([type=submit i], [type=button i], [type=reset i], [type=image i])']],
      changes: [{ type: 'change', selectors: [['aria/Secret']], value: '', redacted: true }] }, JSON.stringify(scenario));
  }
});

async function stopLocalRecording(panel, login) {
  return panel.evaluate(async loginName => {
    const result = await chrome.runtime.sendMessage({ kind: 'recorder.stop' });
    if (!result.ok) throw new Error(result.error);
    const { recording } = await chrome.storage.session.get('recording');
    const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
    const { steps, report } = convertForReview(recording, loginName);
    return { playbook: { name: 'local-fixture', description: 'Local recorder regression', steps }, report };
  }, login ?? null);
}

const routeStartPage = `<a id="child" href="/child" target="_blank" rel="noopener"
  onclick="this.dataset.opens = Number(this.dataset.opens || 0) + 1">Open child</a>
  <button id="back" onclick="this.textContent = 'Returned'">Back action</button>`;
const routeChildPage = '<button id="child-action" onclick="this.textContent = \'Child clicked\'">Child action</button>';
const panelPress = (panel, id) => panel.$eval('#' + id, button => button.click());
const recordingStep = (panel, type, tab) => panel.waitForFunction(async (type, tab) => {
  const { recording } = await chrome.storage.session.get('recording');
  return recording?.steps.some(step => step.type === type && step.tab === tab);
}, storedStep, type, tab);

async function saveAndSelectRoute(panel) {
  await panelPress(panel, 'show-record');
  await panel.type('#name', 'local-route');
  await panel.waitForFunction(() => !document.getElementById('save').disabled, storedStep);
  assert.equal(await panel.$eval('#save', button => button.textContent), 'Save to My Browser');
  await panelPress(panel, 'save');
  await waitPanelText(panel, '#save-status', 'Playbook saved to My Browser. Find it in the Run picker. To run it from a meeting, set up the agent for my browser again.');
  await panel.reload();
  await panel.waitForSelector('#run-playbook option[value="local:local-route"]');
  await panel.select('#run-playbook', 'local:local-route');
  await panel.evaluate(() => chrome.storage.local.set({ presenterPacing: { enabled: false, seconds: 0 } }));
  return panel.evaluate(async () => (await chrome.storage.local.get('localPlaybookRoutes')).localPlaybookRoutes[0]);
}

test('records closing a walkthrough tab, keeps recording, and closes it again on replay',
  { timeout: 45_000 }, async t => {
    const loaded = await startLocalRecording(t, (request, response) => response.end(request.url === '/child'
      ? routeChildPage : routeStartPage));
    if (!loaded) return;
    const { browser, fixture, panel, url } = loaded;
    const childUrl = new URL('/child', url).href;
    const target = browser.waitForTarget(candidate => candidate.url() === childUrl);
    await fixture.click('#child');
    const child = await (await target).page();
    await recordingStep(panel, 'switch_tab', 1);
    await child.waitForSelector('#child-action');
    await child.click('#child-action');
    await recordingStep(panel, 'click', 1);
    await child.close();
    await recordingStep(panel, 'close_tab', 1);
    await fixture.bringToFront();
    await recordingStep(panel, 'switch_tab', 0);
    await fixture.click('#back');
    await recordingStep(panel, 'click', 0);
    assert.equal(await panel.evaluate(async () => (await chrome.storage.session.get('recording')).recording.active), true);
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });

    const saved = await saveAndSelectRoute(panel);
    const kinds = saved.steps.map(({ type, tab }) => type + ':' + tab);
    assert.ok(kinds.includes('close_tab:1'), kinds.join(' '));
    assert.equal(kinds.at(-1), 'click:0');

    const previous = await browser.pages();
    await panelPress(panel, 'run-start');
    await waitPanelText(panel, '#run-status', 'Finished');
    const fresh = (await browser.pages()).filter(page => !previous.includes(page));
    assert.deepEqual(fresh.map(page => page.url()), [url]);
    assert.equal(await fresh[0].$eval('#back', button => button.textContent), 'Returned');
  });

test('records, saves, reloads and replays an A → B → A route, excluding unrelated tabs',
  { timeout: 45_000 }, async t => {
    const loaded = await startLocalRecording(t, (request, response) => response.end(request.url === '/child'
      ? routeChildPage : request.url === '/unrelated' ? '<input id="outside"><button>Unrelated</button>' : routeStartPage));
    if (!loaded) return;
    const { browser, fixture, panel, url } = loaded;
    const childUrl = new URL('/child', url).href;
    const target = browser.waitForTarget(candidate => candidate.url() === childUrl);
    await fixture.click('#child');
    const child = await (await target).page();
    await recordingStep(panel, 'switch_tab', 1);
    await child.waitForSelector('#child-action');
    await child.click('#child-action');
    await recordingStep(panel, 'click', 1);

    const unrelated = await browser.newPage();
    await unrelated.goto(new URL('/unrelated', url).href);
    await unrelated.bringToFront();
    await unrelated.type('#outside', 'outside fixture text');
    await unrelated.click('button');
    const outsideRecorder = await panel.evaluate(async outside => {
      const [tab] = await chrome.tabs.query({ url: outside });
      const [probe] = await chrome.scripting.executeScript({ target: { tabId: tab.id },
        func: () => Boolean(globalThis.miaRecorderInstalled) });
      return probe.result;
    }, unrelated.url());
    assert.equal(outsideRecorder, false);
    await fixture.bringToFront();
    await recordingStep(panel, 'switch_tab', 0);
    await fixture.click('#back');
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });

    const saved = await saveAndSelectRoute(panel);
    assert.deepEqual(saved.steps.map(({ type, tab }) => [type, tab]),
      [['open', 0], ['open_tab', 0], ['switch_tab', 1], ['click', 1], ['switch_tab', 0], ['click', 0]]);
    assert.equal(saved.steps[1].child, 1);
    assert.equal(JSON.stringify(saved).includes('unrelated'), false);
    assert.equal(JSON.stringify(saved).includes('tabId'), false);

    await fixture.evaluate(() => { document.body.dataset.original = 'yes'; });
    await unrelated.bringToFront();
    const previous = await browser.pages();
    await panelPress(panel, 'run-start');
    await waitPanelText(panel, '#run-status', 'Finished');
    const fresh = (await browser.pages()).filter(page => !previous.includes(page));
    assert.equal(fresh.length, 2);
    const a = fresh.find(page => page.url() === url);
    const b = fresh.find(page => page.url() === childUrl);
    assert.equal(await a.$eval('#child', link => link.dataset.opens), '1');
    assert.equal(await a.$eval('#back', button => button.textContent), 'Returned');
    assert.equal(await b.$eval('#child-action', button => button.textContent), 'Child clicked');
    const active = await panel.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const [inspection] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: () => document.body.dataset.original === 'yes'
      });
      return { url: tab.url, original: inspection.result };
    });
    assert.deepEqual(active, { url, original: false });
    assert.equal(await unrelated.$eval('#outside', input => input.value), 'outside fixture text');
  });

test('saves a multi-tab recording to an agent as one tab and previews it in a single tab',
  { timeout: 45_000 }, async t => {
    const loaded = await startLocalRecording(t, (request, response) => response.end(request.url === '/child'
      ? routeChildPage : routeStartPage));
    if (!loaded) return;
    const { browser, fixture, panel, url } = loaded;
    const childUrl = new URL('/child', url).href;
    const target = browser.waitForTarget(candidate => candidate.url() === childUrl);
    await fixture.click('#child');
    const child = await (await target).page();
    await recordingStep(panel, 'switch_tab', 1);
    await child.waitForSelector('#child-action');
    await child.click('#child-action');
    await recordingStep(panel, 'click', 1);
    await fixture.bringToFront();
    await recordingStep(panel, 'switch_tab', 0);
    await fixture.click('#back');
    await recordingStep(panel, 'click', 0);
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });

    await panelPress(panel, 'show-record');
    await panel.waitForSelector('#steps li', storedStep);
    assert.equal(await panel.$eval('#destination', select => select.value), 'local');
    assert.equal(await panel.$eval('#save', button => button.textContent), 'Save to My Browser');
    assert.equal(await panel.$eval('#flatten-note', note => note.hidden), true);
    await panel.waitForSelector('#say-help', { ...storedStep, hidden: true });
    await panel.select('#destination', 'new');
    await panel.waitForFunction(() => !document.querySelector('#steps').textContent.includes('Tab '), storedStep);
    assert.equal(await panel.$eval('#save', button => button.textContent), 'Save as NEW agent');
    assert.equal(await panel.$eval('#flatten-note', note => note.hidden), false);
    await panel.waitForSelector('#say-help', { ...storedStep, visible: true });
    assert.deepEqual(await panel.$$eval('#steps li strong', titles => titles.map(title => title.textContent)),
      ['Open page', 'Open page', 'Click', 'Open page', 'Click']);
    assert.equal(await panel.$eval('#steps', list => list.textContent.includes(location.origin)), false);

    await fixture.evaluate(() => { document.body.dataset.original = 'yes'; });
    const previous = await browser.pages();
    await panel.waitForSelector('#preview:enabled', storedStep);
    await panelPress(panel, 'preview');
    await panel.waitForFunction(() => document.querySelector('#preview-status').textContent.includes('Finished'), { polling: 100, timeout: 20_000 });
    const fresh = (await browser.pages()).filter(page => !previous.includes(page));
    assert.deepEqual(fresh.map(page => page.url()), [url]);
    assert.equal(await fresh[0].$eval('#back', button => button.textContent), 'Returned');

    await panelPress(panel, 'add-page-says');
    assert.deepEqual(await panel.$$eval('#steps li strong', titles => titles.map(title => title.textContent)),
      ['Open page', 'Say', 'Open page', 'Click', 'Say', 'Open page', 'Click']);

    await panel.select('#destination', 'local');
    await panel.waitForFunction(() => document.querySelector('#steps').textContent.includes('Tab 2'), storedStep);
    assert.equal(await panel.$eval('#save', button => button.textContent), 'Save to My Browser');
    await panel.waitForSelector('#say-help', { ...storedStep, hidden: true });

    await panelPress(panel, 'discard');
    await panel.waitForSelector('#save-review', { ...storedStep, hidden: true });
    assert.deepEqual(await panel.$eval('#destination', select => ({
      value: select.value, localHidden: select.querySelector('[value=local]').hidden
    })), { value: 'new', localHidden: true });
  });

for (const gesture of ['Ctrl-click', 'middle-click']) {
  test(`records and replays a background tab opened with ${gesture}`, { timeout: 45_000 }, async t => {
    const loaded = await startLocalRecording(t, (request, response) => response.end(request.url === '/child'
      ? routeChildPage : routeStartPage.replace(' target="_blank"', '')));
    if (!loaded) return;
    const { browser, fixture, panel, url } = loaded;
    const childUrl = new URL('/child', url).href;
    const target = browser.waitForTarget(candidate => candidate.url() === childUrl);
    if (gesture === 'Ctrl-click') {
      const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
      await fixture.keyboard.down(modifier);
      await fixture.click('#child');
      await fixture.keyboard.up(modifier);
    } else {
      await fixture.click('#child', { button: 'middle' });
    }
    const child = await (await target).page();
    await recordingStep(panel, 'open_tab', 0);
    await fixture.click('#back');
    await child.bringToFront();
    await recordingStep(panel, 'switch_tab', 1);
    await child.click('#child-action');
    await recordingStep(panel, 'click', 1);
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    const route = await saveAndSelectRoute(panel);
    const afterLink = route.steps.slice(route.steps.findIndex(step => step.type === 'open_tab') + 1);
    assert.deepEqual(afterLink.filter(step => step.type !== 'key').map(step => [step.type, step.tab]),
      [['click', 0], ['switch_tab', 1], ['click', 1]]);
    await child.bringToFront();
    await panelPress(panel, 'run-start');
    await waitPanelText(panel, '#run-status', 'Finished');
    const pages = await browser.pages();
    const replayChild = pages.find(page => page !== child && page.url() === childUrl);
    assert.equal(await replayChild.$eval('#child-action', button => button.textContent), 'Child clicked');
    assert.equal(pages.filter(page => page.url() === childUrl).length, 2);
  });
}

test('stops local replay while a linked child is loading and leaves both tabs open', { timeout: 45_000 }, async t => {
  let childRequests = 0;
  let finishChild;
  const secondRequest = new Promise(resolve => { finishChild = resolve; });
  const loaded = await startLocalRecording(t, (request, response) => {
    if (request.url !== '/child') return response.end(routeStartPage);
    if (++childRequests === 1) return response.end(routeChildPage);
    finishChild(() => response.end(routeChildPage));
  });
  if (!loaded) return;
  const { browser, fixture, panel, url } = loaded;
  const childUrl = new URL('/child', url).href;
  const target = browser.waitForTarget(candidate => candidate.url() === childUrl);
  await fixture.click('#child');
  const child = await (await target).page();
  await recordingStep(panel, 'switch_tab', 1);
  await child.click('#child-action');
  await recordingStep(panel, 'click', 1);
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  await saveAndSelectRoute(panel);
  await child.bringToFront();
  const previous = await browser.pages();
  await panelPress(panel, 'run-start');
  const complete = await secondRequest;
  try {
    await panelPress(panel, 'run-stop');
    await waitPanelText(panel, '#run-status', 'Stopped');
  } finally {
    complete();
  }
  const replayTarget = await browser.waitForTarget(async candidate => candidate.url() === childUrl &&
    !(previous.includes(await candidate.page())));
  const replayChild = await replayTarget.page();
  await replayChild.waitForSelector('#child-action');
  assert.equal(await replayChild.$eval('#child-action', button => button.textContent), 'Child action');
  assert.equal((await browser.pages()).filter(page => !previous.includes(page)).length, 2);
});

test('Stop recording during child navigation prevents a late recorder attachment', { timeout: 45_000 }, async t => {
  let release;
  const requested = new Promise(resolve => { release = resolve; });
  const loaded = await startLocalRecording(t, (request, response) => {
    if (request.url === '/child') release(() => response.end(routeChildPage));
    else response.end(routeStartPage);
  });
  if (!loaded) return;
  const { browser, fixture, panel, url } = loaded;
  await fixture.click('#child');
  const complete = await requested;
  try {
    await recordingStep(panel, 'open_tab', 0);
    const stopped = await stopWithinTwoSeconds(panel);
    assert.deepEqual(stopped.reply, { ok: true });
    assert.equal(stopped.active, false);
  } finally {
    complete();
  }
  const childUrl = new URL('/child', url).href;
  const target = await browser.waitForTarget(candidate => candidate.url() === childUrl);
  const child = await target.page();
  await child.click('#child-action');
  const result = await panel.evaluate(async childUrl => {
    const [tab] = await chrome.tabs.query({ url: childUrl });
    const [inspection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: () => Boolean(globalThis.miaRecorderInstalled)
    });
    const { recording } = await chrome.storage.session.get('recording');
    return { installed: inspection.result, steps: recording.steps.map(step => step.type) };
  }, childUrl);
  assert.equal(result.installed, false);
  assert.deepEqual(result.steps, ['navigate', 'open_tab', 'switch_tab']);
});

async function replayLocal(browser, playbook, env = {}) {
  const context = await browser.createBrowserContext();
  const replay = await context.newPage();
  const messages = [];
  const passed = await checkPlaybook(playbook, {
    env,
    launch: async () => ({ newPage: async () => replay, close: async () => {} }),
    log: message => messages.push(message)
  });
  assert.equal(passed, true, messages.join('\n'));
  assert.equal(messages.filter(message => /— PASS \(/.test(message)).length, playbook.steps.length);
  return replay;
}

for (const login of [false, true]) {
  for (const submit of ['click', 'Enter']) {
    test(`replays a redirected ${login ? 'sign-in' : 'form'} POST submitted by ${submit}`,
      { timeout: 45_000 }, async t => {
        const html = await readFile(new URL('./fixtures/form-submit.html', import.meta.url));
        const recording = await startLocalRecording(t, (request, response) => {
          if (request.url === '/submit' && request.method === 'POST') {
            request.resume();
            return response.writeHead(302, { Location: '/confirmed', 'Set-Cookie': 'submitted=yes; Path=/' }).end();
          }
          if (request.url === '/confirmed') {
            if (!request.headers.cookie?.includes('submitted=yes')) return response.writeHead(403).end();
            return response.end('<button id="finish">Finish form</button><output></output>' +
              '<script>document.querySelector("button").onclick = () => document.querySelector("output").value = "Submitted";</script>');
          }
          response.end(html);
        }, login ? '/signin' : '/plain');
        if (!recording) return;
        const { browser, fixture, panel, url } = recording;
        const visits = await panel.evaluateHandle(() => {
          const results = [];
          chrome.webNavigation.onCommitted.addListener(details => {
            if (details.frameId === 0 && new URL(details.url).pathname === '/confirmed') {
              results.push([details.transitionType, details.transitionQualifiers]);
            }
          });
          return results;
        });
        const username = 'offline@example.test';
        await fixture.focus('#username');
        await fixture.type('#username', username);
        const password = 'LOCAL_FORM_FIXTURE_ONLY';
        if (login) {
          await fixture.keyboard.press('Tab');
          await fixture.type('#password', password);
        }
        await Promise.all([fixture.waitForNavigation(), submit === 'click'
          ? fixture.click('form button') : fixture.keyboard.press('Enter')]);
        await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
          .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/confirmed'), storedStep);
        assert.deepEqual(await visits.jsonValue(), [['form_submit', ['server_redirect']]]);
        await fixture.click('#finish');
        await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
          .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Finish form')), storedStep);
        const { playbook, report } = await stopLocalRecording(panel, login ? 'form-test' : undefined);
        assert(!JSON.stringify({ playbook, report }).includes(password));
        const replay = await replayLocal(browser, playbook, login
          ? { PLAYBOOK_LOGIN_FORM_TEST_USERNAME: username, PLAYBOOK_LOGIN_FORM_TEST_PASSWORD: password }
          : {});
        assert.equal(await replay.$eval('output', output => output.value), 'Submitted');
        const formSteps = login ? [{ type: 'login', name: 'form-test' }] : [
          { type: 'type', target: 'Username', text: username, ...(submit === 'Enter' ? { submit: true } : {}) },
          ...(submit === 'click' ? [{ type: 'click', text: 'Continue' }] : [])
        ];
        assert.deepEqual(playbook.steps, [
          { type: 'open', url }, ...formSteps, { type: 'click', text: 'Finish form' }
        ]);
      });
  }
}

test('replays one click that updates the fragment and then redirects', { timeout: 45_000 }, async t => {
  const html = await readFile(new URL('./fixtures/fragment-redirect.html', import.meta.url));
  const recording = await startLocalRecording(t, (request, response) => {
    if (request.url === '/relay') return response.writeHead(302, { Location: '/reports' }).end();
    if (request.url === '/reports') {
      return response.end('<button>Show report</button><output></output>' +
        '<script>document.querySelector("button").onclick = () => document.querySelector("output").value = "Report visible";</script>');
    }
    response.end(html);
  });
  if (!recording) return;
  const { browser, fixture, panel, url } = recording;
  const visits = await panel.evaluateHandle(origin => {
    const results = [];
    const capture = kind => details => {
      const url = new URL(details.url);
      if (details.frameId === 0 && url.origin === origin) {
        results.push({ kind, type: details.transitionType, qualifiers: details.transitionQualifiers });
      }
    };
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(capture('fragment'));
    chrome.webNavigation.onCommitted.addListener(capture('commit'));
    return results;
  }, new URL(url).origin);
  await fixture.click('a');
  await fixture.waitForSelector('button', { visible: true });
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/reports'), storedStep);
  const [fragment, redirect] = await visits.jsonValue();
  assert.deepEqual(fragment, { kind: 'fragment', type: 'link', qualifiers: [] });
  assert.equal(redirect.kind, 'commit');
  assert.equal(redirect.type, 'link');
  assert(redirect.qualifiers.includes('client_redirect'), JSON.stringify(redirect));

  await fixture.click('button');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Show report')), storedStep);
  const { playbook } = await stopLocalRecording(panel);
  const replay = await replayLocal(browser, playbook);
  assert.equal(await replay.$eval('output', output => output.value), 'Report visible');
  assert.deepEqual(playbook.steps, [
    { type: 'open', url }, { type: 'click', text: 'Reports' }, { type: 'click', text: 'Show report' }
  ]);
});

test('keeps a client redirect without a click as an open', { timeout: 45_000 }, async t => {
  const html = await readFile(new URL('./fixtures/fragment-redirect.html', import.meta.url));
  const recording = await startLocalRecording(t, (request, response) => {
    if (request.url === '/relay') return response.writeHead(302, { Location: '/reports' }).end();
    response.end(request.url === '/reports' ? '<output>Report visible</output>' : html);
  }, '/automatic');
  if (!recording) return;
  const { browser, panel, url } = recording;
  const destination = new URL('/reports', url).href;
  await panel.waitForFunction(async target => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && step.url === target), storedStep, destination);
  const { playbook } = await stopLocalRecording(panel);
  const replay = await replayLocal(browser, playbook);
  assert.equal(await replay.$eval('output', output => output.textContent), 'Report visible');
  assert.deepEqual(playbook.steps, [{ type: 'open', url }, { type: 'open', url: destination }]);
});

test('replays typing in a late placeholder-only field and a standalone focus click', { timeout: 45_000 }, async t => {
  const html = await readFile(new URL('./fixtures/search-focus.html', import.meta.url));
  const recording = await startLocalRecording(t, (_request, response) => response.end(html));
  if (!recording) return;
  const { browser, fixture, panel, url } = recording;
  await fixture.click('button');
  await fixture.waitForSelector('#search', { visible: true });
  await fixture.click('#search');
  await fixture.type('#search', 'building status');
  await fixture.click('#filter');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'click' && step.selectors.flat().includes('aria/Narrow results')), storedStep);

  const { playbook, report } = await stopLocalRecording(panel);
  const replay = await replayLocal(browser, playbook);
  assert.deepEqual(await replay.evaluate(() => ({
    query: document.querySelector('output').value,
    focused: document.activeElement.id
  })), { query: 'building status', focused: 'filter' });
  assert(report.some(line => /click.*focus-only/i.test(line)));
  assert.deepEqual(playbook.steps, [
    { type: 'open', url },
    { type: 'click', text: 'Open search' },
    { type: 'wait_for', selector: '#search' },
    { type: 'type', target: 'Search for dashboards and folders', text: 'building status' },
    { type: 'click', selector: '#filter' }
  ]);
});

async function setupRunner(t, playbook, respond, {
  allowSetup = false, otherPlaybooks = [], otherAgents = [], useDefaultPacing = false
} = {}) {
  const extension = await launchExtension(t);
  if (!extension) return;
  const { browser, extensionId } = extension;
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(await respond(request.url));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const saved = {
    name: 'local-runner', description: 'Offline runner test',
    steps: playbook.map(step => step.type === 'open' ? { ...step, url: new URL(step.url, base).href } : step)
  };
  const panel = await browser.newPage();
  await panel.evaluateOnNewDocument((playbooks, canSetUp, additionalAgents) => {
    let revision = 0;
    let agent = {
      AgentConfigID: 'fixture-agent', AgentName: 'Fixture', UpdatedAt: 'fixture-0',
      Model: { provider: 'fixture', system_prompt: 'Keep this prompt.' }, Agent: { playbooks }
    };
    globalThis.fetch = async (url, options) => {
      if (url === 'https://api.meetstream.ai/api/v1/mia') {
        if (options?.method === 'GET') return Response.json({ agent_configs: [agent, ...additionalAgents] });
        if (options?.method === 'PUT' && canSetUp) {
          const body = JSON.parse(options.body);
          // A playbook save to an agent without the My Browser block sends no model.
          if (body.agent_config_id === agent.AgentConfigID && body.agent) {
            globalThis.fixturePuts = (globalThis.fixturePuts ?? 0) + 1;
            agent = { ...agent, Model: body.model ?? agent.Model, Agent: body.agent, UpdatedAt: 'fixture-' + ++revision };
            return new Response(null, { status: 200 });
          }
        }
      }
      throw new Error('Unexpected request in the local runner test.');
    };
  }, [saved, ...otherPlaybooks], allowSetup, otherAgents);
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await panel.evaluate(defaultPacing => chrome.storage.local.set({
    apiKey: 'fixture-key',
    ...(defaultPacing ? {} : { presenterPacing: { enabled: false, seconds: 1.5 } })
  }), useDefaultPacing);
  await panel.waitForSelector('#run-agent option[value="fixture-agent"]');
  await panel.select('#run-agent', 'fixture-agent');
  await panel.select('#run-playbook', '0');
  const tab = await browser.newPage();
  await tab.goto(base);
  await tab.bringToFront();
  const press = id => panel.evaluate(id => document.getElementById(id).click(), id);
  const status = async (text, timeout = storedStep.timeout) => {
    try {
      await panel.waitForFunction(text => document.querySelector('#run-status').textContent.includes(text),
        { ...storedStep, timeout }, text);
    } catch {
      const actual = await panel.$eval('#run-status', node => node.textContent);
      assert.ok(actual.includes(text), `Expected "${text}", got "${actual}".`);
    }
  };
  const message = kind => panel.evaluate((kind, playbook) => chrome.runtime.sendMessage({ kind, playbook }), kind, saved);
  return { browser, panel, tab, base, press, status, message };
}

test('video player steps replay: split menu text, timeline seek, and no-op Exit fullscreen and Pause', { timeout: 45_000 }, async t => {
  // Mirrors the Mux player on dreamteam.ai: "Speed 1×" is two spans; "0:39" is the timeline hover time.
  const run = await setupRunner(t, [
    { type: 'click', text: 'Speed 1×' }, { type: 'click', text: '0:39' },
    { type: 'click', text: 'Exit fullscreen' }, { type: 'click', text: 'Pause' }
  ], () => `<video></video>
    <div role="menuitem" onclick="document.body.dataset.speed = 'open'"><span>Speed</span><span>1×</span></div>
    <button aria-label="Pause" hidden>II</button>`);
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.equal(await run.tab.evaluate(() => document.body.dataset.speed), 'open');
  assert.equal(await run.tab.evaluate(() => document.querySelector('video').currentTime), 39);
});

test('a single-tab replay keeps a new-tab link in the same tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', text: 'Try it' }, { type: 'wait_for', text: 'Editor ready' }
  ], url => url === '/editor' ? '<p>Editor ready</p>' : '<a href="/editor" target="_blank"><span>Try it</span></a>');
  if (!run) return;
  const before = (await run.browser.pages()).length;
  await run.press('run-start');
  await run.status('Finished');
  assert.equal(new URL(run.tab.url()).pathname, '/editor');
  assert.equal((await run.browser.pages()).length, before);
});

test('text clicks reach a labelled control inside a web component shadow root', { timeout: 45_000 }, async t => {
  // Mirrors Mux player: the Mute button lives in a shadow root and its only text is a hidden tooltip.
  const run = await setupRunner(t, [{ type: 'click', text: 'Mute' }], () => `
    <media-box></media-box>
    <script>
      customElements.define('media-box', class extends HTMLElement {
        constructor() {
          super();
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<button aria-label="Mute" style="width:36px;height:36px">' +
            '<span style="display:block;width:0;height:0;overflow:hidden">Mute</span></button>';
          root.querySelector('button').onclick = () => { document.body.dataset.muted = 'yes'; };
        }
      });
    </script>`);
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.equal(await run.tab.evaluate(() => document.body.dataset.muted), 'yes');
});

test('selector clicks use the visible match when an earlier copy is hidden', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: 'nav a' }], () => `
    <nav><a href="#desktop" style="display:none" onclick="document.body.dataset.hit = 'hidden'">Home</a>
    <a href="#mobile" onclick="document.body.dataset.hit = 'visible'">Home</a></nav>`);
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.equal(await run.tab.evaluate(() => document.body.dataset.hit), 'visible');
});

test('save destination shows before recording and Preview replays the unsaved draft in a fresh tab',
  { timeout: 45_000 }, async t => {
    const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }], () =>
      '<button id="ready" onclick="document.title = \'clicked\'">Ready</button>');
    if (!run) return;
    const { browser, panel, tab } = run;
    await panel.bringToFront();
    await panel.click('#show-record');
    assert.equal(await panel.$eval('#save-fields', node => node.hidden), true);
    assert.equal(await panel.$eval('#destination', select => select.getClientRects().length > 0), true);
    assert.equal(await panel.$eval('#destination', select => select.value), 'new');
    assert.equal(await panel.$eval('#agent-label', node => node.textContent), 'Template agent');
    assert.equal(await panel.$eval('#restore', button => button.hidden), true);
    await panel.select('#destination', 'existing');
    assert.equal(await panel.$eval('#agent-label', node => node.textContent), 'Existing agent');
    assert.equal(await panel.$eval('#restore', button => button.hidden), false);
    assert.equal(await panel.$eval('#preview', button => button.disabled), true);

    await tab.bringToFront();
    await run.press('record');
    await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording one tab'), storedStep);
    await tab.click('#ready');
    await run.press('stop');
    await panel.waitForSelector('#steps li:nth-child(2)', storedStep);
    await panel.waitForSelector('#preview:enabled', storedStep);
    await tab.evaluate(() => { document.title = 'untouched'; });
    const before = (await browser.pages()).length;
    await run.press('preview');
    await panel.waitForFunction(() => document.querySelector('#preview-status').textContent.includes('Finished'), storedStep);
    const pages = await browser.pages();
    assert.equal(pages.length, before + 1);
    assert.equal(await pages.at(-1).evaluate(() => document.title), 'clicked');
    assert.equal(await tab.evaluate(() => document.title), 'untouched');
    assert.equal(await panel.$eval('#preview', button => button.textContent), 'Preview');
    assert.equal(await panel.$eval('#save-fields', node => node.hidden), false);
  });

const dropdownPage = () => `<title>Dropdown</title>
  <select id="dropdown" onchange="document.title = 'changed ' + this.value">
    <option value="" disabled selected>Please select an option</option>
    <option value="1">Option 1</option>
    <option value="2">Option 2</option>
  </select>`;

test('a recorded dropdown choice replays as keyboard steps and fires change', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Unused' }], dropdownPage);
  if (!run) return;
  const { browser, panel, tab } = run;
  await tab.bringToFront();
  await run.press('record');
  await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording one tab'), storedStep);
  // Real keyboard input: the recorder ignores synthetic events. ArrowDown skips the disabled placeholder.
  await tab.focus('#dropdown');
  await tab.keyboard.press('ArrowDown');
  await tab.waitForFunction(() => document.title === 'changed 1', { polling: 100 });
  await tab.keyboard.press('ArrowDown');
  await tab.waitForFunction(() => document.title === 'changed 2', { polling: 100 });
  await run.press('stop');
  await panel.waitForSelector('#preview:enabled', storedStep);
  assert.deepEqual(await panel.evaluate(async () => (await chrome.storage.session.get('recording')).recording.steps
    .filter(step => step.type === 'change').map(step => [step.value, step.option])), [
    ['Option 1', { index: 1, count: 3, enabledBefore: 0 }], ['Option 2', { index: 2, count: 3, enabledBefore: 1 }]]);
  // Keyboard dropdown steps are verified in MIA's browser: a note in the report, no warning.
  assert.equal(await panel.$eval('#dropdown-warning', node => node.hidden), true);
  assert.match(await panel.$eval('#report', node => node.textContent), /saved as keyboard steps \(click, Home, ↓ ×1, Enter\)\./);
  await run.press('preview');
  await panel.waitForFunction(() => document.querySelector('#preview-status').textContent.includes('Finished'), storedStep);
  const replayed = (await browser.pages()).at(-1);
  assert.notEqual(replayed, tab);
  assert.deepEqual(await replayed.evaluate(() => [document.getElementById('dropdown').value, document.title]), ['2', 'changed 2']);
});

test('each dropdown that falls back under the step limit shows the note on its step, and the banner counts them', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], dropdownPage);
  if (!run) return;
  const { panel, base, press } = run;
  await press('show-record');
  await panel.evaluate(base => {
    const choose = (id, value, arrows) =>
      ({ type: 'change', selectors: [[`select#${id}`]], value, option: { index: arrows, count: 40, enabledBefore: arrows } });
    const clicks = Array.from({ length: 20 }, (_, i) => ({ type: 'click', selectors: [[`button#b${i}`]], offsetX: 1, offsetY: 1 }));
    return chrome.storage.session.set({ recording: { id: 'two-fallbacks', active: false,
      steps: [{ type: 'navigate', url: base + '/' }, choose('day', '31', 30), choose('month', 'November', 28), ...clicks] } });
  }, base);
  await panel.waitForSelector('#preview:enabled', storedStep);
  const notes = await panel.$$eval('#steps > li', rows => rows.map(row => row.querySelector('p.warning')?.textContent ?? ''));
  assert.equal(notes.length, 23);
  const note = "Saved as a type step to stay within 50 steps. MIA's browser cannot choose this dropdown option; it works in this browser.";
  assert.deepEqual(notes.slice(0, 3), ['', note, note]);
  assert.ok(notes.slice(3).every(text => text === ''));
  assert.equal(await panel.$eval('#dropdown-warning', node => !node.hidden && node.textContent),
    "2 dropdowns were saved as type steps to stay within 50 steps. MIA's browser cannot choose those options; they work in this browser.");
});

test('paced dropdown type and keyboard steps pick their options, and a missing option stops with a clear error', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'type', selector: '#dropdown', text: 'Option 1' },
    { type: 'click', selector: '#dropdown' }, { type: 'key', keys: 'Home' }, { type: 'key', keys: 'ArrowDown' },
    { type: 'key', keys: 'Enter' },
    { type: 'type', selector: '#dropdown', text: 'Nope' }
  ], dropdownPage, { useDefaultPacing: true });
  if (!run) return;
  await run.press('run-start');
  await run.status('Could not find the option "Nope" in that dropdown.', 30_000);
  assert.deepEqual(await run.tab.evaluate(() => [document.getElementById('dropdown').value, document.title]), ['2', 'changed 2']);
});

test('dropdown keys the page cancels do not change the choice', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#dropdown' }, { type: 'key', keys: 'Home' }, { type: 'key', keys: 'ArrowDown' },
    { type: 'key', keys: 'ArrowDown' }, { type: 'key', keys: 'Enter' }
  ], () => dropdownPage().replace('<select id="dropdown"', '<select id="dropdown" onkeydown="event.preventDefault()"'));
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.deepEqual(await run.tab.evaluate(() => [document.getElementById('dropdown').value, document.title]), ['', 'Dropdown']);
});

const meetingUrl = 'https://meet.google.com/abc-defg-hij';
const meetingWarning = 'Switch to the tab you want to share, not the meeting tab.';

async function waitPanelText(panel, selector, expected) {
  try {
    await panel.waitForFunction((selector, value) => document.querySelector(selector).textContent === value,
      storedStep, selector, expected);
  } catch {
    assert.equal(await panel.$eval(selector, node => node.textContent), expected, selector);
  }
}

test('the Orange highlight is on by default and its Options switch turns the focus ring off live', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  const outline = async () => {
    await panel.bringToFront();
    await panel.keyboard.press('Tab');
    return panel.evaluate(() => document.activeElement !== document.body && getComputedStyle(document.activeElement).outlineStyle);
  };
  await panel.waitForFunction(() => document.documentElement.hasAttribute('data-focus-outline'), { polling: 100 });
  assert.equal(await outline(), 'solid');
  assert.equal(await panel.$('#highlight-enabled'), null);
  const options = await browser.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  assert.equal(await options.$('#focus-outline'), null);
  for (const width of [320, 400]) {
    await options.setViewport({ width, height: 800 });
    const layout = await options.$eval('#orange-highlight', element => {
      const row = element.closest('.switch-row').getBoundingClientRect();
      const label = document.getElementById('orange-highlight-label').getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return { role: element.getAttribute('role'), checked: element.getAttribute('aria-checked'),
        name: element.getAttribute('aria-labelledby'), right: Math.abs(row.right - box.right) < 1,
        besideLabel: box.left >= label.right, height: box.height, width: box.width };
    });
    assert.deepEqual(layout, { role: 'switch', checked: 'true', name: 'orange-highlight-label', right: true,
      besideLabel: true, height: 44, width: 52 }, `layout at ${width}px`);
  }
  await options.bringToFront();
  await options.focus('#orange-highlight');
  await options.keyboard.press('Space');
  await options.waitForFunction(() => document.getElementById('orange-highlight').getAttribute('aria-checked') === 'false');
  await panel.waitForFunction(() => !document.documentElement.hasAttribute('data-focus-outline'), { polling: 100 });
  assert.equal(await outline(), 'none');
  await options.bringToFront();
  await options.keyboard.press('Enter');
  await panel.waitForFunction(() => document.documentElement.hasAttribute('data-focus-outline'), { polling: 100 });
  assert.equal(await options.$eval('#orange-highlight', element => element.getAttribute('aria-checked')), 'true');
});

test('the dark-only theme meets contrast targets and fits a 320px viewport', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const pages = [
    { file: 'panel.html', field: '#run-agent', colors: {
      primary: '#record', body: '#recording-status', muted: 'label', link: '#options',
      error: '#conversion-error', warning: '#private-warning', success: '#run-status',
      selectedTab: '#show-record', inactiveTab: '#show-run'
    } },
    { file: 'options.html', field: '#key', colors: {
      primary: '#settings [type=submit]', body: '#stored', muted: 'label', success: '#status'
    } }
  ];
  for (const { file, field, colors } of pages) {
    const page = await browser.newPage();
    await page.setViewport({ width: 320, height: 800 });
    await page.goto(`chrome-extension://${extensionId}/${file}`);
    const scheme = 'dark';
    await page.emulateMediaFeatures([
      { name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }
    ]);
    if (file === 'panel.html') await page.click('#show-record');
    const result = await page.evaluate(async ({ colors, field }) => {
      const faces = await document.fonts.load('400 13.5px Geist');
      await document.fonts.ready;
      const pixel = document.createElement('canvas');
      pixel.width = pixel.height = 1;
      const context = pixel.getContext('2d', { willReadFrequently: true });
      function rgba(color) {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
      }
      function blend([red, green, blue, alpha], base) {
        return [red, green, blue].map((channel, index) => (channel * alpha + base[index] * (255 - alpha)) / 255);
      }
      function background(element) {
        if (!element) return [255, 255, 255];
        const color = rgba(getComputedStyle(element).backgroundColor);
        return color[3] === 255 ? color.slice(0, 3) : blend(color, background(element.parentElement));
      }
      function contrast(first, second) {
        const luminance = rgb => rgb.map(channel => channel / 255).map(value =>
          value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
        ).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
        return (high + 0.05) / (low + 0.05);
      }
      for (const selector of ['#conversion-error', '#private-warning', colors.success]) {
        const element = document.querySelector(selector);
        if (!element) continue;
        element.hidden = false;
        if (!element.textContent) element.textContent = 'Fixture status';
      }
      document.querySelector(colors.success).dataset.state = 'success';
      const saveFields = document.querySelector('#save-fields');
      if (saveFields) saveFields.hidden = false;
      const ratios = Object.fromEntries(Object.entries(colors).map(([role, selector]) => {
        const element = document.querySelector(selector);
        const base = background(element);
        return [role, contrast(blend(rgba(getComputedStyle(element).color), base), base)];
      }));
      const input = document.querySelector(field);
      const border = blend(rgba(getComputedStyle(input).borderTopColor), background(input));
      const typography = Object.fromEntries([
        ['body', document.body], ['label', document.querySelector(colors.muted)],
        ['button', document.querySelector(colors.primary)], ['input', document.querySelector('input.input')]
      ].map(([role, element]) => {
        const { fontFamily, fontSize } = getComputedStyle(element);
        return [role, { family: fontFamily.split(',')[0].trim().replaceAll('"', ''), size: fontSize }];
      }));
      const links = [...document.querySelectorAll('#redraft')].map(link => {
        const { left, height } = link.getBoundingClientRect();
        const { borderLeftWidth, paddingLeft } = getComputedStyle(link);
        return { id: link.id, height, textLeft: left + parseFloat(borderLeftWidth) + parseFloat(paddingLeft) };
      });
      return {
        ratios, fieldRatio: contrast(border, background(input.closest('.card'))),
        typography, links, fieldLeft: (document.querySelector('#name') ??
          document.querySelector('input.input')).getBoundingClientRect().left,
        width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth, fontLoaded: faces.some(face => face.status === 'loaded'),
        reducedMotion: getComputedStyle(document.querySelector(colors.primary)).transitionDuration === '0s'
      };
    }, { colors, field });
    for (const [role, ratio] of Object.entries(result.ratios)) {
      assert.ok(ratio >= 4.5, `${file} ${scheme} ${role} contrast was ${ratio.toFixed(2)}:1`);
    }
    assert.ok(result.fieldRatio >= 3, `${file} ${scheme} field border contrast was ${result.fieldRatio.toFixed(2)}:1`);
    assert.equal(result.width, 320);
    assert.ok(Math.max(result.scrollWidth, result.bodyWidth) <= result.width, `${file} ${scheme} overflowed`);
    assert.equal(result.fontLoaded, true, `${file} ${scheme} did not load the bundled Geist face`);
    for (const [role, actual] of Object.entries(result.typography)) {
      assert.deepEqual(actual, { family: 'Geist', size: role === 'label' ? '12.5px' : '13.5px' },
        `${file} ${scheme} ${role} typography`);
    }
    for (const { id, height, textLeft } of result.links) {
      assert.equal(textLeft, result.fieldLeft, `${file} ${scheme} #${id} should align with the fields`);
      assert.ok(height >= 40, `${file} ${scheme} #${id} must be at least 40px high`);
    }
    assert.equal(result.reducedMotion, true);
    t.diagnostic(`${file} ${scheme} minimum text contrast ${Math.min(...Object.values(result.ratios)).toFixed(2)}:1, field border ${result.fieldRatio.toFixed(2)}:1, no horizontal overflow`);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    const lightPreference = await page.evaluate(() => {
      const dialog = document.querySelector('dialog');
      dialog?.showModal();
      return {
        prefersLight: matchMedia('(prefers-color-scheme: light)').matches,
        background: getComputedStyle(document.body).backgroundColor,
        text: getComputedStyle(document.body).color,
        card: getComputedStyle(document.querySelector('main .card')).backgroundColor,
        dialog: dialog ? getComputedStyle(dialog).backgroundColor : null
      };
    });
    assert.deepEqual(lightPreference, {
      prefersLight: true,
      background: 'rgb(19, 17, 16)',
      text: 'rgb(244, 242, 240)',
      card: 'rgb(25, 22, 21)',
      dialog: file === 'panel.html' ? 'rgb(25, 22, 21)' : null
    }, `${file} should stay dark with a light system preference`);
    await page.close();
  }
});

test('shows the Run prerequisites and distinguishes missing key, empty agents, and empty playbooks',
  { timeout: 45_000 }, async t => {
    const extension = await launchExtension(t);
    if (!extension) return;
    const { browser, extensionId } = extension;
    const panel = await browser.newPage();
    await panel.evaluateOnNewDocument(() => {
      window.agentFixtures = [];
      globalThis.fetch = async () => Response.json({ agent_configs: window.agentFixtures });
    });
    await panel.goto(`chrome-extension://${extensionId}/panel.html`);
    await waitPanelText(panel, '#agents-status', 'Add your MeetStream API key in Options.');
    await waitPanelText(panel, '#run-hint', 'Choose an agent.');
    assert.equal(await panel.$eval('#agents-status button', button => button.textContent), 'Options');
    await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'fixture-key' }));
    await waitPanelText(panel, '#agents-status', 'No agents found. Check your API key in Options.');
    assert.equal(await panel.$eval('#agents-status button', button => button.textContent), 'Options');
    await panel.evaluate(async () => {
      window.agentFixtures = [{ AgentConfigID: 'fixture', AgentName: 'Fixture', Agent: { playbooks: [] } }];
      await chrome.storage.local.set({ apiKey: 'updated-fixture-key' });
    });
    await panel.waitForSelector('#run-agent option[value="fixture"]');
    await panel.select('#run-agent', 'fixture');
    await panel.waitForSelector('#playbooks-empty', { visible: true });
    await waitPanelText(panel, '#playbooks-empty', 'This agent has no saved playbooks yet.');
    await waitPanelText(panel, '#run-hint', 'Choose a saved playbook.');
    assert.equal(await panel.$eval('#run-start', button => button.disabled), true);
  });

test('Refresh agents loads once, retains the Run selection, and recovers after failure', { timeout: 45_000 }, async t => {
  const extension = await launchExtension(t);
  if (!extension) return;
  const { browser, extensionId } = extension;
  const panel = await browser.newPage();
  await panel.evaluateOnNewDocument(() => {
    window.agentRequests = 0;
    globalThis.fetch = () => new Promise((resolve, reject) => {
      window.agentRequests++;
      window.finishAgents = (names, label) => names
        ? resolve(Response.json({ agent_configs: [{
          AgentConfigID: 'fixture', AgentName: label, Agent: { playbooks: names.map(name => ({ name })) }
        }] }))
        : reject(new Error('Fixture request failed'));
    });
  });
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await waitPanelText(panel, '#agents-status', 'Add your MeetStream API key in Options.');
  await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'fixture-key' }));
  const requests = count => panel.waitForFunction(count => window.agentRequests === count, storedStep, count);
  const finish = (names, label) => panel.evaluate((names, label) => window.finishAgents(names, label), names, label);
  const ready = () => panel.waitForFunction(() => !document.getElementById('run-refresh').disabled, storedStep);
  const selected = () => panel.$eval('#run-playbook', list => list.selectedOptions[0].textContent);
  await requests(1);
  await finish(['first', 'keep'], 'Original');
  await ready();
  await panel.select('#run-agent', 'fixture');
  await panel.select('#run-playbook', '1');

  await panel.$eval('#run-refresh', button => { button.click(); button.click(); });
  await requests(2);
  assert.equal(await panel.$eval('#run-refresh', button => button.disabled), true);
  await waitPanelText(panel, '#agents-status', 'Loading agents…');
  await finish(['keep', 'new'], 'Updated');
  await ready();
  assert.equal(await panel.$eval('#run-agent', list => list.selectedOptions[0].textContent), 'Updated (fixture)');
  assert.equal(await selected(), 'keep');
  assert.equal(await panel.$eval('#run-playbook', list => list.options[2].textContent), 'new');

  await panel.click('#run-refresh');
  await requests(3);
  await finish(null);
  await panel.waitForFunction(() => document.getElementById('agents-status').textContent !== 'Loading agents…', storedStep);
  assert.ok(await panel.$eval('#agents-status', status => status.textContent.length));
  assert.equal(await selected(), 'keep');
  await ready();
  await panel.click('#run-refresh');
  await requests(4);
  await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'new-fixture-key' }));
  await finish(['stale'], 'Stale');
  await requests(5);
  assert.equal(await panel.$eval('#run-refresh', button => button.disabled), true);
  assert.equal(await selected(), 'keep');
  await finish(['new'], 'Recovered');
  await ready();
  assert.equal(await selected(), 'Choose a playbook');
  await waitPanelText(panel, '#agents-status', '');
});

test('shows walkthrough progress while running, paused for sign-in, and finished', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'wait_for', selector: '#ready' },
    { type: 'login', name: 'fixture' },
    { type: 'click', selector: '#ready' }
  ], () => '<form><input type="password"></form>');
  if (!run) return;
  const { panel, tab } = run;
  const progress = () => panel.$eval('#run-progress', bar => ({
    hidden: bar.hidden, name: bar.getAttribute('aria-label'), fraction: bar.position
  }));
  assert.equal((await progress()).hidden, true);
  assert.equal(await panel.$eval('#run-hint', hint => hint.hidden), true);
  await run.press('run-start');
  await run.status('Step 1 of 3');
  assert.deepEqual(await progress(), { hidden: false, name: 'Walkthrough progress', fraction: 1 / 3 });
  assert.equal(await panel.$eval('#run-status', status => status.dataset.state), 'waiting');
  await tab.evaluate(() => {
    const ready = document.createElement('button');
    ready.id = 'ready';
    ready.textContent = 'Ready';
    document.body.append(ready);
  });
  await run.status('Sign in on the page');
  assert.equal((await progress()).fraction, 2 / 3);
  assert.equal(await panel.$eval('#run-status', status => status.dataset.state), 'waiting');
  await tab.$eval('input[type=password]', field => field.remove());
  await run.press('run-continue');
  await run.status('Finished');
  assert.equal((await progress()).fraction, 1);
  assert.equal(await panel.$eval('#run-status', status => status.dataset.state), 'success');
});

test('can restore an agent backup without a recording', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Fixture' }], () => '<p>Fixture</p>', { allowSetup: true });
  if (!run) return;
  const { panel } = run;
  await panel.evaluate(() => chrome.storage.local.set({
    'agent-backup:fixture-agent:2026-12-12T00:00:00.000Z:fixture': {
      AgentConfigID: 'fixture-agent', Agent: { playbooks: [] },
      Model: { provider: 'fixture', system_prompt: 'Backed-up prompt.' }
    }
  }));
  await panel.bringToFront();
  await panel.click('#show-record');
  assert.equal(await panel.$eval('#save-fields', fields => fields.hidden), true);
  assert.equal(await panel.$eval('#agent', select => select.getClientRects().length > 0), true);
  await panel.select('#destination', 'existing');
  await panel.select('#agent', 'fixture-agent');
  assert.deepEqual(await panel.$eval('#restore', button => ({
    visible: button.getClientRects().length > 0, enabled: !button.disabled
  })), { visible: true, enabled: true });
  await run.press('restore');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await waitPanelText(panel, '#confirm-title', 'Restore last backup?');
  await panel.bringToFront();
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#save-status', 'Agent restored from the last backup.');
  assert.equal(await panel.$eval('#save-status', status => status.getClientRects().length > 0), true);
});

async function interceptMeetingFixture(tab, body = '<h1>Meeting fixture</h1>') {
  await tab.setRequestInterception(true);
  tab.on('request', request => {
    const { hostname } = new URL(request.url());
    if (['meet.google.com', 'teams.microsoft.com', 'teams.live.com'].includes(hostname) || hostname.endsWith('.zoom.us')) {
      return request.respond({ status: 200, contentType: 'text/html', body });
    }
    return request.continue();
  });
}

async function openMeetingFixture(tab, url = meetingUrl) {
  await interceptMeetingFixture(tab);
  await tab.goto(url);
}

test('refuses to start a playbook in a Google Meet tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/elsewhere' }], () => '<p>Local fixture</p>');
  if (!run) return;
  await openMeetingFixture(run.tab);
  assert.deepEqual(await run.message('runner.start'), { error: meetingWarning });
  assert.equal(run.tab.url(), meetingUrl);
  assert.equal(await run.tab.$eval('h1', node => node.textContent), 'Meeting fixture');
});

test('refuses to continue a paused playbook in a Google Meet tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'open', url: '/elsewhere' }
  ], () => '<input type="password">');
  if (!run) return;
  await run.press('run-start');
  await run.status('Sign in on the page, then choose Continue');
  await interceptMeetingFixture(run.tab);
  await Promise.all([run.tab.waitForNavigation(), run.tab.evaluate(url => {
    const link = document.createElement('a');
    link.href = url;
    link.click();
  }, meetingUrl)]);
  assert.deepEqual(await run.message('runner.continue'), { error: meetingWarning });
  assert.equal(run.tab.url(), meetingUrl);
  assert.equal(await run.tab.$eval('h1', node => node.textContent), 'Meeting fixture');
});

async function setupMeetListener(t, { prepare, routes, checkSetup = false, waitForTarget = false, url, listenFrom } = {}) {
  const steps = [{ type: 'click', selector: '#ready' }];
  // listenFrom: 'blank' or 'meet' makes Listen open the playbook's start website as the demo tab.
  if (listenFrom) steps.unshift({ type: 'open', url: '/' });
  if (waitForTarget) steps.unshift({ type: 'wait_for', selector: '#unblock' });
  const run = await setupRunner(t, steps, () => `
    <title>Demo fixture</title>
    <button id="ready" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">Ready</button>
    <button id="other" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">Other</button>
    <a id="child" href="?child" target="_blank">Open child</a>`,
  { allowSetup: true, otherPlaybooks: [{ name: 'other', description: 'Other fixture walkthrough',
    steps: [{ type: 'click', selector: '#other' }] }] });
  if (!run) return;
  if (routes) {
    const localPlaybookRoutes = routes(run.tab.url());
    await run.panel.evaluate(value => chrome.storage.local.set({ localPlaybookRoutes: value,
      presenterPacing: { enabled: false, seconds: 0 } }), localPlaybookRoutes);
  }
  const meet = await run.browser.newPage();
  await openMeetingFixture(meet, url);
  await prepare?.(meet);
  await run.tab.bringToFront();
  await run.press('run-from-meet');
  if (checkSetup) {
    await run.press('meet-listen');
    await waitPanelText(run.panel, '#meet-notice', 'Set up this agent for my browser first.');
  }
  await run.press('setup-run-agent');
  await run.panel.waitForSelector('#confirm[open]');
  assert.match(await run.panel.$eval('#confirm-agent', node => node.textContent), /Fixture/);
  assert.match(await run.panel.$eval('#confirm-count', node => node.textContent), /system prompt.*chat input/);
  await run.panel.bringToFront();
  await run.panel.click('#confirm-action');
  await waitPanelText(run.panel, '#setup-run-status', 'Agent set up for my browser.');
  if (checkSetup) assert.equal(await run.panel.$eval('#meet-notice', node => node.textContent), '');
  const fixtureAgent = await run.panel.evaluate(async () => {
    const response = await fetch('https://api.meetstream.ai/api/v1/mia', { method: 'GET' });
    return (await response.json()).agent_configs[0];
  });
  await setMeetingFixtureAgent(run, fixtureAgent);
  if (listenFrom === 'blank') await run.tab.goto('about:blank');
  await (listenFrom === 'meet' ? meet : run.tab).bringToFront();
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-status', (listenFrom
    ? `Opened ${new URL(run.base).host} as the demo tab. Share it in Google Meet. ` : '') + 'Listening on Demo fixture.');
  assert.equal(await run.panel.$eval('#meet-status', node => getComputedStyle(node, '::before').content), '""');
  await meet.bringToFront();
  return { ...run, meet, fixtureAgent };
}

async function setMeetingFixtureAgent(run, agent) {
  const url = new URL('background.js', run.panel.url()).href;
  const target = await run.browser.waitForTarget(target => target.type() === 'service_worker' && target.url() === url);
  const mockFetch = agent => {
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://api.meetstream.ai/api/v1/mia' || options.method !== 'GET' ||
          options.headers.Authorization !== 'Token fixture-key') throw new Error('Unexpected worker request');
      return agent ? Response.json({ agent_configs: [agent] }) : new Response(null, { status: 503 });
    };
  };
  // Do not keep a worker debugger attached, which can prevent Chrome from stopping it.
  const session = await target.createCDPSession();
  try {
    const result = await session.send('Runtime.evaluate', {
      expression: `(${mockFetch.toString()})(${JSON.stringify(agent)})`
    });
    assert.equal(result.exceptionDetails, undefined);
  } finally {
    await session.detach();
  }
}

const popup = (meet, text) => meet.evaluate(text => {
  const button = document.createElement('button');
  button.append(document.createTextNode('Mia'), document.createTextNode(text));
  const announcement = document.createElement('div');
  announcement.setAttribute('aria-live', 'polite');
  announcement.textContent = 'Mia says this in chat: ' + text;
  document.body.append(button, announcement);
}, text);

const openChat = (meet, history) => meet.evaluate(history => {
  const panel = document.createElement('aside');
  const rows = document.createElement('div');
  rows.id = 'chat-rows';
  for (const text of history) {
    const row = document.createElement('div');
    row.textContent = text;
    rows.append(row);
  }
  const input = document.createElement('div');
  input.id = 'chat-entry';
  input.contentEditable = 'true';
  input.setAttribute('role', 'textbox');
  panel.append(rows, input);
  document.body.append(panel);
}, history);

const chatRow = (meet, text) => meet.evaluate(text => {
  const row = document.createElement('div');
  row.textContent = text;
  document.querySelector('#chat-rows').append(row);
}, text);

const clickCount = (run, selector = '#ready') => run.tab.$eval(selector, button => Number(button.dataset.clicks ?? 0));
const settleMeet = (ms = 200) => new Promise(resolve => setTimeout(resolve, ms));

async function launchWorker(run, callback, ...args) {
  const url = new URL('background.js', run.panel.url()).href;
  const target = await run.browser.waitForTarget(candidate => candidate.type() === 'service_worker' && candidate.url() === url);
  const session = await target.createCDPSession();
  try {
    const expression = `(${callback})(${args.map(value => JSON.stringify(value)).join(',')})`;
    const result = await session.send('Runtime.evaluate', { expression, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined);
    return result.result.value;
  } finally {
    await session.detach();
  }
}

async function mockBotRequests(run, creates, statuses = []) {
  await launchWorker(run, (creates, statuses) => {
    globalThis.botCalls = [];
    globalThis.fetch = async (url, options) => {
      botCalls.push({ url, method: options.method, redirect: options.redirect, credentials: options.credentials,
        auth: options.headers.Authorization === 'Token fixture-key', idempotency: options.headers['Idempotency-Key'],
        body: options.body && JSON.parse(options.body) });
      const create = url === 'https://api.meetstream.ai/api/v1/bots/create_bot' && options.method === 'POST';
      const status = url === 'https://api.meetstream.ai/api/v1/bots/fixture-bot/status' && options.method === 'GET';
      if (!create && !status) throw new Error('Unexpected mock request.');
      const next = (create ? creates : statuses).shift();
      if (next === 'hold') {
        await new Promise(resolve => { globalThis.releaseBotRequest = resolve; });
        throw new Error('Hidden transport error');
      }
      return Response.json(next.body, { status: next.code });
    };
  }, creates, statuses);
}

const botCalls = run => launchWorker(run, () => globalThis.botCalls);
const mockCreated = { code: 201, body: { bot_id: 'fixture-bot', status: 'Active' } };
const sentMessage = 'Request sent. Checking whether Mia has joined…';
const submitMeet = async panel => {
  await panel.bringToFront();
  await panel.click('#confirm-action');
};
const changeMeetLink = (panel, value) => panel.$eval('#meet-link', (input, value) => {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}, value);

test('Record and Run tabs isolate controls, preserve state, and keep the open Meet path working',
  { timeout: 45_000 }, async t => {
    const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }], () =>
      '<button id="ready" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">Ready</button>');
    if (!run) return;
    const { panel, tab } = run;
    await panel.evaluate(() => {
      const fetchFixture = globalThis.fetch;
      globalThis.modeWrites = [];
      globalThis.fetch = (url, options) => {
        if (options?.method !== 'GET') globalThis.modeWrites.push(options?.method);
        return fetchFixture(url, options);
      };
    });
    const statuses = ['Joining', 'In Waiting Room', 'InMeeting', 'MediaProcessing'];
    await mockBotRequests(run, [mockCreated, { code: 400, body: { error: 'fixture-key private provider error' } }],
      [{ code: 503, body: { error: 'private status error' } },
        ...statuses.map(status => ({ code: 200, body: { bot_id: 'fixture-bot', status } }))]);
    await panel.bringToFront();
    await panel.setViewport({ width: 320, height: 800 });
    const ax = await panel.createCDPSession();
    const visiblePanels = async () => {
      const { nodes } = await ax.send('Accessibility.getFullAXTree');
      return nodes.filter(node => !node.ignored && node.role?.value === 'tabpanel').map(node => node.name.value);
    };
    const focused = () => panel.evaluate(() => document.activeElement.id);
    const fits = () => panel.evaluate(() => document.documentElement.scrollWidth === innerWidth);
    const toggles = () => panel.$$eval('#playbook-mode [role="tab"]', tabs => tabs.map(tab =>
      [tab.textContent, tab.getAttribute('aria-selected'), tab.tabIndex]));
    assert.deepEqual(await toggles(), [['Run a playbook', 'true', 0], ['Record a playbook', 'false', -1]]);
    assert.deepEqual(await visiblePanels(), ['Run a playbook']);
    assert.equal(await fits(), true);
    await panel.focus('#show-run');
    await panel.keyboard.press('Tab');
    assert.equal(await focused(), 'run-agent');
    await panel.focus('#show-run');
    await panel.keyboard.press('End');
    assert.equal(await focused(), 'show-record');
    assert.deepEqual(await toggles(), [['Run a playbook', 'false', -1], ['Record a playbook', 'true', 0]]);
    assert.deepEqual(await visiblePanels(), ['Record a playbook']);
    assert.equal(await fits(), true);
    await panel.keyboard.press('Tab');
    assert.equal(await focused(), 'record');
    await waitPanelText(panel, '#record', 'Record');
    await waitPanelText(panel, '#show-run', 'Run a playbook');
    assert.deepEqual(await botCalls(run), []);
    assert.equal(await panel.evaluate(async () => (await chrome.storage.session.get('recording')).recording), undefined);
    await tab.bringToFront();
    await run.press('record');
    await panel.waitForFunction(() => document.querySelector('#recording-status').textContent.startsWith('Recording one tab'), storedStep);
    const reopened = await run.browser.newPage();
    await reopened.goto(panel.url());
    await reopened.waitForSelector('#record-controls #stop:enabled', { ...storedStep, visible: true });
    assert.equal(await reopened.$eval('#show-record', node => node.getAttribute('aria-selected')), 'true');
    assert.equal(await reopened.$eval('#run-controls', node => node.hidden), true);
    await reopened.close();
    await tab.click('#ready');
    await run.press('stop');
    await panel.waitForSelector('#steps li:nth-child(2)', storedStep);
    await panel.bringToFront();
    await panel.type('#name', 'keep-draft');
    await panel.type('#description', ' Keep this draft.');
    const draft = await panel.evaluate(() => ['#name', '#description', '#steps li:nth-child(2) input'].map(sel => document.querySelector(sel).value));
    await panel.click('#show-run');
    assert.equal(await focused(), 'show-run');
    await tab.bringToFront();
    await run.press('run-start');
    await run.status('Finished');
    assert.equal(await clickCount(run), 2);

    const meeting = await run.browser.newPage();
    await openMeetingFixture(meeting);
    await run.press('run-from-meet');
    await waitPanelText(panel, '#meet-target', 'Google Meet: ' + meetingUrl);
    await panel.select('#meet-source', 'link');
    await changeMeetLink(panel, meetingUrl + '?authuser=2');
    await panel.bringToFront();
    await panel.click('#show-record');
    assert.deepEqual(await visiblePanels(), ['Record a playbook']);
    assert.equal(await panel.$eval('#meet-send', button => button.getClientRects().length), 0);
    assert.deepEqual(await panel.evaluate(() => ['#name', '#description', '#steps li:nth-child(2) input'].map(sel =>
      document.querySelector(sel).value)), draft);
    await panel.keyboard.press('ArrowLeft');
    assert.equal(await focused(), 'show-run');
    assert.deepEqual(await visiblePanels(), ['Run a playbook']);
    assert.deepEqual(await panel.evaluate(() => ['#run-agent', '#run-playbook', '#meet-source', '#meet-link'].map(sel =>
      document.querySelector(sel).value)), ['fixture-agent', '0', 'link', meetingUrl + '?authuser=2']);
    assert.equal(await panel.$eval('#meet-flow', node => node.hidden), false);
    assert.equal(await fits(), true);
    assert.deepEqual(await botCalls(run), []);
    assert.deepEqual(await panel.evaluate(() => globalThis.modeWrites), []);
    assert.equal(await panel.$eval('#confirm', dialog => dialog.open), false);
    await panel.select('#meet-source', 'open');
    await chooseLocation(panel, 'meeting');
    assert.equal(await panel.$eval('#run-meeting', node => node.hidden), false);
    assert.equal(await panel.$eval('#meet-listen', node => node.hidden), true);
    await chooseLocation(panel, 'local');
    assert.equal(await panel.$eval('#meet-share', node => node.hidden), false);
    await panel.waitForSelector('#meet-send:enabled', storedStep);
    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await waitPanelText(panel, '#confirm-count', meetingUrl);
    assert.match(await panel.$eval('#confirm-agent', node => node.textContent), /Fixture/);
    await panel.bringToFront();
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#meet-send:enabled', storedStep);
    assert.deepEqual(await botCalls(run), []);

    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await meeting.goto('https://meet.google.com/xyz-abcd-efg');
    await waitPanelText(panel, '#meet-target', 'Google Meet: https://meet.google.com/xyz-abcd-efg');
    await submitMeet(panel);
    await waitPanelText(panel, '#meet-launch-error', 'The meeting changed. Review the new link before sending.');
    assert.deepEqual(await botCalls(run), []);
    await meeting.goto(meetingUrl);
    await waitPanelText(panel, '#meet-target', 'Google Meet: ' + meetingUrl);

    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await submitMeet(panel);
    await waitPanelText(panel, '#meet-launch-status', sentMessage);
    const [created] = await botCalls(run);
    assert.deepEqual({ ...created, idempotency: undefined }, {
      url: 'https://api.meetstream.ai/api/v1/bots/create_bot', method: 'POST', redirect: 'error', credentials: 'omit', auth: true,
      idempotency: undefined,
      body: { meeting_link: meetingUrl, agent_config_id: 'fixture-agent', audio_required: false, video_required: false }
    });
    assert.match(created.idempotency, /^[0-9a-f-]{36}$/);
    assert.equal((await botCalls(run)).length, 1);
    assert.equal(await panel.$eval('#meet-send', button => button.disabled), true);
    assert.equal(await panel.evaluate(async () => (await chrome.storage.session.get('meetListening')).meetListening), undefined);
    await run.press('meet-refresh');
    await waitPanelText(panel, '#meet-launch-error', 'Could not confirm Mia’s current status. Try again.');
    await waitPanelText(panel, '#meet-launch-status', sentMessage);
    for (const text of ['Joining', 'Waiting for admission', 'In meeting', 'Mia has left the meeting.']) {
      await panel.waitForSelector('#meet-refresh:enabled', storedStep);
      await run.press('meet-refresh');
      await waitPanelText(panel, '#meet-launch-status', text);
    }
    assert.deepEqual((await botCalls(run)).slice(1).map(call => [call.method, call.url, call.redirect, call.auth]),
      Array(5).fill(['GET', 'https://api.meetstream.ai/api/v1/bots/fixture-bot/status', 'error', true]));
    await panel.waitForSelector('#meet-send:enabled', storedStep);
    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await submitMeet(panel);
    await waitPanelText(panel, '#meet-launch-status', 'MeetStream rejected the send request.');
    const calls = await botCalls(run);
    assert.equal(calls.length, 7);
    assert.notEqual(calls[6].idempotency, created.idempotency);
    assert.doesNotMatch(await panel.$eval('body', body => body.innerText), /fixture-key|private provider error|private status error/);
    assert.deepEqual(await panel.evaluate(() => ['#name', '#description', '#steps li:nth-child(2) input'].map(sel =>
      document.querySelector(sel).value)), draft);
    await ax.detach();
    assert.equal(tab.url(), run.base + '/');
  });

test('pasted Meet source is explicit, prevents concurrent create, and retries an uncertain send with the same key',
  { timeout: 45_000 }, async t => {
    const run = await setupRunner(t, [{ type: 'say', text: 'Fixture' }], () => '<title>Demo fixture</title>');
    if (!run) return;
    const { browser, panel } = run;
    const room = 'https://meet.google.com/qwe-rtyu-iop';
    await mockBotRequests(run, ['hold', { ...mockCreated, code: 507 }],
      [{ code: 200, body: { status: 'NotAllowed', error: 'private provider error' } }]);
    const first = await browser.newPage();
    await openMeetingFixture(first);
    const second = await browser.newPage();
    await interceptMeetingFixture(second);
    await second.goto('https://meet.google.com/xyz-abcd-efg');
    await run.press('run-from-meet');
    await waitPanelText(panel, '#meet-target', 'Multiple meetings are open. Paste the link for the meeting you want.');
    assert.equal(await panel.$eval('#meet-send', button => button.disabled), true);
    await panel.select('#meet-source', 'link');
    await changeMeetLink(panel, 'https://meet.google.com/landing');
    await waitPanelText(panel, '#meet-target', 'Enter a Google Meet, Zoom, or Microsoft Teams link with a meeting code.');
    assert.equal(await panel.$eval('#meet-send', button => button.disabled), true);
    const pasted = room.toUpperCase() + '/?authuser=2#fragment';
    await changeMeetLink(panel, pasted);
    await waitPanelText(panel, '#meet-target', 'Google Meet: ' + room);

    const otherPanel = await browser.newPage();
    await otherPanel.evaluateOnNewDocument(() => {
      globalThis.fetch = async url => {
        if (url !== 'https://api.meetstream.ai/api/v1/mia') throw new Error('Unexpected panel request.');
        return Response.json({ agent_configs: [{ AgentConfigID: 'fixture-agent', AgentName: 'Fixture', Agent: {} }] });
      };
    });
    await otherPanel.goto(panel.url());
    await otherPanel.waitForSelector('#run-agent option[value="fixture-agent"]', storedStep);
    await otherPanel.select('#run-agent', 'fixture-agent');
    await otherPanel.click('#run-from-meet');
    await otherPanel.select('#meet-source', 'link');
    await changeMeetLink(otherPanel, pasted);
    await otherPanel.waitForSelector('#meet-send:enabled', storedStep);
    await otherPanel.$eval('#meet-send', button => button.click());
    await otherPanel.waitForSelector('#confirm[open]', storedStep);
    await run.press('meet-send');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await waitPanelText(panel, '#confirm-count', room);
    await submitMeet(panel);
    await waitPanelText(panel, '#meet-launch-status', 'Sending request…');
    await otherPanel.waitForFunction(async () => Boolean((await chrome.storage.local.get('miaMeetLaunch:qwe-rtyu-iop'))['miaMeetLaunch:qwe-rtyu-iop']), storedStep);
    await submitMeet(otherPanel);
    await waitPanelText(otherPanel, '#meet-launch-error', 'A request for this meeting is already in progress.');
    await launchWorker(run, () => { globalThis.releaseBotRequest(); });
    await waitPanelText(panel, '#meet-launch-status', 'Send could not be confirmed. You can retry the same request.');
    assert.equal((await botCalls(run)).length, 1);

    await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'other-fake-key' }));
    const retry = async () => {
      await panel.waitForSelector('#meet-send:enabled', storedStep);
      await waitPanelText(panel, '#meet-send', 'Retry sending Mia');
      await run.press('meet-send');
      await panel.waitForSelector('#confirm[open]', storedStep);
      await submitMeet(panel);
    };
    await retry();
    await waitPanelText(panel, '#meet-launch-error', 'Restore the original MeetStream key in Options before retrying.');
    assert.equal((await botCalls(run)).length, 1);
    const entry = await panel.evaluate(async () => (await chrome.storage.local.get('miaMeetLaunch:qwe-rtyu-iop'))['miaMeetLaunch:qwe-rtyu-iop']);
    assert.doesNotMatch(JSON.stringify(entry), /fixture-key|other-fake-key/);
    await panel.evaluate(() => chrome.storage.local.set({ apiKey: 'fixture-key' }));
    await retry();
    await waitPanelText(panel, '#meet-launch-status', sentMessage);
    const [initial, replay] = await botCalls(run);
    assert.deepEqual(replay, initial);
    assert.equal(initial.body.meeting_link, room);
    assert.equal(first.url(), meetingUrl);
    assert.equal(second.url(), 'https://meet.google.com/xyz-abcd-efg');
    assert.equal(run.tab.url(), run.base + '/');
    await run.press('meet-refresh');
    await waitPanelText(panel, '#meet-launch-status', 'MeetStream reported that Mia could not join or stay in the meeting.');
    assert.doesNotMatch(await panel.$eval('body', body => body.innerText), /private provider error|Hidden transport error/);
  });

test('a Meet popup starts the demo once, even if the chat history and a duplicate row appear', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t, { checkSetup: true });
  if (!run) return;
  await popup(run.meet, 'run local-runner');
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
  assert.equal(run.meet.url(), meetingUrl);
  await openChat(run.meet, ['run local-runner']);
  await settleMeet(1_100);
  await chatRow(run.meet, 'run local-runner');
  await settleMeet();
  assert.equal(await clickCount(run), 1);
});

test('clears the listening setup warning after selecting another agent', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Fixture walkthrough' }], () => '<title>Demo fixture</title>',
    { otherAgents: [{ AgentConfigID: 'other-agent', AgentName: 'Other fixture', Agent: { playbooks: [] } }] });
  if (!run) return;
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Set up this agent for my browser first.');
  await run.panel.select('#run-agent', 'other-agent');
  assert.equal(await run.panel.$eval('#meet-notice', node => node.textContent), '');
});

const teamsLink = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_NjQ4ZGQ3YTEtZmFrZS1maXh0dXJl%40thread.v2/0' +
  '?context=' + encodeURIComponent(JSON.stringify({ Tid: '11111111-2222-3333-4444-555555555555' }));
// Matches the live Teams client: the Leave button sits in the top document's "Calling controls" group.
const addTeamsCallControls = page => page.evaluate(() => {
  const group = document.createElement('div');
  group.id = 'horizontalEnd';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Calling controls');
  const leave = document.createElement('button');
  leave.id = 'hangup-button';
  leave.textContent = 'Leave';
  group.append(leave);
  document.body.append(group);
});
// Fires the listening check now instead of waiting for the one-minute alarm.
const checkListeningNow = run => launchWorker(run, () => chrome.alarms.create('meet-listen-check', { when: Date.now() }));
const backdateListener = (run, field, ms) => run.panel.evaluate(async (field, ms) => {
  const { meetListening } = await chrome.storage.session.get('meetListening');
  await chrome.storage.session.set({ meetListening: { ...meetListening, [field]: Date.now() - ms } });
}, field, ms);

test('Teams commands run only in the meeting, and listening stops after leaving it', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t, { url: teamsLink });
  if (!run) return;
  await openChat(run.meet, []);
  await settleMeet(400);
  await chatRow(run.meet, 'run local-runner');
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
  // After the call, the tab stays in the Teams client on a plain chat page: same text, no run.
  await run.meet.evaluate(() => history.pushState(null, '', '/v2/'));
  await settleMeet();
  await chatRow(run.meet, 'run other');
  await settleMeet(1_500);
  assert.equal(await clickCount(run, '#other'), 0);
  assert.equal(await run.panel.$eval('#meet-status', node => node.textContent), 'Listening on Demo fixture.');
  // A recent meeting check keeps listening through a brief re-render; past the grace period it stops.
  await checkListeningNow(run);
  await settleMeet(1_000);
  assert.equal(await run.panel.$eval('#meet-status', node => node.textContent), 'Listening on Demo fixture.');
  await backdateListener(run, 'meetingSeenAt', 61_000);
  await checkListeningNow(run);
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening because the meeting tab left the meeting.');
});

test('a Teams command does not run when the call ends during the agent lookup', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t, { url: teamsLink });
  if (!run) return;
  // Hold the worker's agent lookup until the test has left the call.
  await launchWorker(run, () => {
    const answer = globalThis.fetch;
    const gate = new Promise(resolve => { globalThis.releaseAgent = resolve; });
    globalThis.agentAsked = false;
    globalThis.fetch = async (...args) => { globalThis.agentAsked = true; await gate; return answer(...args); };
  });
  await openChat(run.meet, []);
  await settleMeet(400);
  await chatRow(run.meet, 'run local-runner');
  for (let tries = 0; !await launchWorker(run, () => globalThis.agentAsked); tries++) {
    assert.ok(tries < 100, 'The command never looked up the agent.');
    await settleMeet(100);
  }
  await run.meet.evaluate(() => history.pushState(null, '', '/v2/'));
  await settleMeet();
  await launchWorker(run, () => globalThis.releaseAgent());
  await waitPanelText(run.panel, '#meet-notice', 'Ignored: the meeting ended before the walkthrough could start.');
  assert.equal(await clickCount(run), 0);
});

test('Listen refuses a Teams tab that is not in the meeting', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t, { url: teamsLink });
  if (!run) return;
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening.');
  // With a pasted link, a Teams tab on a plain chat page must not count as the meeting tab.
  await run.panel.select('#meet-source', 'link');
  await changeMeetLink(run.panel, teamsLink);
  await run.meet.evaluate(() => history.pushState(null, '', '/v2/'));
  await run.tab.bringToFront();
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Join the Teams meeting in that tab before listening.');
  await addTeamsCallControls(run.meet);
  await run.tab.bringToFront();
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-status', 'Listening on Demo fixture.');
});

test('listening stops after 3 hours without a meeting command', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  await backdateListener(run, 'lastCommandAt', 3 * 60 * 60_000 + 1_000);
  await checkListeningNow(run);
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening after 3 hours without a meeting command.');
});
for (const { platform, url, target, inApp } of [
  { platform: 'Zoom', url: 'https://app.zoom.us/wc/87150426398/join?pwd=fixturepass&fromPWA=1',
    target: 'Zoom: https://zoom.us/j/87150426398', inApp: '/wc/87150426398/join?pwd=fixturepass' },
  { platform: 'Microsoft Teams', url: teamsLink,
    target: 'Microsoft Teams: https://teams.microsoft.com/l/meetup-join/19%3Ameeting_NjQ4ZGQ3YTEtZmFrZS1maXh0dXJl%40thread.v2/0',
    inApp: '/v2/meet/meet-now' }
]) {
  test(`${platform} web client chat starts the demo and its tab is never used as the demo`, { timeout: 45_000 }, async t => {
    const run = await setupMeetListener(t, { url });
    if (!run) return;
    // The passcode is sent to MeetStream but never shown in the panel.
    await waitPanelText(run.panel, '#meet-target', target);
    assert.equal(await run.panel.$eval('#check-share', node => node.textContent),
      `In ${platform}: Share screen, choose Tab, then the demo tab.`);
    assert.equal(await run.panel.$eval('#run-from-meet', node => node.textContent), 'Run from a meeting');
    await openChat(run.meet, ['run other']);
    await settleMeet(400);
    await chatRow(run.meet, 'run local-runner');
    await run.status('Finished');
    assert.equal(await clickCount(run), 1);
    assert.equal(await clickCount(run, '#other'), 0);
    // The web client changes its URL in place after joining. The listener stays attached to the same meeting.
    // Without the meeting id in the URL, Teams counts as in the meeting while its call controls are shown.
    if (platform === 'Microsoft Teams') await addTeamsCallControls(run.meet);
    await run.meet.evaluate(path => history.pushState(null, '', path), inApp);
    await settleMeet();
    await chatRow(run.meet, 'run other');
    // The previous run already shows Finished, so wait for this run's click instead.
    await run.tab.waitForFunction(() => document.getElementById('other').dataset.clicks === '1', { polling: 100 });
    await run.status('Finished');
    assert.equal(await clickCount(run, '#other'), 1);
    assert.equal(await run.panel.$eval('#meet-status', node => node.textContent), 'Listening on Demo fixture.');
    await run.meet.bringToFront();
    await run.press('meet-listen');
    await waitPanelText(run.panel, '#meet-notice', 'Stopped listening.');
    await run.press('meet-listen');
    await waitPanelText(run.panel, '#meet-notice', meetingWarning);
    assert.equal(await run.panel.$eval('#meet-mia-browser-note', node => node.hidden), true);
    await run.panel.$eval('input[name="run-location"][value="meeting"]', input => input.click());
    assert.equal(await run.panel.$eval('#meet-mia-browser-note', node => node.hidden), false);
    assert.equal(await run.panel.$eval('#meet-send', node => node.disabled), true);
  });
}

test('Zoom chat in a late same-origin iframe starts one run; a cross-origin iframe is ignored', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t, { url: 'https://app.zoom.us/wc/87150426398/join?pwd=fixturepass' });
  if (!run) return;
  const addFrame = src => run.meet.evaluate(src => new Promise(resolve => setTimeout(() => {
    const frame = document.createElement('iframe');
    frame.src = src;
    frame.onload = resolve;
    document.body.append(frame);
  }, 300)), src);
  // The web client creates the meeting iframe after joining, so the listener must attach late.
  await addFrame('/wc/87150426398/join?ref_from=launch&from=pwa');
  // A cross-origin frame, even on another meeting platform's origin, is never attached.
  await addFrame('https://meet.google.com/cross-origin-chat');
  const zoomFrame = run.meet.frames().find(frame => frame.url().includes('ref_from=launch'));
  const crossFrame = run.meet.frames().find(frame => frame.url().includes('cross-origin-chat'));
  await settleMeet(500);
  await openChat(crossFrame, []);
  await openChat(zoomFrame, []);
  await settleMeet(400);
  await chatRow(crossFrame, 'run other');
  await chatRow(zoomFrame, 'run local-runner');
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
  // The same command seen again, in another frame within 10 seconds, does not run twice.
  await openChat(run.meet, []);
  await settleMeet(400);
  await chatRow(run.meet, 'run local-runner');
  await chatRow(zoomFrame, 'run local-runner');
  await settleMeet(500);
  assert.equal(await clickCount(run), 1);
  assert.equal(await clickCount(run, '#other'), 0);
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening.');
  await chatRow(zoomFrame, 'run other');
  await settleMeet(500);
  assert.equal(await clickCount(run, '#other'), 0);
});

for (const listenFrom of ['blank', 'meet']) {
  test(`Listen from a ${listenFrom === 'blank' ? 'non-web' : 'meeting'} tab opens the playbook's website as the demo tab`,
    { timeout: 45_000 }, async t => {
      const run = await setupMeetListener(t, { listenFrom });
      if (!run) return;
      const pages = await run.browser.pages();
      const demo = pages.find(page => page !== run.tab && page.url() === run.base + '/');
      assert.ok(demo, 'a demo tab was opened at the start website');
      assert.equal(run.meet.url(), meetingUrl);
      assert.deepEqual(await run.panel.evaluate(async () => {
        const { meetListening } = await chrome.storage.session.get('meetListening');
        const demo = await chrome.tabs.get(meetListening.demoTabId);
        return [demo.url.endsWith('/'), meetListening.demoTabId === meetListening.meetTabId];
      }), [true, false]);
      await popup(run.meet, 'run local-runner');
      await run.status('Finished');
      assert.equal(await demo.$eval('#ready', button => button.dataset.clicks), '1');
    });
}

test('a failed Listen closes the demo tab it opened', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t, { listenFrom: 'blank' });
  if (!run) return;
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening.');
  for (const page of await run.browser.pages()) if (page.url().startsWith(run.base)) await page.close();
  await launchWorker(run, () => {
    const executeScript = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = options => options.files?.includes('lib/meet.js')
      ? Promise.reject(new Error('Fixture injection failure')) : executeScript(options);
  });
  await run.tab.bringToFront();
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Could not listen in the meeting tab.');
  await run.panel.waitForFunction(async base => !(await chrome.tabs.query({})).some(tab => tab.url?.startsWith(base)),
    { polling: 100 }, run.base);
});

test('Listen and Run keep their errors when the playbook has no start website', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening.');
  await run.tab.goto('about:blank');
  await run.tab.bringToFront();
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Open the HTTP or HTTPS tab you want to share.');
  assert.equal((await run.browser.pages()).filter(page => page.url().startsWith(run.base)).length, 0);
  await run.press('run-start');
  await run.status('Open an HTTP or HTTPS page to run a playbook.');
});

test('Run with a non-web tab in front opens the playbook website in a new tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/start' }, { type: 'click', selector: '#go' }],
    () => '<title>Start fixture</title><button id="go" onclick="this.dataset.hit = \'yes\'">Go</button>');
  if (!run) return;
  await run.tab.goto('about:blank');
  await run.tab.bringToFront();
  await run.press('run-start');
  await run.status('Finished');
  const started = (await run.browser.pages()).find(page => page.url() === run.base + '/start');
  assert.ok(started, 'the run opened its website in a new tab');
  assert.equal(await started.$eval('#go', button => button.dataset.hit), 'yes');
  assert.equal(run.tab.url(), 'about:blank');
});

const savedAgent = panel => panel.evaluate(async () =>
  (await (await fetch('https://api.meetstream.ai/api/v1/mia', { method: 'GET' })).json()).agent_configs[0]);

test('Pace Mia between steps writes, reads back and removes the pacing line in the agent prompt', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#go' }], () => '<button id="go">Go</button>', { allowSetup: true,
    otherAgents: [{ AgentConfigID: 'other-agent', AgentName: 'Other', UpdatedAt: 'other-0', Model: { system_prompt: 'Other.' },
      Agent: { playbooks: [] } }] });
  if (!run) return;
  const { panel } = run;
  await panel.bringToFront();
  await run.press('run-from-meet');
  assert.equal(await panel.$eval('#mia-pacing', node => node.hidden), true, 'hidden for My browser');
  await panel.$eval('input[name="run-location"][value="meeting"]', input => input.click());
  await panel.waitForSelector('#mia-pacing', { visible: true });
  assert.equal(await panel.$eval('#mia-pacing-seconds', input => input.value), '0');
  assert.equal(await panel.$eval('#mia-pacing-apply', button => button.disabled), true);
  const set = value => panel.$eval('#mia-pacing-seconds', (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }, value);
  const apply = async title => {
    await run.press('mia-pacing-apply');
    await waitPanelText(panel, '#confirm-title', title);
    await panel.$eval('#confirm-action', button => button.click());
  };
  for (const invalid of ['11', '-1', '1.5']) {
    await set(invalid);
    assert.equal(await panel.$eval('#mia-pacing-apply', button => button.disabled), true, invalid);
  }
  await set('3');
  await apply('Pace Mia 3 seconds between steps?');
  await waitPanelText(panel, '#mia-pacing-status', 'Mia is asked to pause about 3 seconds after each step.');
  const line = 'When you run a playbook in your browser, pause about 3 seconds after each step before the next one so people ' +
    'in the meeting can follow what changed. Do not skip steps or change their order.';
  const paced = await savedAgent(panel);
  assert.equal(paced.Model.system_prompt,
    `Keep this prompt.\n\n[browser-playbook-recorder:pacing]\n${line}\n[/browser-playbook-recorder:pacing]`);
  assert.equal(paced.Model.provider, 'fixture');
  // Read back: after switching agents, the field shows each agent's value from its prompt.
  await set('5');
  await panel.select('#run-agent', 'other-agent');
  assert.equal(await panel.$eval('#mia-pacing-seconds', input => input.value), '0');
  await panel.select('#run-agent', 'fixture-agent');
  assert.equal(await panel.$eval('#mia-pacing-seconds', input => input.value), '3');
  assert.equal(await panel.$eval('#mia-pacing-apply', button => button.disabled), true);
  await set('0');
  await apply('Stop pacing Mia between steps?');
  await waitPanelText(panel, '#mia-pacing-status', 'Pacing removed from the agent prompt.');
  assert.equal((await savedAgent(panel)).Model.system_prompt, 'Keep this prompt.');
  assert.equal(await panel.$eval('#mia-pacing-seconds', input => input.value), '0');
});

test('Start website edits only the first step of an agent playbook, after confirmation', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/start' }, { type: 'click', selector: '#go' }],
    () => '<title>Start fixture</title><button id="go">Go</button>', { allowSetup: true,
      otherPlaybooks: [{ name: 'other', description: 'Other fixture', steps: [{ type: 'click', selector: '#other' }] }] });
  if (!run) return;
  const { panel } = run;
  await panel.bringToFront();
  const before = await savedAgent(panel);
  assert.equal(await panel.$eval('#start-url', input => input.value), run.base + '/start');
  assert.equal(await panel.$eval('#start-save', button => button.disabled), true);
  const type = value => panel.$eval('#start-url', (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }, value);
  for (const value of ['ftp://example.test/', 'https://user:secret@example.test/', 'not a url']) {
    await type(value);
    assert.equal(await panel.$eval('#start-save', button => button.disabled), true, value);
    assert.match(await panel.$eval('#start-url-status', node => node.textContent), /http:\/\/ or https:\/\//);
  }
  await type('https://example.test/new-start');
  assert.equal(await panel.$eval('#start-url-status', node => node.textContent), '');
  await run.press('start-save');
  await waitPanelText(panel, '#confirm-title', 'Replace playbook on this agent?');
  await panel.$eval('#confirm button[value="cancel"]', button => button.click());
  await panel.waitForFunction(() => !document.querySelector('#confirm[open]'));
  assert.equal(await panel.evaluate(() => globalThis.fixturePuts ?? 0), 0);
  await panel.waitForSelector('#start-save:enabled');
  await run.press('start-save');
  await panel.waitForSelector('#confirm[open]');
  await panel.$eval('#confirm-action', button => button.click());
  await waitPanelText(panel, '#start-url-status', 'Start website saved.');
  const after = await savedAgent(panel);
  const [beforeRunner, beforeOther] = before.Agent.playbooks;
  const [afterRunner, afterOther] = after.Agent.playbooks;
  assert.deepEqual(afterRunner, { ...beforeRunner, steps: [{ type: 'open', url: 'https://example.test/new-start' }, beforeRunner.steps[1]] });
  assert.deepEqual(afterOther, beforeOther);
  assert.equal(await panel.$eval('#run-playbook', select => select.value), '0');
  assert.equal(await panel.$eval('#start-url', input => input.value), 'https://example.test/new-start');

  // A playbook without a leading open step gets one inserted as step 1.
  await panel.select('#run-playbook', '1');
  assert.equal(await panel.$eval('#start-url', input => input.value), '');
  await type('https://example.test/other-start');
  await run.press('start-save');
  await panel.waitForSelector('#confirm[open]');
  await panel.$eval('#confirm-action', button => button.click());
  await waitPanelText(panel, '#start-url-status', 'Start website saved.');
  assert.deepEqual((await savedAgent(panel)).Agent.playbooks[1].steps,
    [{ type: 'open', url: 'https://example.test/other-start' }, { type: 'click', selector: '#other' }]);
});

test('a run started during a slow agent Start website save waits until the save ends', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/start' }, { type: 'click', selector: '#go' }],
    () => '<title>Start fixture</title><button id="go">Go</button>', { allowSetup: true });
  if (!run) return;
  const { panel, tab, base } = run;
  // Hold the agent PUT open and log when it and the run start finish.
  await panel.evaluate(() => {
    const answer = globalThis.fetch;
    globalThis.order = [];
    globalThis.fetch = async (url, options) => {
      if (options?.method !== 'PUT') return answer(url, options);
      order.push('put');
      await new Promise(resolve => { globalThis.releasePut = resolve; });
      const response = await answer(url, options);
      order.push('put done');
      return response;
    };
  });
  await panel.bringToFront();
  await panel.$eval('#start-url', input => {
    input.value = 'https://example.test/new-start';
    input.dispatchEvent(new Event('input'));
  });
  await run.press('start-save');
  await panel.waitForSelector('#confirm[open]');
  await panel.$eval('#confirm-action', button => button.click());
  await panel.waitForFunction(() => globalThis.releasePut, storedStep);
  // A forced start, as from a second panel: the worker must not begin it mid-save.
  await tab.bringToFront();
  await panel.evaluate(playbook => {
    chrome.runtime.sendMessage({ kind: 'runner.start', playbook }).then(reply => order.push('run ' + JSON.stringify(reply)));
  }, { name: 'local-runner', description: 'Offline runner test', steps: [{ type: 'open', url: base + '/start' }, { type: 'click', selector: '#go' }] });
  await settleMeet(1_000);
  assert.deepEqual(await panel.evaluate(() => order), ['put']);
  assert.equal(await panel.evaluate(async () => (await chrome.storage.session.get('runner')).runner?.status), undefined);
  await panel.evaluate(() => globalThis.releasePut());
  await waitPanelText(panel, '#start-url-status', 'Start website saved.');
  await panel.waitForFunction(() => order.length === 3, storedStep);
  assert.deepEqual(await panel.evaluate(() => order), ['put', 'put done', 'run {"ok":true}']);
  await run.status('Finished');
  assert.equal((await savedAgent(panel)).Agent.playbooks[0].steps[0].url, 'https://example.test/new-start');
});

test('Start website saves a My Browser route locally and is locked while a run is active', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#slow' }],
    () => '<title>Route fixture</title><p>No target here</p>');
  if (!run) return;
  const { panel } = run;
  const route = { name: 'route-fixture', description: 'Local route',
    steps: [{ type: 'open', tab: 0, url: run.base + '/route' },
      { type: 'open_tab', tab: 0, child: 1, url: run.base + '/child', selector: '#child' }, { type: 'click', tab: 1, selector: '#x' }] };
  await panel.evaluate(route => chrome.storage.local.set({ localPlaybookRoutes: [route] }), route);
  await panel.waitForSelector('#run-playbook option[value="local:route-fixture"]');
  await panel.select('#run-playbook', 'local:route-fixture');
  assert.equal(await panel.$eval('#start-url', input => input.value), run.base + '/route');
  await panel.$eval('#start-url', input => {
    input.value = 'https://example.test/route-start';
    input.dispatchEvent(new Event('input'));
  });
  await run.press('start-save');
  await waitPanelText(panel, '#start-url-status', 'Start website saved.');
  const [saved] = await panel.evaluate(async () => (await chrome.storage.local.get('localPlaybookRoutes')).localPlaybookRoutes);
  assert.deepEqual(saved, { ...route, steps: [{ type: 'open', tab: 0, url: 'https://example.test/route-start' }, ...route.steps.slice(1)] });
  // While a run is active the field and button are locked.
  await panel.select('#run-playbook', '0');
  await run.tab.bringToFront();
  await run.press('run-start');
  await panel.waitForFunction(async () => (await chrome.storage.session.get('runner')).runner?.status === 'running', { polling: 100 });
  assert.deepEqual(await panel.$eval('#start-url', input => input.disabled), true);
  assert.deepEqual(await panel.$eval('#start-save', button => button.disabled), true);
  // A forced click past the disabled controls is still refused, and the route stays as saved.
  await panel.evaluate(() => {
    const picker = document.getElementById('run-playbook');
    picker.value = 'local:route-fixture';
    picker.dispatchEvent(new Event('change'));
    const input = document.getElementById('start-url');
    input.value = 'https://example.test/forced';
    input.dispatchEvent(new Event('input'));
    const button = document.getElementById('start-save');
    button.disabled = false;
    button.click();
  });
  await waitPanelText(panel, '#start-url-status', 'Stop the walkthrough and meeting listening before changing the start website.');
  assert.deepEqual((await panel.evaluate(async () => (await chrome.storage.local.get('localPlaybookRoutes')).localPlaybookRoutes))[0],
    { ...route, steps: [{ type: 'open', tab: 0, url: 'https://example.test/route-start' }, ...route.steps.slice(1)] });
});

test('a link recorded after a secret matches its opened tab with the same URL stripping', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Unused' }], url => url.startsWith('/child')
    ? '<title>Child</title><button id="x" onclick="this.dataset.clicks = 1">X</button>'
    : '<title>Route</title><a id="child" href="/child?view=summary" target="_blank">Summary</a>');
  if (!run) return;
  const { panel } = run;
  // After a one-time code, recording kept only the link's path; the live link still has its query.
  const route = { name: 'secret-route', description: 'Local route', steps: [
    { type: 'open', tab: 0, url: run.base + '/route' },
    { type: 'open_tab', tab: 0, child: 1, url: run.base + '/child', selector: '#child', afterSecret: true },
    { type: 'click', tab: 1, selector: '#x' }] };
  await panel.evaluate(route => chrome.storage.local.set({ localPlaybookRoutes: [route] }), route);
  await panel.waitForSelector('#run-playbook option[value="local:secret-route"]');
  await panel.select('#run-playbook', 'local:secret-route');
  await run.tab.bringToFront();
  await run.press('run-start');
  await run.status('Finished');
});

test('listening for a pasted room requires that room to be open', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening.');
  await run.panel.select('#meet-source', 'link');
  await changeMeetLink(run.panel, 'https://meet.google.com/qwe-rtyu-iop');
  await run.tab.bringToFront();
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-notice', 'Open the selected meeting in a tab before listening.');
  await popup(run.meet, 'run local-runner');
  await settleMeet();
  assert.equal(await clickCount(run), 0);
  assert.equal(run.meet.url(), meetingUrl);
});

test('a new senderless Meet row starts the demo while old messages, unknown names and drafts are ignored',
  { timeout: 45_000 }, async t => {
    const run = await setupMeetListener(t, { prepare: meet => popup(meet, 'run local-runner') });
    if (!run) return;
    await openChat(run.meet, ['Mia 10:00', 'run local-runner']);
    await settleMeet(1_100);
    await run.meet.$eval('#chat-rows', rows => rows.prepend(rows.lastElementChild));
    await chatRow(run.meet, 'run unknown');
    await chatRow(run.meet, 'please run local-runner');
    await run.meet.type('#chat-entry', 'run local-runner');
    await run.meet.$eval('#chat-entry', node => { node.textContent = 'run local-runner'; });
    await settleMeet();
    assert.equal(await clickCount(run), 0);
    assert.equal(await run.panel.$eval('#run-status', node => node.textContent), '');
    await chatRow(run.meet, 'run local-runner');
    await run.status('Finished');
    assert.equal(await clickCount(run), 1);
  });

test('participant names, video tiles and captions do not start a playbook; chat still does', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  await run.meet.evaluate(() => {
    const regions = [
      ['div', { role: 'list', 'aria-label': 'Participants' }],
      ['div', { 'aria-label': 'People' }],
      ['div', { 'data-participant-id': 'guest' }],
      ['div', { 'data-tid': 'roster-list' }],
      ['div', { class: 'participants-section-container' }],
      ['div', { class: 'video-avatar__avatar' }],
      ['div', { 'aria-label': 'Captions' }],
      ['div', { 'data-tid': 'closed-caption-renderer' }]
    ];
    for (const [tag, attributes] of regions) {
      const region = document.createElement(tag);
      for (const [name, value] of Object.entries(attributes)) region.setAttribute(name, value);
      const label = document.createElement('span');
      label.textContent = 'run local-runner';
      region.append(label);
      document.body.append(region);
    }
  });
  await settleMeet(1_500);
  assert.equal(await clickCount(run), 0);
  await popup(run.meet, 'run local-runner');
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
});

test('accepts a fresh Meet command 500ms after the chat composer appears', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  await openChat(run.meet, ['run other']);
  await settleMeet(500);
  await chatRow(run.meet, 'run local-runner');
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
  assert.equal(await clickCount(run, '#other'), 0);
});

test('ignores a second Meet command while a walkthrough is running', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t, { waitForTarget: true });
  if (!run) return;
  await popup(run.meet, 'run local-runner');
  await run.status('Step 1 of 2: Wait for #unblock');
  assert.equal(await run.panel.$eval('#run-status', node => getComputedStyle(node, '::before').content), '""');
  await popup(run.meet, 'run other');
  await run.panel.waitForFunction(() => document.querySelector('#meet-notice').textContent ===
    'Ignored: a walkthrough is already running.', storedStep);
  await run.tab.evaluate(() => {
    const target = document.createElement('p');
    target.id = 'unblock';
    target.textContent = 'Target ready';
    document.body.append(target);
  });
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
  assert.equal(await clickCount(run, '#other'), 0);
});

test('uses the fresh saved playbook when Meet starts a walkthrough', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  run.fixtureAgent.Agent.playbooks[0].steps = [{ type: 'click', selector: '#other' }];
  await setMeetingFixtureAgent(run, run.fixtureAgent);
  await popup(run.meet, 'run local-runner');
  await run.status('Finished');
  assert.equal(await clickCount(run, '#other'), 1);
  assert.equal(await clickCount(run), 0);
});

test('runs a My Browser playbook from a Meet command, starting in the shared demo tab', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t, { routes: url => [{ name: 'local-tour', description: 'Multi-tab fixture tour', steps: [
    { type: 'open', url, tab: 0 },
    { type: 'open_tab', child: 1, url: new URL('?child', url).href, selector: '#child', tab: 0 },
    { type: 'click', selector: '#other', tab: 1 },
    { type: 'switch_tab', tab: 0 },
    { type: 'click', selector: '#ready', tab: 0 }
  ] }] });
  if (!run) return;
  assert.match(run.fixtureAgent.Model.system_prompt, /^local-tour: Multi-tab fixture tour$/m);
  const pagesBefore = (await run.browser.pages()).length;
  await popup(run.meet, 'run local-tour');
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
  const pages = await run.browser.pages();
  assert.equal(pages.length, pagesBefore + 1);
  const child = pages.find(page => new URL(page.url()).search === '?child');
  assert.equal(await child.$eval('#other', button => Number(button.dataset.clicks ?? 0)), 1);
});

for (const { title, change, notice } of [
  { title: 'the saved playbook was removed', change: agent => {
    agent.Agent.playbooks.shift();
    return agent;
  }, notice: 'Ignored: local-runner is no longer saved.' },
  { title: 'the local setup is stale', change: agent => {
    agent.Model.system_prompt = 'Changed prompt';
    return agent;
  }, notice: 'Set up this agent for my browser again.' },
  { title: 'the API read fails', change: () => null, notice: 'Could not check the agent; nothing ran.' }
]) {
  test(`refuses the Meet command when ${title}`, { timeout: 45_000 }, async t => {
    const run = await setupMeetListener(t);
    if (!run) return;
    await setMeetingFixtureAgent(run, change(run.fixtureAgent));
    await popup(run.meet, 'run local-runner');
    await waitPanelText(run.panel, '#meet-notice', notice);
    assert.equal(await clickCount(run), 0);
  });
}

test('refuses a Meet command whose name moved from an agent to a local playbook while listening', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  const agent = run.fixtureAgent;
  agent.Agent.playbooks.shift();
  await setMeetingFixtureAgent(run, agent);
  await run.panel.evaluate(() => chrome.storage.local.set({ localPlaybookRoutes: [{ name: 'local-runner', description: '', steps: [
    { type: 'open', url: 'https://example.com/', tab: 0 }] }] }));
  await popup(run.meet, 'run local-runner');
  await waitPanelText(run.panel, '#meet-notice',
    'Ignored: local-runner changed between a local and an agent playbook. Stop and start listening again.');
  assert.equal(await clickCount(run), 0);
});

test('Meet flow opens one step at a time and checks admission automatically', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }],
    () => '<title>Demo fixture</title><button id="ready">Ready</button>', { allowSetup: true });
  if (!run) return;
  const { panel } = run;
  const meet = await run.browser.newPage();
  await openMeetingFixture(meet);
  await run.tab.bringToFront();
  await run.press('run-from-meet');
  await waitPanelText(panel, '#meet-target', 'Google Meet: ' + meetingUrl);
  const states = () => panel.$$eval('.meet-step', steps => steps.map(step => step.dataset.state));
  const open = () => panel.$$eval('.meet-step', steps => steps.map(step => !step.querySelector('.step-content').hidden));
  const summary = index => panel.$$eval('.meet-step .step-summary', nodes => nodes.map(node => node.textContent)).then(list => list[index]);
  const change = index => panel.$$eval('.meet-step', (steps, index) => steps[index].querySelector('.step-change').click(), index);
  assert.deepEqual(await states(), ['current', 'locked', 'locked', 'locked']);
  assert.deepEqual(await open(), [true, false, false, false]);
  assert.equal(await summary(3), 'After Mia is in the meeting');

  await run.press('setup-run-agent');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.bringToFront();
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#setup-run-status', 'Agent set up for my browser.');
  assert.deepEqual(await states(), ['done', 'done', 'current', 'locked']);
  assert.equal(await summary(0), 'My browser · agent set up');
  assert.equal(await summary(1), meetingUrl.replace('https://', '') + ' (open tab)');
  await change(0);
  assert.deepEqual(await open(), [true, false, true, false]);
  await change(0);
  assert.deepEqual(await open(), [false, false, true, false]);

  await run.press('meet-here');
  assert.deepEqual(await states(), ['done', 'done', 'done', 'current']);
  assert.equal(await summary(2), 'Mia is already in the meeting');
  assert.equal(await panel.$eval('#check-share', node => node.textContent), 'In Google Meet: Share screen, choose Tab, then the demo tab.');

  await mockBotRequests(run, [mockCreated], [{ code: 200, body: { bot_id: 'fixture-bot', status: 'InMeeting' } }]);
  await change(2);
  assert.deepEqual(await open(), [false, false, true, true]);
  await run.press('meet-send');
  await panel.waitForSelector('#confirm[open]', storedStep);
  await submitMeet(panel);
  await waitPanelText(panel, '#meet-launch-status', sentMessage);
  // No Refresh status click: the panel checks again on its own.
  await panel.waitForFunction(() => document.querySelector('#meet-launch-status').textContent === 'In meeting',
    { polling: 100, timeout: 10_000 });
  assert.equal((await botCalls(run)).length, 2);
  assert.equal(await summary(2), 'Mia is in the meeting');
  assert.equal(await panel.$eval('#meet-here', node => node.hidden), true);
});

test('another agent’s admitted bot does not mark the selected agent ready in the meeting wizard', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Fixture' }], () => '<p>Fixture</p>',
    { otherAgents: [{ AgentConfigID: 'other-agent', AgentName: 'Other fixture', Agent: { playbooks: [] } }] });
  if (!run) return;
  const { panel, press } = run;
  await panel.bringToFront();
  await panel.evaluate(link => chrome.storage.local.set({ ['miaMeetLaunch:' + new URL(link).pathname.slice(1)]: {
    status: 'admitted', botId: 'fixture-bot', agentId: 'fixture-agent', intent: 'fixture-intent' } }), meetingUrl);
  await mockBotRequests(run, [], [{ code: 200, body: { bot_id: 'fixture-bot', status: 'InMeeting' } }]);
  await press('run-from-meet');
  await chooseLocation(panel, 'meeting');
  await panel.select('#meet-source', 'link');
  await changeMeetLink(panel, meetingUrl);
  const bring = '.meet-step[aria-labelledby="meet-step-send"]';
  await waitPanelText(panel, bring + ' .step-summary', 'Mia is in the meeting');
  assert.equal(await panel.$eval('#meet-here', node => node.hidden), true);
  await panel.select('#run-agent', 'other-agent');
  await panel.waitForFunction(selector => document.querySelector(selector).dataset.state !== 'done', storedStep, bring);
  assert.equal(await panel.$eval('#meet-here', node => node.hidden), false);
});

test('Meet status checks stop while hidden and unlock Bring Mia in when she is removed', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'say', text: 'Fixture' }], () => '<p>Fixture</p>');
  if (!run) return;
  const { panel, tab, press } = run;
  await panel.bringToFront();
  await panel.evaluate(link => {
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    const presenceTimers = new Map();
    let nextTimer = -1;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 15_000) return schedule(callback, delay, ...args);
      const id = nextTimer--;
      presenceTimers.set(id, () => callback(...args));
      return id;
    };
    window.clearTimeout = id => {
      if (id < 0) presenceTimers.delete(id);
      else cancel(id);
    };
    window.presenceTimerCount = () => presenceTimers.size;
    window.firePresenceCheck = () => {
      const [next] = presenceTimers;
      if (!next) return false;
      const [id, check] = next;
      presenceTimers.delete(id);
      check();
      return true;
    };
    const key = 'miaMeetLaunch:' + new URL(link).pathname.slice(1);
    return chrome.storage.local.set({ [key]: {
      status: 'admitted', botId: 'fixture-bot', agentId: 'fixture-agent', intent: 'fixture-intent'
    } });
  }, meetingUrl);
  await mockBotRequests(run, [], ['InMeeting', 'Kicked'].map(status => ({
    code: 200, body: { bot_id: 'fixture-bot', status }
  })));
  const count = () => panel.evaluate(() => window.presenceTimerCount());
  const fire = () => panel.evaluate(() => window.firePresenceCheck());
  assert.equal(await count(), 0);
  assert.deepEqual(await botCalls(run), []);

  await press('run-from-meet');
  await chooseLocation(panel, 'meeting');
  await panel.select('#meet-source', 'link');
  await changeMeetLink(panel, meetingUrl);
  await waitPanelText(panel, '#meet-launch-status', 'In meeting');
  const bring = '.meet-step[aria-labelledby="meet-step-send"]';
  await waitPanelText(panel, bring + ' .step-summary', 'Mia is in the meeting');
  assert.equal(await count(), 1);

  await press('run-from-meet');
  assert.equal(await count(), 0);
  assert.equal(await fire(), false);
  assert.deepEqual(await botCalls(run), []);
  await press('run-from-meet');
  assert.equal(await count(), 1);
  await tab.bringToFront();
  await panel.waitForFunction(() => document.hidden && window.presenceTimerCount() === 0, storedStep);
  assert.deepEqual(await botCalls(run), []);
  await panel.bringToFront();
  await panel.waitForFunction(() => !document.hidden && window.presenceTimerCount() === 1, storedStep);
  assert.equal((await botCalls(run)).length, 1);

  assert.equal(await fire(), true);
  await waitPanelText(panel, '#meet-launch-status', 'Mia has left the meeting.');
  await panel.waitForSelector('#meet-send:enabled', { ...storedStep, visible: true });
  assert.equal(await panel.$eval(bring, step => step.dataset.state), 'current');
  assert.equal(await count(), 0);
  await panel.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(await fire(), false);
  assert.deepEqual((await botCalls(run)).map(call => call.method), ['GET', 'GET']);
  await press('meet-send');
  await panel.waitForSelector('#confirm[open]', storedStep);
  assert.deepEqual((await botCalls(run)).map(call => call.method), ['GET', 'GET']);
});

test('Stop listening disarms the Meet tab and allows setup for MIA’s browser', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  await run.press('meet-listen');
  await run.panel.waitForFunction(() => document.querySelector('#meet-notice').textContent === 'Stopped listening.', storedStep);
  await popup(run.meet, 'run local-runner');
  await settleMeet();
  assert.equal(await clickCount(run), 0);
  await chooseLocation(run.panel, 'meeting');
  assert.equal(await run.panel.$eval('#setup-run-agent', node => node.textContent), "Set up agent for MIA's browser");
  await run.press('setup-run-agent');
  await run.panel.waitForSelector('#confirm[open]');
  await run.panel.bringToFront();
  await run.panel.click('#confirm-action');
  await run.panel.waitForFunction(() => document.querySelector('#setup-run-status').textContent ===
    "Agent set up for MIA's browser.", storedStep);
  assert.equal(await run.panel.$eval('#setup-run-agent', node => node.hidden), true);
  assert.equal(await run.panel.$eval('#meet-send', node => node.getClientRects().length > 0), true);
});

test('keeps the Meet and demo pairing after an extension worker restart', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  const worker = await run.browser.waitForTarget(target => target.type() === 'service_worker' &&
    target.url() === new URL('background.js', run.panel.url()).href, { timeout: 5_000 });
  const session = await run.panel.createCDPSession();
  await session.send('ServiceWorker.enable');
  const stopped = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      run.browser.off('targetdestroyed', onDestroyed);
      reject(new Error('The extension worker did not stop.'));
    }, 5_000);
    function onDestroyed(target) {
      if (target !== worker) return;
      clearTimeout(timer);
      run.browser.off('targetdestroyed', onDestroyed);
      resolve();
    }
    run.browser.on('targetdestroyed', onDestroyed);
  });
  await Promise.all([stopped, session.send('ServiceWorker.stopAllWorkers')]);
  await session.detach();
  assert.deepEqual(await run.message('runner.stop'), { ok: true });
  await setMeetingFixtureAgent(run, run.fixtureAgent);
  await popup(run.meet, 'run local-runner');
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
});

test('stops listening when the Meet tab leaves the meeting or a paired tab closes', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  await run.meet.goto(run.base + '/away');
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening because the meeting tab left the meeting.');
  await run.meet.goto(meetingUrl);
  await run.tab.bringToFront();
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-status', 'Listening on Demo fixture.');
  await run.tab.close();
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening because a paired tab closed.');
});

test('stops listening when the demo tab opens Meet or recording starts', { timeout: 45_000 }, async t => {
  const run = await setupMeetListener(t);
  if (!run) return;
  await openMeetingFixture(run.tab);
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening because the demo tab opened a meeting.');
  await run.tab.goto(run.base);
  await run.tab.bringToFront();
  await run.press('meet-listen');
  await waitPanelText(run.panel, '#meet-status', 'Listening on Demo fixture.');
  assert.deepEqual(await run.message('recorder.start'), { ok: true });
  await waitPanelText(run.panel, '#meet-notice', 'Stopped listening because recording started.');
  await popup(run.meet, 'run local-runner');
  await settleMeet();
  assert.equal(await clickCount(run), 0);
  assert.deepEqual(await run.message('recorder.stop'), { ok: true });
});

const presentationFixture = () => `
  <button id="first" onclick="record('first')">First</button>
  <button id="second" onclick="record('second')">Second</button>
  <input id="field" oninput="record('input', this.value)" onchange="record('change', this.value)"
    onkeydown="if (event.key === 'Enter') record('enter', this.value)">
  <script>
    window.events = [];
    window.record = (type, value) => events.push([type, performance.now(), value]);
    new MutationObserver(records => {
      for (const { addedNodes, removedNodes } of records) {
        for (const node of addedNodes) if (node.hasAttribute?.('data-playbook-highlight')) record('shown');
        for (const node of removedNodes) if (node.hasAttribute?.('data-playbook-highlight')) record('removed');
      }
    }).observe(document.documentElement, { childList: true });
  </script>`;

test('presentation pacing defaults on, outlines targets, and types one character per input', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#first' },
    { type: 'type', selector: '#field', text: 'abc', submit: true }
  ], presentationFixture, { useDefaultPacing: true });
  if (!run) return;
  const { panel, tab } = run;
  assert.equal(await panel.$eval('#pacing-enabled', field => field.checked), true);
  assert.equal(await panel.$eval('#pacing-seconds', field => field.valueAsNumber), 1.5);
  await run.press('run-start');
  await tab.waitForSelector('[data-playbook-highlight]');
  assert.deepEqual(await tab.$eval('[data-playbook-highlight]', element => {
    const style = getComputedStyle(element);
    return [style.position, style.outlineWidth, style.outlineColor, style.pointerEvents];
  }), ['fixed', '3px', 'rgb(249, 115, 22)', 'none']);
  await run.status('Finished');
  assert.equal(await tab.$('[data-playbook-highlight]'), null);
  const events = await tab.evaluate(() => window.events);
  assert.deepEqual(events.map(([type]) => type),
    ['shown', 'first', 'removed', 'shown', 'removed', 'input', 'input', 'input', 'change', 'enter']);
  assert.ok(events[1][1] - events[0][1] >= 550, 'the first outline stays visible for about 600 ms');
  assert.ok(events[3][1] - events[1][1] >= 1_450, 'the next step begins after the configured pause');
  assert.deepEqual(events.slice(-5).map(([type, , value]) => [type, value]),
    [['input', 'a'], ['input', 'ab'], ['input', 'abc'], ['change', 'abc'], ['enter', 'abc']]);
  assert.equal(await tab.$eval('#field', field => field.value), 'abc');
});

test('Orange highlight off in Options keeps the paced pause but draws no box', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#first' }], presentationFixture, { useDefaultPacing: true });
  if (!run) return;
  const { browser, panel, tab } = run;
  const options = await browser.newPage();
  await options.goto(new URL('options.html', panel.url()).href);
  await options.click('#orange-highlight');
  await panel.waitForFunction(async () => (await chrome.storage.local.get('orangeHighlight')).orangeHighlight === false,
    { polling: 100 });
  await options.close();
  await tab.bringToFront();
  const pressedAt = await tab.evaluate(() => performance.now());
  await run.press('run-start');
  await run.status('Finished');
  const events = await tab.evaluate(() => window.events);
  assert.deepEqual(events.map(([type]) => type), ['first']);
  assert.ok(events[0][1] - pressedAt >= 550, 'the click still waits for the 600 ms paced pause');
});

test('paced typing submits its own field after the page moves focus', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'type', selector: '#field', text: 'abc', submit: true }], () => `
    <form onsubmit="event.preventDefault(); document.body.dataset.submitted = this.elements.field.value">
      <input id="field" name="field" oninput="setTimeout(() => document.getElementById('other').focus(), 0)">
      <button type="submit">Submit</button>
    </form>
    <button id="other" onclick="document.body.dataset.other = 'clicked'">Unrelated action</button>
  `, { useDefaultPacing: true });
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.deepEqual(await run.tab.evaluate(() => [
    document.activeElement.id, document.body.dataset.submitted, document.body.dataset.other
  ]), ['other', 'abc', null]);
});

test('Stop cancels a presentation pause and removes an active highlight', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#first' },
    { type: 'click', selector: '#second' }
  ], presentationFixture, { useDefaultPacing: true });
  if (!run) return;
  const { tab } = run;
  await run.press('run-start');
  await tab.waitForFunction(() => window.events.some(([type]) => type === 'first'));
  await run.press('run-stop');
  await run.status('Stopped', 800);
  assert.deepEqual(await tab.evaluate(() => window.events.map(([type]) => type)), ['shown', 'first', 'removed']);
  await tab.evaluate(() => { window.events = []; });
  await run.press('run-start');
  await tab.waitForSelector('[data-playbook-highlight]');
  await run.press('run-stop');
  await run.status('Stopped', 800);
  assert.equal(await tab.$('[data-playbook-highlight]'), null);
  assert.deepEqual(await tab.evaluate(() => window.events.map(([type]) => type)), ['shown', 'removed']);
});

test('switching presentation pacing off persists and keeps immediate replay', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#first' },
    { type: 'type', selector: '#field', text: 'abc' }
  ], presentationFixture, { useDefaultPacing: true });
  if (!run) return;
  const { panel, tab } = run;
  await panel.evaluate(() => {
    const seconds = document.getElementById('pacing-seconds');
    seconds.value = '2.5';
    seconds.dispatchEvent(new Event('change'));
  });
  await panel.waitForFunction(async () => (await chrome.storage.local.get('presenterPacing')).presenterPacing?.seconds === 2.5);
  await run.press('pacing-enabled');
  await panel.waitForFunction(async () => (await chrome.storage.local.get('presenterPacing')).presenterPacing?.enabled === false);
  await panel.reload();
  await panel.waitForFunction(() => document.getElementById('pacing-seconds').disabled);
  assert.equal(await panel.$eval('#pacing-seconds', field => field.valueAsNumber), 2.5);
  await panel.waitForSelector('#run-agent option[value="fixture-agent"]');
  await panel.select('#run-agent', 'fixture-agent');
  await panel.select('#run-playbook', '0');
  await tab.bringToFront();
  await run.press('run-start');
  await run.status('Finished');
  const events = await tab.evaluate(() => window.events);
  assert.deepEqual(events.map(([type, , value]) => [type, value]),
    [['first', null], ['input', 'abc'], ['change', 'abc']]);
  assert.ok(events[1][1] - events[0][1] < 1_000);
});

test('opens a page that takes more than five seconds to respond', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'open', url: '/slow' },
    { type: 'click', selector: '#ready' }
  ], async url => {
    if (url !== '/slow') return '<p>Starting page</p>';
    await new Promise(resolve => setTimeout(resolve, 5_500));
    return '<button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>';
  });
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished', 10_000);
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Clicked');
});

test('clicks each target once across a navigation that takes 5.5 seconds', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#next' },
    { type: 'click', selector: '#ready' }
  ], async url => {
    if (url !== '/slow') {
      return '<a id="next" href="/slow" onclick="sessionStorage.first = Number(sessionStorage.first || 0) + 1">Next</a>';
    }
    await new Promise(resolve => setTimeout(resolve, 5_500));
    return '<button id="ready" onclick="sessionStorage.second = Number(sessionStorage.second || 0) + 1">Ready</button>';
  });
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished', 10_000);
  assert.equal(run.tab.url(), run.base + '/slow');
  assert.deepEqual(await run.tab.evaluate(() => [sessionStorage.first, sessionStorage.second]), ['1', '1']);
});

test('stops during a pending page load without delivering the next step', { timeout: 45_000 }, async t => {
  let requested;
  const requestStarted = new Promise(resolve => { requested = resolve; });
  let sendPage;
  const response = new Promise(resolve => { sendPage = resolve; });
  const html = '<button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>';
  t.after(() => sendPage(html));
  const run = await setupRunner(t, [
    { type: 'open', url: '/slow' },
    { type: 'click', selector: '#ready' }
  ], url => {
    if (url !== '/slow') return '<p>Starting page</p>';
    requested();
    return response;
  });
  if (!run) return;
  await run.press('run-start');
  await requestStarted;
  await run.press('run-stop');
  await run.status('Stopped', 1_500);
  sendPage(html);
  await run.tab.waitForSelector('#ready');
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Ready');
});

test('runs a saved playbook across two page loads in the originally active tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'open', url: '/form' },
    { type: 'type', target: 'Search terms', text: 'reports', submit: true },
    { type: 'wait_for', selector: 'output' },
    { type: 'click', text: 'Reports' },
    { type: 'key', keys: 'Control+Enter' },
    { type: 'scroll', direction: 'bottom' },
    { type: 'say', text: 'The report is ready' }
  ], url => {
    if (url === '/form') return '<form action="/result"><label>Search terms<input name="term"></label><button>Submit</button></form>';
    if (url === '/result?term=reports') return `
      <output>Found reports</output><button id="report">Reports</button><div style="height:2500px"></div>
      <script>
        report.addEventListener('focus', () => {
          const next = report.cloneNode(true);
          next.addEventListener('click', () => document.body.dataset.clicks = Number(document.body.dataset.clicks || 0) + 1);
          report.replaceWith(next);
        }, { once: true });
        document.addEventListener('keydown', event => {
          if (event.ctrlKey && event.key === 'Enter') document.body.dataset.shortcut = 'yes';
        });
      </script>`;
    return '<p>Starting page</p>';
  });
  if (!run) return;
  const { browser, panel, tab, base, press, status } = run;
  await chooseLocation(panel, 'meeting');
  assert.equal(await panel.$eval('#run-meeting', node => node.textContent), 'In the meeting, ask Mia to show it.');
  assert.equal(await panel.$eval('#run-actions', node => node.hidden), true);
  await chooseLocation(panel, 'local');
  const unrelated = await browser.newPage();
  await unrelated.goto(base + '/other');
  await tab.bringToFront();
  await press('run-start');
  await status('Finished');
  assert.equal(tab.url(), base + '/result?term=reports');
  assert.equal(unrelated.url(), base + '/other');
  assert.deepEqual(await tab.evaluate(() => [document.body.dataset.clicks, document.body.dataset.shortcut, scrollY > 0]),
    ['1', 'yes', true]);
  assert.equal(await panel.$eval('#run-say', node => node.textContent), 'The report is ready');
  assert.equal(await tab.evaluate(() => document.body.textContent.includes('The report is ready')), false);
});

const signInPage = url => url.split('?')[0] === '/signed-in'
  ? '<button id="continue-here" onclick="this.textContent = \'Clicked\'">Continue here</button>'
  : '<form action="/signed-in"><input type="password" required><button>Sign in</button></form>';

test('a click that scrolls before its page navigates still owns the navigation', { timeout: 45_000 }, async t => {
  const recording = await startLocalRecording(t, (request, response) => response.end(request.url === '/page-2'
    ? '<h1>Page 2</h1>'
    : `<a id="next" href="/page-2" onclick="event.preventDefault();
        setTimeout(() => { location.href = this.href; }, 1000)">next</a><div style="height: 3000px"></div>`));
  if (!recording) return;
  const { fixture, panel } = recording;
  // The page navigates a moment after the click; the user scrolls in between.
  await fixture.click('#next');
  await fixture.mouse.wheel({ deltaY: 900 });
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/page-2'), storedStep);
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  const result = await panel.evaluate(async () => {
    const { recording } = await chrome.storage.session.get('recording');
    const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
    return { types: recording.steps.map(step => step.type),
      asserted: recording.steps.find(step => step.type === 'click')?.assertedEvents?.map(event => new URL(event.url).pathname),
      opens: convertForReview(recording).steps.filter(step => step.type === 'open').map(step => new URL(step.url).pathname) };
  });
  assert.deepEqual(result.types.slice(-3), ['click', 'scroll', 'navigate']);
  assert.deepEqual(result.asserted, ['/page-2']);
  assert.deepEqual(result.opens, ['/']);
});

async function recordVaultLogin(t, enabled, { existing = false, newName = 'vault-login', host, allowedDomains = null } = {}) {
  const username = 'vault-fixture@example.test';
  const password = crypto.randomUUID();
  let successfulSignIns = 0;
  const recording = await startLocalRecording(t, (request, response) => {
    if (request.method === 'POST') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const fields = new URLSearchParams(body);
        if (fields.get('username') !== username || fields.get('password') !== password) {
          return response.writeHead(400).end('Sign-in failed');
        }
        successfulSignIns++;
        response.writeHead(303, { Location: '/signed-in' }).end();
      });
      return;
    }
    if (request.url === '/signed-in') return response.end('<h1>Signed in</h1>');
    const action = request.url === '/foreign-form' ? 'http://localhost:' + request.socket.localPort + '/signed-in' : '/signed-in';
    response.end(existing ? `<form name="login" id="login" action="/authenticate" method="post">
      <label for="username">Username</label><input type="text" name="username" id="username">
      <label for="password">Password</label><input type="password" name="password" id="password">
      <button class="radius" type="submit"><i>Login</i></button>
    </form>` : `<form method="post" action="${action}">
        <label>Username <input id="username" name="username" autocomplete="username"></label>
        <label>Password <input id="password" name="password" type="password" autocomplete="current-password"></label>
        <button>Sign in</button>
      </form>`);
  }, existing ? '/login' : '/sign-in', host);
  if (!recording) return;
  const { browser, fixture, panel, url } = recording;
  const options = await browser.newPage();
  await options.goto(new URL('options.html', panel.url()).href);
  const setOption = async value => {
    await options.waitForSelector('#remember-passwords:enabled', storedStep);
    if (await options.$eval('#remember-passwords', input => input.checked) !== value) {
      await options.$eval('#remember-passwords', input => input.click());
      await options.waitForFunction(async value => {
        const input = document.getElementById('remember-passwords');
        return !input.disabled && (await chrome.storage.local.get('rememberPasswords')).rememberPasswords === value;
      }, storedStep, value);
    }
  };
  await setOption(enabled);
  await panel.evaluate(() => chrome.storage.local.set({ presenterPacing: { enabled: false, seconds: 0 } }));
  if (existing) {
    await panel.evaluate((url, domains) => {
      const agent = { AgentConfigID: 'fixture-walkthrough', AgentName: 'Fixture walkthrough', Agent: {
        logins: ['login-test', 'same-host-login'].map(name => ({
          name, kind: 'password', allowed_domains: domains ?? [new URL(url).hostname], start_url: url
        })),
        playbooks: [{ name: 'login-test', description: '', steps: [
          { type: 'open', url }, { type: 'login', name: 'login-test' }
        ] }]
      } };
      globalThis.fetch = async (endpoint, request) => {
        if (endpoint !== 'https://api.meetstream.ai/api/v1/mia' || request.method !== 'GET') throw new Error('Unexpected fixture request');
        return Response.json({ agent_configs: [agent] });
      };
      return chrome.storage.local.set({ apiKey: 'fixture-key' });
    }, url, allowedDomains);
    await panel.waitForSelector('#agent option[value="fixture-walkthrough"]', storedStep);
    await launchWorker({ browser, panel }, () => {
      const executeScript = chrome.scripting.executeScript.bind(chrome.scripting);
      chrome.scripting.executeScript = options =>
        options.files?.includes('content.js') && options.target.documentIds
          ? new Promise(resolve => { globalThis.releaseRecorderAttachment = resolve; })
          : executeScript(options);
    });
  }
  await fixture.bringToFront();
  if (existing) await fixture.click('#username');
  else await fixture.focus('#username');
  await fixture.type('#username', username);
  if (existing) await fixture.click('#password');
  else await fixture.keyboard.press('Tab');
  await fixture.type('#password', password);
  await Promise.all([fixture.waitForNavigation(), fixture.click(existing ? 'button i' : 'button')]);
  assert.equal(successfulSignIns, 1);
  await panel.waitForFunction(async () => (await chrome.storage.session.get('recording')).recording.steps
    .some(step => step.type === 'navigate' && new URL(step.url).pathname === '/signed-in'), storedStep);
  if (existing) {
    assert.deepEqual(await panel.evaluate(async () => {
      const { recording, pendingCredential } = await chrome.storage.session.get(['recording', 'pendingCredential']);
      return { paired: pendingCredential?.paired, eligible: Boolean(pendingCredential?.vaultCapture),
        matchedField: pendingCredential?.field === recording.passwordFields?.[0] };
    }), { paired: true, eligible: true, matchedField: true });
  }
  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
  if (existing) await launchWorker({ browser, panel }, () => globalThis.releaseRecorderAttachment?.());
  await panelPress(panel, 'show-record');
  if (existing) {
    await panel.select('#agent', 'fixture-walkthrough');
    await panel.select('#login', 'login-test');
  } else {
    await panel.select('#login', '__new__');
    await panel.$eval('#new-login', (name, value) => {
      name.value = value;
      name.dispatchEvent(new Event('input', { bubbles: true }));
      name.dispatchEvent(new Event('change', { bubbles: true }));
    }, newName);
  }
  await panel.waitForSelector('#preview:enabled', storedStep);
  assert.deepEqual(await panel.$$eval('#steps strong', titles => titles.map(title => title.textContent)), ['Open page', 'Log in']);
  const preview = async status => {
    const previous = await browser.pages();
    await fixture.bringToFront();
    await panelPress(panel, 'preview');
    await waitPanelText(panel, '#preview-status', status);
    return (await browser.pages()).find(page => !previous.includes(page));
  };
  return { browser, panel, fixture, options, url, password, preview, setOption, signIns: () => successfulSignIns };
}

const passwordPause = 'Sign in on the page, then choose Continue';

test('a remembered existing login finishes a saved My Browser run and a Record preview', { timeout: 45_000 }, async t => {
  const run = await recordVaultLogin(t, true, { existing: true });
  if (!run) return;
  const { panel, fixture } = run;
  await panelPress(panel, 'show-run');
  await panel.select('#run-agent', 'fixture-walkthrough');
  await panel.select('#run-playbook', '0');
  await fixture.bringToFront();
  await panelPress(panel, 'run-start');
  await waitPanelText(panel, '#run-status', 'Finished');
  assert.equal(new URL(fixture.url()).pathname, '/signed-in');
  assert.equal(run.signIns(), 2);
  await panelPress(panel, 'show-record');
  const before = new Set(run.browser.targets());
  const destination = new URL('/signed-in', run.url).href;
  const signedIn = run.browser.waitForTarget(target => !before.has(target) && target.url() === destination);
  await fixture.bringToFront();
  await panelPress(panel, 'preview');
  const preview = await (await signedIn).page();
  await waitPanelText(panel, '#preview-status', 'Finished');
  assert.equal(new URL(preview.url()).pathname, '/signed-in');
  assert.equal(run.signIns(), 3);
});

test('a legacy remembered password migrates to its agent, stays with that agent, and follows current login sites',
  { timeout: 60_000 }, async t => {
    const run = await recordVaultLogin(t, true, { existing: true });
    if (!run) return;
    const { panel, fixture, password } = run;
    const vaultKeys = () => panel.evaluate(async () => Object.keys((await chrome.storage.local.get('passwordVault')).passwordVault ?? {}));
    await panel.waitForFunction(async () =>
      Boolean((await chrome.storage.local.get('passwordVault')).passwordVault?.['fixture-walkthrough:login-test']), storedStep);
    // Replace the scoped entry with one in the pre-migration format: keyed and authenticated by login name only.
    await panel.evaluate(async (password, host) => {
      const key = await new Promise((resolve, reject) => {
        const request = indexedDB.open('playbook-password-vault');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const read = db.transaction('keys', 'readonly').objectStore('keys').get('aes-gcm');
          read.onsuccess = () => { db.close(); resolve(read.result); };
          read.onerror = () => { db.close(); reject(read.error); };
        };
      });
      const iv = crypto.getRandomValues(new Uint8Array(12));
      // Saved before public suffixes were refused: workers.dev must never be used.
      const domains = [host, 'workers.dev'];
      const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
        additionalData: new TextEncoder().encode(JSON.stringify(['login-test', domains])) }, key,
      new TextEncoder().encode(JSON.stringify({ username: 'vault-fixture@example.test', password })));
      await chrome.storage.local.set({ passwordVault: { 'login-test': {
        iv: [...iv], ciphertext: [...new Uint8Array(ciphertext)], allowed_domains: domains } } });
    }, password, new URL(run.url).hostname);
    assert.deepEqual(await vaultKeys(), ['login-test']);

    await panelPress(panel, 'show-run');
    await panel.select('#run-agent', 'fixture-walkthrough');
    await panel.select('#run-playbook', '0');
    await fixture.bringToFront();
    await panelPress(panel, 'run-start');
    await waitPanelText(panel, '#run-status', 'Finished');
    assert.equal(run.signIns(), 2);
    assert.deepEqual(await vaultKeys(), ['fixture-walkthrough:login-test']);
    assert.deepEqual(await panel.evaluate(async () => {
      const { load } = await import(chrome.runtime.getURL('lib/vault.js'));
      return (await load('fixture-walkthrough', 'login-test'))?.allowed_domains;
    }), [new URL(run.url).hostname]);

    // Another agent with a login of the same name does not get this password.
    await fixture.goto(run.url);
    await fixture.bringToFront();
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'runner.start', agentId: 'other-agent',
      playbook: { name: 'other', description: '', steps: [{ type: 'login', name: 'login-test' }] } })), { ok: true });
    await waitPanelText(panel, '#run-status', 'No remembered password for login-test. ' + passwordPause);
    await panelPress(panel, 'run-stop');
    await waitPanelText(panel, '#run-status', 'Stopped');

    // The agent's login no longer allows this site: the saved sites alone do not authorize a fill.
    await panel.evaluate(url => {
      const agent = { AgentConfigID: 'fixture-walkthrough', AgentName: 'Fixture walkthrough', Agent: {
        logins: [{ name: 'login-test', kind: 'password', allowed_domains: ['elsewhere.test'], start_url: url }],
        playbooks: [{ name: 'login-test', description: '', steps: [{ type: 'open', url }, { type: 'login', name: 'login-test' }] }]
      } };
      globalThis.fetch = async () => Response.json({ agent_configs: [agent] });
    }, run.url);
    // No Refresh: Run and Preview read the agent's current logins themselves, not the panel's cached list.
    await fixture.bringToFront();
    await panelPress(panel, 'run-start');
    await waitPanelText(panel, '#run-status', "This page isn't on login-test's allowed sites. " + passwordPause);
    assert.equal(await fixture.$eval('#password', field => field.value.length), 0);
    await panelPress(panel, 'run-stop');
    await waitPanelText(panel, '#run-status', 'Stopped');
    await panelPress(panel, 'show-record');
    const preview = await run.preview("This page isn't on login-test's allowed sites. " + passwordPause);
    assert.equal(await preview.$eval('#password', field => field.value.length), 0);
    assert.equal(run.signIns(), 2);
  });

test('a remembered password is not filled on a plain HTTP page', { timeout: 45_000 }, async t => {
  const run = await recordVaultLogin(t, true, { host: 'vault.test' });
  if (!run) return;
  const { panel } = run;
  await panel.waitForFunction(async () => Boolean((await chrome.storage.local.get('passwordVault')).passwordVault?.['*:vault-login']),
    storedStep);
  const preview = await run.preview('Remembered passwords are only used on HTTPS pages. ' + passwordPause);
  assert.equal(new URL(preview.url()).hostname, 'vault.test');
  assert.equal(await preview.$eval('#password', field => field.value.length), 0);
  assert.equal(await preview.$eval('#username', field => field.value.length), 0);
  assert.equal(run.signIns(), 1);
});

test('remembered passwords default off and recording leaves preview sign-in manual', { timeout: 45_000 }, async t => {
  const run = await recordVaultLogin(t, false);
  if (!run) return;
  const preview = await run.preview(passwordPause);
  assert.equal(await preview.$eval('#password', field => field.value.length), 0);
  assert.equal(run.signIns(), 1);
  assert.equal(await run.panel.$eval('#remember-login-status', status => status.hidden), true);
  assert.deepEqual(await run.panel.evaluate(() => chrome.storage.local.get(['rememberPasswords', 'passwordVault'])),
    { rememberPasswords: false });
});

test('a login whose allowed sites include a shared suffix is not remembered', { timeout: 45_000 }, async t => {
  const run = await recordVaultLogin(t, true, { existing: true, allowedDomains: ['com', '127.0.0.1'] });
  if (!run) return;
  const { panel } = run;
  await waitPanelText(panel, '#remember-login-status', 'Password not remembered. The login’s allowed sites include com, ' +
    'which unrelated sites share. Use the site’s own domain, such as app.example.com.');
  assert.deepEqual(await panel.evaluate(async () => (await chrome.storage.local.get('passwordVault')).passwordVault ?? {}), {});
});

test('a new login name with spaces is normalized and expired captures show a reason', { timeout: 45_000 }, async t => {
  const run = await recordVaultLogin(t, true, { newName: 'free password' });
  if (!run) return;
  const { panel } = run;
  await waitPanelText(panel, '#new-login-preview', 'Saved as: free-password');
  assert.equal(await panel.$eval('#new-login-preview', preview => preview.hidden), false);
  assert.equal(await panel.$eval('#steps li:last-child input', name => name.value), 'free-password');
  await waitPanelText(panel, '#remember-login-status', 'Password remembered in this browser.');
  assert.deepEqual(await panel.evaluate(async () => Object.keys((await chrome.storage.local.get('passwordVault')).passwordVault)),
    ['*:free-password']);
  assert.equal(new URL((await run.preview('Finished')).url()).pathname, '/signed-in');

  await panel.evaluate(async () => {
    const { pendingCredential } = await chrome.storage.session.get('pendingCredential');
    await chrome.storage.session.set({ pendingCredential: { ...pendingCredential, expiresAt: Date.now() - 1 } });
  });
  await panel.$eval('#new-login', name => {
    name.value = 'Another Login';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    name.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitPanelText(panel, '#remember-login-status',
    'Password not remembered. The captured password expired after 10 minutes. Record the sign-in again.');
  assert.equal(await panel.$eval('#remember-login-status', status => status.hidden), false);
  assert.deepEqual(await panel.evaluate(async () => Object.keys((await chrome.storage.local.get('passwordVault')).passwordVault)),
    ['*:free-password']);
});

test('a recorded password is encrypted, fills only allowed sites, stays out of agent saves, and clears on opt-out',
  { timeout: 45_000 }, async t => {
    const run = await recordVaultLogin(t, true, { newName: 'Vault Login' });
    if (!run) return;
    const { panel, fixture, password, url } = run;
    await panel.waitForFunction(async () => Boolean((await chrome.storage.local.get('passwordVault')).passwordVault?.['*:vault-login']),
      storedStep);
    const encrypted = await panel.evaluate(async password => {
      const stored = await chrome.storage.local.get(null);
      const entry = stored.passwordVault['*:vault-login'];
      const key = await new Promise((resolve, reject) => {
        const request = indexedDB.open('playbook-password-vault');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction('keys', 'readonly');
          const key = transaction.objectStore('keys').get('aes-gcm');
          transaction.oncomplete = () => { db.close(); resolve(key.result); };
          transaction.onabort = () => { db.close(); reject(transaction.error); };
        };
      });
      return { plaintext: JSON.stringify(stored).includes(password), ivLength: entry.iv.length,
        encrypted: entry.ciphertext.length > 0, domains: entry.allowed_domains,
        extractable: key.extractable, algorithm: key.algorithm.name };
    }, password);
    assert.deepEqual(encrypted, { plaintext: false, ivLength: 12, encrypted: true, domains: ['127.0.0.1'],
      extractable: false, algorithm: 'AES-GCM' });

    const preview = await run.preview('Finished');
    assert.equal(new URL(preview.url()).pathname, '/signed-in');
    assert.equal(run.signIns(), 2);

    await panel.evaluate(() => {
      const agents = [{ AgentConfigID: 'vault-template', AgentName: 'Fixture', Mode: 'pipeline',
        Model: { provider: 'openai', model: 'fixture' }, Agent: {} }];
      window.fixtureWrites = [];
      globalThis.fetch = async (url, request) => {
        if (url !== 'https://api.meetstream.ai/api/v1/mia') throw new Error('Unexpected fixture request');
        if (request.method === 'GET') return Response.json({ agent_configs: agents });
        if (request.method !== 'POST') throw new Error('Unexpected fixture method');
        const payload = JSON.parse(request.body);
        window.fixtureWrites.push(payload);
        agents.push({ AgentConfigID: 'vault-created', AgentName: payload.agent_name, Agent: payload.agent });
        return Response.json({ agent_config_id: 'vault-created' });
      };
      return chrome.storage.local.set({ apiKey: 'fixture-key' });
    });
    await panel.waitForSelector('#agent option[value="vault-template"]', storedStep);
    await panel.select('#agent', 'vault-template');
    await panel.type('#name', 'vault-playbook');
    await panel.bringToFront();
    await panelPress(panel, 'save');
    await panel.waitForSelector('#confirm[open]', storedStep);
    await panel.click('#confirm-action');
    await panel.waitForFunction(() => ['error', 'success'].includes(document.getElementById('save-status').dataset.state),
      storedStep);
    const saveStatus = await panel.$eval('#save-status', status => status.textContent);
    assert.match(saveStatus, /^Playbook saved and verified on /);
    assert.equal(await panel.evaluate(() => window.fixtureWrites.length), 1);
    assert.deepEqual(await panel.evaluate(() => {
      const { agent } = window.fixtureWrites[0];
      return [agent.logins[0].name, agent.playbooks[0].steps.find(step => step.type === 'login').name];
    }), ['vault-login', 'vault-login']);
    assert.equal(await panel.evaluate(async password => {
      const { recording } = await chrome.storage.session.get('recording');
      const { convertForReview } = await import(chrome.runtime.getURL('lib/review.js'));
      const exportData = convertForReview(recording, 'vault-login');
      return JSON.stringify({ writes: window.fixtureWrites, recording, exportData }).includes(password);
    }, password), false);

    await panelPress(panel, 'show-run');
    const mismatch = new URL(url);
    mismatch.hostname = 'localhost';
    for (const [page, login, reason] of [
      [url, 'unknown-login', 'No remembered password for unknown-login. '],
      [mismatch.href, 'vault-login', "This page isn't on vault-login's allowed sites. "],
      [new URL('/foreign-form', url).href, 'vault-login', "The sign-in form couldn't be filled safely. "]
    ]) {
      await fixture.goto(page);
      await fixture.bringToFront();
      assert.deepEqual(await panel.evaluate((name, host) => chrome.runtime.sendMessage({
        kind: 'runner.start', agentId: 'vault-created', logins: [{ name: 'vault-login', allowed_domains: [host] }],
        playbook: { name: 'manual-sign-in', description: '', steps: [{ type: 'login', name }] }
      }), login, new URL(url).hostname), { ok: true });
      await waitPanelText(panel, '#run-status', reason + passwordPause);
      assert.equal(await fixture.$eval('#password', field => field.value.length), 0);
      assert.equal(await fixture.$eval('#username', field => field.value.length), 0);
      await panelPress(panel, 'run-stop');
      await waitPanelText(panel, '#run-status', 'Stopped');
    }
    assert.equal(run.signIns(), 2);

    await run.setOption(false);
    assert.deepEqual(await panel.evaluate(async () => ({
      stored: await chrome.storage.local.get(['rememberPasswords', 'passwordVault']),
      keyExists: (await indexedDB.databases()).some(db => db.name === 'playbook-password-vault')
    })), { stored: { rememberPasswords: false }, keyExists: false });
    await panelPress(panel, 'show-record');
    const manual = await run.preview(passwordPause);
    assert.equal(await manual.$eval('#password', field => field.value.length), 0);
    assert.equal(run.signIns(), 2);
  });

test('pauses on a sign-in page and continues after the user signs in', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#continue-here' }
  ], signInPage);
  if (!run) return;
  const { panel, tab, press, status } = run;
  await press('run-start');
  await status('Sign in on the page, then choose Continue');
  assert.equal(await tab.$eval('input[type=password]', input => input.value), '');
  assert.equal(await panel.$eval('#run-continue', node => node.hidden), false);
  await tab.type('input[type=password]', 'fixture-only');
  await Promise.all([tab.waitForNavigation(), tab.click('button')]);
  await press('run-continue');
  await status('Finished');
  assert.equal(await tab.$eval('#continue-here', node => node.textContent), 'Clicked');
});

test('continues a Record preview after its final sign-in step pauses', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'open', url: '/' }], signInPage);
  if (!run) return;
  const { browser, panel, tab, base, press } = run;
  await press('show-record');
  await panel.evaluate(base => chrome.storage.session.set({
    recording: {
      id: 'preview-sign-in', active: false, steps: [
        { type: 'navigate', url: base + '/' },
        { type: 'change', selectors: [['aria/Username']], value: 'offline@example.test' },
        { type: 'change', selectors: [['aria/Password']], value: '' },
        { type: 'click', selectors: [['aria/Sign in']] }
      ]
    }
  }), base);
  await panel.waitForSelector('#login option[value="__new__"]', storedStep);
  await panel.select('#login', '__new__');
  await panel.waitForSelector('#preview:enabled', storedStep);
  assert.deepEqual(await panel.$$eval('#steps strong', titles => titles.map(title => title.textContent)),
    ['Open page', 'Log in']);
  assert.equal(await panel.$eval('#preview-continue', button => button.hidden), true);
  const previous = await browser.pages();
  await tab.bringToFront();
  await press('preview');
  await waitPanelText(panel, '#preview-status', 'Sign in on the page, then choose Continue');
  await panel.waitForSelector('#preview-continue:enabled', { ...storedStep, visible: true });
  const preview = (await browser.pages()).find(page => !previous.includes(page));
  await preview.type('input[type=password]', 'fixture-only');
  await Promise.all([preview.waitForNavigation(), preview.click('button')]);
  await press('preview-continue');
  await waitPanelText(panel, '#preview-status', 'Finished');
  assert.equal(await panel.$eval('#preview-continue', button => button.hidden), true);
});

test('stops a paused walkthrough after address-bar navigation in the replay tab', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#continue-here' }
  ], url => url === '/elsewhere'
    ? '<button id="continue-here">Unrelated page</button>' : '<input type="password">');
  if (!run) return;
  await run.press('run-start');
  await run.status('Sign in on the page, then choose Continue');
  const session = await run.tab.createCDPSession();
  await session.send('Page.navigate', { url: run.base + '/elsewhere', transitionType: 'typed' });
  await run.tab.waitForSelector('#continue-here');
  await run.status('Stopped: the tab was navigated away during the walkthrough.');
  assert.deepEqual(await run.message('runner.continue'), { error: 'No sign-in step is waiting.' });
});

test('same-document Back stops a running walkthrough', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'wait_for', selector: '#missing' }], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  const timeOrigin = await run.tab.evaluate(() => {
    history.pushState({}, '', '?step=next');
    return performance.timeOrigin;
  });
  await run.press('run-start');
  await run.status('Step 1 of 1: Wait for #missing');
  await run.tab.goBack({ timeout: 5_000 });
  assert.equal(await run.tab.evaluate(() => performance.timeOrigin), timeOrigin);
  await run.status('Stopped: the tab was navigated away during the walkthrough.');
});

test('Back while a click step is still looking for its target stops the walkthrough', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#missing' }], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  await run.tab.evaluate(() => history.pushState({}, '', '?step=next'));
  await run.press('run-start');
  await run.status('Step 1 of 1: Click #missing');
  await settleMeet(500);
  await run.tab.goBack({ timeout: 5_000 });
  await run.status('Stopped: the tab was navigated away during the walkthrough.');
});

test('Back during an undelivered click attempt stops the walkthrough', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#missing' }], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  await run.tab.evaluate(() => history.pushState({}, '', '?step=next'));
  // Hold each page attempt so the Back lands while one is in flight, as it can by chance on a slow machine.
  await launchWorker(run, () => {
    const inject = chrome.scripting.executeScript.bind(chrome.scripting);
    globalThis.attemptInFlight = false;
    chrome.scripting.executeScript = async options => {
      if (options.func?.name !== 'actOnPage') return inject(options);
      globalThis.attemptInFlight = true;
      await new Promise(resolve => setTimeout(resolve, 400));
      try { return await inject(options); } finally { globalThis.attemptInFlight = false; }
    };
  });
  await run.press('run-start');
  await run.status('Step 1 of 1: Click #missing');
  for (let tries = 0; !await launchWorker(run, () => globalThis.attemptInFlight); tries++) {
    assert.ok(tries < 100, 'No click attempt started.');
    await settleMeet(20);
  }
  await run.tab.goBack({ timeout: 5_000 });
  await run.status('Stopped: the tab was navigated away during the walkthrough.');
});

test('a replayed click whose page calls history.back() keeps the walkthrough running', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#forward' },
    { type: 'click', selector: '#back' },
    { type: 'click', selector: '#done' }
  ], url => url.startsWith('/second')
    ? '<button id="back" onclick="history.back()">Back</button>'
    : '<a id="forward" href="/second">Forward</a><button id="done" onclick="document.title = \'done\'">Done</button>');
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.equal(new URL(run.tab.url()).pathname, '/');
  assert.equal(await run.tab.title(), 'done');
});

test('allows a replay click to navigate with pushState and continue', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'click', selector: '#next' },
    { type: 'click', selector: '#ready' }
  ], () => `
    <button id="next" onclick="history.pushState({}, '', '?step=next'); document.querySelector('#ready').hidden = false">Next</button>
    <button hidden id="ready" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">Ready</button>`);
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.equal(new URL(run.tab.url()).search, '?step=next');
  assert.equal(await clickCount(run), 1);
});

test('waits for a late sign-in form and continues after the user signs in', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'open', url: '/sign-in' },
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#continue-here' }
  ], url => {
    if (url.split('?')[0] === '/signed-in') {
      return '<button id="continue-here" onclick="this.textContent = \'Clicked\'">Continue here</button>';
    }
    if (url !== '/sign-in') return '<p>Starting page</p>';
    return `
      <p>Loading sign-in</p>
      <template id="sign-in">
        <form action="/signed-in"><input type="password" required><button>Sign in</button></form>
      </template>
      <script>
        setTimeout(() => document.body.append(document.querySelector('template').content.cloneNode(true)), 1000);
      </script>`;
  });
  if (!run) return;
  const { tab, press, status } = run;
  await press('run-start');
  await status('Sign in on the page, then choose Continue');
  await tab.type('input[type=password]', 'fixture-only');
  await Promise.all([tab.waitForNavigation(), tab.click('button')]);
  await press('run-continue');
  await status('Finished');
  assert.equal(await tab.$eval('#continue-here', node => node.textContent), 'Clicked');
});

test('pauses for sign-in when a form takes six seconds to appear', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'open', url: '/sign-in' },
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#continue-here' }
  ], url => {
    if (url.split('?')[0] === '/signed-in') {
      return '<button id="continue-here" onclick="this.textContent = \'Clicked\'">Continue here</button>';
    }
    if (url !== '/sign-in') return '<p>Starting page</p>';
    return `
      <template><form action="/signed-in"><input type="password" required><button>Sign in</button></form></template>
      <script>setTimeout(() => document.body.append(document.querySelector('template').content.cloneNode(true)), 6000);</script>`;
  });
  if (!run) return;
  await run.press('run-start');
  await run.status('Sign in on the page, then choose Continue', 8_000);
  await run.tab.waitForSelector('input[type=password]');
  await run.tab.type('input[type=password]', 'fixture-only');
  await Promise.all([run.tab.waitForNavigation(), run.tab.click('button')]);
  await run.press('run-continue');
  await run.status('Finished');
  assert.equal(await run.tab.$eval('#continue-here', node => node.textContent), 'Clicked');
});

test('clicks a checkbox addressed by its accessible name once', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', text: 'Alerts' }], () => `
    <input type="checkbox" aria-label="  ALERTS  " onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">`);
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.deepEqual(await run.tab.$eval('input', field => [field.checked, field.dataset.clicks]), [true, '1']);
});

test('waits for a disabled checkbox by accessible name and clicks it once enabled', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'wait_for', text: 'Alerts', timeout_ms: 1_000 },
    { type: 'click', text: 'Alerts' }
  ], () => `
    <input type="checkbox" disabled aria-label="  ALERTS  " onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">`);
  if (!run) return;
  await run.press('run-start');
  await run.status('Step 2 of 2: Click Alerts');
  assert.equal(await run.tab.$eval('input', field => field.checked), false);
  await run.tab.$eval('input', field => { field.disabled = false; });
  await run.status('Finished');
  assert.deepEqual(await run.tab.$eval('input', field => [field.checked, field.dataset.clicks]), [true, '1']);
});

test('clicks the first visible text match when an earlier one is hidden', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', text: 'Ready' }], () => `
    <button id="hidden" hidden onclick="this.dataset.clicks = 1">Ready</button>
    <button id="ready" onclick="this.dataset.clicks = Number(this.dataset.clicks || 0) + 1">Ready</button>
    <button id="later" onclick="this.dataset.clicks = 1">Ready</button>`);
  if (!run) return;
  await run.press('run-start');
  await run.status('Finished');
  assert.equal(await clickCount(run), 1);
  assert.equal(await clickCount(run, '#hidden'), 0);
  assert.equal(await clickCount(run, '#later'), 0);
});

test('continues promptly past a login step when its next target is visible', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#ready' }
  ], () => '<input type="password" hidden><button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>');
  if (!run) return;
  const started = Date.now();
  await run.press('run-start');
  await run.status('Finished');
  assert.ok(Date.now() - started < 4_000, 'The visible next target should bypass the five-second login timeout.');
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Clicked');
});

test('stops a playbook waiting for sign-in without delivering its next click', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'login', name: 'fixture-login' },
    { type: 'click', selector: '#ready' }
  ], () => '<button id="ready" hidden onclick="this.textContent = \'Clicked\'">Ready</button>');
  if (!run) return;
  await run.press('run-start');
  await run.status('Step 1 of 2: Log in to fixture-login');
  assert.deepEqual(await run.message('runner.start'), { error: 'Stop the current run first.' });
  assert.deepEqual(await run.message('recorder.start'), { error: 'Stop the current run first.' });
  await run.press('run-stop');
  await run.status('Stopped');
  await run.tab.$eval('#ready', node => { node.hidden = false; });
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Ready');
});

test('names the failed runner step and does not run following steps', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [
    { type: 'wait_for', selector: '#missing', timeout_ms: 200 },
    { type: 'say', text: 'Must not run' }
  ], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  await run.press('run-start');
  await run.status('Step 1 of 2: Wait for #missing — Could not find the element "#missing" on this page after 0.2 seconds.');
  assert.equal(await run.panel.$eval('#run-say', node => node.textContent), '');
});

test('explains a timeout on a target that exists but stays hidden', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'wait_for', text: 'Webcasts', timeout_ms: 200 }],
    () => '<nav><div style="display:none"><a href="/webcasts">Webcasts</a></div></nav>');
  if (!run) return;
  await run.press('run-start');
  await run.status('Found "Webcasts", but it stayed hidden. It may only appear after a hover');
});

test('clicks a target inside a cross-origin embedded frame', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', text: 'Play video' }], url => url === '/frame'
    ? '<button onclick="document.body.dataset.played = \'yes\'">Play video</button>'
    : `<iframe id="player" width="300" height="100"></iframe>
       <script>document.getElementById('player').src = location.origin.replace('127.0.0.1', 'localhost') + '/frame';</script>`);
  if (!run) return;
  await run.tab.waitForFunction(() => document.getElementById('player').contentWindow !== null);
  await run.press('run-start');
  await run.status('Finished');
  const frame = run.tab.frames().find(item => item.url().endsWith('/frame'));
  assert.ok(frame && new URL(frame.url()).hostname === 'localhost');
  assert.equal(await frame.evaluate(() => document.body.dataset.played), 'yes');
});

test('reports which step stopped when the replay tab closes', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'wait_for', selector: '#missing' }], () => '<p>Fixture is ready.</p>');
  if (!run) return;
  await run.press('run-start');
  await run.status('Step 1 of 1: Wait for #missing');
  await run.tab.close();
  await run.status('Step 1 of 1: Wait for #missing — The replay tab closed.');
});

test('refuses to run while the recorder is active', { timeout: 45_000 }, async t => {
  const run = await setupRunner(t, [{ type: 'click', selector: '#ready' }],
    () => '<button id="ready" onclick="this.textContent = \'Clicked\'">Ready</button>');
  if (!run) return;
  assert.deepEqual(await run.message('recorder.start'), { ok: true });
  assert.deepEqual(await run.message('runner.start'), { error: 'Stop the current recording first.' });
  assert.equal(await run.tab.$eval('#ready', node => node.textContent), 'Ready');
  assert.deepEqual(await run.message('recorder.stop'), { ok: true });
});

test('adds a saved playbook to the Run picker without a manual refresh', { timeout: 45_000 }, async t => {
  const loaded = await launchExtension(t);
  if (!loaded) return;
  const { browser, extensionId } = loaded;
  const panel = await browser.newPage();
  await panel.evaluateOnNewDocument(() => {
    const agent = { AgentConfigID: 'save-fixture', AgentName: 'Save fixture', UpdatedAt: 'initial',
      Agent: { playbooks: [{ name: 'existing', description: '', steps: [{ type: 'say', text: 'Existing' }] }] } };
    globalThis.fetch = async (url, request) => {
      if (url !== 'https://api.meetstream.ai/api/v1/mia') throw new Error('Unexpected fixture request.');
      if (request.method === 'GET') return Response.json({ agent_configs: [agent] });
      const body = JSON.parse(request.body);
      if (request.method !== 'PUT' || body.agent_config_id !== agent.AgentConfigID) {
        throw new Error('Unexpected fixture write.');
      }
      agent.Agent = body.agent;
      agent.UpdatedAt = 'saved';
      return new Response(null, { status: 200 });
    };
  });
  await panel.goto(`chrome-extension://${extensionId}/panel.html`);
  await panel.evaluate(async () => {
    await chrome.storage.session.set({ recording: { id: 'save-recording', active: false, title: 'Save fixture',
      steps: [{ type: 'navigate', url: 'https://example.test/' }] } });
    await chrome.storage.local.set({ apiKey: 'save-fixture-key' });
  });
  await panel.reload();
  await panel.waitForSelector('#run-agent option[value="save-fixture"]', storedStep);
  await panel.select('#run-agent', 'save-fixture');
  await panel.select('#run-playbook', '0');
  await panel.click('#show-record');
  await panel.select('#destination', 'existing');
  await panel.select('#agent', 'save-fixture');
  await panel.type('#name', 'new-demo');
  await panel.waitForSelector('#save:enabled', { ...storedStep, visible: true });
  await panel.$eval('#save', button => button.click());
  await panel.waitForSelector('#confirm[open]', storedStep);
  await panel.click('#confirm-action');
  await waitPanelText(panel, '#save-status', 'Playbook saved and verified.');
  await panel.click('#show-run');
  await panel.waitForFunction(() => [...document.querySelector('#run-playbook').options]
    .some(option => option.textContent === 'new-demo'), storedStep);
  assert.equal(await panel.$eval('#run-playbook', picker => picker.selectedOptions[0].textContent), 'existing');
});

test('password-typed fields are tagged so a second sign-in on a field named code blocks the handoff', { timeout: 45_000 }, async t => {
  const run = await startLocalRecording(t, (_request, response) => response.end(`
    <form>
      <input id="user" type="email" aria-label="Email">
      <input id="password" type="password">
      <input id="otp" type="text" name="otp">
      <input id="code" type="password" name="code">
      <button type="button">Sign in</button>
    </form>`));
  if (!run) return;
  const { panel, fixture } = run;
  const password = 'local-fixture-password';
  async function stopAndInspect() {
    assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.stop' })), { ok: true });
    return panel.evaluate(async () => {
      const { credentialKey, singleSignIn } = await import(chrome.runtime.getURL('lib/logins.js'));
      const values = await chrome.storage.session.get(['recording', credentialKey]);
      const fields = values.recording.passwordFields ?? [];
      return { single: singleSignIn(values.recording), fields: fields.length, distinct: new Set(fields).size,
        matches: values[credentialKey]?.field === fields[0] };
    });
  }

  await fixture.type('#user', 'fixture@example.test');
  await fixture.type('#password', password);
  await fixture.type('#otp', '123456');
  await fixture.click('button');
  assert.deepEqual(await stopAndInspect(), { single: true, fields: 1, distinct: 1, matches: true });

  assert.deepEqual(await panel.evaluate(() => chrome.runtime.sendMessage({ kind: 'recorder.start' })), { ok: true });
  await fixture.$eval('form', form => form.reset());
  await fixture.type('#user', 'fixture@example.test');
  await fixture.type('#password', password);
  await fixture.type('#code', 'second-account-password');
  await fixture.click('button');
  assert.deepEqual(await stopAndInspect(), { single: false, fields: 2, distinct: 2, matches: true });
});
