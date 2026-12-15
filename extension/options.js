import { followFocusOutline, highlightSetting } from './lib/focus-outline.js';
import { keySetting, miaClient } from './lib/save-browser.js';
import { initializePreference, rememberPasswordsSetting, setRememberPasswords } from './lib/vault.js';
import { aiFallbackSetting, aiModelPattern, aiProviderSetting, aiProviders, defaultAiProvider } from './lib/ai-fallback.js';

const highlightSwitch = document.querySelector('#orange-highlight');
followFocusOutline(on => highlightSwitch.setAttribute('aria-checked', String(on)));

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

highlightSwitch.addEventListener('click', () => {
  const on = highlightSwitch.getAttribute('aria-checked') !== 'true';
  highlightSwitch.setAttribute('aria-checked', String(on));
  void storage.set({ [highlightSetting]: on });
});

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
const aiProvider = document.querySelector('#ai-provider');
const aiKey = document.querySelector('#anthropic-api-key');
const aiModel = document.querySelector('#ai-model');
const aiModelHelp = document.querySelector('#ai-model-help');
const aiStatus = document.querySelector('#ai-status');
const aiKeyStatus = document.querySelector('#anthropic-key-status');
const aiSave = aiForm.querySelector('button[type="submit"]');
const aiClear = document.querySelector('#anthropic-clear');
let savedAiProvider = defaultAiProvider;

function setAiStatus(message, state) {
  aiStatus.textContent = message;
  aiStatus.dataset.state = state;
}

async function renderAiProvider(provider) {
  const settings = aiProviders[provider];
  const values = await storage.get([settings.key, settings.model]);
  aiModel.value = values[settings.model] ?? settings.defaultModel;
  aiModelHelp.hidden = provider !== 'anthropic';
  aiKeyStatus.textContent = values[settings.key] ? 'Saved key ••••••••' : 'No API key saved for this provider.';
}

function disableAiProviderControls(disabled) {
  for (const field of [aiProvider, aiKey, aiModel, aiSave, aiClear]) field.disabled = disabled;
}

disableAiProviderControls(true);
storage.get([aiFallbackSetting, aiProviderSetting]).then(async values => {
  aiFallback.checked = values[aiFallbackSetting] === true;
  const provider = values[aiProviderSetting];
  if (Object.hasOwn(aiProviders, provider)) savedAiProvider = provider;
  aiProvider.value = savedAiProvider;
  await renderAiProvider(savedAiProvider);
  aiFallback.disabled = false;
  disableAiProviderControls(false);
}).catch(() => setAiStatus('Could not read AI fallback settings.', 'error'));

aiProvider.addEventListener('change', async () => {
  const provider = aiProvider.value;
  disableAiProviderControls(true);
  aiKey.value = '';
  setAiStatus('', 'neutral');
  try {
    await renderAiProvider(provider);
    await storage.set({ [aiProviderSetting]: provider });
    savedAiProvider = provider;
  } catch {
    aiProvider.value = savedAiProvider;
    await renderAiProvider(savedAiProvider).catch(() => {});
    setAiStatus('Could not change AI provider.', 'error');
  } finally {
    disableAiProviderControls(false);
  }
});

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
  if (aiSave.disabled) return;
  const settings = aiProviders[savedAiProvider];
  const key = aiKey.value.trim();
  const model = aiModel.value.trim() || settings.defaultModel;
  if (!aiModelPattern.test(model)) {
    setAiStatus('Use only letters, numbers, periods, underscores, colons, or hyphens in the model name.', 'error');
    return;
  }
  disableAiProviderControls(true);
  try {
    await storage.set({ [settings.model]: model, ...(key ? { [settings.key]: key } : {}) });
    aiKey.value = '';
    await renderAiProvider(savedAiProvider);
    setAiStatus('AI fallback settings saved.', 'success');
  } catch {
    setAiStatus('Could not save AI fallback settings.', 'error');
  } finally {
    disableAiProviderControls(false);
  }
});

aiClear.addEventListener('click', async () => {
  disableAiProviderControls(true);
  try {
    await storage.remove(aiProviders[savedAiProvider].key);
    aiKey.value = '';
    await renderAiProvider(savedAiProvider);
    setAiStatus('API key cleared for this provider.', 'success');
  } catch {
    setAiStatus('Could not clear the API key.', 'error');
  } finally {
    disableAiProviderControls(false);
  }
});
