import { webUrl } from '../core/playbook.js';

const timeout = 5_000;
const targetTimeout = 15_000;
const stepTimeouts = { open: 30_000, click: targetTimeout, type: targetTimeout };
const loginPrompt = 'Sign in on the page, then choose Continue';
export const navigationStop = 'Stopped: the tab was navigated away during the walkthrough.';

export function assertOutsideMeeting(...urls) {
  if (urls.some(isMeetingPage)) {
    throw new Error('Switch to the tab you want to share, not the meeting tab.');
  }
}

export function isMeetingPage(value) {
  const url = webUrl(value);
  return url?.protocol === 'https:' && url.hostname === 'meet.google.com';
}

function stepLabel(step) {
  switch (step.type) {
    case 'open': return 'Open ' + step.url;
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
  const { tabId, playbook, say } = run;
  const total = playbook.steps.length;
  let progress = run.progress;
  try {
    for (let index = run.index; index < total; index++) {
      signal.throwIfAborted();
      const step = playbook.steps[index];
      progress = 'Step ' + (index + 1) + ' of ' + total + ': ' + stepLabel(step);
      await publish({ status: 'running', message: progress, say });
      signal.throwIfAborted();
      const next = step.type === 'login' ? playbook.steps[index + 1] ?? null : null;
      if (step.type === 'say') {
        say.push(step.text);
      } else if (await replayStep(tabId, step, next, signal) === 'pause') {
        signal.throwIfAborted();
        return { status: 'paused', message: loginPrompt, say, resume: { tabId, playbook, index: index + 1, progress } };
      }
    }
    return { status: 'finished', message: 'Finished', say };
  } catch (error) {
    return cancelledOrFailed(signal, progress, error.message, say);
  }
}

export function cancelledOrFailed(signal, progress, reason, say) {
  if (signal?.reason === 'Stopped' || signal?.reason === navigationStop) {
    return { status: 'stopped', message: signal.reason, say };
  }
  return { status: 'failed', message: [progress, signal?.reason || reason].filter(Boolean).join(' — '), say };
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

async function replayTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => {
    throw new Error('The replay tab closed.');
  });
  assertOutsideMeeting(tab.url, tab.pendingUrl);
  return tab;
}

async function replayStep(tabId, step, next, signal) {
  const stepTimeout = step.type === 'wait_for' ? step.timeout_ms ?? targetTimeout
    : stepTimeouts[step.type] ?? timeout;
  const deadline = Date.now() + stepTimeout;
  const frameOptions = { tabId, frameId: 0 };
  let before;
  if (step.type === 'open') {
    await replayTab(tabId);
    before = await chrome.webNavigation.getFrame(frameOptions);
    assertOutsideMeeting(before?.url, step.url);
    signal.throwIfAborted();
    await chrome.tabs.update(tabId, { url: step.url });
  }
  const result = await poll(deadline, signal, async () => {
    const tab = await replayTab(tabId);
    if (tab.pendingUrl) return 'pending';
    if (!webUrl(tab.url)) throw new Error('The tab is no longer on an HTTP or HTTPS page.');
    const frame = await chrome.webNavigation.getFrame(frameOptions);
    if (!frame || (before?.documentId === frame.documentId && before?.url === frame.url)) return 'pending';
    assertOutsideMeeting(frame.url);
    if (frame.errorOccurred) throw new Error('The page could not be opened.');
    signal.throwIfAborted();
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [frame.documentId] }, func: actOnPage, args: [step, next], injectImmediately: true
    }).catch(async error => {
      const current = await chrome.webNavigation.getFrame(frameOptions);
      // If the browser never injected into this document, it is safe to try the next one.
      if (current?.documentId !== frame.documentId && /No (?:document|frame) with id/i.test(error.message)) {
        return [{ result: 'pending' }];
      }
      throw new Error('The page could not complete the action.');
    });
    if (injection?.result === 'http-error') throw new Error('The page returned an HTTP error.');
    if (!injection?.result) throw new Error('The page could not complete the action.');
    return injection.result;
  });
  if (result !== 'pending') return result;
  if (step.type === 'login') return 'pause';
  throw new Error('The page or target did not become ready before the timeout.');
}

// Runs in the main frame's isolated world. Return pending only before delivering an action.
function actOnPage(step, next) {
  if (document.readyState === 'loading') return 'pending';
  function visible(node) {
    const { width, height } = node.getBoundingClientRect();
    return node.isConnected && width > 0 && height > 0 &&
      !['hidden', 'collapse'].includes(getComputedStyle(node).visibility);
  }
  const suitable = node => !node.matches('script, style, head, input[type=password]');
  const textOf = node => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node instanceof Element && !suitable(node)) return '';
    if (node.matches?.('textarea, select, input:not([type=checkbox], [type=image], [type=radio])')) return node.value;
    return Array.from(node.childNodes, textOf).join('') + (node.shadowRoot ? textOf(node.shadowRoot) : '');
  };
  function* byText(scope, text) {
    let hasMatch = false;
    for (const child of (scope.shadowRoot ?? scope).children) {
      if (!suitable(child)) continue;
      for (const match of byText(child, text)) {
        hasMatch = true;
        yield match;
      }
    }
    if (!hasMatch && scope instanceof Element && textOf(scope).includes(text)) yield scope;
  }
  const normalize = value => value?.trim().replace(/\s+/g, ' ').toLowerCase();
  function accessibleNames(element) {
    const named = element.getAttribute('aria-labelledby')?.split(/\s+/)
      .map(id => document.getElementById(id)?.textContent ?? '').join(' ');
    return [element.getAttribute('aria-label'), named, ...Array.from(element.labels ?? [], label => label.textContent)];
  }
  function namedField(label) {
    const expected = normalize(label);
    return [...document.querySelectorAll('input, textarea, [contenteditable="true"]')].find(field => {
      if (!visible(field) || field.disabled) return false;
      return [...accessibleNames(field), field.getAttribute('placeholder')].some(value => normalize(value) === expected);
    });
  }
  function visibleTarget(action) {
    if (action.selector) {
      const target = document.querySelector(action.selector);
      return target && visible(target) ? target : undefined;
    }
    if (action.type === 'type') return namedField(action.target);
    for (const target of byText(document, action.text)) if (visible(target)) return target;
    if (action.type !== 'click') return;
    const expected = normalize(action.text);
    const candidates = '[aria-label], [aria-labelledby], button, input:is([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset])';
    return [...document.querySelectorAll(candidates)].find(target => visible(target) && !target.matches(':disabled') &&
      accessibleNames(target).some(value => normalize(value) === expected));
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
    if (event('keydown', key) && !held.size && (key === 'Enter' || key === ' ')) {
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
  }

  switch (step.type) {
    case 'open': {
      const status = performance.getEntriesByType('navigation')[0]?.responseStatus;
      if (status && (status < 200 || status >= 300)) return 'http-error';
      break;
    }
    case 'click':
    case 'wait_for': {
      const target = visibleTarget(step);
      if (!target) return 'pending';
      if (step.type === 'wait_for') break;
      if (target.matches(':disabled')) return 'pending';
      target.scrollIntoView({ block: 'center', inline: 'center' });
      target.focus?.({ preventScroll: true });
      if (!visible(target) || target.matches(':disabled')) return 'pending';
      if (typeof target.click === 'function') target.click();
      else target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
      break;
    }
    case 'type': {
      const field = visibleTarget(step);
      if (!field || field.matches(':disabled, [readonly]')) return 'pending';
      if (field.matches('input[type=password]')) throw new Error('Sign in manually.');
      field.focus();
      if (!field.isConnected) return 'pending';
      if (field.isContentEditable) field.textContent = step.text;
      else {
        const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
          : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, step.text);
      }
      field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      if (step.submit) pressKeys('Enter');
      break;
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
    case 'key': pressKeys(step.keys); break;
    case 'login': {
      if ([...document.querySelectorAll('input[type=password]')].some(visible)) return 'pause';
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
