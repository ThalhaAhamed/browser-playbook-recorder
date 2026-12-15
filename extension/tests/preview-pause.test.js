import assert from 'node:assert/strict';
import test from 'node:test';
import { previewPause } from '../lib/runner.js';

test('the Preview pause keeps whole seconds from 0 to 10 and reads anything else as 0', () => {
  for (const value of [0, 1, 2, 10]) assert.equal(previewPause(value), value);
  for (const value of [undefined, null, '', '3', 2.5, -1, 11, NaN, Infinity, true, {}, [2]]) assert.equal(previewPause(value), 0);
});
