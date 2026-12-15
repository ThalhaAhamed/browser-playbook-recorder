import { maxSteps, validatePlaybook, webUrl } from './core/playbook.js';
import { dropdownFallbackWarning, dropdownWarning } from './core/convert.js';
import { addPageSays, draftDescription, nextDescription } from './lib/describe.js';
import { hasSignIn, loginNamePattern, newLoginFor, referencedLogins, singleSignIn } from './lib/logins.js';
import { flattenRecording, localRoutesKey, reviewRoute, validateRoute } from './lib/local-routes.js';
import { launchIsTerminal, launchKey, launchStatus, meetingPlatform, meetingTabsQuery, resolveMeeting } from './lib/meet-launch.js';

// Passcodes stay out of the panel, which may be visible in a shared window.
const shownLink = link => link.split('?')[0];
import { convertForReview, privateWarning } from './lib/review.js';
import { normalizePacing, pacingSetting } from './lib/runner.js';
import { availablePlaybookName, createAgentWithPlaybook, descriptionLength, descriptionLimit, descriptionTooLong,
  fitDescription, formatPlaybookName, hasCurrentMyBrowserSetup, hasMyBrowserBlock, keySetting, miaClient, restoreLastBackup, savePlaybook,
  miaPacing, setAgentPacing, setAgentRunMode, toolCredentialsWarning, validMiaPacing } from './lib/save-browser.js';
import { shouldWarnAboutVision } from './lib/vision.js';
import { followFocusOutline } from './lib/focus-outline.js';
import { noAgent, rememberPasswordsSetting } from './lib/vault.js';

followFocusOutline();

const byId = id => document.getElementById(id);
const modeTabs = [...byId('playbook-mode').querySelectorAll('[role="tab"]')];
const storage = chrome.storage.local;
const selectAgent = byId('agent');
const selectLogin = byId('login');
const runAgent = byId('run-agent');
const runPlaybook = byId('run-playbook');
const locationInputs = [...document.querySelectorAll('input[name="run-location"]')];
const runLocation = {
  get value() { return locationInputs.find(input => input.checked).value; },
  set disabled(value) { for (const input of locationInputs) input.disabled = value; }
};
const meetSteps = [...document.querySelectorAll('.meet-step')];
const meetFlow = byId('meet-flow');
const meetSource = byId('meet-source');
const meetLinkInput = byId('meet-link');
const pacingEnabled = byId('pacing-enabled');
const pacingSeconds = byId('pacing-seconds');
const stepList = byId('steps');
const form = byId('playbook');
const destination = byId('destination');
const playbookName = byId('name');
const newAgentName = byId('agent-name');
const loginReminders = byId('login-reminders');
const description = byId('description');
const newLoginName = byId('new-login');
const newLoginValue = '__new__';
const savedLoginName = () => newLoginName.value.trim() ? formatPlaybookName(newLoginName.value) : '';
const loginValue = () => selectLogin.value === newLoginValue ? savedLoginName() : selectLogin.value;
const passwordSavePending = () => Boolean(loginReminders.querySelector('[data-login-request]'));
let descriptionWritten = false;
let recording;
let reviewedId;
let reviewedLogin = '';
let reviewedLocal;
let rememberPasswords = false;
let rememberRequest = 0;
let agents = [];
let agentRefresh;
let agentRevision = 0;
let steps = [];
// Type steps a dropdown fell back to under the step limit; kept by object so edits and moves keep the note.
let fallbackSteps = new Set();
let acting = false;
// The agent and pacing last shown in the Mia pacing field, so a re-render keeps what the user is typing.
let shownPacing;
let recordingAction = false;
let conversionError = false;
let runner;
let runnerAction = false;
let runnerError = '';
let previewing = false;
let savedPlaybooks = [];
let localRoutes = [];
let listening;
let listenAction = false;
let listenError = '';
let openMeetTabs = [];
let meetLink = '';
let meetEntry = null;
let launchAction = '';
let openStep = -1;
let miaHere = '';
let statusTimer;
let statusChecks = 0;
let lastStatusRefresh = -Infinity;
const statusCheckMs = 5_000;
const presenceCheckMs = 15_000;
const maxStatusChecks = 120;
let pacingWrite = Promise.resolve();

const node = (tag, text) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
};
const healingLogLists = ['run', 'preview'].map(mode => {
  const list = node('ul');
  list.id = mode + '-healing-log';
  list.className = 'helper';
  list.hidden = true;
  list.setAttribute('aria-label', 'AI recovery log');
  list.setAttribute('aria-live', 'polite');
  byId(mode + '-status').after(list);
  return list;
});
const option = (label, value) => new Option(label, value);
const shortId = id => id.length > 8 ? `${id.slice(0, 8)}…` : id;
const agentLabel = config => `${config.AgentName || 'Unnamed agent'} (${shortId(config.AgentConfigID)})`;
const multiTab = () => recording?.tabCount > 1 && !recording.routeError;
// A multi-tab recording stays a My Browser route unless it is saved to an agent as one tab.
const localRecording = () => Boolean(recording?.routeError) || (multiTab() && destination.value === 'local');
const localRun = () => localRoutes.find(route => runPlaybook.value === 'local:' + route.name);
const createsAgent = () => !localRecording() && destination.value === 'new';
// A draft's remembered password belongs to the selected agent, whose logins it uses (a new agent re-remembers on
// save), else to this browser's local playbooks.
const recordScope = () => !localRecording() && selectAgent.value ? selectAgent.value : noAgent;
// The typed name is converted to the saved format; an empty field has no name yet.
const savedName = () => playbookName.value.trim() ? formatPlaybookName(playbookName.value) : '';
// An invalid stored list counts as empty here; mergePlaybook rejects it when saving.
const takenNames = () => {
  if (localRecording()) return localRoutes.map(route => route.name);
  const playbooks = createsAgent() ? [] : agents.find(config => config.AgentConfigID === selectAgent.value)?.Agent?.playbooks;
  return Array.isArray(playbooks) ? playbooks.map(item => item?.name) : [];
};
// The chosen existing agent already has this name: saving replaces it after confirmation.
const replacesPlaybook = () => !localRecording() && !createsAgent() && takenNames().includes(savedName());
const selectedRunAgent = () => agents.find(config => config.AgentConfigID === runAgent.value);

function setStatus(id, message, state = 'neutral') {
  const status = byId(id);
  if (status.textContent !== message) status.textContent = message;
  status.dataset.state = state;
}

function showHint(id, message) {
  const hint = byId(id);
  hint.textContent = message;
  hint.hidden = !message;
}

function setRememberStatus(message = '', state) {
  setStatus('remember-login-status', message, state);
  byId('remember-login-status').hidden = !message;
}

function clearRememberStatus() {
  rememberRequest++;
  setRememberStatus();
}

function selectMode(selectedTab) {
  for (const tab of modeTabs) {
    const selected = tab === selectedTab;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(tab.getAttribute('aria-controls')).hidden = !selected;
  }
  scheduleMeetStatus();
}

function renderPacing(value) {
  const { enabled, seconds } = normalizePacing(value);
  pacingEnabled.checked = enabled;
  pacingSeconds.value = seconds;
  pacingSeconds.disabled = !enabled;
}

function savePacing() {
  const pacing = normalizePacing({ enabled: pacingEnabled.checked, seconds: pacingSeconds.valueAsNumber });
  renderPacing(pacing);
  pacingWrite = storage.set({ [pacingSetting]: pacing });
  void pacingWrite.catch(() => {});
}

const startSite = byId('start-site');
const startUrlInput = byId('start-url');
const startSave = byId('start-save');
let startKey = '';
let startSaving = false;
const selectedRunPlaybook = () => localRun() ?? savedPlaybooks[runPlaybook.value];
const startOf = playbook => playbook?.steps?.[0]?.type === 'open' ? playbook.steps[0].url : '';

function renderStartSite(running) {
  const playbook = selectedRunPlaybook();
  startSite.hidden = !playbook;
  // Reset the field only when the selection or its saved website changes, never while typing.
  const key = playbook ? runPlaybook.value + '\n' + startOf(playbook) : '';
  if (key !== startKey) {
    startKey = key;
    startUrlInput.value = startOf(playbook);
  }
  const busy = Boolean(running || runnerAction || listening?.active || listenAction || acting || startSaving);
  startUrlInput.disabled = busy;
  const value = startUrlInput.value.trim();
  startSave.disabled = busy || !webUrl(value) || value === startOf(playbook);
}

function checkStartUrl() {
  const value = startUrlInput.value.trim();
  setStatus('start-url-status', value && !webUrl(value)
    ? 'Enter an http:// or https:// address without a user name or password.' : '', 'error');
  updateControls();
}

// Saved playbooks are not changed under a running walkthrough or an armed listener. The controls are
// disabled too, but this reads the worker's current state, so a forced click cannot get through.
async function assertIdle(action) {
  const { runner: run, meetListening: listen } = await chrome.storage.session.get(['runner', 'meetListening']);
  if (['running', 'paused'].includes(run?.status) || listen?.active) {
    throw new Error(`Stop the walkthrough and meeting listening before ${action}.`);
  }
}

// Only the leading open step changes; other steps, the login and other playbooks stay as saved.
async function saveStartWebsite() {
  const playbook = selectedRunPlaybook();
  const url = webUrl(startUrlInput.value.trim())?.href;
  if (!playbook || !url || startSaving) return;
  // Patch the freshly read copy so steps saved elsewhere since this panel loaded are kept.
  const withStart = current => {
    const steps = structuredClone(current.steps);
    if (steps[0]?.type === 'open') steps[0] = { ...steps[0], url };
    else steps.unshift({ type: 'open', url });
    return { ...structuredClone(current), steps };
  };
  const route = localRun();
  startSaving = true;
  setStatus('start-url-status', 'Saving…', 'waiting');
  updateControls();
  let showedDialog = false;
  try {
    await assertIdle('changing the start website');
    if (route) {
      await navigator.locks.request(localRoutesKey, async () => {
        await assertIdle('changing the start website');
        const routes = (await storage.get(localRoutesKey))[localRoutesKey] ?? [];
        const current = routes.find(item => item.name === route.name);
        if (!current) throw new Error('The local playbook could not be found.');
        const updated = withStart(current);
        validateRoute(updated);
        await storage.set({ [localRoutesKey]: routes.map(item => item === current ? updated : item) });
        localRoutes = localRoutes.map(item => item.name === route.name ? updated : item);
      });
    } else {
      const id = runAgent.value;
      // The worker takes the local routes lock to start a run or listening, so holding it through the
      // PUT and read-back keeps both from starting until this save ends.
      await navigator.locks.request(localRoutesKey, () => navigator.locks.request(`mia-agent:${id}`, async () => {
        await assertIdle('changing the start website');
        const api = await client();
        const current = (await api.get(id)).Agent?.playbooks?.find(item => item?.name === playbook.name);
        if (!current) throw new Error('This playbook is no longer on the agent. Refresh agents and try again.');
        return savePlaybook(validatePlaybook(withStart(current)), {
          id, api, storage, routes: localRoutes, replace: true, confirm: async info => {
            // savePlaybook re-reads the agent; refuse if the playbook changed between the two reads.
            const latest = info.config.Agent?.playbooks?.find(item => item?.name === playbook.name);
            if (JSON.stringify(latest) !== JSON.stringify(current)) {
              throw new Error('This playbook changed elsewhere. Refresh agents and try again.');
            }
            showedDialog = true;
            const confirmed = await confirmChange('existing', info);
            // A run or listener may have started while the dialog was open.
            if (confirmed) await assertIdle('changing the start website');
            return confirmed;
          }
        });
      }));
      await refreshAgents(true);
    }
    setStatus('start-url-status', 'Start website saved.', 'success');
  } catch (error) {
    setStatus('start-url-status', error.message === 'Save cancelled.' ? '' : error.message, 'error');
  } finally {
    startSaving = false;
    updateControls();
    if (showedDialog) startSave.focus();
  }
}

function updateControls() {
  const running = runner?.status === 'running' || runner?.status === 'paused';
  const local = runLocation.value === 'local';
  const route = localRun();
  const agent = selectedRunAgent();
  const savingPassword = passwordSavePending();
  for (const id of ['refresh', 'run-refresh']) byId(id).disabled = Boolean(agentRefresh || acting);
  for (const button of loginReminders.querySelectorAll('button')) button.disabled = savingPassword;
  byId('record').disabled = savingPassword || acting || recordingAction || runnerAction || running || Boolean(recording?.active);
  byId('stop').disabled = recordingAction || !recording?.active;
  byId('discard').disabled = savingPassword || acting || recordingAction || !recording;
  const stopRecordingHint = recording?.active ? 'Stop the recording first.' : '';
  const name = savedName();
  byId('name-preview-value').textContent = name;
  byId('name-preview').hidden = !name;
  const loginName = selectLogin.value === newLoginValue && !localRecording() ? savedLoginName() : '';
  byId('new-login-preview-value').textContent = loginName;
  byId('new-login-preview').hidden = !loginName;
  // Live description counter: warning colour near the limit, error colour and a blocked Save above it.
  const length = descriptionLength(description.value);
  const tooLong = length > descriptionLimit;
  const counter = byId('description-count');
  counter.textContent = tooLong ? `${length} / ${descriptionLimit}. ${descriptionTooLong}` : `${length} / ${descriptionLimit}`;
  counter.classList.toggle('warning', !tooLong && length > descriptionLimit - 50);
  counter.dataset.state = tooLong ? 'error' : 'neutral';
  if (tooLong) description.setAttribute('aria-invalid', 'true');
  else description.removeAttribute('aria-invalid');
  const saveHint = stopRecordingHint ||
    (!name ? 'Add a playbook name.'
      : tooLong ? descriptionTooLong
      : localRecording() && takenNames().includes(name) ? `${name} already exists. Try ${availablePlaybookName(name, takenNames())}.`
      : !localRecording() && !selectAgent.value ? (createsAgent() ? 'Choose a template agent.' : 'Choose an existing agent.')
      : conversionError ? 'Resolve the recording error.'
      : !steps.length ? 'Add a playbook step.' : '');
  byId('save').textContent = localRecording() ? 'Save to My Browser' : createsAgent() ? 'Save as NEW agent'
    : replacesPlaybook() ? 'Replace playbook on agent' : 'Add to existing agent';
  byId('save').disabled = savingPassword || acting || recordingAction || !recording || Boolean(saveHint);
  const previewRunning = previewing && running;
  byId('preview').textContent = previewRunning ? 'Stop preview' : 'Preview';
  byId('preview').disabled = previewRunning ? runnerAction : !recording || Boolean(recording.active) ||
    conversionError || !steps.length || running || runnerAction || recordingAction || acting;
  showHint('save-hint', recording ? saveHint : '');
  byId('restore').disabled = savingPassword || acting || createsAgent() || !selectAgent.value;
  destination.disabled = acting;
  byId('add-say').hidden = byId('add-page-says').hidden = byId('say-help').hidden = localRecording();
  byId('add-say').disabled = acting || recordingAction || Boolean(recording?.active) || conversionError || localRecording();
  byId('add-page-says').disabled = byId('add-say').disabled || !steps.some((step, index) => step.type === 'open' && index > 0);
  runAgent.disabled = running || runnerAction || listening?.active || listenAction || acting || Boolean(launchAction);
  runPlaybook.disabled = running || runnerAction || !(savedPlaybooks.length || localRoutes.length);
  renderStartSite(running);
  runLocation.disabled = running || runnerAction || listening?.active || listenAction || acting;
  const runHint = stopRecordingHint ||
    (!route && !agent ? (localRoutes.length ? 'Choose an agent or a local playbook.' : 'Choose an agent.')
      : !runPlaybook.value ? 'Choose a saved playbook.' : '');
  byId('run-start').disabled = running || runnerAction || recordingAction || Boolean(runHint);
  showHint('run-hint', runHint);
  byId('local-run-note').hidden = !route;
  byId('run-stop').disabled = !running || runnerAction;
  for (const id of ['run-continue', 'preview-continue']) {
    byId(id).hidden = runner?.status !== 'paused';
    byId(id).disabled = runnerAction;
  }
  byId('run-actions').hidden = !local && !running;
  byId('run-meeting').hidden = local;
  byId('run-status').hidden = !runner && !runnerError;
  byId('run-progress').hidden = !['running', 'paused', 'finished'].includes(runner?.status);
  byId('run-say').hidden = !runner?.say?.length;
  byId('meet-share').hidden = !local;
  byId('meet-listen').hidden = !local;
  byId('meet-listen').disabled = listenAction || acting;
  byId('meet-status').hidden = !local;
  byId('meet-notice').hidden = !local;
  byId('meet-step-listen').textContent = local ? 'Share and listen' : 'Ask Mia';
  const setup = byId('setup-run-agent');
  setup.textContent = local ? 'Set up agent for my browser' : "Set up agent for MIA's browser";
  setup.hidden = !local && !hasMyBrowserBlock(agent);
  setup.disabled = !agent || acting || Boolean(agentRefresh) || running || runnerAction || listening?.active || listenAction;
  byId('mia-pacing').hidden = local || !agent;
  const pacing = byId('mia-pacing-seconds');
  const current = agent ? `${agent.AgentConfigID}:${miaPacing(agent)}` : undefined;
  if (current !== shownPacing) {
    shownPacing = current;
    pacing.value = String(agent ? miaPacing(agent) : 0);
  }
  pacing.disabled = acting;
  byId('mia-pacing-apply').disabled = !agent || acting || Boolean(agentRefresh) ||
    !validMiaPacing(pacing.valueAsNumber) || pacing.valueAsNumber === miaPacing(agent);
  renderMeetLaunch();
}

const meetingSource = () => ({ kind: meetSource.value, value: meetLinkInput.value });

function canPollMeetStatus() {
  return !document.hidden && !byId('run-controls').hidden && !meetFlow.hidden && Boolean(meetEntry?.botId) &&
    !launchIsTerminal(meetEntry.status);
}

function scheduleMeetStatus() {
  const admitted = meetEntry?.status === 'admitted';
  if (!canPollMeetStatus() || launchAction || (!admitted && statusChecks >= maxStatusChecks)) {
    clearTimeout(statusTimer);
    statusTimer = undefined;
    return;
  }
  if (statusTimer !== undefined) return;
  statusTimer = setTimeout(() => {
    statusTimer = undefined;
    if (!canPollMeetStatus() || launchAction) return;
    if (meetEntry.status !== 'admitted') statusChecks++;
    void controlMeetLaunch(true, true);
  }, admitted ? presenceCheckMs : statusCheckMs);
}

function refreshVisibleMeetStatus() {
  scheduleMeetStatus();
  // Visibility and focus can both fire when the panel comes to the front.
  if (canPollMeetStatus() && !launchAction && Date.now() - lastStatusRefresh >= 1_000) {
    void controlMeetLaunch(true, true);
  }
}

function applyMeetingEntry(entry) {
  if (entry?.status === 'admitted' && meetEntry?.status !== 'admitted') statusChecks = 0;
  if (entry?.status === 'ended' && meetEntry?.status !== 'ended' && miaHere === meetLink) miaHere = '';
  meetEntry = entry;
  renderMeetLaunch();
}

function renderMeetLaunch() {
  const terminal = meetEntry && launchIsTerminal(meetEntry.status);
  const retry = meetEntry?.status === 'unknown';
  const sameAgent = meetEntry?.agentId === runAgent.value;
  const send = byId('meet-send');
  // MeetStream's screen tool, which MIA's browser needs, supports only Google Meet.
  const meetOnly = runLocation.value === 'meeting' && Boolean(meetLink) && meetingPlatform(meetLink) !== 'Google Meet';
  byId('meet-mia-browser-note').hidden = !meetOnly;
  send.disabled = meetOnly || !meetLink || meetEntry === undefined || !selectedRunAgent() || Boolean(launchAction || acting || passwordSavePending()) ||
    Boolean(meetEntry && !terminal && !(retry && sameAgent));
  send.textContent = retry && sameAgent ? 'Retry sending Mia' : 'Send Mia to the meeting';
  const refresh = byId('meet-refresh');
  refresh.hidden = !meetEntry?.botId || terminal;
  refresh.disabled = Boolean(launchAction);
  meetSource.disabled = meetLinkInput.disabled = Boolean(launchAction || listening?.active || listenAction);
  const agent = agents.find(config => config.AgentConfigID === meetEntry?.agentId);
  const busy = { send: 'Sending request…', refresh: 'Refreshing status…' }[launchAction];
  const message = retry && !sameAgent ? 'Send could not be confirmed. Select the original agent to retry.' : launchStatus[meetEntry?.status];
  const state = busy ? 'waiting' : meetEntry?.status === 'admitted' ? 'success'
    : ['rejected', 'failed', 'unknown'].includes(meetEntry?.status) ? 'error' : terminal ? 'neutral' : 'waiting';
  const text = busy || message || '';
  byId('meet-launch-agent').textContent = meetEntry && text ? `${agent ? agentLabel(agent) : shortId(meetEntry.agentId)}: ` : '';
  setStatus('meet-launch-status', text, state);
  // Another agent's admitted bot does not make the selected agent ready; the presenter can still confirm Mia is here.
  byId('meet-here').hidden = meetOnly || selectedAgentAdmitted() || Boolean(launchAction);
  scheduleMeetStatus();
  renderMeetSteps();
}

const lockedHints = ['', 'After Mia is set up', 'After the meeting is picked', 'After Mia is in the meeting'];

function selectedAgentAdmitted() {
  return meetEntry?.status === 'admitted' && meetEntry.agentId === selectedRunAgent()?.AgentConfigID;
}

function renderMeetSteps() {
  const local = runLocation.value === 'local';
  const agent = selectedRunAgent();
  const admitted = selectedAgentAdmitted();
  const done = [
    Boolean(agent) && (local ? hasCurrentMyBrowserSetup(agent, localRoutes) : !hasMyBrowserBlock(agent)),
    Boolean(meetLink),
    admitted || Boolean(meetLink && miaHere === meetLink) ||
      (meetEntry?.status !== 'ended' && Boolean(listening?.active))
  ];
  const current = [...done, false].indexOf(false);
  const summaries = [
    local ? 'My browser · agent set up' : "MIA's browser · agent ready",
    shownLink(meetLink).replace(/^https:\/\//, '') + (meetSource.value === 'open' ? ' (open tab)' : ''),
    admitted ? 'Mia is in the meeting' : 'Mia is already in the meeting'
  ];
  if (meetSteps[openStep] && openStep >= current) openStep = -1;
  meetSteps.forEach((step, index) => {
    const state = index < current ? 'done' : index === current ? 'current' : 'locked';
    const open = state === 'current' || openStep === index;
    step.dataset.state = state;
    step.querySelector('.step-dot').textContent = state === 'done' ? '✓' : String(index + 1);
    step.querySelector('.step-content').hidden = !open;
    step.querySelector('.step-summary').textContent = state === 'done' ? summaries[index] : state === 'locked' ? lockedHints[index] : '';
    const change = step.querySelector('.step-change');
    if (!change) return;
    change.hidden = state !== 'done';
    change.textContent = open ? 'Done' : 'Change';
    change.setAttribute('aria-expanded', String(open));
    change.disabled = Boolean(listening?.active || listenAction);
  });
  const active = Boolean(listening?.active);
  byId('check-tab').textContent = active ? `Demo tab: ${listening.demoTitle}` : 'Switch to the tab you want to show.';
  byId('check-listen').textContent = active ? 'Listening for Mia' : 'Click Listen.';
  for (const id of ['check-tab', 'check-listen']) byId(id).dataset.done = String(active);
  const platform = meetingPlatform(meetLink) ?? 'the meeting';
  byId('check-share').textContent = localRun()
    ? `In ${platform}: Share screen, choose Window, then this Chrome window. Keep the meeting in another window.`
    : `In ${platform}: Share screen, choose Tab, then the demo tab.`;
  const names = [...new Set([...(Array.isArray(agent?.Agent?.playbooks) ? agent.Agent.playbooks : []),
    ...(local ? localRoutes : [])].map(item => item?.name).filter(Boolean))];
  const ask = byId('meet-ask');
  ask.hidden = !names.length || !(local ? active : current === 3);
  ask.textContent = `Now ask Mia to show it. She can run: ${names.join(', ')}`;
}

async function updateMeetingTarget() {
  let link = '';
  let hint;
  try {
    link = resolveMeeting(meetingSource(), openMeetTabs);
    hint = `${meetingPlatform(link)}: ${shownLink(link)}`;
  } catch (error) {
    hint = error.message;
  }
  const target = byId('meet-target');
  if (target.textContent !== hint) target.textContent = hint;
  if (link === meetLink) return;
  meetLink = link;
  statusChecks = 0;
  lastStatusRefresh = -Infinity;
  meetEntry = link ? undefined : null;
  setStatus('meet-launch-error', '', 'error');
  renderMeetLaunch();
  if (!link) return;
  const key = launchKey(link);
  const values = await storage.get(key);
  if (link === meetLink && meetEntry === undefined) {
    applyMeetingEntry(values[key] ?? null);
  }
}

async function refreshMeetingTabs() {
  if (meetFlow.hidden) return;
  openMeetTabs = await chrome.tabs.query(meetingTabsQuery);
  await updateMeetingTarget();
}

function setMeetFlowVisible(visible) {
  meetFlow.hidden = !visible;
  byId('run-from-meet').setAttribute('aria-expanded', String(visible));
  if (visible) void refreshMeetingTabs();
  updateControls();
}

function renderRunner(value) {
  runner = value;
  const status = runner?.status;
  const state = runnerError || status === 'failed' ? 'error'
    : status === 'finished' ? 'success' : ['running', 'paused'].includes(status) ? 'waiting' : 'neutral';
  setStatus('run-status', runnerError || runner?.message || '', state);
  if (previewing) setStatus('preview-status', runnerError || runner?.message || '', state);
  const progress = byId('run-progress');
  const [, step, total] = /^Step (\d+) of (\d+)/.exec(runner?.resume?.progress || runner?.message || '') ?? [];
  progress.max = Number(total) || 1;
  progress.value = status === 'finished' ? progress.max : Number(step) || 0;
  byId('run-say').replaceChildren(...(runner?.say ?? []).map(text => node('li', text)));
  for (const list of healingLogLists) {
    const log = list.id === 'preview-healing-log' && !previewing ? [] : runner?.healingLog ?? [];
    list.hidden = !log.length;
    if (list.children.length !== log.length ||
        log.some((entry, index) => entry !== list.children[index].textContent)) {
      list.replaceChildren(...log.map(entry => node('li', entry)));
    }
  }
  updateControls();
}

function renderSavedPlaybooks(previous = savedPlaybooks[runPlaybook.value]?.name, previousLocal = localRun()?.name) {
  const list = selectedRunAgent()?.Agent?.playbooks;
  savedPlaybooks = Array.isArray(list) ? list.filter(item => typeof item?.name === 'string' && item.name) : [];
  runPlaybook.replaceChildren(option('Choose a playbook', ''), ...savedPlaybooks.map((item, index) => option(item.name, String(index))),
    ...localRoutes.map(route => option(route.name + ' (My Browser)', 'local:' + route.name)));
  const selected = savedPlaybooks.findIndex(item => item.name === previous);
  if (previousLocal && localRoutes.some(route => route.name === previousLocal)) runPlaybook.value = 'local:' + previousLocal;
  else if (selected >= 0) runPlaybook.value = String(selected);
  showHint('playbooks-empty', selectedRunAgent() && !savedPlaybooks.length
    ? 'This agent has no saved playbooks yet.' : '');
  updateControls();
}

function renderListening(value) {
  listening = value;
  if (value?.active) {
    const room = value.link;
    if (meetLink !== room) {
      meetSource.value = 'link';
      meetLinkInput.value = room;
      byId('meet-link-label').hidden = false;
    }
    setMeetFlowVisible(true);
  }
  byId('meet-listen').textContent = value?.active ? 'Stop listening' : 'Listen for Mia in the meeting';
  byId('meet-status').textContent = value?.active ? (value.opened ? value.opened + ' ' : '') + `Listening on ${value.demoTitle}.` : '';
  const notice = value?.notice;
  const state = listenError || (notice && !notice.startsWith('Ignored:')) ? 'error'
    : value?.active ? 'waiting' : 'neutral';
  setStatus('meet-notice', listenError || notice || '', state);
  updateControls();
}

function clearListenSetupWarning() {
  if (listenError !== 'Set up this agent for my browser first.') return;
  listenError = '';
  renderListening(listening);
}

function renderDestination() {
  const isNew = createsAgent();
  const onDevice = localRecording();
  destination.querySelector('[value=local]').hidden = !multiTab();
  byId('destination-label').hidden = Boolean(recording?.routeError);
  byId('local-save-note').hidden = !onDevice || Boolean(recording?.routeError);
  byId('flatten-note').hidden = !multiTab() || onDevice;
  byId('save-agent-fields').hidden = Boolean(recording?.routeError);
  selectAgent.closest('label').hidden = onDevice;
  byId('refresh').hidden = onDevice;
  selectAgent.disabled = onDevice;
  byId('login-label').hidden = onDevice;
  byId('new-login-label').hidden ||= onDevice;
  byId('new-login-help').hidden ||= onDevice;
  byId('description-help').textContent = onDevice ? 'Describe what this walkthrough does.' : 'MIA uses this to decide when to run the playbook.';
  byId('agent-name-label').hidden = !isNew;
  byId('agent-name-help').hidden = !isNew;
  byId('agent-label').textContent = isNew ? 'Template agent' : 'Existing agent';
  selectAgent.options[0].textContent = isNew ? 'Choose a template agent' : 'Choose an agent';
  byId('restore').hidden = isNew || onDevice;
  updateControls();
}

const titles = { open: 'Open page', click: 'Click', type: 'Type', key: 'Press keys', scroll: 'Scroll',
  wait_for: 'Wait', say: 'Say', login: 'Log in' };

function renderSteps() {
  stepList.replaceChildren(...steps.map((step, index) => {
    const row = node('li');
    const title = step.type === 'open_tab' ? `Follow link to tab ${step.child + 1}`
      : step.type === 'switch_tab' ? `Switch to tab ${step.tab + 1}`
      : step.type === 'close_tab' ? `Close tab ${step.tab + 1}` : titles[step.type];
    row.append(node('strong', localRecording() && !['switch_tab', 'close_tab'].includes(step.type) ? `Tab ${step.tab + 1} · ${title}` : title));
    const field = (labelText, input) => {
      const label = node('label', labelText);
      label.append(input);
      row.append(label);
      return input;
    };
    const text = (key, label, tag = 'input') => {
      const control = node(tag);
      control.className = tag === 'textarea' ? 'textarea' : 'input';
      control.value = step[key] ?? '';
      control.addEventListener('input', () => { step[key] = control.value; });
      field(label, control);
    };
    const choice = (key, label, values) => {
      const control = node('select');
      control.className = 'select';
      control.append(...values.map(([label, value]) => option(label, value)));
      control.value = step[key] ?? '';
      control.addEventListener('change', () => {
        if (control.value) step[key] = control.value;
        else delete step[key];
      });
      field(label, control);
    };
    const target = (textKey, cssLabel) => {
      const key = Object.hasOwn(step, 'selector') ? 'selector' : textKey;
      const control = node('select');
      control.className = 'select';
      control.append(option('Text or label', textKey), option('CSS selector', 'selector'));
      control.value = key;
      control.addEventListener('change', () => {
        step[control.value] = step[key];
        delete step[key];
        renderSteps();
        stepList.children[index]?.querySelector('select')?.focus();
      });
      field('Target by', control);
      text(key, key === 'selector' ? cssLabel : 'Target text');
    };

    switch (step.type) {
      case 'open_tab': text('selector', 'Link selector'); break;
      case 'open': text('url', 'URL'); break;
      case 'click': target('text', 'CSS selector'); break;
      case 'type': {
        target('target', 'CSS selector');
        text('text', 'Text to type', 'textarea');
        const submit = node('input');
        submit.type = 'checkbox';
        submit.checked = step.submit === true;
        submit.addEventListener('change', () => {
          if (submit.checked) step.submit = true;
          else delete step.submit;
        });
        field('Submit with Enter', submit).parentElement.className = 'actions';
        break;
      }
      case 'key': text('keys', 'Keys'); break;
      case 'scroll':
        choice('direction', 'Direction', [['Up', 'up'], ['Down', 'down'], ['Top', 'top'], ['Bottom', 'bottom']]);
        choice('amount', 'Amount', [['Default', ''], ['Line', 'line'], ['Half page', 'half'], ['Page', 'page']]);
        break;
      case 'wait_for': {
        target('text', 'CSS selector');
        const timeout = node('input');
        timeout.className = 'input';
        timeout.type = 'number';
        timeout.min = '1';
        timeout.value = step.timeout_ms ?? '';
        timeout.addEventListener('input', () => {
          if (timeout.value) step.timeout_ms = timeout.valueAsNumber;
          else delete step.timeout_ms;
        });
        field('Timeout (ms)', timeout);
        break;
      }
      case 'say': text('text', 'Text to say', 'textarea'); break;
      case 'login': text('name', 'Login name'); break;
    }
    if (fallbackSteps.has(step)) {
      const note = node('p', dropdownFallbackWarning);
      note.className = 'warning';
      row.append(note);
    }

    if (localRecording()) {
      for (const control of row.querySelectorAll('input, select, textarea')) control.disabled = true;
      return row;
    }
    const actions = node('div');
    actions.className = 'actions';
    function button(label, disabled, action) {
      const control = node('button', label);
      control.className = 'btn';
      control.type = 'button';
      control.disabled = disabled;
      control.setAttribute('aria-label', `${label} step ${index + 1}`);
      control.addEventListener('click', action);
      actions.append(control);
    }
    function move(direction) {
      const to = index + direction;
      [steps[index], steps[to]] = [steps[to], steps[index]];
      renderSteps();
      stepList.children[to]?.querySelector('input, select, textarea')?.focus();
    }
    button('Move up', index === 0, () => move(-1));
    button('Move down', index === steps.length - 1, () => move(1));
    button('Delete', false, () => {
      steps.splice(index, 1);
      renderSteps();
      updateControls();
      (stepList.children[Math.min(index, steps.length - 1)]?.querySelector('input, select, textarea') ?? byId('add-say')).focus();
    });
    row.append(actions);
    return row;
  }));
}

function renderReview() {
  if (recording && !recording.active && reviewedId !== recording.id) {
    if (multiTab()) destination.value = 'local';
    else if (destination.value === 'local') destination.value = 'new';
  }
  const login = localRecording() ? '' : loginValue();
  const sameMode = reviewedLocal === localRecording();
  if (!recording || recording.active || (reviewedId === recording.id && reviewedLogin === login && sameMode)) return;
  if (reviewedId === recording.id && reviewedLogin && login && !conversionError && sameMode) {
    // Keep manual edits when switching between available logins.
    for (const step of steps) if (step.type === 'login' && step.name === reviewedLogin) step.name = login;
    reviewedLogin = login;
    renderSteps();
    return;
  }
  if (reviewedId !== recording.id) {
    description.value = nextDescription(description.value, descriptionWritten, fitDescription(draftDescription(recording, { name: savedName() })));
  }
  reviewedId = recording.id;
  reviewedLogin = login;
  reviewedLocal = localRecording();
  conversionError = false;
  let lines = [];
  let message = '';
  let fallbacks = [];
  try {
    ({ steps, report: lines, fallbacks = [] } = localRecording() ? reviewRoute(recording)
      : convertForReview(multiTab() ? flattenRecording(recording) : recording, login || undefined));
    if (localRecording()) validateRoute({ name: 'draft', description: '', steps });
  } catch (error) {
    steps = [];
    conversionError = true;
    message = error.message.includes('Secret recorded in field')
      ? selectLogin.value === newLoginValue && !login ? 'Enter a new login name.'
        : 'Choose a login below, or New login…, for the recorded sign-in.'
      : error.message;
  }
  byId('conversion-error').textContent = message;
  byId('conversion-error').hidden = !message;
  byId('report-lines').replaceChildren(...lines.map(line => node('li', line)));
  byId('report').hidden = !lines.length;
  const hasPrivate = !localRecording() && lines.some(line => /cloud browser may not reach/i.test(line));
  byId('private-warning').hidden = !hasPrivate;
  byId('private-warning').textContent = privateWarning;
  // Saving stays allowed; the warning only matters for playbooks MIA's browser runs.
  // Keyboard dropdown steps run in MIA's browser; only type-step dropdowns warn, the step-limit fallback first.
  fallbackSteps = new Set(fallbacks.map(index => steps[index]));
  const dropdownText = fallbacks.length > 1
    ? `${fallbacks.length} dropdowns were saved as type steps to stay within ${maxSteps} steps. MIA's browser cannot choose those options; they work in this browser.`
    : [dropdownFallbackWarning, dropdownWarning].find(text => lines.some(line => line.includes(text)));
  byId('dropdown-warning').hidden = localRecording() || !dropdownText;
  if (dropdownText) byId('dropdown-warning').textContent = dropdownText;
  renderSteps();
}

function renderRecording(value) {
  if (recording?.id !== value?.id || value?.active) clearRememberStatus();
  recording = value;
  byId('save-fields').hidden = !recording;
  byId('save-review').hidden = !recording;
  byId('save-empty').hidden = Boolean(recording);
  byId('recording-status').textContent = recording?.active
    ? `Recording ${recording.tabCount > 1 ? recording.tabCount + ' tabs' : 'one tab'} · ${recording.steps.length} captured steps`
    : recording?.notice || (recording ? 'Recording stopped. Review your playbook steps.' : 'Ready to record the active tab.');
  if (!recording || recording.active) {
    previewing = false;
    setStatus('preview-status', '');
  }
  if (!recording) {
    destination.value = 'new';
    steps = [];
    reviewedId = undefined;
    loginReminders.hidden = true;
    renderSteps();
  }
  renderLogins();
  renderDestination();
}

function renderNewLogin() {
  const isNew = selectLogin.value === newLoginValue;
  byId('new-login-label').hidden = !isNew;
  byId('new-login-help').hidden = !isNew;
  if (isNew && !newLoginName.value) newLoginName.value = newLoginFor(recording)?.name ?? '';
}

function renderLogins() {
  const agent = agents.find(config => config.AgentConfigID === selectAgent.value);
  const visionWarning = byId('vision-warning');
  const warn = Boolean(recording) && shouldWarnAboutVision(agent);
  visionWarning.textContent = warn
    ? "This agent's model may not be able to see images. MIA needs that to share its screen. You can still save."
    : '';
  visionWarning.hidden = !warn;
  const logins = Array.isArray(agent?.Agent?.logins) ? agent.Agent.logins : [];
  const previous = selectLogin.value;
  selectLogin.replaceChildren(option('No login', ''), ...logins.filter(login => login?.name)
    .map(login => option(login.name, login.name)),
    ...(hasSignIn(recording) && !recording.active ? [option('New login…', newLoginValue)] : []));
  if ([...selectLogin.options].some(item => item.value === previous)) selectLogin.value = previous;
  renderNewLogin();
  renderReview();
  updateControls();
}

const client = async () => miaClient((await storage.get(keySetting))[keySetting]);

function openOptions() {
  return chrome.runtime.openOptionsPage();
}

function showAgentOptions(message) {
  const options = node('button', 'Options');
  options.type = 'button';
  options.className = 'btn btn-link inline-options';
  options.addEventListener('click', openOptions);
  byId('agents-status').replaceChildren(message, options, '.');
}

function refreshAgents(invalidate = false) {
  if (invalidate) agentRevision++;
  if (agentRefresh) return agentRefresh;
  agentRefresh = loadAgents().finally(() => {
    agentRefresh = undefined;
    updateControls();
  });
  updateControls();
  return agentRefresh;
}

async function loadAgents() {
  const status = byId('agents-status');
  status.textContent = 'Loading agents…';
  let revision;
  do {
    revision = agentRevision;
    try {
      const key = (await storage.get(keySetting))[keySetting];
      if (revision !== agentRevision) continue;
      const loaded = key?.trim() ? (await miaClient(key).list()).filter(config =>
        typeof config?.AgentConfigID === 'string' && config.AgentConfigID) : [];
      if (revision !== agentRevision) continue;
      const selected = selectAgent.value;
      const previousRunAgent = runAgent.value;
      const previousPlaybook = savedPlaybooks[runPlaybook.value]?.name;
      agents = loaded;
      selectAgent.replaceChildren(option('Choose an agent', ''), ...agents.map(config => option(agentLabel(config), config.AgentConfigID)));
      if (agents.some(config => config.AgentConfigID === selected)) selectAgent.value = selected;
      const replayAgent = listening?.agentId ?? previousRunAgent;
      runAgent.replaceChildren(option('Choose an agent', ''), ...agents.map(config => option(agentLabel(config), config.AgentConfigID)));
      if (agents.some(config => config.AgentConfigID === replayAgent)) runAgent.value = replayAgent;
      renderSavedPlaybooks(runAgent.value === previousRunAgent ? previousPlaybook : null);
      renderLogins();
      renderDestination();
      if (!key?.trim()) showAgentOptions('Add your MeetStream API key in ');
      else if (!agents.length) showAgentOptions('No agents found. Check your API key in ');
      else status.textContent = '';
    } catch (error) {
      if (revision === agentRevision) status.textContent = error.message;
    }
  } while (revision !== agentRevision);
}

function confirmChange(action, { config, before, after, template, name, addScreen, restoresModel, updatesMyBrowserPrompt,
  loginName, agentName, meetingLink, missingToolHeaders, replacing, seconds }) {
  const dialog = byId('confirm');
  if (dialog.open) return Promise.resolve(false);
  const title = { new: 'Create a new agent?', existing: 'Add playbook to this agent?', restore: 'Restore last backup?',
    'setup-local': 'Set up agent for my browser?', 'setup-meeting': "Set up agent for MIA's browser?",
    pacing: seconds ? `Pace Mia ${seconds} seconds between steps?` : 'Stop pacing Mia between steps?',
    launch: `Send Mia to ${meetingPlatform(meetingLink)}?`, retry: `Retry sending Mia to ${meetingPlatform(meetingLink)}?`,
    password: `Save the password for "${loginName}" to ${agentName}'s Logins on the MeetStream dashboard?` };
  const label = { new: 'Create agent', existing: 'Add playbook', restore: 'Restore',
    'setup-local': 'Set up agent', 'setup-meeting': 'Set up agent', pacing: 'Apply to agent', launch: 'Send Mia', retry: 'Retry send', password: 'Save' };
  const changes = {
    'setup-local': 'Update the system prompt to send walkthrough commands in chat and enable chat input.' +
      (addScreen ? ' Add the screen tools for sending chat messages.' : ''),
    'setup-meeting': 'Remove the local walkthrough instructions from the system prompt and keep chat input enabled.',
    pacing: seconds ? `Add or update one pacing line in the system prompt: pause about ${seconds} seconds after each step.`
      : 'Remove the pacing line from the system prompt.',
    launch: shownLink(meetingLink ?? ''), retry: shownLink(meetingLink ?? ''), password: ''
  };
  byId('confirm-title').textContent = replacing ? 'Replace playbook on this agent?' : title[action];
  byId('confirm-agent').textContent = action === 'new' ? `Create ${name} using ${agentLabel(template)} as the template.` :
    action === 'password' ? '' : meetingLink ? agentName : agentLabel(config);
  byId('confirm-count').textContent = changes[action] ?? (action === 'new' ? 'Playbooks 0 → 1'
    : `${replacing ? `Replaces the saved ${replacing}. ` : ''}Playbooks ${before} → ${after}`);
  const toolWarning = toolCredentialsWarning(missingToolHeaders);
  if (toolWarning) byId('confirm-count').textContent += ` ${toolWarning}`;
  if (updatesMyBrowserPrompt) {
    byId('confirm-count').textContent += ' Updates Mia’s system prompt for My browser using the saved playbook names and descriptions.';
  }
  byId('confirm-description').hidden = action !== 'restore';
  byId('confirm-model-description').hidden = action !== 'restore' || !restoresModel;
  byId('confirm-action').textContent = replacing ? 'Replace playbook' : label[action];
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
}

// The extension cannot see whether the account already saved a password, so it always offers the tab.
function renderPasswordReminders(agentId, agentName, names, recordingId, recordedLogin) {
  loginReminders.replaceChildren(...names.map(name => {
    const item = node('li', `Save the password for ${name} once. MIA reuses it on every agent with this login name. `);
    const open = node('button', 'Save password to agent');
    open.className = 'btn btn-link';
    open.type = 'button';
    open.addEventListener('click', async () => {
      if (acting || passwordSavePending() || byId('confirm').open) return;
      const confirmed = await confirmChange('password', { loginName: name, agentName });
      open.focus();
      if (!confirmed) return;
      const status = item.querySelector('[role=status]') ?? item.appendChild(node('span'));
      status.setAttribute('role', 'status');
      status.textContent = '';
      const requestId = crypto.randomUUID();
      item.dataset.loginRequest = requestId;
      updateControls();
      const confirmedRecording = names.length === 1 && name === recordedLogin ? recordingId : undefined;
      const result = await chrome.runtime.sendMessage({ kind: 'login.open', name, agentId,
        recordingId: confirmedRecording, ownerRecordingId: recordingId, requestId }).catch(() => null);
      if (item.dataset.loginRequest !== requestId) return;
      if (result?.ok) {
        // The tab can close or navigate before the script reports whether Save worked.
        setTimeout(() => {
          if (!item.isConnected || item.dataset.loginRequest !== requestId) return;
          finishPasswordSave(item, status, ' The save could not be confirmed. Check the Logins tab.');
        }, 30_000);
      } else {
        finishPasswordSave(item, status, ' Type the password on the Logins tab.');
      }
    });
    item.append(open);
    return item;
  }));
  loginReminders.hidden = !names.length;
}

function finishPasswordSave(item, status, message) {
  delete item.dataset.loginRequest;
  status.textContent = message;
  updateControls();
}

// A playbook saved without a login step needs no password prefill.
const forgetCredential = () => chrome.runtime.sendMessage({ kind: 'login.forget' }).catch(() => {});

function reviewedLoginMetadata() {
  if (!hasSignIn(recording) || !reviewedLogin) return;
  if (!steps.some(step => step.type === 'login' && step.name === reviewedLogin)) {
    return { name: reviewedLogin, stepMismatch: true };
  }
  return selectLogin.value === newLoginValue ? newLoginFor(recording, reviewedLogin)
    : agents.find(config => config.AgentConfigID === selectAgent.value)?.Agent?.logins
      ?.find(candidate => candidate.name === reviewedLogin) ?? { name: reviewedLogin };
}

async function rememberLogin(recordingId, login, agentId = recordScope()) {
  if (!rememberPasswords || !login) return;
  const request = ++rememberRequest;
  if (login.stepMismatch) {
    setRememberStatus('Password not remembered. Use the selected login name in the Log in step.', 'error');
    return;
  }
  const result = await chrome.runtime.sendMessage({ kind: 'vault.remember', recordingId, agentId,
    login: { name: login.name, allowed_domains: login.allowed_domains } })
    .catch(() => ({ reason: 'The browser could not store the password. Try again.' }));
  if (request !== rememberRequest || recordingId !== recording?.id || login.name !== loginValue()) return;
  if (result?.saved) setRememberStatus('Password remembered in this browser.', 'success');
  else if (result?.reason) setRememberStatus(`Password not remembered. ${result.reason}`, 'error');
}

const rememberReviewedLogin = () => rememberLogin(recording?.id, reviewedLoginMetadata());

async function saveLocalRoute() {
  if (acting || byId('save').disabled) return;
  acting = true;
  updateControls();
  try {
    const route = validateRoute({ name: savedName(), description: description.value, steps: structuredClone(steps) });
    await navigator.locks.request(localRoutesKey, async () => {
      await assertIdle('saving to My Browser');
      const routes = (await storage.get(localRoutesKey))[localRoutesKey] ?? [];
      if (routes.some(item => item.name === route.name)) throw new Error('A local playbook with that name already exists.');
      await storage.set({ [localRoutesKey]: [...routes, route] });
    });
    await forgetCredential();
    setStatus('save-status', 'Playbook saved to My Browser. Find it in the Run picker. To run it from a meeting, set up the agent for my browser again.', 'success');
  } catch (error) {
    setStatus('save-status', error.message, 'error');
  } finally {
    acting = false;
    updateControls();
  }
}

async function runMutation(action, trigger) {
  if (acting || passwordSavePending()) return;
  acting = true;
  updateControls();
  setStatus('save-status', '', 'waiting');
  loginReminders.replaceChildren();
  loginReminders.hidden = true;
  const id = selectAgent.value;
  const recordingId = recording?.id;
  // Without a single sign-in the worker refuses the handoff and the Logins tab asks for the password.
  const recordedLogin = singleSignIn(recording) ? reviewedLogin : undefined;
  let showedDialog = false;
  try {
    await navigator.locks.request(`mia-agent:${id}`, async () => {
      const args = { id, api: await client(), storage, confirm: info => {
        showedDialog = true;
        return confirmChange(action, info);
      } };
      if (action === 'restore') {
        await restoreLastBackup(args);
        setStatus('save-status', 'Agent restored from the last backup.', 'success');
        return;
      }
      const playbook = validatePlaybook({ name: savedName(), description: description.value, steps: structuredClone(steps) });
      let newLogin;
      if (selectLogin.value === newLoginValue) {
        const name = savedLoginName();
        if (!loginNamePattern.test(name)) throw new Error('Enter a valid new login name.');
        newLogin = newLoginFor(recording, name);
      }
      const rememberedLogin = reviewedLoginMetadata();
      if (action === 'new') {
        const result = await createAgentWithPlaybook(playbook, { ...args, newLogin, templateId: id, name: newAgentName.value.trim() || playbook.name });
        await rememberLogin(recordingId, rememberedLogin, result.id);
        const toolWarning = toolCredentialsWarning(result.missingToolHeaders, { created: true });
        const savedMessage = `Playbook saved and verified on ${result.name} (${shortId(result.id)}).`;
        setStatus('save-status', toolWarning ? `${savedMessage} ${toolWarning}` : savedMessage, 'success');
        renderPasswordReminders(result.id, result.name, result.logins, recordingId, recordedLogin);
        if (!result.logins.length) forgetCredential();
        return;
      }
      await savePlaybook(playbook, { ...args, newLogin, routes: localRoutes, replace: replacesPlaybook() });
      await rememberLogin(recordingId, rememberedLogin, id);
      const rearm = listening?.active && listening.agentId === id;
      setStatus('save-status', 'Playbook saved and verified.' +
        (rearm ? ' Stop and restart meeting listening to use this playbook from chat.' : ''), 'success');
      const agentName = agents.find(agent => agent.AgentConfigID === id)?.AgentName || 'Unnamed agent';
      renderPasswordReminders(id, agentName, referencedLogins(playbook), recordingId, recordedLogin);
      if (!referencedLogins(playbook).length) forgetCredential();
    });
    await refreshAgents(true);
  } catch (error) {
    setStatus('save-status', error.message, 'error');
  } finally {
    acting = false;
    updateControls();
    if (showedDialog) trigger?.focus();
  }
}

async function toggleRecording(action) {
  recordingAction = true;
  updateControls();
  try {
    const result = await chrome.runtime.sendMessage({ kind: `recorder.${action}` });
    if (!result?.ok) throw new Error(result?.error || 'Recorder did not respond.');
  } catch (error) {
    byId('recording-status').textContent = error.message;
  } finally {
    recordingAction = false;
    updateControls();
  }
}

// Remembered passwords fill only on sites the agent's login allows now, so read them from the agent rather than
// this panel's cached list. Only playbooks with a sign-in need it; a failed read means no remembered fill.
async function currentLogins(agentId, playbook) {
  if (!agentId || agentId === noAgent || !referencedLogins(playbook).length) return [];
  try {
    return (await (await client()).get(agentId)).Agent?.logins ?? [];
  } catch {
    return null;
  }
}

async function controlRunner(action, start) {
  runnerAction = true;
  runnerError = '';
  renderRunner(runner);
  try {
    if (action === 'start') await pacingWrite;
    if (start?.preview) await rememberReviewedLogin();
    if (action === 'start' && !start && !localRun()) {
      const playbook = savedPlaybooks[runPlaybook.value];
      start = { playbook, agentId: runAgent.value, logins: await currentLogins(runAgent.value, playbook) ?? [] };
    }
    if (typeof start?.logins === 'function') start = { ...start, logins: await start.logins() };
    const result = await chrome.runtime.sendMessage({
      kind: `runner.${action}`,
      ...(action === 'start' ? start ?? { routeName: localRun().name } : {})
    });
    if (!result?.ok) throw new Error(result?.error || 'Runner did not respond.');
  } catch (error) {
    runnerError = error.message;
  } finally {
    runnerAction = false;
    renderRunner(runner);
  }
}

async function toggleListening() {
  listenAction = true;
  listenError = '';
  renderListening(listening);
  try {
    const result = await chrome.runtime.sendMessage(listening?.active ? { kind: 'meet.stop' } :
      { kind: 'meet.start', agent: selectedRunAgent(), source: meetingSource(),
        playbookName: localRun()?.name ?? savedPlaybooks[runPlaybook.value]?.name });
    if (!result?.ok) throw new Error(result?.error || 'Could not change the listening state.');
  } catch (error) {
    listenError = error.message;
  } finally {
    listenAction = false;
    renderListening(listening);
  }
}

async function controlMeetLaunch(refresh = false, auto = false) {
  const link = meetLink;
  const agent = selectedRunAgent();
  if (launchAction || !link || (!refresh && !agent)) return;
  const trigger = byId(refresh ? 'meet-refresh' : 'meet-send');
  const source = meetingSource();
  const retry = meetEntry?.status === 'unknown';
  const confirmedIntent = meetEntry?.intent;
  launchAction = refresh ? 'refresh' : 'confirm';
  if (refresh) lastStatusRefresh = Date.now();
  setStatus('meet-launch-error', '', 'error');
  updateControls();
  try {
    if (!refresh) {
      const confirmed = await confirmChange(retry ? 'retry' : 'launch', { agentName: agentLabel(agent), meetingLink: link });
      if (!confirmed) return;
      launchAction = 'send';
      renderMeetLaunch();
    }
    const result = await chrome.runtime.sendMessage(refresh ? { kind: 'meet.launchStatus', link } :
      { kind: 'meet.launch', source, link, agentId: agent.AgentConfigID, confirmedIntent, retry });
    if (!result?.ok) setStatus('meet-launch-error', result?.error || 'Could not contact the extension.', 'error');
    else if (!refresh) statusChecks = 0;
  } catch {
    setStatus('meet-launch-error', 'Could not contact the extension. Check the current status before sending again.', 'error');
  } finally {
    launchAction = '';
    updateControls();
    if (!auto) (trigger.disabled || trigger.hidden ? byId('run-from-meet') : trigger).focus();
  }
}

async function setupRunAgent() {
  const id = runAgent.value;
  if (!id || acting) return;
  const local = runLocation.value === 'local';
  acting = true;
  setStatus('setup-run-status', '', 'waiting');
  updateControls();
  let showedDialog = false;
  try {
    const saved = await navigator.locks.request(`mia-agent:${id}`, async () => setAgentRunMode({
      id, local, api: await client(), storage, routes: localRoutes, confirm: info => {
        showedDialog = true;
        return confirmChange(local ? 'setup-local' : 'setup-meeting', info);
      }
    }));
    agents = agents.map(config => config.AgentConfigID === id ? saved : config);
    if (local) clearListenSetupWarning();
    setStatus('setup-run-status', local ? 'Agent set up for my browser.' : "Agent set up for MIA's browser.", 'success');
  } catch (error) {
    setStatus('setup-run-status', error.message, 'error');
  } finally {
    acting = false;
    renderSavedPlaybooks();
    if (showedDialog) byId('setup-run-agent').focus();
  }
}

async function applyMiaPacing() {
  const id = runAgent.value;
  const seconds = byId('mia-pacing-seconds').valueAsNumber;
  if (!id || acting || !validMiaPacing(seconds)) return;
  acting = true;
  setStatus('mia-pacing-status', 'Saving…', 'waiting');
  updateControls();
  let showedDialog = false;
  try {
    const saved = await navigator.locks.request(`mia-agent:${id}`, async () => setAgentPacing({
      id, seconds, api: await client(), storage, confirm: info => {
        showedDialog = true;
        return confirmChange('pacing', info);
      }
    }));
    agents = agents.map(config => config.AgentConfigID === id ? saved : config);
    setStatus('mia-pacing-status', seconds ? `Mia is asked to pause about ${seconds} seconds after each step.`
      : 'Pacing removed from the agent prompt.', 'success');
  } catch (error) {
    setStatus('mia-pacing-status', error.message === 'Pacing cancelled.' ? '' : error.message, 'error');
  } finally {
    acting = false;
    renderSavedPlaybooks();
    if (showedDialog) byId('mia-pacing-apply').focus();
  }
}

byId('options').addEventListener('click', openOptions);
for (const id of ['refresh', 'run-refresh']) byId(id).addEventListener('click', () => void refreshAgents());
byId('record').addEventListener('click', () => toggleRecording('start'));
for (const tab of modeTabs) tab.addEventListener('click', () => selectMode(tab));
byId('playbook-mode').addEventListener('keydown', event => {
  const current = modeTabs.indexOf(event.target);
  if (current < 0) return;
  const [runTab, recordTab] = modeTabs;
  const target = { ArrowLeft: modeTabs[1 - current], ArrowRight: modeTabs[1 - current], Home: runTab, End: recordTab }[event.key];
  if (!target) return;
  event.preventDefault();
  selectMode(target);
  target.focus();
});
byId('stop').addEventListener('click', () => toggleRecording('stop'));
byId('discard').addEventListener('click', () => toggleRecording('discard'));
runAgent.addEventListener('change', () => {
  if (!localRun()) runPlaybook.value = '';
  setStatus('setup-run-status', '');
  clearListenSetupWarning();
  renderSavedPlaybooks();
});
runPlaybook.addEventListener('change', () => {
  setStatus('start-url-status', '', 'neutral');
  updateControls();
});
startUrlInput.addEventListener('input', checkStartUrl);
startSave.addEventListener('click', () => void saveStartWebsite());
for (const input of locationInputs) input.addEventListener('change', updateControls);
meetSteps.forEach((step, index) => step.querySelector('.step-change')?.addEventListener('click', () => {
  openStep = openStep === index ? -1 : index;
  renderMeetSteps();
}));
byId('meet-here').addEventListener('click', () => {
  miaHere = meetLink;
  renderMeetSteps();
});
pacingEnabled.addEventListener('change', savePacing);
pacingSeconds.addEventListener('change', savePacing);
byId('run-start').addEventListener('click', () => {
  previewing = false;
  void controlRunner('start');
});
byId('preview').addEventListener('click', () => {
  if (previewing && ['running', 'paused'].includes(runner?.status)) return void controlRunner('stop');
  previewing = true;
  const playbook = { name: 'preview', description: '', steps };
  const agentId = recordScope();
  void controlRunner('start', {
    playbook, preview: localRecording() ? 'local' : 'agent', agentId,
    logins: async () => {
      const reviewed = reviewedLoginMetadata();
      const fresh = await currentLogins(agentId, playbook);
      if (fresh === null) return [];
      // A reviewed login that is not on the agent yet is new; its sites come from this recording.
      const added = reviewed?.name && !reviewed.stepMismatch && !fresh.some(login => login?.name === reviewed.name);
      return added ? [...fresh, reviewed] : fresh;
    }
  });
});
byId('run-stop').addEventListener('click', () => controlRunner('stop'));
for (const id of ['run-continue', 'preview-continue']) {
  byId(id).addEventListener('click', () => controlRunner('continue'));
}
byId('run-from-meet').addEventListener('click', () => setMeetFlowVisible(meetFlow.hidden));
document.addEventListener('visibilitychange', refreshVisibleMeetStatus);
window.addEventListener('focus', refreshVisibleMeetStatus);
meetSource.addEventListener('change', () => {
  byId('meet-link-label').hidden = meetSource.value !== 'link';
  if (meetSource.value === 'link') meetLinkInput.focus();
  void updateMeetingTarget();
});
meetLinkInput.addEventListener('input', () => void updateMeetingTarget());
byId('meet-send').addEventListener('click', () => void controlMeetLaunch());
byId('meet-refresh').addEventListener('click', () => void controlMeetLaunch(true));
chrome.tabs.onUpdated.addListener((_id, changes) => { if (changes.url || changes.status) void refreshMeetingTabs(); });
chrome.tabs.onCreated.addListener(refreshMeetingTabs);
chrome.tabs.onRemoved.addListener(refreshMeetingTabs);
byId('meet-listen').addEventListener('click', toggleListening);
byId('setup-run-agent').addEventListener('click', setupRunAgent);
byId('mia-pacing-apply').addEventListener('click', applyMiaPacing);
byId('mia-pacing-seconds').addEventListener('input', () => {
  setStatus('mia-pacing-status', '');
  updateControls();
});
destination.addEventListener('change', () => { clearRememberStatus(); renderDestination(); renderLogins(); });
playbookName.addEventListener('input', () => {
  newAgentName.placeholder = savedName();
  updateControls();
});
selectAgent.addEventListener('change', () => { clearRememberStatus(); renderLogins(); });
description.addEventListener('input', () => { descriptionWritten = true; updateControls(); });
byId('redraft').addEventListener('click', () => {
  if (!recording || recording.active) return;
  description.value = fitDescription(draftDescription(recording, { name: savedName() }));
  updateControls();
  descriptionWritten = false;
});
selectLogin.addEventListener('change', () => {
  clearRememberStatus();
  renderNewLogin();
  renderReview();
  updateControls();
  if (selectLogin.value !== newLoginValue) void rememberReviewedLogin();
});
newLoginName.addEventListener('input', () => { clearRememberStatus(); renderReview(); updateControls(); });
newLoginName.addEventListener('change', () => void rememberReviewedLogin());
// The Logins tab reports whether the password was saved, filled only, or not filled.
chrome.runtime.onMessage.addListener(message => {
  if (message?.kind !== 'login.prefilled' || !message.requestId) return;
  const item = [...loginReminders.children].find(entry => entry.dataset.loginRequest === message.requestId);
  if (!item) return;
  const status = item.querySelector('[role=status]');
  const text = message.saved ? ' Password saved to the agent.' : message.reason === 'ambiguous-save' ?
    ' Filled in. Click Save password on the Logins tab.' : message.ok ?
      ' Filled in, but the save could not be confirmed. Check the Logins tab.' : ' Type the password on the Logins tab.';
  finishPasswordSave(item, status, text);
});
byId('add-page-says').addEventListener('click', () => {
  steps = addPageSays(steps);
  renderSteps();
  updateControls();
});
byId('add-say').addEventListener('click', () => {
  steps.push({ type: 'say', text: '' });
  renderSteps();
  updateControls();
  stepList.lastElementChild?.querySelector('textarea')?.focus();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (localRecording()) void saveLocalRoute();
  else void runMutation(destination.value, event.submitter);
});
byId('restore').addEventListener('click', event => {
  if (!createsAgent()) void runMutation('restore', event.currentTarget);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.recording) renderRecording(changes.recording.newValue);
  if (area === 'session' && changes.runner) {
    runnerError = '';
    renderRunner(changes.runner.newValue);
  }
  if (area === 'session' && changes.meetListening) {
    listenError = '';
    renderListening(changes.meetListening.newValue);
  }
  if (area === 'local' && changes[keySetting]) void refreshAgents(true);
  if (area === 'local' && changes[rememberPasswordsSetting]) {
    rememberPasswords = changes[rememberPasswordsSetting].newValue === true;
    if (!rememberPasswords) clearRememberStatus();
  }
  if (area === 'local' && changes[localRoutesKey]) {
    const previous = localRun()?.name;
    localRoutes = changes[localRoutesKey].newValue ?? [];
    renderSavedPlaybooks(undefined, previous);
  }
  if (area === 'local' && changes[pacingSetting]) renderPacing(changes[pacingSetting].newValue);
  if (area === 'local' && meetLink) {
    const key = launchKey(meetLink);
    if (changes[key]) {
      applyMeetingEntry(changes[key].newValue ?? null);
    }
  }
});

const [initial, preferences] = await Promise.all([
  chrome.storage.session.get(['recording', 'runner', 'meetListening']), storage.get([pacingSetting, localRoutesKey, rememberPasswordsSetting])
]);
rememberPasswords = preferences[rememberPasswordsSetting] === true;
localRoutes = preferences[localRoutesKey] ?? [];
renderSavedPlaybooks();
if (initial.recording?.active) selectMode(byId('show-record'));
renderPacing(preferences[pacingSetting]);
renderRecording(initial.recording);
renderRunner(initial.runner);
renderListening(initial.meetListening);
renderDestination();
void refreshAgents();
