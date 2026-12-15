import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { healStep } from '../extension/lib/ai-fallback.js';
import { setAgentRunMode } from '../extension/lib/save-browser.js';
import { findTestChrome } from './helpers/chrome.js';

const fixtureKey = 'assistant-test-key';
const meeting = 'https://meet.google.com/abc-defg-hij';
const missingClick = { type: 'click', text: 'Original button' };
const playbook = { name: 'fixture', description: 'Fixture', steps: [missingClick] };
const failure = 'Step 1 of 1: Click Original button — Could not find "Original button" on this page after 15 seconds. The page may have changed; edit or re-record this step.';
const response = (index, confidence = 0.9) => ({
  stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ index, confidence, reason: 'Fixture match' }) }]
});
const promptData = body => JSON.parse(body.messages[0].content.split('\n').at(-1));
const providerFixtures = {
  anthropic: { url: 'https://api.anthropic.com/v1/messages', auth: 'x-api-key', model: 'claude-opus-5-5',
    refusal: { stop_reason: 'refusal' } },
  openai: { url: 'https://api.openai.com/v1/chat/completions', auth: 'Authorization', model: 'gpt-6.2-sol',
    refusal: { choices: [{ message: { refusal: 'Fixture refusal' } }] } },
  google: { url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
    auth: 'x-goog-api-key', model: 'gemini-3.8-flash', refusal: { promptFeedback: { blockReason: 'SAFETY' } } },
  xai: { url: 'https://api.x.ai/v1/chat/completions', auth: 'Authorization', model: 'grok-4.7',
    refusal: { choices: [{ finish_reason: 'content_filter' }] } }
};

function providerResponse(provider, text) {
  if (provider === 'anthropic') return { stop_reason: 'end_turn', content: [{ type: 'text', text }] };
  if (provider === 'google') return { candidates: [{ content: { parts: [{ text }] } }] };
  return { choices: [{ message: { content: text } }] };
}

for (const [provider, { url, auth, model, refusal }] of Object.entries(providerFixtures)) {
  test(`${provider} uses its own endpoint, structured response, and header-only authentication`, async () => {
    const choice = { index: 0, confidence: 0.8, reason: 'Fixture target' };
    const input = { provider, step: missingClick, candidates: [{ tag: 'button', text: 'Fixture target' }],
      page: { title: 'Fixture', url: 'https://example.test/' }, apiKey: fixtureKey };
    const calls = [];
    assert.deepEqual(await healStep({ ...input, fetchImpl: async (...args) => {
      calls.push(args);
      return Response.json(providerResponse(provider, JSON.stringify(choice)));
    } }), choice);
    assert.equal(calls.length, 1);
    const [[actualUrl, request]] = calls;
    assert.equal(actualUrl, url);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers[auth], auth === 'Authorization' ? `Bearer ${fixtureKey}` : fixtureKey);
    assert.deepEqual(Object.entries(request.headers).filter(([, value]) => value.includes(fixtureKey)).map(([name]) => name), [auth]);
    assert.equal(request.body.includes(fixtureKey), false);
    const body = JSON.parse(request.body);
    if (provider === 'google') {
      assert.equal(body.generationConfig.responseMimeType, 'application/json');
      assert.deepEqual(body.generationConfig.responseJsonSchema.required, ['index', 'confidence', 'reason']);
      assert.equal(body.generationConfig.responseJsonSchema.additionalProperties, false);
      assert.equal(Object.hasOwn(body.generationConfig, 'responseSchema'), false);
    } else {
      assert.equal(body.model, model);
      const format = body.response_format ?? body.output_config.format;
      assert.equal(format.type, 'json_schema');
      if (provider !== 'anthropic') assert.equal(format.json_schema.strict, true);
    }
    // Thinking counts against the cap, so each provider gets 8000 tokens and low thinking where supported.
    const limits = {
      anthropic: () => [body.max_tokens, body.output_config.effort], openai: () => [body.max_completion_tokens, body.reasoning_effort],
      google: () => [body.generationConfig.maxOutputTokens, body.generationConfig.thinkingConfig?.thinkingLevel],
      xai: () => [body.max_tokens, body.reasoning_effort]
    };
    assert.deepEqual(limits[provider](), [8000, provider === 'xai' ? undefined : 'low']);
    const truncated = { anthropic: { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"index":' }] },
      google: { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ thought: true, text: 'thinking' }] } }] },
      openai: { choices: [{ finish_reason: 'length', message: { content: '' } }] },
      xai: { choices: [{ finish_reason: 'length', message: { content: '{"index":' } }] } }[provider];
    assert.deepEqual(await healStep({ ...input, fetchImpl: async () => Response.json(truncated) }),
      { error: `invalid response (finish reason ${truncated.stop_reason ?? truncated.candidates?.[0].finishReason ?? 'length'})` });
    assert.deepEqual(await healStep({ ...input, fetchImpl: async () => Response.json(refusal) }), { error: 'refused' });
    if (provider === 'google') {
      assert.deepEqual(await healStep({ ...input, fetchImpl: async () =>
        Response.json({ candidates: [{ finishReason: 'SAFETY' }] }) }), { error: 'refused' });
    }
    let unexpectedCalls = 0;
    assert.deepEqual(await healStep({ ...input, model: 'invalid/model?key=fixture', fetchImpl: async () => {
      unexpectedCalls++;
    } }), { error: 'invalid AI model' });
    assert.equal(unexpectedCalls, 0);
  });
}

test('Claude request retries an unsupported fallbacks parameter once and shares target metadata only', async () => {
  const calls = [];
  const step = { type: 'type', selector: '#filter[value="secret-value"]', text: 'private-typing', description: 'Filter items' };
  const candidates = [
    { tag: 'input', type: 'password', name: 'excluded-password', value: 'private-password' },
    { tag: 'a', text: 'Lookup ' + fixtureKey, href: '/lookup?secret=private-query', value: 'private-value' }
  ];
  const result = await healStep({ step, candidates, page: { title: 'Fixture', url: 'https://example.test/page?a=private-query#private-fragment' },
    apiKey: fixtureKey, model: 'claude-opus-5-5', fetchImpl: async (url, request) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      calls.push(request);
      return calls.length === 1 ? Response.json({ error: { message: 'fallbacks is unsupported' } }, { status: 400 })
        : Response.json(response(1));
    } });
  assert.deepEqual(result, { index: 1, confidence: 0.9, reason: 'Fixture match' });
  assert.equal(calls.length, 2);
  const bodies = calls.map(call => JSON.parse(call.body));
  assert.equal(bodies[0].fallbacks, 'default');
  assert.equal(bodies[0].max_tokens, 8000);
  assert.equal(bodies[0].output_config.effort, 'low');
  assert.equal(bodies[0].model, 'claude-opus-5-5');
  assert.equal(bodies[0].output_config.format.type, 'json_schema');
  assert.equal(Object.hasOwn(bodies[0], 'thinking'), false);
  const { fallbacks: _fallbacks, ...withoutFallbacks } = bodies[0];
  assert.deepEqual(bodies[1], withoutFallbacks);
  assert.equal(Object.hasOwn(bodies[1], 'fallbacks'), false);
  assert.equal(calls[0].headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.equal(Object.hasOwn(calls[1].headers, 'anthropic-beta'), false);
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['x-api-key'], fixtureKey);
    assert.equal(call.headers['anthropic-version'], '2026-10-21');
    assert.equal(Object.hasOwn(call.headers, 'anthropic-dangerous-direct-browser-access'), false);
    assert.doesNotMatch(call.body, /assistant-test-key|private-|secret-value|excluded-password/);
  }
  const data = promptData(bodies[0]);
  assert.equal(data.page.url, 'https://example.test/page');
  assert.deepEqual(data.candidates, [{ index: 1, tag: 'a', text: 'Lookup [redacted]', href: '/lookup' }]);
});

async function launchFixture(t) {
  const chrome = await findTestChrome(t);
  if (!chrome) return;
  const extension = fileURLToPath(new URL('../extension/', import.meta.url));
  const { puppeteer, executablePath, branded } = chrome;
  const browser = await puppeteer.launch({
    executablePath, headless: true, pipe: true, timeout: 15_000, enableExtensions: true,
    args: [`--host-resolver-rules=${Object.values(providerFixtures).map(({ url }) =>
      `MAP ${new URL(url).hostname} ~NOTFOUND`).join(',')},MAP *.meetstream.ai ~NOTFOUND,MAP meet.google.com ~NOTFOUND`,
      '--no-proxy-server', ...(branded ? [] : [`--load-extension=${extension}`])]
  });
  t.after(() => browser.close());
  const installed = branded ? await browser.installExtension(extension) : null;
  const worker = await browser.waitForTarget(target =>
    target.type() === 'service_worker' && target.url().endsWith('/background.js') &&
    (!installed || new URL(target.url()).host === installed.id));
  const devtools = await worker.createCDPSession();
  t.after(() => devtools.detach().catch(() => {}));
  const workerEval = async (callback, ...args) => {
    const expression = `(${callback})(${args.map(value => JSON.stringify(value)).join(',')})`;
    const result = await devtools.send('Runtime.evaluate', { expression, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined);
    return result.result.value;
  };
  const server = createServer((request, reply) => {
    reply.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url.startsWith('/empty')) return reply.end('<title>Empty fixture</title><p>Nothing to click</p>');
    reply.end(`<title>AI fixture</title>
      <button id="target" onclick="this.dataset.hit = 'yes'">Open details</button>
      <button id="danger" onclick="this.dataset.hit = 'yes'">Remove item</button>
      <form onsubmit="event.preventDefault()"><button id="form-next" onclick="this.dataset.hit = 'yes'">Next step</button></form>
      <input id="replacement-field" value="private-input">
      <textarea id="private-notes">private-textarea</textarea>
      <input id="excluded-password" type="password" value="private-password">
      <a href="/find?secret=private-query">Lookup</a>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const pageUrl = `http://127.0.0.1:${server.address().port}/?token=private-page-query`;
  const panel = await browser.newPage();
  await panel.goto(new URL('panel.html', worker.url()).href);
  const options = await browser.newPage();
  await options.goto(new URL('options.html', worker.url()).href);
  const demo = await browser.newPage();
  await demo.goto(pageUrl);
  let agent = { AgentConfigID: 'fixture-agent', AgentName: 'Fixture', UpdatedAt: 'fixture', Model: {}, Agent: { playbooks: [playbook] } };
  agent = await setAgentRunMode({ id: agent.AgentConfigID, local: true,
    api: { get: async () => agent, put: async (_id, Agent, Model) => { agent = { ...agent, Agent, Model }; } },
    storage: { get: async () => ({}), set: async () => {} }, confirm: async () => true });

  await workerEval((apiAgent, key, fixtures) => {
    const now = Date.now.bind(Date);
    const timer = setTimeout.bind(globalThis);
    let tick = 0;
    // Exercise the real timeout branch without waiting 15 seconds for every mode.
    Date.now = () => now() + (globalThis.mockAi?.realClock ? 0 : tick++ * 20_000);
    globalThis.setTimeout = (callback, delay, ...args) => timer(callback, delay === 20_000 ? 35 : delay, ...args);
    globalThis.mockAi = { calls: 0, providers: [], providerReads: 0, mode: '', safe: true };
    globalThis.fetch = async (url, request) => {
      if (url === 'https://api.meetstream.ai/api/v1/mia' && request.method === 'GET') {
        mockAi.providerReads++;
        return Response.json({ agent_configs: [apiAgent] });
      }
      const provider = Object.keys(fixtures).find(name => new URL(fixtures[name].url).hostname === new URL(url).hostname);
      if (!provider) throw new Error('Unexpected fixture request');
      const auth = fixtures[provider].auth;
      const expectedKey = provider === 'anthropic' ? key : `fixture-${provider}-key`;
      mockAi.calls++;
      mockAi.providers.push(provider);
      mockAi.safe &&= request.headers[auth] === (auth === 'Authorization' ? 'Bearer ' + expectedKey : expectedKey) &&
        !url.includes(expectedKey) && !request.body.includes(expectedKey) &&
        !/private-input|private-textarea|private-password|private-query|private-page-query|excluded-password|local-only-typing/.test(request.body);
      if (mockAi.mode === 'timeout') return new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      });
      if (mockAi.mode === 'http') return Response.json({ error: 'fixture' }, { status: 401 });
      if (mockAi.mode === 'http-key') return Response.json({ error: { message:
        `Key ${expectedKey} rejected; sk-proj-abcdefghijklmnopqrstuvwxyz and sk-***xyz are not valid.` } }, { status: 400 });
      if (mockAi.mode === 'garbled') return Response.json({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"index":' }] });
      if (mockAi.mode === 'refusal') return Response.json(fixtures[provider].refusal);
      const body = JSON.parse(request.body);
      const prompt = provider === 'google' ? body.contents[0].parts[0].text : body.messages[0].content;
      if (provider !== 'anthropic') mockAi.safe &&= provider === 'google'
        ? url.endsWith('/fixture-google-model:generateContent') : body.model === `fixture-${provider}-model`;
      const data = JSON.parse(prompt.split('\n').at(-1));
      const id = { danger: 'danger', submit: 'form-next', type: 'replacement-field' }[mockAi.mode] ?? 'target';
      const index = mockAi.mode === 'out-of-range' ? 900 : data.candidates.find(item => item.id === id).index;
      const text = JSON.stringify({ index, confidence: mockAi.mode === 'low-confidence' ? 0.4 : 0.9,
        reason: 'Matched the fixture' });
      if (provider === 'anthropic') return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
      if (provider === 'google') return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
      return Response.json({ choices: [{ message: { content: text } }] });
    };
  }, agent, fixtureKey, providerFixtures);
  return { browser, panel, options, demo, pageUrl, workerEval };
}

test('manual Chrome recovery is opt-in, validates responses, logs actions, and keeps Meet runs local', { timeout: 120_000 }, async t => {
  const fixture = await launchFixture(t);
  if (!fixture) return;
  const { browser, panel, options, demo, pageUrl, workerEval } = fixture;
  const wait = { polling: 50, timeout: 5_000 };
  const ai = () => workerEval(() => globalThis.mockAi);
  const mode = value => workerEval(value => { mockAi.mode = value; }, value);
  const status = value => panel.waitForFunction(value => document.getElementById('run-status').textContent === value, wait, value);
  async function start(steps = playbook.steps) {
    await demo.bringToFront();
    assert.deepEqual(await panel.evaluate(steps => chrome.runtime.sendMessage({
      kind: 'runner.start', playbook: { name: 'fixture', description: '', steps }
    }), steps), { ok: true });
  }
  await options.waitForSelector('#ai-fallback:enabled', wait);
  assert.equal(await options.$eval('#ai-fallback', field => field.checked), false);
  assert.equal(await options.$eval('#ai-model', field => field.value), 'claude-opus-5-5');
  await options.$eval('#anthropic-api-key', (field, key) => { field.value = key; }, fixtureKey);
  await options.$eval('#ai-settings button[type=submit]', button => button.click());
  await options.waitForFunction(() => document.getElementById('ai-status').dataset.state === 'success', wait);
  await panel.evaluate(() => chrome.storage.local.set({ presenterPacing: { enabled: false, seconds: 0 } }));

  await start();
  await status(failure);
  assert.equal((await ai()).calls, 0);
  await options.$eval('#ai-fallback', field => field.click());
  await options.waitForFunction(async () => (await chrome.storage.local.get('aiFallback')).aiFallback === true, wait);
  const gaveUp = reason => `${failure} AI fallback (Claude): ${reason}`;
  for (const [index, [outcome, reason]] of [['refusal', 'refused.'], ['low-confidence', 'no confident match.'],
    ['out-of-range', 'no confident match.'], ['http', 'request failed (HTTP 401): fixture.'],
    ['http-key', 'request failed (HTTP 400): Key [redacted] rejected; [redacted] and [redacted] are not valid.'],
    ['garbled', 'invalid response (finish reason max_tokens).'], ['timeout', 'request timed out or was cancelled.']].entries()) {
    await mode(outcome);
    await start();
    await status(gaveUp(reason));
    assert.equal((await ai()).calls, index + 1);
    assert.doesNotMatch(await panel.$eval('#run-status', node => node.textContent), new RegExp(fixtureKey));
  }
  const callsBeforeLocal = (await ai()).calls;
  await panel.evaluate(() => chrome.storage.local.remove('anthropicApiKey'));
  await start();
  await status(gaveUp('no API key saved for Claude.'));
  await panel.evaluate(key => chrome.storage.local.set({ anthropicApiKey: key }), fixtureKey);
  await demo.goto(new URL('/empty', pageUrl).href);
  await start();
  await status(gaveUp('no usable elements on the page.'));
  await demo.goto(pageUrl);
  assert.equal((await ai()).calls, callsBeforeLocal);
  assert.equal(await demo.$eval('#target', button => button.dataset.hit), undefined);
  await mode('click');
  await start();
  await status('Finished');
  assert.equal(await demo.$eval('#target', button => button.dataset.hit), 'yes');
  assert.equal(await panel.$eval('#run-healing-log li', item => item.textContent),
    "Step 1 healed by AI: clicked 'Open details'. Update the playbook to fix it.");
  assert.equal(await panel.$eval('#run-say', list => list.hidden), true);
  await panel.reload();
  await status('Finished');
  assert.equal(await panel.$eval('#run-healing-log li', item => item.textContent),
    "Step 1 healed by AI: clicked 'Open details'. Update the playbook to fix it.");

  // Preview of an unsaved agent draft opens a fresh tab; it is a manual run and heals there.
  const pagesBefore = new Set(await browser.pages());
  // The open step's load timeout needs the real clock.
  await workerEval(() => { mockAi.realClock = true; });
  assert.deepEqual(await panel.evaluate((steps) => chrome.runtime.sendMessage({ kind: 'runner.start', preview: 'agent',
    playbook: { name: 'fixture', description: '', steps } }), [{ type: 'open', url: pageUrl }, missingClick]), { ok: true });
  await panel.waitForFunction(() => document.getElementById('run-status').textContent === 'Finished', { polling: 100, timeout: 30_000 });
  const preview = (await browser.pages()).find(page => !pagesBefore.has(page));
  assert.equal(await preview.$eval('#target', button => button.dataset.hit), 'yes');
  assert.match(await panel.$eval('#run-healing-log', log => log.textContent), /Step 2 healed by AI: clicked 'Open details'/);
  await preview.close();
  await workerEval(() => { mockAi.realClock = false; });

  await mode('type');
  await start([{ type: 'type', target: 'Old field', text: 'local-only-typing' }]);
  await status('Finished');
  assert.equal(await demo.$eval('#replacement-field', input => input.value), 'local-only-typing');
  assert.equal((await ai()).safe, true);

  await mode('click');
  await start([{ type: 'wait_for', text: 'Old target', timeout_ms: 1 }]);
  await status('Finished');
  assert.match(await panel.$eval('#run-healing-log', log => log.textContent), /found 'Open details'/);

  await mode('danger');
  await start();
  await status("AI suggests 'Remove item' for step 1. Continue to click it?");
  assert.equal(await demo.$eval('#danger', button => button.dataset.hit), undefined);
  await panel.$eval('#run-stop', button => button.click());
  await status('Stopped');
  assert.equal(await demo.$eval('#danger', button => button.dataset.hit), undefined);
  await start();
  await status("AI suggests 'Remove item' for step 1. Continue to click it?");
  await demo.$eval('#danger', button => button.replaceWith(button.cloneNode(true)));
  await panel.$eval('#run-continue', button => button.click());
  await status(gaveUp('the suggested element changed before it could be used.'));
  assert.equal(await demo.$eval('#danger', button => button.dataset.hit), undefined);
  await start();
  await status("AI suggests 'Remove item' for step 1. Continue to click it?");
  await panel.$eval('#run-continue', button => button.click());
  await status('Finished');
  assert.equal(await demo.$eval('#danger', button => button.dataset.hit), 'yes');
  assert.match(await panel.$eval('#run-healing-log', log => log.textContent), /clicked 'Remove item'/);

  // A plain <button> inside a form submits it, so it pauses even without a risky word.
  await mode('submit');
  await start();
  await status("AI suggests 'Next step' for step 1. Continue to click it?");
  assert.equal(await demo.$eval('#form-next', button => button.dataset.hit), undefined);
  await panel.$eval('#run-stop', button => button.click());
  await status('Stopped');
  assert.equal(await demo.$eval('#form-next', button => button.dataset.hit), undefined);

  async function selectProvider(provider) {
    await options.select('#ai-provider', provider);
    await options.waitForSelector('#ai-provider:enabled', wait);
    assert.equal(await options.$eval('#ai-provider', field => field.value), provider);
  }
  await mode('click');
  for (const provider of ['openai', 'google', 'xai']) {
    await selectProvider(provider);
    assert.equal(await options.$eval('#ai-model', field => field.value), providerFixtures[provider].model);
    await options.$eval('#ai-model', (field, value) => { field.value = value; }, `fixture-${provider}-model`);
    await options.$eval('#anthropic-api-key', (field, key) => { field.value = key; }, `fixture-${provider}-key`);
    await options.$eval('#ai-settings button[type=submit]', button => button.click());
    await options.waitForFunction(() => document.getElementById('ai-status').dataset.state === 'success', wait);
    const before = (await ai()).calls;
    await start();
    await status('Finished');
    assert.deepEqual((await ai()).providers.slice(before), [provider]);
  }

  const callsBeforeMeeting = (await ai()).calls;
  const meetTab = await browser.newPage();
  await meetTab.setRequestInterception(true);
  meetTab.on('request', request => request.respond({ status: 200, contentType: 'text/html', body: '<title>Meet fixture</title>' }));
  await meetTab.goto(meeting);
  for (const [index, provider] of Object.keys(providerFixtures).entries()) {
    await selectProvider(provider);
    assert.match(await options.$eval('#anthropic-key-status', field => field.textContent), /^Saved key/);
    assert.equal(await options.$eval('#anthropic-api-key', field => field.value), '');
    assert.equal(await options.$eval('#ai-model', field => field.value),
      provider === 'anthropic' ? providerFixtures[provider].model : `fixture-${provider}-model`);
    if (index) {
      await start([{ type: 'say', text: 'Fixture boundary' }]);
      await status('Finished');
    }
    assert.deepEqual(await panel.evaluate(async (meeting, pageUrl) => {
    const [meet] = await chrome.tabs.query({ url: meeting });
    const demo = (await chrome.tabs.query({})).find(tab => tab.url === pageUrl);
    const frame = await chrome.webNavigation.getFrame({ tabId: meet.id, frameId: 0 });
    globalThis.fetch = async () => Response.json({ agent_configs: [] });
    await chrome.storage.local.set({ apiKey: 'fixture-meet-key' });
    await chrome.storage.session.set({ meetListening: { id: 'fixture-listener', active: true, code: 'abc-defg-hij',
      agentId: 'fixture-agent', meetTabId: meet.id, documentId: frame.documentId, demoTabId: demo.id,
      demoTitle: 'AI fixture', playbookNames: ['fixture'], recent: {} } });
    const [injection] = await chrome.scripting.executeScript({ target: { tabId: meet.id }, func: () =>
      chrome.runtime.sendMessage({ kind: 'meet.run', name: 'fixture', listenerId: 'fixture-listener' }) });
    return injection.result;
    }, meeting, pageUrl), { ok: true });
    await status(failure);
    assert.equal((await ai()).providerReads, index + 1);
    assert.equal((await ai()).calls, callsBeforeMeeting);
  }
  assert.equal((await ai()).safe, true);
});
