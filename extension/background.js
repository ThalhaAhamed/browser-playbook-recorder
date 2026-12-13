import { makeStep } from './lib/recorder.js';
import { clearCredential, credentialKey, keepCredential, loginNamePattern, logInsUrl, singleSignIn, takeCredential } from './lib/logins.js';
import { launchKey, meetingCode, meetingTabCode, meetingTabsQuery, refreshMeetingStatus, resolveMeeting, sendToMeeting } from './lib/meet-launch.js';
import { validatePlaybook, webUrl } from './core/playbook.js';
import { assertOutsideMeeting, cancelledOrFailed, isMeetingPage, navigationStop, normalizePacing, pacingSetting,
  replay } from './lib/runner.js';
import { hasCurrentMyBrowserSetup, keySetting, miaClient } from './lib/save-browser.js';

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
let pendingMeetLookup;

const getListening = async () => (await storage.get('meetListening')).meetListening;
const publishListening = meetListening => storage.set({ meetListening });

async function attachToMeeting(listener) {
  const { meetTabId: tabId, documentId } = listener;
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] }, files: ['lib/meet.js'], world: 'ISOLATED', injectImmediately: true
  });
  if (injection?.frameId !== 0) throw new Error('Could not listen in the Google Meet tab.');
  const attached = await chrome.tabs.sendMessage(tabId, {
    kind: 'meet.attach', listenerId: listener.id, names: listener.playbookNames
  }, { documentId });
  if (!attached) throw new Error('Could not listen in the Google Meet tab.');
}

async function startListening(agent, source) {
  if ((await getRecording())?.active) throw new Error('Stop the current recording first.');
  if ((await getListening())?.active) throw new Error('Stop listening before choosing another meeting or demo tab.');
  if (!agent?.AgentConfigID) throw new Error('Choose an agent with saved playbooks.');
  if (!Array.isArray(agent.Agent?.playbooks) || !agent.Agent.playbooks.length) {
    throw new Error('The chosen agent has no saved playbooks.');
  }
  if (!hasCurrentMyBrowserSetup(agent)) throw new Error('Set up this agent for my browser first.');
  const [demo] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  assertOutsideMeeting(demo?.url, demo?.pendingUrl);
  if (!webUrl(demo?.url)) throw new Error('Open the HTTP or HTTPS tab you want to share.');
  const tabs = await chrome.tabs.query(meetingTabsQuery);
  const link = resolveMeeting(source, tabs);
  const code = meetingCode(link);
  const meetings = tabs.filter(tab => meetingTabCode(tab) === code);
  if (!meetings.length) throw new Error('Open the selected Google Meet room in a tab before listening.');
  if (meetings.length !== 1) throw new Error('Leave exactly one Google Meet meeting tab open.');
  const [meeting] = meetings;
  const frame = await chrome.webNavigation.getFrame({ tabId: meeting.id, frameId: 0 });
  if (!frame?.documentId || meetingCode(frame.url) !== code) {
    throw new Error('Wait for the Google Meet tab to finish opening.');
  }
  const listener = {
    active: true, id: crypto.randomUUID(), demoTabId: demo.id, demoTitle: demo.title || 'Untitled tab', meetTabId: meeting.id,
    code, documentId: frame.documentId, agentId: agent.AgentConfigID,
    playbookNames: agent.Agent.playbooks.map(playbook => playbook.name), recent: {}
  };
  await attachToMeeting(listener);
  await publishListening(listener);
}

async function controlMeetLaunch(message) {
  const link = resolveMeeting({ kind: 'link', value: message.link }, []);
  const key = launchKey(link);
  const local = chrome.storage.local;
  const options = {
    link,
    read: async () => (await local.get(key))[key],
    write: entry => local.set({ [key]: entry })
  };
  await navigator.locks.request(key, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('A request for this meeting is already in progress.');
    options.apiKey = (await local.get(keySetting))[keySetting];
    if (message.kind === 'meet.launchStatus') return refreshMeetingStatus(options);
    if (link !== resolveMeeting(message.source, await chrome.tabs.query(meetingTabsQuery))) {
      throw new Error('The meeting changed. Review the new link before sending.');
    }
    return sendToMeeting({ ...options, agentId: message.agentId, confirmedIntent: message.confirmedIntent, retry: message.retry });
  });
}

async function stopListening(listener, notice = 'Stopped listening.') {
  if (!listener?.active) return;
  await publishListening({ notice });
  void chrome.tabs.sendMessage(listener.meetTabId, { kind: 'meet.detach', listenerId: listener.id },
    { documentId: listener.documentId }).catch(() => {});
}

async function onListeningNavigation(details, reinject) {
  const listener = await getListening();
  if (!listener?.active) return;
  if (details.tabId === listener.demoTabId && isMeetingPage(details.url)) {
    return stopListening(listener, 'Stopped listening because the demo tab opened Google Meet.');
  }
  if (details.tabId !== listener.meetTabId) return;
  if (meetingCode(details.url) !== listener.code) {
    return stopListening(listener, 'Stopped listening because the Meet tab left the meeting.');
  }
  if (reinject && details.documentId !== listener.documentId) {
    const next = { ...listener, documentId: details.documentId };
    try {
      await attachToMeeting(next);
      await publishListening(next);
    } catch {
      const current = await chrome.webNavigation.getFrame({ tabId: listener.meetTabId, frameId: 0 }).catch(() => null);
      if (current?.documentId === details.documentId) {
        await stopListening(listener, 'Stopped listening because the Meet page could not be observed.');
      }
    }
  }
}

async function runFromMeeting({ name, listenerId }, sender) {
  const request = await enqueue(async () => {
    const listener = await getListening();
    if (!listener?.active || listener.id !== listenerId || sender.frameId !== 0 || sender.tab?.id !== listener.meetTabId ||
        sender.documentId !== listener.documentId || meetingCode(sender.url) !== listener.code ||
        !listener.playbookNames.includes(name)) return;
    if ((await getRecording())?.active) return stopListening(listener, 'Stopped listening because recording started.');
    const now = Date.now();
    if (Object.hasOwn(listener.recent, name) && now - listener.recent[name] < 10_000) return;
    listener.recent[name] = now;
    if (pendingMeetLookup === listenerId || activeRun || (await runnerState())?.status === 'paused') {
      return publishListening({ ...listener, notice: 'Ignored: a walkthrough is already running.' });
    }
    delete listener.notice;
    await publishListening(listener);
    pendingMeetLookup = listenerId;
    return listener;
  });
  if (!request) return;

  // Keep the network request outside the queue so Stop listening can take effect immediately.
  let fresh;
  try {
    const { [keySetting]: key } = await chrome.storage.local.get(keySetting);
    fresh = await miaClient(key).get(request.agentId);
  } catch {
    // Without a fresh configuration the command cannot run.
  }
  await enqueue(async () => {
    try {
      const listener = await getListening();
      if (!listener?.active || listener.id !== listenerId || listener.documentId !== request.documentId) return;
      if ((await getRecording())?.active) return stopListening(listener, 'Stopped listening because recording started.');
      if (activeRun || (await runnerState())?.status === 'paused') {
        return publishListening({ ...listener, notice: 'Ignored: a walkthrough is already running.' });
      }
      if (!fresh) return publishListening({ ...listener, notice: 'Could not check the agent; nothing ran.' });
      const playbooks = fresh.Agent.playbooks;
      const playbook = Array.isArray(playbooks) && playbooks.find(item => item?.name === name);
      if (!playbook) return publishListening({ ...listener, notice: `Ignored: ${name} is no longer saved on this agent.` });
      if (!hasCurrentMyBrowserSetup(fresh)) {
        return publishListening({ ...listener, notice: 'Set up this agent for my browser again.' });
      }
      try {
        validatePlaybook(playbook);
      } catch {
        return publishListening({ ...listener, notice: 'Could not check the agent; nothing ran.' });
      }
      const demo = await chrome.tabs.get(listener.demoTabId);
      if ([demo.url, demo.pendingUrl].some(isMeetingPage)) {
        return stopListening(listener, 'Stopped listening because the demo tab opened Google Meet.');
      }
      if (!webUrl(demo.url)) {
        return publishListening({ ...listener, notice: 'Open an HTTP or HTTPS page in the demo tab to run a walkthrough.' });
      }
      await beginRun({ tabId: demo.id, playbook, index: 0, say: [] });
    } finally {
      if (pendingMeetLookup === listenerId) pendingMeetLookup = undefined;
    }
  });
}

// An interrupted worker cannot know whether its last action was delivered.
enqueue(async () => {
  const state = await runnerState();
  if (state?.status === 'running') {
    await publishRun(cancelledOrFailed(null, state.message, 'The browser interrupted replay.', state.say));
  }
}).catch(() => {});

async function beginRun(run) {
  run.pacing ??= normalizePacing((await chrome.storage.local.get(pacingSetting))[pacingSetting]);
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

const recorderAttachTimeout = 10_000;
const recorderFlushTimeout = 750;
let initialAttachment;
let reattachment;

async function waitForRecorderPage(request, signal) {
  signal.throwIfAborted();
  let cancel;
  try {
    const interrupted = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    return await Promise.race([request(), interrupted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function activate(recording, cancelled, documentId) {
  cancelled.throwIfAborted();
  const expiresAt = Date.now() + recorderAttachTimeout;
  const deadline = AbortSignal.timeout(recorderAttachTimeout);
  const controller = new AbortController();
  const cancel = () => controller.abort(cancelled.reason);
  const expire = () => controller.abort(deadline.reason);
  cancelled.addEventListener('abort', cancel, { once: true });
  deadline.addEventListener('abort', expire, { once: true });
  const { signal } = controller;
  try {
    const target = { tabId: recording.tabId, ...(documentId ? { documentIds: [documentId] } : {}) };
    await waitForRecorderPage(() => chrome.scripting.executeScript({ target, files: ['content.js'], injectImmediately: true }),
      signal);
    const active = await waitForRecorderPage(() => chrome.tabs.sendMessage(recording.tabId,
      { kind: 'recorder.activate', id: recording.id, expiresAt }, documentId ? { documentId } : { frameId: 0 }), signal);
    signal.throwIfAborted();
    if (!active) throw new Error('The recorder could not attach to this page.');
  } finally {
    cancelled.removeEventListener('abort', cancel);
    deadline.removeEventListener('abort', expire);
  }
}

function deactivate(recording) {
  return chrome.tabs.sendMessage(recording.tabId, { kind: 'recorder.deactivate', id: recording.id }, { frameId: 0 });
}

async function reattach(recording, documentId) {
  reattachment?.abort();
  const controller = new AbortController();
  reattachment = controller;
  try {
    while (!controller.signal.aborted) {
      try {
        await activate(recording, controller.signal, documentId);
        return;
      } catch (error) {
        if (controller.signal.aborted || error?.name !== 'TimeoutError') throw error;
        const frame = await chrome.webNavigation.getFrame({ tabId: recording.tabId, frameId: 0 }).catch(() => null);
        if (frame?.documentId !== documentId) return;
      }
    }
  } catch {
    if (controller.signal.aborted) return;
    // A document can disappear before Chrome settles the injection or message.
    const frame = await chrome.webNavigation.getFrame({ tabId: recording.tabId, frameId: 0 }).catch(() => null);
    if (frame?.documentId !== documentId) return;
    await enqueue(async () => {
      const current = await getRecording();
      if (!controller.signal.aborted && current?.active && current.id === recording.id) {
        await stop(current, 'Recording stopped because the recorder could not attach to the page.');
      }
    });
  } finally {
    if (reattachment === controller) reattachment = undefined;
  }
}

function append(recording, step, passwordField) {
  const previous = recording.steps.at(-1);
  if (step.type === 'scroll' && previous?.type === 'scroll' &&
      JSON.stringify(previous.selectors) === JSON.stringify(step.selectors)) {
    recording.steps[recording.steps.length - 1] = step;
  } else {
    recording.steps.push(step);
  }
  if (step.type === 'change' && step.selectors?.some(parts => ['aria/Password', 'aria/Secret'].includes(parts[0]))) {
    recording.afterSecret = true;
  }
  if (step.type === 'change' && typeof passwordField === 'string') (recording.passwordFields ??= []).push(passwordField);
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
async function openLogins({ name, agentId, recordingId, ownerRecordingId, requestId }) {
  if (!loginNamePattern.test(name ?? '') || !/^[a-z0-9_-]+$/i.test(agentId ?? '')) throw new Error('Invalid login.');
  const tab = await chrome.tabs.create({ url: logInsUrl(agentId) });
  await enqueue(() => storage.set({ [prefillTarget]: { tabId: tab.id, name, recordingId, ownerRecordingId, requestId } }));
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
  const controller = new AbortController();
  initialAttachment = controller;
  try {
    await activate(recording, controller.signal);
    controller.signal.throwIfAborted();
    await store(recording);
  } catch (error) {
    void deactivate(recording).catch(() => {});
    if (error?.name === 'TimeoutError') {
      throw new Error('The recorder could not attach to this page. Try again after it finishes loading.');
    }
    throw error;
  } finally {
    initialAttachment = undefined;
  }
  await stopListening(await getListening(), 'Stopped listening because recording started.');
}

async function stop(recording, notice) {
  reattachment?.abort();
  recording.active = false;
  const pending = await waitForRecorderPage(() => deactivate(recording), AbortSignal.timeout(recorderFlushTimeout))
    .catch(() => undefined);
  const flushed = Array.isArray(pending);
  if (flushed) pending.forEach(entry => entry?.step && append(recording, entry.step, entry.passwordField));
  if (notice) recording.notice = notice;
  else if (!flushed) recording.notice = 'Recording stopped. Some final changes could not be saved.';
  // An incomplete recording may be missing a later password change, so discard its pending credential.
  if (!flushed || !(await storage.get(credentialKey))[credentialKey]?.username) await forgetCredential();
  await store(recording);
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const fromPanel = sender.url === panel;
  const fromTab = sender.tab && sender.frameId === 0;
  if (fromPanel && ['meet.start', 'meet.stop'].includes(message.kind)) {
    enqueue(async () => {
      if (message.kind === 'meet.start') return startListening(message.agent, message.source ?? { kind: 'open' });
      return stopListening(await getListening());
    }).then(() => reply({ ok: true }), error => reply({ error: error.message }));
    return true;
  }
  if (fromPanel && ['meet.launch', 'meet.launchStatus'].includes(message.kind)) {
    controlMeetLaunch(message).then(() => reply({ ok: true }), error => reply({ error: error.message }));
    return true;
  }
  if (fromTab && message.kind === 'meet.run') {
    runFromMeeting(message, sender).then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  }
  if (fromPanel && ['runner.start', 'runner.stop', 'runner.continue'].includes(message.kind)) {
    enqueue(() => {
      if (message.kind === 'runner.start') return startRun(message.playbook);
      if (message.kind === 'runner.continue') return continueRun();
      return stopRun('Stopped');
    }).then(() => reply({ ok: true }), error => reply({ error: error.message }));
    return true;
  }
  if (fromTab && sender.url?.startsWith(dashboard) && ['login.target', 'login.prefill', 'login.submit', 'login.prefilled'].includes(message.kind)) {
    enqueue(async () => {
      const target = (await storage.get(prefillTarget))[prefillTarget];
      if (target?.tabId !== sender.tab.id) return {};
      if (message.kind === 'login.target') return target.handedOff ? {} : { name: target.name, requestId: target.requestId };
      if (message.requestId !== target.requestId) return {};
      if (message.kind === 'login.prefilled') await storage.remove(prefillTarget);
      // A pending dashboard tab must only consume or clear the stopped capture the panel confirmed.
      const recording = await getRecording();
      if (!recording || recording.active || recording.id !== target.ownerRecordingId) return {};
      if (message.kind === 'login.prefilled') {
        const credential = (await storage.get(credentialKey))[credentialKey];
        if (!target.handedOff && credential?.recordingId === recording.id) await forgetCredential();
        return {};
      }
      if (recording.id !== target.recordingId) return {};
      if (message.kind === 'login.submit') {
        if (!target.expiresAt || target.expiresAt <= Date.now() || target.submitted) return {};
        await storage.set({ [prefillTarget]: { ...target, submitted: true } });
        return { ok: true, expiresAt: target.expiresAt };
      }
      if (target.handedOff) return {};
      if (!singleSignIn(recording)) return {};
      const pending = (await storage.get(credentialKey))[credentialKey];
      // The credential must come from the one password-typed field the recording holds.
      if (pending && (pending.recordingId !== recording.id || pending.field !== recording.passwordFields[0])) return {};
      const expiresAt = pending?.expiresAt;
      const credential = await takeCredential(storage);
      await forgetCredential();
      await storage.set({ [prefillTarget]: { ...target, handedOff: true, expiresAt: credential?.paired ? expiresAt : undefined } });
      if (credential?.paired) return { name: target.name, ...credential };
      return credential ? { name: target.name, paired: false } : { name: target.name };
    }).then(reply, () => reply({}));
    return true;
  }
  if ((!fromPanel || !['recorder.start', 'recorder.stop', 'recorder.discard', 'login.open', 'login.forget'].includes(message.kind)) &&
      (!fromTab || !['recorder.step', 'recorder.secret'].includes(message.kind))) return;

  if (fromPanel && ['recorder.stop', 'recorder.discard'].includes(message.kind)) {
    initialAttachment?.abort(new Error('Recording stopped before the recorder could attach.'));
  }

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
    else append(recording, message.step, message.passwordField);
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
  const qualifiers = details.transitionQualifiers ?? [];
  const userNavigation = qualifiers.includes('from_address_bar') || qualifiers.includes('forward_back') ||
    ['typed', 'auto_bookmark', 'generated', 'reload'].includes(details.transitionType);
  if (userNavigation && activeRun?.tabId === details.tabId) activeRun.controller.abort(navigationStop);
  enqueue(async () => {
    if (userNavigation) await stopRun(navigationStop, details.tabId);
    await onListeningNavigation(details, reinject);
    const recording = await getRecording();
    if (!recording?.active || details.tabId !== recording.tabId) return;
    const step = makeStep({ type: 'navigate', url: details.url, afterSecret: recording.afterSecret });
    if (!step) return stop(recording, 'Recording stopped on a page Chrome does not allow the extension to record.');
    const previous = recording.steps.at(-1);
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
    // Commit the navigation in order, but let Stop and later commits proceed during attachment.
    if (reinject) void reattach(recording, details.documentId).catch(() => {});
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
    const listener = await getListening();
    if (listener?.active && [listener.meetTabId, listener.demoTabId].includes(tabId)) {
      await stopListening(listener, 'Stopped listening because a paired tab closed.');
    }
    await stopRun('The replay tab closed.', tabId);
    const recording = await getRecording();
    if (recording?.active && recording.tabId === tabId) await stop(recording, 'Recording tab closed.');
  }).catch(() => {});
});
