import assert from 'node:assert/strict';
import test from 'node:test';
import { launchIsTerminal, refreshMeetingStatus, resolveMeeting, sendToMeeting } from '../lib/meet-launch.js';

const room = 'https://meet.google.com/abc-defg-hij';

test('validates and normalizes only Google Meet conference URLs', () => {
  assert.equal(resolveMeeting({ kind: 'link', value: ' HTTPS://MEET.GOOGLE.COM/ABC-DEFG-HIJ/?authuser=2#example ' }, []), room);
  assert.equal(resolveMeeting({ kind: 'link', value: 'https://meet.google.com:443/abc-defg-hij' }, []), room);
  for (const value of ['https://meet.google.com', 'https://meet.google.com/new', 'https://meet.google.com/lookup/abc-defg-hij',
    'https://meet.google.com:444/abc-defg-hij', 'https://meet.google.com./abc-defg-hij',
    'http://meet.google.com/abc-defg-hij', 'https://example.test/abc-defg-hij',
    'https://meet.google.com.example.test/abc-defg-hij', 'https://u:p@meet.google.com/abc-defg-hij',
    'https://@meet.google.com/abc-defg-hij', 'https://meet.google.com/foo/../abc-defg-hij']) {
    assert.throws(() => resolveMeeting({ kind: 'link', value }, []), /meeting code/i, value);
  }
  assert.equal(resolveMeeting({ kind: 'open' }, [{ url: room }, { url: room + '?authuser=2' }]), room);
  assert.throws(() => resolveMeeting({ kind: 'open' }, [{ url: room }, { url: 'https://meet.google.com/qwe-rtyu-iop' }]), /multiple/i);
  assert.throws(() => resolveMeeting({ kind: 'open' }, [{ url: room, pendingUrl: 'https://meet.google.com/qwe-rtyu-iop' }]), /open a google meet/i);
});

for (const status of ['Stopped', 'Kicked', 'Done', 'MediaProcessing', 'MediaExpired']) {
  test(`${status} is a completed join and releases the room for a new send`, async () => {
    let record;
    const api = { agentId: 'fixture-agent', apiKey: 'unit-test-key', link: room,
      read: async () => record, write: async value => { record = value; } };
    const create = () => Response.json({ bot_id: 'fixture-bot', status: 'Active' }, { status: 201 });
    await sendToMeeting({ ...api, fetchImpl: create });
    const firstIntent = record.intent;
    await refreshMeetingStatus({ ...api, fetchImpl: () => Response.json({ status }) });
    assert.equal(record.status, 'ended');
    assert.equal(launchIsTerminal(record.status), true);
    await sendToMeeting({ ...api, confirmedIntent: firstIntent, fetchImpl: create });
    assert.notEqual(record.intent, firstIntent);
  });
}
