import { webUrl } from '../core/playbook.js';
import { makeStep } from './recorder.js';
import { allowsHost, overlappingDomains, secureLoginUrl, sharedSuffix } from './logins.js';
import { load as loadPassword, loginDomains, rememberGeneration } from './vault.js';
import { highlightSetting } from './focus-outline.js';
import { aiFallbackSetting, aiProviderSetting, aiProviders, defaultAiProvider, healStep } from './ai-fallback.js';

const timeout = 5_000;
const targetTimeout = 15_000;
const stepTimeouts = { open: 30_000, click: targetTimeout, type: targetTimeout };
const loginPrompt = 'Sign in on the page, then choose Continue';
export const navigationStop = 'Stopped: the tab was navigated away during the walkthrough.';
export const pacingSetting = 'presenterPacing';
// A page's own history.back() right after a replayed click or key press is not the user navigating away.
const pageActions = new Map();
export const recentPageAction = tabId => Date.now() - (pageActions.get(tabId) ?? -Infinity) < 3_000;
const markPageAction = (step, tabId) => { if (['click', 'key'].includes(step.type)) pageActions.set(tabId, Date.now()); };
// A click or key still running in the page; a Back reported meanwhile waits to learn whether it was delivered.
const actionsInFlight = new Map();
export const pageActionInFlight = tabId => actionsInFlight.get(tabId);
async function trackPageAction(step, tabId, inject) {
  if (!['click', 'key'].includes(step.type)) return inject();
  let settle;
  const settled = new Promise(resolve => { settle = resolve; });
  actionsInFlight.set(tabId, settled);
  let results;
  try {
    return results = await inject();
  } finally {
    if (results?.[0]?.result === 'done') markPageAction(step, tabId);
    if (actionsInFlight.get(tabId) === settled) actionsInFlight.delete(tabId);
    settle();
  }
}

export function normalizePacing(value) {
  const seconds = Number.isFinite(value?.seconds) ? value.seconds : 1.5;
  return { enabled: value?.enabled !== false, seconds: Math.min(5, Math.max(0, Math.round(seconds * 2) / 2)) };
}

function wait(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export function assertOutsideMeeting(...urls) {
  if (urls.some(isMeetingPage)) {
    throw new Error('Switch to the tab you want to share, not the meeting tab.');
  }
}

export function isMeetingPage(value) {
  const url = webUrl(value);
  if (url?.protocol !== 'https:') return false;
  return ['meet.google.com', 'teams.microsoft.com', 'teams.live.com'].includes(url.hostname) ||
    /^(?:[a-z0-9-]+\.)?zoom\.us$/.test(url.hostname) && /^\/(?:j|wc)\//.test(url.pathname);
}

function stepLabel(step) {
  switch (step.type) {
    case 'open': return 'Open ' + step.url;
    case 'open_tab': return 'Follow link to tab ' + (step.child + 1);
    case 'switch_tab': return 'Switch to tab ' + (step.tab + 1);
    case 'close_tab': return 'Close tab ' + (step.tab + 1);
    case 'click': return 'Click ' + (step.text ?? step.selector);
    case 'type': return 'Type in ' + (step.target ?? step.selector);
    case 'scroll': return 'Scroll ' + step.direction;
    case 'key': return 'Press ' + step.keys;
    case 'wait_for': return 'Wait for ' + (step.text ?? step.selector);
    case 'say': return 'Say';
    case 'login': return 'Log in to ' + step.name;
  }
}

export async function replay(run, signal, publish) {
  const { source, tabId, tabs, windowId, playbook, say, pacing, healingLog = [], vault } = run;
  const total = playbook.steps.length;
  let progress = run.progress;
  const state = (status, message) => ({ status, message, say, ...(healingLog.length ? { healingLog } : {}) });
  const resume = (index, healing) => ({
    source, tabId: healing?.tabId ?? tabId, tabs, windowId, playbook, index, progress, pacing, healingLog, healing, vault
  });
  try {
    if (run.healing) {
      const step = playbook.steps[run.index - 1];
      if (source !== 'manual' || !await applyAiChoice(run.healing, step, signal, windowId)) {
        throw new Error([run.healing.error, run.healing.gone].filter(Boolean).join(' '));
      }
      healingLog.push(healedMessage(run.index, step, run.healing.label));
      await publish(state('running', progress));
    }
    for (let index = run.index; index < total; index++) {
      signal.throwIfAborted();
      const step = playbook.steps[index];
      progress = 'Step ' + (index + 1) + ' of ' + total + ': ' + stepLabel(step);
      await publish(state('running', progress));
      signal.throwIfAborted();
      const next = ['login', 'key'].includes(step.type) ? playbook.steps[index + 1] ?? null : null;
      const targetId = tabs ? tabs[step.tab] : tabId;
      if (step.type === 'say') {
        say.push(step.text);
      } else if (step.type === 'open_tab') {
        tabs[step.child] = await followLink(targetId, step, signal, pacing.enabled && pacing, windowId);
        if (step.modified && playbook.steps[index + 1]?.type !== 'switch_tab') {
          await switchTab(targetId, windowId, signal);
        }
      } else if (step.type === 'switch_tab') {
        await switchTab(targetId, windowId, signal);
      } else if (step.type === 'close_tab') {
        // Recheck the tab is still in the walkthrough window before closing it.
        await replayTab(targetId, windowId);
        signal.throwIfAborted();
        delete tabs[step.tab];
        await chrome.tabs.remove(targetId);
      } else {
        const result = await replayStep(targetId, step, next, signal, pacing.enabled && pacing, windowId, source === 'manual', vault);
        if (result?.pauseMessage) {
          signal.throwIfAborted();
          return { ...state('paused', result.pauseMessage), resume: resume(index + 1) };
        }
        if (result?.missingTarget) {
          const healing = await suggestAiChoice(targetId, step, signal, windowId, result.missingTarget);
          if (!healing || healing.reason) throw new Error([result.missingTarget, healing?.reason].filter(Boolean).join(' '));
          if (healing.confirmation) {
            const question = step.type === 'type' ? (step.submit ? 'type and submit?' : 'type into it?') : 'click it?';
            return { ...state('paused', `AI suggests '${healing.label}' for step ${index + 1}. Continue to ${question}`),
              resume: resume(index + 1, healing) };
          }
          if (!await applyAiChoice(healing, step, signal, windowId)) throw new Error(`${result.missingTarget} ${healing.gone}`);
          healingLog.push(healedMessage(index + 1, step, healing.label));
          await publish(state('running', progress));
        }
      }
      if (pacing.enabled && pacing.seconds > 0 && index + 1 < total) {
        if (step.type === 'say') await publish(state('running', progress));
        await wait(pacing.seconds * 1_000, signal);
      }
    }
    return state('finished', 'Finished');
  } catch (error) {
    return cancelledOrFailed(signal, progress, error.message, say, healingLog);
  }
}

export function cancelledOrFailed(signal, progress, reason, say, healingLog) {
  const output = { say, ...(healingLog?.length ? { healingLog } : {}) };
  if (signal?.reason === 'Stopped' || signal?.reason === navigationStop) {
    return { status: 'stopped', message: signal.reason, ...output };
  }
  return { status: 'failed', message: [progress, signal?.reason || reason].filter(Boolean).join(' — '), ...output };
}

async function poll(deadline, signal, attempt) {
  do {
    signal.throwIfAborted();
    const result = await attempt();
    if (result !== 'pending') return result;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
  } while (Date.now() < deadline);
  signal.throwIfAborted();
  return 'pending';
}

async function replayTab(tabId, windowId) {
  const tab = await chrome.tabs.get(tabId).catch(() => {
    throw new Error(windowId === undefined ? 'The replay tab closed.' : 'The walkthrough tab closed or is missing.');
  });
  if (windowId !== undefined && tab.windowId !== windowId) {
    throw new Error('The walkthrough tab moved to another window.');
  }
  assertOutsideMeeting(tab.url, tab.pendingUrl);
  return tab;
}

async function switchTab(tabId, windowId, signal) {
  await replayTab(tabId, windowId);
  signal.throwIfAborted();
  await chrome.tabs.update(tabId, { active: true });
}

async function followLink(tabId, step, signal, paced, windowId) {
  const candidates = new Set();
  const created = details => {
    if (details.sourceTabId === tabId && details.sourceFrameId === 0 &&
        makeStep({ type: 'navigate', url: details.url, afterSecret: step.afterSecret === true })?.url === step.url) {
      candidates.add(details.tabId);
    }
  };
  chrome.webNavigation.onCreatedNavigationTarget.addListener(created);
  try {
    await replayStep(tabId, step, null, signal, paced, windowId);
    const childId = await poll(Date.now() + timeout, signal, async () => {
      if (candidates.size > 1) throw new Error('The link opened multiple matching tabs.');
      const [id] = candidates;
      if (id === undefined) return 'pending';
      await replayTab(id, windowId);
      if (candidates.size > 1) throw new Error('The link opened multiple matching tabs.');
      return id;
    });
    signal.throwIfAborted();
    if (childId === 'pending') throw new Error('The link did not open the expected walkthrough tab.');
    return childId;
  } finally {
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(created);
  }
}

// A remembered password fills only on sites both saved with it and still allowed by the agent's login now.
async function rememberedFor(vault, name) {
  const remembered = await loadPassword(vault?.scope, name);
  // Without current login metadata (local playbooks have none), the sites saved with the password apply.
  if (!remembered || !Array.isArray(vault.logins)) return remembered;
  const current = loginDomains(vault.logins.find(login => login.name === name)?.allowed_domains).filter(domain => !sharedSuffix(domain));
  return { ...remembered, allowed_domains: overlappingDomains(remembered.allowed_domains, current) };
}

async function replayStep(tabId, step, next, signal, paced, windowId, allowAi = false, vault) {
  const stepTimeout = step.type === 'wait_for' ? step.timeout_ms ?? targetTimeout
    : stepTimeouts[step.type] ?? timeout;
  const deadline = Date.now() + stepTimeout;
  const frameOptions = { tabId, frameId: 0 };
  const login = step.type === 'login';
  const remembered = login ? await rememberedFor(vault, step.name) : null;
  let loginSubmitted = false;
  let before;
  if (step.type === 'open') {
    await replayTab(tabId, windowId);
    before = await chrome.webNavigation.getFrame(frameOptions);
    assertOutsideMeeting(before?.url, step.url);
    signal.throwIfAborted();
    await chrome.tabs.update(tabId, { url: step.url });
  }
  let framesTried = 0;
  const attempt = async () => {
    const tab = await replayTab(tabId, windowId);
    if (tab.pendingUrl) return 'pending';
    if (windowId !== undefined && tab.url === 'about:blank') return 'pending';
    const tabUrl = webUrl(tab.url);
    if (!tabUrl) throw new Error('The tab is no longer on an HTTP or HTTPS page.');
    const frame = await chrome.webNavigation.getFrame(frameOptions);
    if (!frame || (before?.documentId === frame.documentId && before?.url === frame.url)) return 'pending';
    assertOutsideMeeting(frame.url);
    if (frame.errorOccurred) {
      if (loginSubmitted) return 'pause';
      throw new Error('The page could not be opened.');
    }
    const frameUrl = webUrl(frame.url);
    const authorized = remembered && !loginSubmitted &&
      await rememberGeneration().catch(() => null) === remembered.generation;
    if (authorized && (!allowsHost(tabUrl.hostname, remembered.allowed_domains) ||
        !frameUrl || !allowsHost(frameUrl.hostname, remembered.allowed_domains))) return 'wrong-site';
    if (authorized && (!secureLoginUrl(tabUrl) || !secureLoginUrl(frameUrl))) return 'insecure';
    signal.throwIfAborted();
    const target = { tabId, documentIds: [frame.documentId] };
    const presentation = paced && ['click', 'open_tab', 'type'].includes(step.type) ? crypto.randomUUID() : null;
    const cancel = () => {
      void chrome.scripting.executeScript({
        target, func: cancelPresentation, args: [presentation], injectImmediately: true
      }).catch(() => {});
    };
    if (presentation) signal.addEventListener('abort', cancel, { once: true });
    // Without the Orange highlight setting the paced pause stays but no box is drawn.
    const highlight = Boolean(presentation) &&
      (await chrome.storage.local.get(highlightSetting).catch(() => ({})))[highlightSetting] !== false;
    let injection;
    const loginFields = authorized ? { username: remembered.username, password: remembered.password,
      allowed_domains: remembered.allowed_domains, origin: frameUrl.origin } : null;
    try {
      [injection] = await trackPageAction(step, tabId, () => chrome.scripting.executeScript({
        target, func: actOnPage, args: [step, next, presentation, loginFields, loginSubmitted, null, highlight],
        injectImmediately: true
      }));
    } catch (error) {
      signal.throwIfAborted();
      if (authorized) return 'pause';
      const current = await chrome.webNavigation.getFrame(frameOptions);
      // If the browser never injected into this document, it is safe to try the next one.
      if (current?.documentId !== frame.documentId && /No (?:document|frame) with id/i.test(error.message)) {
        return 'pending';
      }
      throw new Error('The page could not complete the action.');
    } finally {
      if (presentation) signal.removeEventListener('abort', cancel);
    }
    signal.throwIfAborted();
    // Embedded players and widgets live in child frames; try them one at a time so only one acts.
    if (injection?.result === 'pending' && frameSteps.has(step.type) && Date.now() - framesTried >= 500) {
      framesTried = Date.now();
      const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null) ?? [];
      for (const child of frames) {
        if (child.frameId === 0 || child.errorOccurred || !webUrl(child.url)) continue;
        signal.throwIfAborted();
        // Stop must also cancel a presentation running in this child document.
        const childTarget = { tabId, documentIds: [child.documentId] };
        const cancelChild = () => void chrome.scripting.executeScript({
          target: childTarget, func: cancelPresentation, args: [presentation], injectImmediately: true
        }).catch(() => {});
        if (presentation) signal.addEventListener('abort', cancelChild, { once: true });
        const [probe] = await chrome.scripting.executeScript({
          target: childTarget, func: actOnPage, args: [step, next, presentation, null, false, null, highlight]
        }).catch(() => []).finally(() => signal.removeEventListener('abort', cancelChild));
        signal.throwIfAborted();
        if (probe?.result && probe.result !== 'pending') {
          injection = probe;
          break;
        }
      }
    }
    // Only a delivered action counts; a step still looking for its target does not excuse a user Back.
    if (injection?.result === 'done') markPageAction(step, tabId);
    if (injection?.result === 'http-error') throw new Error('The page returned an HTTP error.');
    if (injection?.result === 'invalid-selector') throw new Error('Invalid selector: ' + step.selector);
    if (injection?.result === 'missing-option') throw new Error(`Could not find the option "${step.text}" in that dropdown.`);
    if (injection?.result === 'invalid-link') throw new Error('The link to the next walkthrough tab changed.');
    if (!injection?.result) {
      if (login) return 'pause';
      throw new Error('The page could not complete the action.');
    }
    return injection.result;
  };
  let result = await poll(deadline, signal, attempt);
  if (result === 'submitted') {
    loginSubmitted = true;
    result = await poll(Date.now() + timeout, signal, attempt);
  }
  if (login && ['pause', 'pending', 'wrong-site', 'insecure'].includes(result)) {
    const generation = await rememberGeneration().catch(() => null);
    const reason = !generation ? '' : remembered?.generation !== generation ? `No remembered password for ${step.name}. `
      : result === 'wrong-site' ? `This page isn't on ${step.name}'s allowed sites. `
      : result === 'insecure' ? 'Remembered passwords are only used on HTTPS pages. '
      : "The sign-in form couldn't be filled safely. ";
    return { pauseMessage: reason + loginPrompt };
  }
  if (result !== 'pending') return result;
  const issue = await explainTimeout(tabId, step, stepTimeout);
  if (allowAi && frameSteps.has(step.type) && issue.missing) return { missingTarget: issue.message };
  throw new Error(issue.message);
}

const frameSteps = new Set(['click', 'type', 'wait_for']);

async function suggestAiChoice(tabId, step, signal, windowId, error) {
  let settings;
  // Only reached with the setting on, so the reason never shows when AI fallback is off.
  const giveUp = reason => {
    const text = `AI fallback (${settings.label}): ${reason}`;
    return { reason: /[.!?]$/.test(text) ? text : text + '.' };
  };
  try {
    const preference = await chrome.storage.local.get([aiFallbackSetting, aiProviderSetting]);
    if (preference[aiFallbackSetting] !== true) return;
    const provider = preference[aiProviderSetting] ?? defaultAiProvider;
    settings = aiProviders[Object.hasOwn(aiProviders, provider) ? provider : defaultAiProvider];
    if (!Object.hasOwn(aiProviders, provider)) return giveUp('unsupported provider.');
    const tab = await replayTab(tabId, windowId);
    if (tab.pendingUrl) return giveUp('the page was still loading.');
    // Playbook steps have no saved frame selector. A missing target uses the main document.
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (!frame || frame.errorOccurred || !webUrl(frame.url) || isMeetingPage(frame.url)) return giveUp('could not read the page.');
    const snapshot = crypto.randomUUID();
    signal.throwIfAborted();
    await chrome.scripting.executeScript({ target: { tabId, documentIds: [frame.documentId] }, files: ['content.js'] });
    const collected = await chrome.tabs.sendMessage(tabId, { kind: 'runner.ai.collect', id: snapshot, action: step.type },
      { documentId: frame.documentId });
    signal.throwIfAborted();
    if (!collected) return giveUp('could not read the page.');
    if (!collected.candidates?.length) return giveUp('no usable elements on the page.');
    const options = await chrome.storage.local.get([aiFallbackSetting, aiProviderSetting, settings.key, settings.model]);
    if (options[aiFallbackSetting] !== true) return;
    if ((options[aiProviderSetting] ?? defaultAiProvider) !== provider) return giveUp('the provider changed during the run.');
    const apiKey = options[settings.key]?.trim();
    if (!apiKey) return giveUp(`no API key saved for ${settings.label}.`);
    const result = await healStep({ step, ...collected, provider, apiKey, model: options[settings.model], signal });
    signal.throwIfAborted();
    if (result.error) return giveUp(result.error);
    const candidate = collected.candidates[result.index];
    const label = (candidate.ariaLabel || candidate.text || candidate.placeholder || candidate.title || candidate.id || candidate.tag)
      .replaceAll(apiKey, '[redacted]');
    const confirmation = step.type !== 'wait_for' && (Boolean(step.submit) || candidate.destructive);
    return { tabId, documentId: frame.documentId, snapshot, index: result.index, label, confirmation, error,
      gone: `AI fallback (${settings.label}): the suggested element changed before it could be used.` };
  } catch {
    signal.throwIfAborted();
    return settings && giveUp('could not read the page.');
  }
}

async function applyAiChoice(choice, step, signal, windowId) {
  try {
    const { [aiFallbackSetting]: enabled } = await chrome.storage.local.get(aiFallbackSetting);
    if (enabled !== true) return false;
    const tab = await replayTab(choice.tabId, windowId);
    if (tab.pendingUrl || !webUrl(tab.url)) return false;
    const frame = await chrome.webNavigation.getFrame({ tabId: choice.tabId, frameId: 0 });
    if (frame?.documentId !== choice.documentId || frame.errorOccurred || !webUrl(frame.url) || isMeetingPage(frame.url)) return false;
    signal.throwIfAborted();
    // As for ordinary clicks, the healed click's own navigation can be reported before it returns.
    const [injection] = await trackPageAction(step, choice.tabId, () => chrome.scripting.executeScript({
      target: { tabId: choice.tabId, documentIds: [choice.documentId] }, func: actOnPage,
      args: [step, null, null, null, false, { snapshot: choice.snapshot, index: choice.index }]
    }));
    signal.throwIfAborted();
    return injection?.result === 'done';
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

function healedMessage(number, step, label) {
  const action = { click: 'clicked', type: 'typed in', wait_for: 'found' }[step.type];
  return `Step ${number} healed by AI: ${action} '${label}'. Update the playbook to fix it.`;
}

// Turns a timeout into the most useful reason found in any frame of the page.
async function explainTimeout(tabId, step, ms) {
  const seconds = +(ms / 1000).toFixed(1);
  if (step.type === 'open') return { message: `The page did not finish loading within ${seconds} seconds.` };
  if (!frameSteps.has(step.type) && step.type !== 'open_tab') {
    return { message: 'The page or target did not become ready before the timeout.' };
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, func: diagnoseOnPage, args: [step]
  }).catch(() => []);
  const states = results.map(item => item?.result);
  const label = step.selector ? `the element "${step.selector}"` : `"${step.type === 'type' ? step.target : step.text}"`;
  if (states.includes('loading')) return { message: `The page was still loading after ${seconds} seconds.` };
  if (states.includes('disabled')) return { message: `Found ${label}, but it stayed disabled for ${seconds} seconds.` };
  if (states.includes('visible')) return { message: `Found ${label}, but the page did not accept the action.` };
  if (states.includes('hidden')) {
    return { message: `Found ${label}, but it stayed hidden. It may only appear after a hover, an open menu or more scrolling.` };
  }
  return { missing: states.includes('missing'),
    message: `Could not find ${label} on this page after ${seconds} seconds. The page may have changed; edit or re-record this step.` };
}

// Runs in each frame. Self-contained: classifies the step's target as missing, hidden, disabled or visible.
function diagnoseOnPage(step) {
  if (document.readyState === 'loading') return 'loading';
  const normalize = value => (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const deepAll = (selector, root = document, found = []) => {
    found.push(...root.querySelectorAll(selector));
    for (const host of root.querySelectorAll('*')) if (host.shadowRoot) deepAll(selector, host.shadowRoot, found);
    return found;
  };
  const visible = node => {
    const { width, height } = node.getBoundingClientRect();
    return width > 0 && height > 0 && !['hidden', 'collapse'].includes(getComputedStyle(node).visibility);
  };
  let matches;
  try {
    if (step.selector) matches = deepAll(step.selector);
    else {
      const wanted = normalize(step.type === 'type' ? step.target : step.text);
      matches = deepAll('*').filter(element => {
        const names = [element.getAttribute('aria-label'), element.getAttribute('placeholder'),
          element.getAttribute('title'), element.getAttribute('alt'), ...Array.from(element.labels ?? [], label => label.textContent)];
        if (names.some(name => normalize(name) === wanted)) return true;
        const own = Array.from(element.childNodes, child => child.nodeType === Node.TEXT_NODE ? child.textContent : '').join(' ');
        if (Boolean(wanted) && normalize(own).includes(wanted)) return true;
        // Text split across child elements ("Speed" + "1×"), as the runner matches it; leaf-most matches only.
        const spaced = normalize(Array.from(element.children, child => child.textContent).join(' '));
        return Boolean(wanted) && element.children.length > 1 && spaced.includes(wanted) &&
          !Array.from(element.children).some(child => normalize(child.textContent).includes(wanted));
      });
    }
  } catch {
    return 'missing';
  }
  const shown = matches.filter(visible);
  if (!matches.length) return 'missing';
  if (!shown.length) return 'hidden';
  return shown.every(element => element.matches(':disabled, [aria-disabled="true"]')) ? 'disabled' : 'visible';
}

function cancelPresentation(id) {
  const presentations = globalThis.playbookPresentations ??= new Map();
  const controller = presentations.get(id);
  if (controller) controller.abort();
  else {
    presentations.set(id, null);
    setTimeout(() => presentations.delete(id), 5_000);
  }
}

// Runs in the main frame's isolated world. Return pending only before delivering an action.
function actOnPage(step, next, presentation, remembered, loginSubmitted, healing, highlight = true) {
  if (document.readyState === 'loading') return 'pending';
  function visible(node) {
    const { width, height } = node.getBoundingClientRect();
    return node.isConnected && width > 0 && height > 0 &&
      !['hidden', 'collapse'].includes(getComputedStyle(node).visibility);
  }
  const suitable = node => !node.matches('script, style, head, input[type=password]');
  // gap ' ' separates child elements, matching recorded innerText such as "Speed 1×" built from <span>Speed</span><span>1×</span>.
  const textOf = (node, gap = '') => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node instanceof Element && !suitable(node)) return '';
    if (node.matches?.('textarea, select, input:not([type=checkbox], [type=image], [type=radio])')) return node.value;
    return Array.from(node.childNodes, child => textOf(child, gap)).join(gap) + (node.shadowRoot ? gap + textOf(node.shadowRoot, gap) : '');
  };
  const collapse = value => value.replace(/\s+/g, ' ').trim();
  const hasText = (element, text) => textOf(element).includes(text) || collapse(textOf(element, ' ')).includes(collapse(text));
  function* byText(scope, text) {
    let hasMatch = false;
    for (const child of (scope.shadowRoot ?? scope).children) {
      if (!suitable(child)) continue;
      for (const match of byText(child, text)) {
        hasMatch = true;
        yield match;
      }
    }
    if (!hasMatch && scope instanceof Element && hasText(scope, text)) yield scope;
  }
  // Web components (video players, design systems) keep controls in open shadow roots.
  function deepAll(selector, root = document, found = []) {
    found.push(...root.querySelectorAll(selector));
    for (const host of root.querySelectorAll('*')) if (host.shadowRoot) deepAll(selector, host.shadowRoot, found);
    return found;
  }
  const normalize = value => value?.trim().replace(/\s+/g, ' ').toLowerCase();
  function accessibleNames(element) {
    const named = element.getAttribute('aria-labelledby')?.split(/\s+/)
      .map(id => element.getRootNode().getElementById?.(id)?.textContent ?? '').join(' ');
    return [element.getAttribute('aria-label'), named, ...Array.from(element.labels ?? [], label => label.textContent)];
  }
  function namedField(label) {
    const expected = normalize(label);
    return deepAll('input, textarea, [contenteditable="true"]').find(field => {
      if (!visible(field) || field.disabled) return false;
      return [...accessibleNames(field), field.getAttribute('placeholder')].some(value => normalize(value) === expected);
    });
  }
  function visibleTarget(action) {
    // Responsive sites often keep a hidden copy (e.g. desktop vs mobile nav); use the visible match.
    if (action.selector) return deepAll(action.selector).find(visible);
    if (action.type === 'type') return namedField(action.target);
    for (const target of byText(document, action.text)) if (visible(target)) return target;
    const expected = normalize(action.text);
    const candidates = '[aria-label], [aria-labelledby], button, input:is([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset])';
    return deepAll(candidates).find(target => visible(target) &&
      (action.type === 'wait_for' || !target.matches(':disabled')) &&
      accessibleNames(target).some(value => normalize(value) === expected));
  }
  async function present(target, action) {
    const presentations = globalThis.playbookPresentations ??= new Map();
    if (presentations.has(presentation)) return 'done';
    const controller = new AbortController();
    const { signal } = controller;
    const overlay = document.createElement('div');
    overlay.setAttribute('data-playbook-highlight', '');
    overlay.setAttribute('aria-hidden', 'true');
    Object.assign(overlay.style, {
      all: 'initial', display: 'block', position: 'fixed', zIndex: '2147483647', pointerEvents: 'none',
      outline: '3px solid #f97316', boxShadow: '0 0 12px 3px #f9731699'
    });
    let frame;
    function updateHighlight() {
      const { top, left, width, height } = target.getBoundingClientRect();
      Object.assign(overlay.style, {
        top: top + 'px', left: left + 'px', width: width + 'px', height: height + 'px'
      });
      frame = requestAnimationFrame(updateHighlight);
    }
    presentations.set(presentation, controller);
    try {
      try {
        // Without the highlight, the paced pause before acting stays.
        if (highlight) {
          document.documentElement.append(overlay);
          updateHighlight();
        }
        await waitOnPage(600, signal);
      } finally {
        if (frame !== undefined) cancelAnimationFrame(frame);
        overlay.remove();
      }
      signal.throwIfAborted();
      return await action(signal);
    } catch (error) {
      if (signal.aborted) return 'done';
      throw error;
    } finally {
      presentations.delete(presentation);
    }
  }
  function waitOnPage(ms, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }, ms);
      function cancel() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
  function typeValue(field, value) {
    if (field.isContentEditable) field.textContent = value;
    else {
      const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
        : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
    }
    field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }
  function submitRememberedLogin(passwords) {
    const [password] = passwords;
    const form = password?.form;
    if (passwords.length !== 1 || !form || password.matches(':disabled, [readonly], [autocomplete=new-password i]')) return 'pause';
    // Same rule as secureLoginUrl in logins.js; injected functions cannot import it.
    const secure = url => url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase().replace(/\.$/, '')));
    if (!secure(location) || !secure(new URL(form.action))) return 'insecure';
    const allowedForm = () => {
      const destination = new URL(form.action);
      const hostname = destination.hostname.toLowerCase().replace(/\.$/, '');
      const target = form.getAttribute('target') ?? document.querySelector('base[target]')?.target ?? '';
      // GET would expose the password in the URL. Do not submit into another tab or a different site.
      return location.origin === remembered.origin && form.isConnected && password.form === form &&
        form.method === 'post' && ['', '_self'].includes(target.toLowerCase()) &&
        secure(location) && secure(destination) && !destination.username && !destination.password &&
        remembered.allowed_domains.some(domain => hostname === domain || hostname.endsWith('.' + domain));
    };
    if (!allowedForm()) return 'pause';
    if (remembered.username) {
      const fields = Array.from(form.elements).filter(field => field instanceof HTMLInputElement &&
        field.matches('input:is([type=text], [type=email], [type=tel], :not([type])):not(:disabled, [readonly])') && visible(field));
      const named = fields.filter(field => /user(?:name|.?id)?|e.?mail|login|account/i.test(
        [field.autocomplete, field.name, field.id, ...accessibleNames(field)].join(' ')));
      const candidates = named.length ? named : fields;
      if (candidates.length !== 1) return 'pause';
      typeValue(candidates[0], remembered.username);
      candidates[0].dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (!allowedForm() || !visible(password) || password.matches(':disabled, [readonly]')) return 'pause';
    typeValue(password, remembered.password);
    password.dispatchEvent(new Event('change', { bubbles: true }));
    if (!allowedForm()) return 'pause';
    HTMLFormElement.prototype.requestSubmit.call(form);
    return 'submitted';
  }
  function finishTyping(field) {
    field.dispatchEvent(new Event('change', { bubbles: true }));
    if (step.submit) {
      if (!visible(field) || field.matches(':disabled')) throw new Error('The field changed while typing.');
      pressKeys('Enter', field);
    }
    return 'done';
  }
  function focusField(field) {
    field.focus();
    return field.isConnected;
  }
  async function typeForPresentation(field, signal) {
    if (!visible(field) || field.matches(':disabled, [readonly]') || !focusField(field)) return 'pending';
    const characters = [...step.text];
    const interval = Math.min(60, 2_500 / characters.length);
    const start = performance.now();
    let value = '';
    if (field.matches('input[type=password]')) throw new Error('Sign in manually.');
    if (!characters.length) typeValue(field, value);
    for (const [index, character] of characters.entries()) {
      const remaining = start + interval * (index + 1) - performance.now();
      if (remaining > 0) await waitOnPage(remaining, signal);
      signal.throwIfAborted();
      if (!field.isConnected || field.matches(':disabled, [readonly], input[type=password]')) {
        throw new Error('The field changed while typing.');
      }
      value += character;
      typeValue(field, value);
    }
    return finishTyping(field);
  }
  // Synthetic keys do not move a native dropdown, so move it the way Chrome does for a closed one:
  // Home/End/arrows skip disabled options, and change fires on Enter or after the last of these keys.
  function chooseByKey(field, key, following) {
    const started = globalThis.playbookSelectStart ??= new WeakMap();
    const enabled = [...field.options].filter(option => !option.matches(':disabled'));
    const at = enabled.indexOf(field.options[field.selectedIndex]);
    const moves = { Home: 0, End: enabled.length - 1, ArrowDown: Math.min(at + 1, enabled.length - 1), ArrowUp: Math.max(at - 1, 0) };
    if (Object.hasOwn(moves, key) && enabled.length) {
      if (!started.has(field)) started.set(field, field.selectedIndex);
      field.selectedIndex = enabled[moves[key]].index;
    }
    const more = following?.type === 'key' && Object.hasOwn(moves, following.keys);
    if (started.has(field) && (key === 'Enter' || !more)) {
      const changed = started.get(field) !== field.selectedIndex;
      started.delete(field);
      if (changed) {
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  }
  // shortcut: synthetic events are ignored by sites that require trusted input, move to chrome.debugger if that happens.
  function pressKeys(keys, target = document.activeElement ?? document.body) {
    const parts = keys.split('+');
    const aliases = { Ctrl: 'Control', Cmd: 'Meta', Plus: '+', Space: ' ' };
    const key = aliases[parts.at(-1)] ?? parts.at(-1);
    const held = new Set(parts.slice(0, -1).map(part => aliases[part] ?? part));
    const event = (type, pressed) => target.dispatchEvent(new KeyboardEvent(type, {
      key: pressed, bubbles: true, cancelable: true, composed: true,
      ctrlKey: held.has('Control'), metaKey: held.has('Meta'), shiftKey: held.has('Shift'), altKey: held.has('Alt')
    }));
    for (const modifier of held) event('keydown', modifier);
    const allowed = event('keydown', key);
    if (allowed && !held.size && (key === 'Enter' || key === ' ')) {
      const isEnter = key === 'Enter';
      if (target.matches('button, input:is([type=button], [type=submit], [type=reset])') ||
          (isEnter && target.matches('a[href]'))) target.click();
      else if (isEnter && target.matches('input') && target.form) {
        const submitter = [...target.form.elements].find(item => item.type === 'submit');
        if (submitter) submitter.click();
        else target.form.requestSubmit();
      }
    }
    event('keyup', key);
    for (const modifier of [...held].reverse()) {
      held.delete(modifier);
      event('keyup', modifier);
    }
    // Whether the page let the key's default action happen.
    return allowed;
  }

  let target;
  if (['click', 'open_tab', 'type', 'wait_for'].includes(step.type)) {
    try {
      target = healing ? globalThis.playbookAiTarget?.(healing.snapshot, healing.index) : visibleTarget(step);
    } catch (error) {
      if (step.selector && error.name === 'SyntaxError') return 'invalid-selector';
      throw error;
    }
    if (healing && (!target || !visible(target) || target.matches('input[type=password]'))) return 'pending';
    if (!target && step.type === 'click' && /^\d{1,2}(:\d{2}){1,2}$/.test(step.text?.trim() ?? '')) {
      // A click on a video timeline records only the hover time ("0:39"); seek the page's video there instead.
      const media = deepAll('video, audio');
      const player = media.find(item => item.readyState > 0) ?? media[0];
      if (player) {
        player.currentTime = step.text.trim().split(':').reduce((total, part) => total * 60 + Number(part), 0);
        return 'done';
      }
    }
    // shortcut: replayed clicks are not user gestures, so a page never enters fullscreen; its "Exit" step is a no-op.
    // Likewise Chrome may refuse to start unmuted playback, so "Pause" with nothing playing is already done.
    if (!target && step.type === 'click' && (
      (/^exit full ?screen$/i.test(step.text?.trim() ?? '') && !document.fullscreenElement) ||
      (/^pause$/i.test(step.text?.trim() ?? '') && deepAll('video, audio').every(media => media.paused)))) {
      return 'done';
    }
    if (!target) return 'pending';
  }

  switch (step.type) {
    case 'open': {
      const status = performance.getEntriesByType('navigation')[0]?.responseStatus;
      if (status && (status < 200 || status >= 300)) return 'http-error';
      break;
    }
    case 'open_tab':
    case 'click':
    case 'wait_for': {
      if (step.type === 'wait_for') break;
      if (target.matches(':disabled')) return 'pending';
      target.scrollIntoView({ block: 'center', inline: 'center' });
      const click = () => {
        if (!healing) target.focus?.({ preventScroll: true });
        if (!visible(target) || target.matches(':disabled')) return 'pending';
        if (step.type === 'open_tab') {
          if (!(target instanceof HTMLAnchorElement) || !target.hasAttribute('href') || target.hasAttribute('download')) {
            return 'invalid-link';
          }
          // Shadow-aware, like target lookup: the selector must match only the link being clicked.
          const matches = deepAll(step.selector);
          if (matches.length !== 1 || matches[0] !== target) return 'invalid-link';
          const live = new URL(target.href);
          const expected = new URL(step.url);
          if (live.origin !== expected.origin || live.pathname !== expected.pathname) return 'invalid-link';
          const original = target.getAttribute('target');
          if (!step.modified && (target.target || document.querySelector('base[target]')?.target)?.toLowerCase() !== '_blank') {
            return 'invalid-link';
          }
          if (step.modified) target.target = '_blank';
          try {
            target.click();
          } finally {
            if (step.modified && target.target === '_blank') {
              if (original === null) target.removeAttribute('target');
              else target.setAttribute('target', original);
            }
          }
        } else {
          // Keep a single-tab walkthrough in its (shared) tab: links that would open a new tab open here.
          const link = target.closest?.('a[href]');
          const opensElsewhere = link && !['', '_self', '_parent', '_top'].includes(
            (link.getAttribute('target') ?? document.querySelector('base[target]')?.target ?? '').toLowerCase());
          const original = link?.getAttribute('target');
          if (opensElsewhere) link.target = '_self';
          try {
            if (typeof target.click === 'function') target.click();
            else target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
          } finally {
            if (opensElsewhere) {
              if (original === null) link.removeAttribute('target');
              else link.setAttribute('target', original);
            }
          }
        }
        return 'done';
      };
      return presentation ? present(target, click) : click();
    }
    case 'type': {
      const field = target;
      if (field instanceof HTMLSelectElement) {
        // A dropdown choice: the option's visible label, else its value.
        if (field.matches(':disabled') || !field.options.length) return 'pending';
        const options = [...field.options];
        const option = options.find(item => item.label.trim() === step.text.trim()) ??
          options.find(item => item.value === step.text);
        if (!option) return 'missing-option';
        const choose = () => {
          if (!healing) field.focus?.({ preventScroll: true });
          field.selectedIndex = option.index;
          field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          field.dispatchEvent(new Event('change', { bubbles: true }));
          return 'done';
        };
        field.scrollIntoView({ block: 'center', inline: 'center' });
        return presentation ? present(field, choose) : choose();
      }
      if (field.matches(':disabled, [readonly]')) return 'pending';
      if (field.matches('input[type=password]')) throw new Error('Sign in manually.');
      if (presentation) {
        field.scrollIntoView({ block: 'center', inline: 'center' });
        return present(field, signal => typeForPresentation(field, signal));
      }
      if (!focusField(field)) return 'pending';
      if (healing && field.matches('input[type=password], :disabled, [readonly]')) return 'pending';
      typeValue(field, step.text);
      return finishTyping(field);
    }
    case 'scroll': {
      const { direction, amount = 'page' } = step;
      if (direction === 'top' || direction === 'bottom') {
        window.scrollTo(0, direction === 'top' ? 0 : document.documentElement.scrollHeight);
      } else {
        const pixels = { line: 40, half: innerHeight / 2, page: innerHeight };
        window.scrollBy(0, direction === 'down' ? pixels[amount] : -pixels[amount]);
      }
      break;
    }
    case 'key': {
      const field = document.activeElement;
      // A page that cancels the key handles it itself, so the dropdown is not moved a second time.
      const allowed = pressKeys(step.keys);
      if (allowed && field instanceof HTMLSelectElement && !field.multiple && document.activeElement === field) {
        chooseByKey(field, step.keys, next);
      }
      break;
    }
    case 'login': {
      const passwords = (remembered || loginSubmitted ? deepAll('input[type=password]')
        : Array.from(document.querySelectorAll('input[type=password]'))).filter(visible);
      if (loginSubmitted) {
        if (performance.getEntriesByType('navigation')[0]?.responseStatus >= 400) return 'pause';
        return passwords.length ? 'pending' : 'done';
      }
      if (passwords.length) {
        try {
          return remembered ? submitRememberedLogin(passwords) : 'pause';
        } catch {
          return 'pause';
        }
      }
      try {
        if (['click', 'type', 'wait_for'].includes(next?.type) && visibleTarget(next)) return 'done';
      } catch {
        // Leave an invalid selector's failure to the step that uses it.
      }
      return 'pending';
    }
  }
  return 'done';
}
