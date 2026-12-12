(() => {
  if (globalThis.miaRecorderInstalled) return;
  globalThis.miaRecorderInstalled = true;

  const builders = import(chrome.runtime.getURL('lib/recorder.js'));
  let listeners;
  let finish;
  let recordingId;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const textInputTypes = new Set(['text', 'search', 'email', 'tel', 'url', 'number']);

  function shortSelector(element) {
    const tag = element.localName;
    const root = element.getRootNode();
    const unique = selector => root.querySelectorAll(selector).length === 1;
    if (element.id) {
      // The converter needs the tag to recognize unsupported select changes.
      const id = `${tag === 'select' ? tag : ''}#${CSS.escape(element.id)}`;
      if (unique(id)) return id;
    }
    for (const attribute of ['data-testid', 'name', 'type']) {
      const value = element.getAttribute(attribute);
      if (!value) continue;
      const selector = `${tag}[${attribute}=${CSS.escape(value)}]`;
      if (unique(selector)) return selector;
    }
    if (unique(tag)) return tag;
    const parts = [];
    for (let node = element; node; node = node.parentElement) {
      const siblings = Array.from(node.parentNode?.children ?? []).filter(sibling => sibling.localName === node.localName);
      parts.unshift(siblings.length <= 1 ? node.localName : `${node.localName}:nth-of-type(${siblings.indexOf(node) + 1})`);
      if (unique(parts.join(' > '))) break;
    }
    return parts.join(' > ');
  }

  function fieldAttributes(element) {
    const control = element.matches('input, textarea, select, [contenteditable]');
    const referenced = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/)
      .map(id => element.getRootNode().getElementById(id)?.textContent).filter(Boolean).join(' ');
    const labels = Array.from(element.labels ?? []).map(label => label.innerText).join(' ');
    const placeholder = element.getAttribute('placeholder');
    const text = control ? '' : (element.innerText ?? '').trim().slice(0, 160);
    const buttonText = element.matches('input[type=submit], input[type=button], input[type=reset]')
      ? element.getAttribute('value') : '';
    return {
      control,
      type: element.getAttribute('type'),
      autocomplete: element.getAttribute('autocomplete'),
      name: element.getAttribute('name'),
      id: element.id,
      placeholder,
      accessibleName: referenced || element.getAttribute('aria-label') || labels ||
        element.getAttribute('alt') || buttonText || placeholder || element.getAttribute('title') || text,
      text
    };
  }

  function pageText(element) {
    const excluded = 'script, style, noscript, template';
    if (element.matches(excluded)) return '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return node.matches(excluded) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
    });
    let text = '';
    while (walker.nextNode()) text += walker.currentNode.data;
    return text;
  }

  function needsClickSelector(element, field) {
    const text = field.accessibleName?.replace(/\s+/g, ' ').trim();
    if (field.control || !text || !document.body?.contains(element)) return false;
    if (!pageText(element).includes(text)) return true;
    // Another text match within the body can make replay select a different target.
    for (let branch = element; branch?.parentElement && branch !== document.body; branch = branch.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling !== branch && pageText(sibling).replace(/\s+/g, ' ').includes(text)) return true;
      }
    }
    return false;
  }

  function start(id, { isSecret, isSignInPassword, makeStep }) {
    listeners?.abort();
    listeners = new AbortController();
    const pressed = new Set();
    const dirty = new Set();
    const flushed = new WeakSet();
    const appeared = new WeakMap();
    let lastClick = performance.now();
    // A field once seen as a password stays secret after a show-password toggle unmasks it.
    const passwords = new WeakSet();
    const secretFields = new WeakSet();
    const seenFields = new WeakSet();
    const signInField = element => isSignInPassword({ ...fieldAttributes(element), type: 'password' });
    const remember = element => {
      if (secretFields.has(element)) return;
      secretFields.add(element);
      if (!seenFields.has(element) && signInField(element)) passwords.add(element);
    };
    const knownPassword = element => {
      if (!passwords.has(element)) return false;
      if (signInField(element)) return true;
      passwords.delete(element);
      return false;
    };
    const observed = { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'type'],
      attributeOldValue: true };
    // A document observer does not see inside shadow roots, so each open one is watched too.
    const watchedRoots = new WeakSet();
    const watchRoot = root => {
      if (watchedRoots.has(root)) return;
      watchedRoots.add(root);
      observer.observe(root, observed);
      scan(root);
    };
    const scan = root => {
      for (const element of [root, ...root.querySelectorAll('*')]) {
        if (element.matches?.('input')) {
          if (element.type === 'password') remember(element);
          else if (!secretFields.has(element) && isSecret(fieldAttributes(element))) secretFields.add(element);
          seenFields.add(element);
        }
        if (element.shadowRoot) watchRoot(element.shadowRoot);
      }
    };
    const observer = new MutationObserver(records => {
      // Process type history before scanning added nodes, whose current type may already be text.
      for (const record of records) {
        if (record.attributeName !== 'type' || !record.target.matches('input')) continue;
        const element = record.target;
        const wasMasked = record.oldValue?.toLowerCase() === 'password';
        if (!wasMasked) seenFields.add(element);
        if (wasMasked || element.type === 'password') {
          remember(element);
          knownPassword(element);
        }
        seenFields.add(element);
      }
      const now = performance.now();
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof Element) {
            appeared.set(node, now);
            scan(node);
          }
        }
        if (record.attributeName === 'hidden' && !record.target.hidden) appeared.set(record.target, now);
      }
    });
    watchRoot(document);
    listeners.signal.addEventListener('abort', () => observer.disconnect(), { once: true });
    let username = '';
    let usernameInput;
    const usernameFields = 'input:not([type]), input[type=text], input[type=email], input[type=tel]';
    const pairedWith = passwordInput => {
      if (!usernameInput?.isConnected || !passwordInput.isConnected) return false;
      if (usernameInput.form || passwordInput.form) return usernameInput.form === passwordInput.form;
      let ancestor = passwordInput.parentElement;
      while (ancestor && !ancestor.contains(usernameInput)) ancestor = ancestor.parentElement;
      if (!ancestor || ancestor.matches('html, body, main, [role=main]')) return false;
      return [...ancestor.querySelectorAll(`input[type=password], ${usernameFields}`)]
        .every(input => input === usernameInput || input === passwordInput);
    };
    const describeField = element => {
      const root = element.getRootNode();
      if (root instanceof ShadowRoot && root.mode === 'open') watchRoot(root);
      if (element.matches('input[type=password]')) remember(element);
      seenFields.add(element);
      if (knownPassword(element)) return { type: 'password' };
      if (secretFields.has(element)) return { type: 'secret' };
      const field = { ...fieldAttributes(element), css: shortSelector(element) };
      if (field.control && isSecret(field)) {
        secretFields.add(element);
        return { type: 'secret' };
      }
      return field;
    };
    const emit = step => {
      if (step) chrome.runtime.sendMessage({ kind: 'recorder.step', id, step }).catch(() => {});
    };
    const add = (type, handle) => document.addEventListener(type, event => {
      if (event.isTrusted) handle(event, event.composedPath()[0]);
    }, { capture: true, passive: true, signal: listeners.signal });
    const fieldFor = node => node instanceof Element && node.closest(`input, textarea, select, ${editable}`);
    const change = element => {
      dirty.delete(element);
      const field = describeField(element);
      if (isSecret(field)) {
        // Only the background worker receives sign-in values, for the dashboard prefill.
        // A port reaches only the background worker; sendMessage would also reach the side panel.
        if (field.type === 'password' && username && element.value) {
          chrome.runtime.connect({ name: 'credential' }).postMessage({ id, username, password: element.value,
            paired: pairedWith(element) });
        }
        return makeStep({ type: 'change', field });
      }
      if (element.matches('input[type=file], input[type=hidden]')) return;
      const value = element.isContentEditable ? element.innerText : element.value;
      if (element.matches(usernameFields)) {
        username = value;
        usernameInput = element;
      }
      return makeStep({ type: 'change', field, value });
    };
    const flush = field => {
      emit(change(field));
      flushed.add(field);
    };

    add('click', (event, node) => {
      if (!(node instanceof Element)) return;
      if (event.detail === 0 && pressed.has('Enter')) return;
      const target = node.closest(`button, a, input, label, select, textarea, [role=button], [role=link], [role=option], ${editable}`) ?? node;
      // A label triggers a second click on its associated form control.
      if (target.control) return;
      const field = describeField(target);
      const textEntry = field.css && (target.matches(`textarea, ${editable}`) ||
        (target.matches('input') && textInputTypes.has(target.type)));
      let waitForTarget = false;
      if (field.control === false || !isSecret(field)) {
        for (let ancestor = target; ancestor; ancestor = ancestor.parentElement) {
          if ((appeared.get(ancestor) ?? 0) - lastClick >= 500) {
            waitForTarget = true;
            break;
          }
        }
      }
      lastClick = performance.now();
      emit(makeStep({ type: 'click', field, textEntry, preferCss: needsClickSelector(target, field), waitForTarget }));
    });
    add('input', (_, node) => {
      const field = fieldFor(node);
      if (field) flushed.delete(field);
      if (field && !field.matches('input[type=checkbox], input[type=radio], select')) {
        if (!dirty.has(field) && isSecret(describeField(field))) {
          chrome.runtime.sendMessage({ kind: 'recorder.secret', id }).catch(() => {});
        }
        dirty.add(field);
      }
    });
    add('change', (_, node) => {
      const field = fieldFor(node);
      if (field && !flushed.delete(field) && !field.matches('input[type=checkbox], input[type=radio]')) emit(change(field));
    });
    add('focusout', (_, node) => {
      const field = fieldFor(node);
      if (dirty.has(field)) flush(field);
    });
    add('keydown', (event, node) => {
      if (event.repeat || event.isComposing) return;
      const element = fieldFor(node);
      const field = element ? describeField(element) : undefined;
      if ((event.key === 'Tab' || (event.key === 'Enter' && !element?.matches('textarea, [contenteditable]'))) && dirty.has(element)) {
        // Preserve the order of typing and the following submit or focus change.
        flush(element);
      }
      const step = makeStep({ type: 'keyDown', key: event.key, field,
        ctrl: event.ctrlKey, meta: event.metaKey, alt: event.altKey, altGraph: event.getModifierState('AltGraph') });
      if (step) pressed.add(step.key);
      emit(step);
    });
    add('keyup', event => {
      if (pressed.delete(event.key)) emit({ type: 'keyUp', key: event.key });
    });
    add('scroll', (_, node) => {
      if (node === document) emit(makeStep({ type: 'scroll', x: scrollX, y: scrollY }));
      else if (node instanceof Element) {
        const field = describeField(node);
        // Native input scrolling follows the caret and can reveal credential length.
        if (isSecret(field)) return;
        emit(makeStep({ type: 'scroll', field, x: node.scrollLeft, y: node.scrollTop }));
      }
    });
    finish = () => {
      listeners.abort();
      return [...dirty].filter(element => element.isConnected).map(change).filter(Boolean);
    };
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.kind === 'recorder.activate') {
      if (Date.now() >= message.expiresAt) return reply(false);
      recordingId = message.id;
      builders.then(module => {
        if (recordingId !== message.id || Date.now() >= message.expiresAt) return reply(false);
        start(message.id, module);
        reply(true);
      }, () => reply(false));
      return true;
    }
    if (message.kind === 'recorder.deactivate' && message.id === recordingId) {
      recordingId = undefined;
      const pending = finish?.() ?? [];
      finish = undefined;
      reply(pending);
    }
  });
})();
