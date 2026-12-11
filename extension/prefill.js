// Injected into the MeetStream Logins tab. Fills USERNAME and PASSWORD on the
// card with the login's name. The person clicks Save password; this never does.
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

  function findCard(root, name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const named = new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, 'i');
    let best;
    for (const input of root.querySelectorAll('input')) {
      if (input.getAttribute('type')?.toLowerCase() !== 'password') continue;
      let node = input.parentElement;
      while (node && !named.test(node.textContent ?? '')) node = node.parentElement;
      // The smallest container holding the name is that login's card, not the whole list.
      if (node && (!best || node.querySelectorAll('*').length < best.querySelectorAll('*').length)) best = node;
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
      const type = input => (input.getAttribute('type') ?? 'text').toLowerCase();
      const passwordField = inputs.find(input => type(input) === 'password' && !isOtherSecret(root, input));
      if (!passwordField) return false;
      const textField = input => ['text', 'email'].includes(type(input)) &&
        !input.disabled && !input.readOnly && !isOtherSecret(root, input);
      const userField = inputs.find(input => textField(input) &&
        labelsOf(root, input).some(label => /^username\s*\*?$/i.test(label.trim()))) ??
        inputs.slice(0, inputs.indexOf(passwordField)).findLast(input => textField(input) && input.value === '');
      if (!userField) return false;
      setValue(userField, username);
      setValue(passwordField, password);
      return true;
    } catch {
      return false;
    }
  }

  globalThis.miaFillLogin = fillLogin;
  if (!globalThis.chrome?.runtime?.id || globalThis.miaPrefillRan) return;
  globalThis.miaPrefillRan = true;

  (async () => {
    let ok = false;
    let name;
    try {
      ({ name } = await chrome.runtime.sendMessage({ kind: 'login.target' }) ?? {});
      if (!name) return;
      // The dashboard renders the Logins tab after it loads the agent.
      for (let tries = 0; tries < 50 && !findCard(document, name); tries++) await new Promise(r => setTimeout(r, 300));
      if (!findCard(document, name)) return;
      const credential = await chrome.runtime.sendMessage({ kind: 'login.prefill' });
      ok = fillLogin(document, name, credential ?? {});
    } catch {
      ok = false;
    } finally {
      if (name) chrome.runtime.sendMessage({ kind: 'login.prefilled', name, ok }).catch(() => {});
    }
  })();
})();
