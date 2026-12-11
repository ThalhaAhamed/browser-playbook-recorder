import { keySetting, miaClient } from './lib/save-browser.js';

const storage = chrome.storage.local;
const form = document.querySelector('#settings');
const input = document.querySelector('#key');
const stored = document.querySelector('#stored');
const status = document.querySelector('#status');
const test = document.querySelector('#test');

const readKey = async () => (await storage.get(keySetting))[keySetting];
const render = async () => {
  stored.textContent = await readKey() ? 'Saved key ••••••••' : 'No API key saved.';
};

form.addEventListener('submit', async event => {
  event.preventDefault();
  const key = input.value.trim();
  if (!key) {
    status.textContent = 'Enter your MeetStream API key.';
    return;
  }
  try {
    await storage.set({ [keySetting]: key });
    input.value = '';
    await render();
    status.textContent = 'API key saved on this browser.';
  } catch {
    status.textContent = 'The API key could not be saved.';
  }
});

test.addEventListener('click', async () => {
  test.disabled = true;
  status.textContent = 'Testing key…';
  try {
    const { length } = await miaClient(input.value.trim() || await readKey()).list();
    status.textContent = `Connected. ${length} ${length === 1 ? 'agent' : 'agents'} found.`;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    test.disabled = false;
  }
});

render().catch(() => { status.textContent = 'Could not read the saved key.'; });
