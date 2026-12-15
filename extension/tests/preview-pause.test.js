import assert from 'node:assert/strict';
import test from 'node:test';
import { previewPause, wait } from '../lib/runner.js';

test('the Preview pause keeps whole seconds from 0 to 10 and reads anything else as 0', () => {
  for (const value of [0, 1, 2, 10]) assert.equal(previewPause(value), value);
  for (const value of [undefined, null, '', '3', 2.5, -1, 11, NaN, Infinity, true, {}, [2]]) assert.equal(previewPause(value), 0);
});

test('a Preview pause rejects at once when Stop came first or comes during it', async () => {
  const stopped = new AbortController();
  stopped.abort('Stopped');
  const started = Date.now();
  await assert.rejects(wait(10_000, stopped.signal), reason => reason === 'Stopped');
  const during = new AbortController();
  setTimeout(() => during.abort('Stopped'), 20);
  await assert.rejects(wait(10_000, during.signal), reason => reason === 'Stopped');
  assert.ok(Date.now() - started < 500);
  await wait(10, new AbortController().signal);
});
