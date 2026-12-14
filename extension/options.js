import { focusOutlineSetting, followFocusOutline } from './lib/focus-outline.js';
import { keySetting, miaClient } from './lib/save-browser.js';
import { initializePreference, rememberPasswordsSetting, setRememberPasswords } from './lib/vault.js';
import { aiFallbackSetting, aiModelSetting, anthropicKeySetting, defaultAiModel } from './lib/ai-fallback.js';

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

const aiForm = document.querySelector('#ai-settings');
const aiFallback = document.querySelector('#ai-fallback');
const aiKey = document.querySelector('#anthropic-api-key');
const aiModel = document.querySelector('#ai-model');
const aiStatus = document.querySelector('#ai-status');
const aiKeyStatus = document.querySelector('#anthropic-key-status');

function setAiStatus(message, state) {
  aiStatus.textContent = message;
  aiStatus.dataset.state = state;
}

async function renderAiKey() {
  const values = await storage.get(anthropicKeySetting);
  aiKeyStatus.textContent = values[anthropicKeySetting] ? 'Saved key ••••••••' : 'No Anthropic API key saved.';
}

storage.get([aiFallbackSetting, aiModelSetting]).then(values => {
  aiFallback.checked = values[aiFallbackSetting] === true;
  aiModel.value = values[aiModelSetting] ?? defaultAiModel;
  aiFallback.disabled = false;
  return renderAiKey();
}).catch(() => setAiStatus('Could not read AI fallback settings.', 'error'));

aiFallback.addEventListener('change', async () => {
  const enabled = aiFallback.checked;
  aiFallback.disabled = true;
  try {
    await storage.set({ [aiFallbackSetting]: enabled });
  } catch {
    aiFallback.checked = !enabled;
    setAiStatus('Could not change AI fallback settings.', 'error');
  } finally {
    aiFallback.disabled = false;
  }
});

aiForm.addEventListener('submit', async event => {
  event.preventDefault();
  const key = aiKey.value.trim();
  try {
    await storage.set({ [aiModelSetting]: aiModel.value.trim() || defaultAiModel,
      ...(key ? { [anthropicKeySetting]: key } : {}) });
    aiKey.value = '';
    await renderAiKey();
    setAiStatus('AI fallback settings saved.', 'success');
  } catch {
    setAiStatus('Could not save AI fallback settings.', 'error');
  }
});

document.querySelector('#anthropic-clear').addEventListener('click', async () => {
  try {
    await storage.remove(anthropicKeySetting);
    aiKey.value = '';
    await renderAiKey();
    setAiStatus('Anthropic API key cleared.', 'success');
  } catch {
    setAiStatus('Could not clear the Anthropic API key.', 'error');
  }
});
