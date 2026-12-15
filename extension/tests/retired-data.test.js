import assert from 'node:assert/strict';
import test from 'node:test';
import { removeRetiredData, retiredLocalKeys, retiredSessionKeys } from '../lib/retired-data.js';

const area = values => ({
  values,
  async get() { return structuredClone(values); },
  async remove(keys) { for (const key of keys) delete values[key]; }
});

test('an update deletes the data of removed features and keeps the rest', async () => {
  const kept = { apiKey: 'kept-key', orangeHighlight: true, 'miaMeetLaunch:abc-defg-hij': { status: 'sent' } };
  const local = area({ ...kept, ...Object.fromEntries(retiredLocalKeys.map(key => [key, 'old'])),
    'miaMeetLaunch:zoom:87150426398': {}, 'miaMeetLaunch:teams:9876543210123': {} });
  const session = area({ recording: { id: 'kept' }, ...Object.fromEntries(retiredSessionKeys.map(key => [key, 'old'])) });
  const cleared = [];
  const deleted = [];
  const indexedDB = { deleteDatabase(name) {
    deleted.push(name);
    const request = {};
    queueMicrotask(() => request.onblocked());
    return request;
  } };
  await removeRetiredData({ local, session, alarms: { clear: async name => cleared.push(name) }, indexedDB });
  assert.deepEqual(local.values, kept);
  assert.deepEqual(session.values, { recording: { id: 'kept' } });
  assert.deepEqual(cleared, ['meet-listen-check']);
  assert.deepEqual(deleted, ['playbook-password-vault']);
});
