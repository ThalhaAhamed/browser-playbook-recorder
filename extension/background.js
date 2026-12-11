import { makeStep } from './lib/recorder.js';
import { clearCredential, credentialKey, keepCredential, loginNamePattern, logInsUrl, takeCredential } from './lib/logins.js';
import { validatePlaybook, webUrl } from './core/playbook.js';
import { assertOutsideMeeting, cancelledOrFailed, replay } from './lib/runner.js';

const panel = chrome.runtime.getURL('panel.html');
const storage = chrome.storage.session;
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

let queue = Promise.resolve();
function enqueue(action) {
  const task = queue.then(action);
  queue = task.catch(() => {});
  return task;
}

const getRecording = async () => (await storage.get('recording')).recording;
const store = recording => storage.set({ recording });
const runnerState = async () => (await storage.get('runner')).runner;
const publishRun = runner => storage.set({ runner });
let activeRun;

// An interrupted worker cannot know whether its last action was delivered.
enqueue(async () => {
  const state = await runnerState();
  if (state?.status === 'running') {
    await publishRun(cancelledOrFailed(null, state.message, 'The browser interrupted replay.', state.say));
  }
}).catch(() => {});

async function beginRun(run) {
  const task = { tabId: run.tabId, controller: new AbortController(), progress: run.progress };
  await publishRun({ status: 'running', message: run.progress ?? 'Starting…', say: run.say });
  activeRun = task;
  const { signal } = task.controller;
  void replay(run, signal, state => {
    task.progress = state.message;
    return publishRun(state);
  }).then(result => enqueue(async () => {
    try {
      await publishRun(signal.aborted ? cancelledOrFailed(signal, task.progress, '', run.say) : result);
    } finally {
      activeRun = undefined;
    }
  })).catch(() => {});
}

async function startRun(playbook) {
  if ((await getRecording())?.active) throw new Error('Stop the current recording first.');
  if (activeRun || (await runnerState())?.status === 'paused') throw new Error('Stop the current run first.');
  validatePlaybook(playbook);
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  assertOutsideMeeting(tab?.url, tab?.pendingUrl);
  if (!webUrl(tab?.url)) throw new Error('Open an HTTP or HTTPS page to run a playbook.');
  await beginRun({ tabId: tab.id, playbook, index: 0, say: [] });
}

async function continueRun() {
  const state = await runnerState();
  if (activeRun || state?.status !== 'paused') throw new Error('No sign-in step is waiting.');
  const tab = await chrome.tabs.get(state.resume.tabId);
  assertOutsideMeeting(tab.url, tab.pendingUrl);
  await beginRun({ ...state.resume, say: state.say });
}

async function stopRun(reason, tabId) {
  if (activeRun) {
    if (tabId === undefined || activeRun.tabId === tabId) activeRun.controller.abort(reason);
    return;
  }
  const state = await runnerState();
  if (state?.status !== 'paused' || (tabId !== undefined && state.resume.tabId !== tabId)) return;
  const controller = new AbortController();
  controller.abort(reason);
  await publishRun(cancelledOrFailed(controller.signal, state.resume.progress, '', state.say));
}

async function activate(recording, documentId) {
  const target = { tabId: recording.tabId, ...(documentId ? { documentIds: [documentId] } : {}) };
  await chrome.scripting.executeScript({ target, files: ['content.js'], injectImmediately: true });
  const active = await chrome.tabs.sendMessage(recording.tabId, { kind: 'recorder.activate', id: recording.id },
    documentId ? { documentId } : { frameId: 0 });
  if (!active) throw new Error('The recorder could not attach to this page.');
}

function append(recording, step) {
  const previous = recording.steps.at(-1);
  if (step.type === 'scroll' && previous?.type === 'scroll' &&
      JSON.stringify(previous.selectors) === JSON.stringify(step.selectors)) {
    recording.steps[recording.steps.length - 1] = step;
  } else {
    recording.steps.push(step);
  }
  if (step.type === 'change' && step.selectors?.some(parts => parts[0] === 'aria/Password')) {
    recording.afterSecret = true;
  }
}

const expiryAlarm = 'credential-expiry';
const prefillTarget = 'prefillTarget';
const dashboard = 'https://app.meetstream.ai/';

async function forgetCredential() {
  await clearCredential(storage);
  await chrome.alarms.clear(expiryAlarm).catch(() => {});
}

async function discard() {
  const recording = await getRecording();
  if (recording?.active) await stop(recording);
  await storage.remove(['recording', prefillTarget]);
  await forgetCredential();
}

// Open the agent's Logins tab and inject the prefill script, which asks for the credential once.
async function openLogins({ name, agentId }) {
  if (!loginNamePattern.test(name ?? '') || !/^[a-z0-9_-]+$/i.test(agentId ?? '')) throw new Error('Invalid login.');
  const tab = await chrome.tabs.create({ url: logInsUrl(agentId) });
  await storage.set({ [prefillTarget]: { tabId: tab.id, name } });
  await new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(done);
      if (error) reject(error); else resolve();
    };
    const done = (tabId, change) => { if (tabId === tab.id && change.status === 'complete') finish(); };
    const timer = setTimeout(() => finish(new Error('The Logins tab did not load.')), 30_000);
    chrome.tabs.onUpdated.addListener(done);
    chrome.tabs.get(tab.id).then(current => { if (current.status === 'complete') finish(); }, finish);
  });
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['prefill.js'] });
}

async function start() {
  if ((await getRecording())?.active) throw new Error('Stop the current recording first.');
  if (activeRun || (await runnerState())?.status === 'paused') throw new Error('Stop the current run first.');
  await forgetCredential();
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const initial = makeStep({ type: 'navigate', url: tab?.url });
  if (!initial) throw new Error('Open an HTTP or HTTPS page to start recording.');
  const recording = {
    id: crypto.randomUUID(), tabId: tab.id, active: true, title: 'MIA recording', steps: [initial],
    titles: tab.status === 'complete' && tab.title ? [tab.title] : []
  };
  await activate(recording);
  await store(recording);
}

async function stop(recording, notice) {
  recording.active = false;
  // Keep only a complete sign-in for the dashboard prefill; anything else is cleared on Stop.
  if (!(await storage.get(credentialKey))[credentialKey]?.username) await forgetCredential();
  if (notice) recording.notice = notice;
  try {
    const pending = await chrome.tabs.sendMessage(recording.tabId, { kind: 'recorder.deactivate' }, { frameId: 0 });
    pending?.forEach(step => append(recording, step));
  } catch {
    // A closed tab or an inaccessible page has no active content script.
  }
  await store(recording);
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const fromPanel = sender.url === panel;
  const fromTab = sender.tab && sender.frameId === 0;
  if (fromPanel && ['runner.start', 'runner.stop', 'runner.continue'].includes(message.kind)) {
    enqueue(() => {
      if (message.kind === 'runner.start') return startRun(message.playbook);
      if (message.kind === 'runner.continue') return continueRun();
      return stopRun('Stopped');
    }).then(() => reply({ ok: true }), error => reply({ error: error.message }));
    return true;
  }
  if (fromTab && sender.url?.startsWith(dashboard) && ['login.target', 'login.prefill', 'login.prefilled'].includes(message.kind)) {
    enqueue(async () => {
      const target = (await storage.get(prefillTarget))[prefillTarget];
      if (target?.tabId !== sender.tab.id) return {};
      if (message.kind === 'login.target') return { name: target.name };
      if (message.kind === 'login.prefilled') {
        await storage.remove(prefillTarget);
        await forgetCredential();
        return {};
      }
      await storage.remove(prefillTarget);
      const credential = await takeCredential(storage);
      await forgetCredential();
      return { name: target.name, ...credential };
    }).then(reply, () => reply({}));
    return true;
  }
  if ((!fromPanel || !['recorder.start', 'recorder.stop', 'recorder.discard', 'login.open', 'login.forget'].includes(message.kind)) &&
      (!fromTab || !['recorder.step', 'recorder.secret'].includes(message.kind))) return;

  enqueue(async () => {
    if (message.kind === 'recorder.start') return start();
    if (message.kind === 'recorder.discard') return discard();
    if (message.kind === 'login.forget') return forgetCredential();
    if (message.kind === 'login.open') return;
    const recording = await getRecording();
    if (!recording?.active) return;
    if (message.kind === 'recorder.stop') return stop(recording);
    if (sender.tab.id !== recording.tabId || message.id !== recording.id) return;
    if (message.kind === 'recorder.secret') recording.afterSecret = true;
    else append(recording, message.step);
    await store(recording);
  }).then(() => message.kind === 'login.open' ? openLogins(message) : undefined)
    .then(() => reply({ ok: true }), error => reply({ error: error.message }));
  return true;
});

// Sign-in values arrive on a port so that no other extension page receives them.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'credential') return;
  const sender = port.sender;
  port.onMessage.addListener(message => {
    port.disconnect();
    if (!sender?.tab || sender.frameId !== 0) return;
    enqueue(async () => {
      const recording = await getRecording();
      if (!recording?.active || sender.tab.id !== recording.tabId || message?.id !== recording.id) return;
      // Held only for the dashboard prefill: never in the recording, local storage or logs.
      await keepCredential(storage, message);
      await chrome.alarms.create(expiryAlarm, { delayInMinutes: 10 });
    }).catch(() => {});
  });
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === expiryAlarm) enqueue(forgetCredential).catch(() => {});
});
// A restarted worker may have missed the alarm; expired values are removed on read too.
storage.get(credentialKey).then(value => {
  if (value[credentialKey]?.expiresAt <= Date.now()) enqueue(forgetCredential).catch(() => {});
}).catch(() => {});

function navigation(details, reinject) {
  if (details.frameId !== 0) return;
  enqueue(async () => {
    const recording = await getRecording();
    if (!recording?.active || details.tabId !== recording.tabId) return;
    const step = makeStep({ type: 'navigate', url: details.url, afterSecret: recording.afterSecret });
    if (!step) return stop(recording, 'Recording stopped on a page Chrome does not allow the extension to record.');
    const previous = recording.steps.at(-1);
    const qualifiers = details.transitionQualifiers ?? [];
    const followsClick = !reinject || qualifiers.includes('client_redirect');
    const continuesChain = followsClick && previous?.fromClick === true;
    const trigger = continuesChain ? recording.steps.at(-2) : previous;
    const directNavigation = details.transitionType === 'reload' ||
      qualifiers.includes('forward_back') || qualifiers.includes('from_address_bar');
    if (!directNavigation && trigger?.type === 'click' && (followsClick || details.transitionType === 'link')) {
      trigger.assertedEvents = [{ type: 'navigation', url: step.url }];
      step.fromClick = true;
      // Keep the final destination of consecutive updates and redirects from this click.
      if (continuesChain) recording.steps.pop();
    }
    if (!directNavigation && details.transitionType === 'form_submit') {
      const submit = previous?.type === 'keyUp' && previous.key === 'Enter' ? recording.steps.at(-2) : previous;
      if (submit?.type === 'click' || (submit?.type === 'keyDown' && submit.key === 'Enter')) {
        submit.assertedEvents = [{ type: 'navigation', url: step.url }];
        step.fromSubmit = true;
      }
    }
    append(recording, step);
    if (reinject) recording.afterSecret = false;
    await store(recording);
    if (reinject) {
      try {
        await activate(recording, details.documentId);
      } catch {
        // The document may have already been replaced by a later navigation.
        const current = await chrome.webNavigation.getFrame({ tabId: details.tabId, frameId: 0 }).catch(() => null);
        if (current?.documentId === details.documentId) {
          await stop(recording, 'Recording stopped because the recorder could not attach to the page.');
        }
      }
    }
  }).catch(() => {});
}

chrome.webNavigation.onCommitted.addListener(details => navigation(details, true));
chrome.webNavigation.onHistoryStateUpdated.addListener(details => navigation(details, false));
chrome.webNavigation.onReferenceFragmentUpdated.addListener(details => navigation(details, false));
// Page titles after load feed the drafted playbook description.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status !== 'complete' || !tab.title) return;
  enqueue(async () => {
    const recording = await getRecording();
    if (!recording?.active || recording.tabId !== tabId || recording.titles?.at(-1) === tab.title) return;
    (recording.titles ??= []).push(tab.title);
    await store(recording);
  }).catch(() => {});
});
chrome.tabs.onRemoved.addListener(tabId => {
  enqueue(async () => {
    await stopRun('The replay tab closed.', tabId);
    const recording = await getRecording();
    if (recording?.active && recording.tabId === tabId) await stop(recording, 'Recording tab closed.');
  }).catch(() => {});
});
