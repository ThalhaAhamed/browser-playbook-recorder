// After the user confirms, fills and saves the password on the agent's Logins tab.
// The extension keeps passwords only in Chrome memory for up to 10 minutes and never writes them to disk.
(() => {
  const otherSecret = /authenticator|totp|otp|2fa|secret|seed/i;

  const labelsOf = (root, input) => [
    input.getAttribute('aria-label'),
    input.getAttribute('aria-labelledby')?.trim().split(/\s+/)
      .map(id => root.getElementById?.(id)?.textContent).filter(Boolean).join(' '),
    input.closest('label')?.textContent,
    input.id && [...root.querySelectorAll('label')].find(label => label.getAttribute('for') === input.id)?.textContent
  ].filter(Boolean);
  const isOtherSecret = (root, input) => otherSecret.test([
    ...labelsOf(root, input), input.getAttribute('placeholder'), input.getAttribute('name'), input.id
  ].filter(Boolean).join(' '));
  const type = input => (input.getAttribute('type') ?? 'text').toLowerCase();
  const isPassword = (root, input) => type(input) === 'password' && !isOtherSecret(root, input);

  function findCard(root, name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const named = new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, 'i');
    let best;
    for (const input of root.querySelectorAll('input')) {
      if (!isPassword(root, input)) continue;
      const boundary = input.closest('section, article, .card');
      let node = input.parentElement;
      while (node && node !== boundary && !named.test(node.textContent ?? '')) node = node.parentElement;
      // The smallest container holding the name is that login's card, not the whole list.
      if (!node || node === root || ['html', 'body', 'main'].includes(node.localName) || !named.test(node.textContent ?? '')) continue;
      if (!best || node.querySelectorAll('*').length < best.querySelectorAll('*').length) best = node;
    }
    return best;
  }

  function setValue(input, value) {
    const setter = globalThis.HTMLInputElement &&
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    // React tracks the native setter, so plain assignment would be ignored on submit.
    if (setter) setter.call(input, value); else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fillLogin(root, name, { username, password } = {}) {
    try {
      if (!name || !username || !password) return false;
      const card = findCard(root, name);
      if (!card) return false;
      const inputs = [...card.querySelectorAll('input')];
      const passwordField = inputs.find(input => isPassword(root, input));
      if (!passwordField || passwordField.disabled || passwordField.readOnly) return false;
      const textField = input => ['text', 'email'].includes(type(input)) &&
        !input.disabled && !input.readOnly && !isOtherSecret(root, input);
      const userField = inputs.find(input => textField(input) &&
        labelsOf(root, input).some(label => /^username\s*\*?$/i.test(label.trim()))) ??
        inputs.slice(0, inputs.indexOf(passwordField)).findLast(input => textField(input) && input.value === '');
      if (!userField) return false;
      setValue(userField, username);
      setValue(passwordField, password);
      return card;
    } catch {
      return false;
    }
  }

  const saveButtons = 'button, [role="button"]';
  const canSave = button => /^save( password)?$/i.test(button.textContent.trim()) &&
    !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true';
  const savedText = text => /saved|password set|updated/i.test(text.replace(/\bno password saved yet\b/gi, ''));

  async function saveLogin(root, card) {
    const button = [...card.querySelectorAll(saveButtons)].find(canSave);
    if (!button) return { saved: false, reason: 'no-save-button' };

    await new Promise(resolve => requestAnimationFrame(resolve));
    if (!card.contains(button) || !canSave(button)) return { saved: false, reason: 'no-save-button' };
    const wasSaved = savedText(card.textContent);
    button.click();
    const deadline = performance.now() + 10_000;
    while (true) {
      const text = card.textContent;
      if (/error|failed|invalid/i.test(text)) return { saved: false, reason: 'error' };
      const field = [...card.querySelectorAll('input')].find(input => isPassword(root, input));
      if (!field || !field.value || field.disabled || (!wasSaved && savedText(text))) return { saved: true };
      const remaining = deadline - performance.now();
      if (remaining <= 0) return { saved: false, reason: 'unconfirmed' };
      await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
    }
  }

  globalThis.miaFillLogin = (...args) => Boolean(fillLogin(...args));
  if (!globalThis.chrome?.runtime?.id || globalThis.miaPrefillRan) return;
  globalThis.miaPrefillRan = true;

  (async () => {
    let ok = false;
    let saved = false;
    let reason;
    let name;
    try {
      ({ name } = await chrome.runtime.sendMessage({ kind: 'login.target' }) ?? {});
      if (!name) return;
      // The dashboard renders the Logins tab after it loads the agent.
      for (let tries = 0; tries < 50 && !findCard(document, name); tries++) await new Promise(r => setTimeout(r, 300));
      if (!findCard(document, name)) return;
      const credential = await chrome.runtime.sendMessage({ kind: 'login.prefill' });
      const card = fillLogin(document, name, credential ?? {});
      ok = Boolean(card);
      if (card) ({ saved, reason } = await saveLogin(document, card));
    } catch {
      if (ok) reason = 'unconfirmed';
    } finally {
      if (name) chrome.runtime.sendMessage({ kind: 'login.prefilled', name, ok, saved, reason }).catch(() => {});
    }
  })();
})();
