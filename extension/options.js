import { focusOutlineSetting, followFocusOutline } from './lib/focus-outline.js';
import { keySetting, miaClient } from './lib/save-browser.js';
import { initializePreference, rememberPasswordsSetting, setRememberPasswords } from './lib/vault.js';

followFocusOutline();

const storage = chrome.storage.local;
const form = document.querySelector('#settings');
const input = document.querySelector('#key');
const stored = document.querySelector('#stored');
const status = document.querySelector('#status');
const test = document.querySelector('#test');

function setStatus(message, state) {
  status.textContent = message;
  status.dataset.state = state;
}

const readKey = async () => (await storage.get(keySetting))[keySetting];
const render = async () => {
  stored.textContent = await readKey() ? 'Saved key ••••••••' : 'No API key saved.';
};

form.addEventListener('submit', async event => {
  event.preventDefault();
  const key = input.value.trim();
  if (!key) {
    setStatus('Enter your MeetStream API key.', 'error');
    return;
  }
  try {
    await storage.set({ [keySetting]: key });
    input.value = '';
    await render();
    setStatus('API key saved on this browser.', 'success');
  } catch {
    setStatus('The API key could not be saved.', 'error');
  }
});

test.addEventListener('click', async () => {
  test.disabled = true;
  setStatus('Testing key…', 'waiting');
  try {
    const { length } = await miaClient(input.value.trim() || await readKey()).list();
    setStatus(`Connected. ${length} ${length === 1 ? 'agent' : 'agents'} found.`, 'success');
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    test.disabled = false;
  }
});

render().catch(() => setStatus('Could not read the saved key.', 'error'));

const outline = document.querySelector('#focus-outline');
storage.get(focusOutlineSetting).then(stored => { outline.checked = stored[focusOutlineSetting] === true; });
outline.addEventListener('change', () => storage.set({ [focusOutlineSetting]: outline.checked }));

const rememberPasswords = document.querySelector('#remember-passwords');
const passwordStatus = document.querySelector('#remember-passwords-status');

function showPasswordError(message) {
  passwordStatus.textContent = message;
  passwordStatus.dataset.state = 'error';
  passwordStatus.hidden = false;
}

initializePreference().then(enabled => {
  rememberPasswords.checked = enabled;
  rememberPasswords.disabled = false;
}).catch(() => showPasswordError('Could not read the password setting.'));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[rememberPasswordsSetting]) {
    rememberPasswords.checked = changes[rememberPasswordsSetting].newValue === true;
  }
});

rememberPasswords.addEventListener('change', async () => {
  const enabled = rememberPasswords.checked;
  rememberPasswords.disabled = true;
  passwordStatus.hidden = true;
  try {
    await setRememberPasswords(enabled);
  } catch {
    showPasswordError(enabled ? 'Could not enable remembered passwords.' : 'Could not clear remembered passwords.');
  } finally {
    const values = await storage.get(rememberPasswordsSetting).catch(() => ({}));
    rememberPasswords.checked = values[rememberPasswordsSetting] === true;
    rememberPasswords.disabled = false;
  }
});
