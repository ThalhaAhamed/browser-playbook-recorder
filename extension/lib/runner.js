import { webUrl } from '../core/playbook.js';

const timeout = 5_000;
const targetTimeout = 15_000;
const stepTimeouts = { open: 30_000, click: targetTimeout, type: targetTimeout };
const loginPrompt = 'Sign in on the page, then choose Continue';
export const navigationStop = 'Stopped: the tab was navigated away during the walkthrough.';
export const pacingSetting = 'presenterPacing';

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
  const { tabId, playbook, say, pacing } = run;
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
      } else if (await replayStep(tabId, step, next, signal, pacing.enabled) === 'pause') {
        signal.throwIfAborted();
        return { status: 'paused', message: loginPrompt, say, resume: { tabId, playbook, index: index + 1, progress, pacing } };
      }
      if (pacing.enabled && pacing.seconds > 0 && index + 1 < total) {
        if (step.type === 'say') await publish({ status: 'running', message: progress, say });
        await wait(pacing.seconds * 1_000, signal);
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

async function replayStep(tabId, step, next, signal, paced) {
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
    const target = { tabId, documentIds: [frame.documentId] };
    const presentation = paced && ['click', 'type'].includes(step.type) ? crypto.randomUUID() : null;
    const cancel = () => {
      void chrome.scripting.executeScript({
        target, func: cancelPresentation, args: [presentation], injectImmediately: true
      }).catch(() => {});
    };
    if (presentation) signal.addEventListener('abort', cancel, { once: true });
    let injection;
    try {
      [injection] = await chrome.scripting.executeScript({
        target, func: actOnPage, args: [step, next, presentation], injectImmediately: true
      });
    } catch (error) {
      signal.throwIfAborted();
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
    if (injection?.result === 'http-error') throw new Error('The page returned an HTTP error.');
    if (injection?.result === 'invalid-selector') throw new Error('Invalid selector: ' + step.selector);
    if (!injection?.result) throw new Error('The page could not complete the action.');
    return injection.result;
  });
  if (result !== 'pending') return result;
  if (step.type === 'login') return 'pause';
  throw new Error('The page or target did not become ready before the timeout.');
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
function actOnPage(step, next, presentation) {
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
    const expected = normalize(action.text);
    const candidates = '[aria-label], [aria-labelledby], button, input:is([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset])';
    return [...document.querySelectorAll(candidates)].find(target => visible(target) &&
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
        document.documentElement.append(overlay);
        updateHighlight();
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

  let target;
  if (['click', 'type', 'wait_for'].includes(step.type)) {
    try {
      target = visibleTarget(step);
    } catch (error) {
      if (step.selector && error.name === 'SyntaxError') return 'invalid-selector';
      throw error;
    }
    if (!target) return 'pending';
  }

  switch (step.type) {
    case 'open': {
      const status = performance.getEntriesByType('navigation')[0]?.responseStatus;
      if (status && (status < 200 || status >= 300)) return 'http-error';
      break;
    }
    case 'click':
    case 'wait_for': {
      if (step.type === 'wait_for') break;
      if (target.matches(':disabled')) return 'pending';
      target.scrollIntoView({ block: 'center', inline: 'center' });
      const click = () => {
        target.focus?.({ preventScroll: true });
        if (!visible(target) || target.matches(':disabled')) return 'pending';
        if (typeof target.click === 'function') target.click();
        else target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
        return 'done';
      };
      return presentation ? present(target, click) : click();
    }
    case 'type': {
      const field = target;
      if (field.matches(':disabled, [readonly]')) return 'pending';
      if (field.matches('input[type=password]')) throw new Error('Sign in manually.');
      if (presentation) {
        field.scrollIntoView({ block: 'center', inline: 'center' });
        return present(field, signal => typeForPresentation(field, signal));
      }
      if (!focusField(field)) return 'pending';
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
