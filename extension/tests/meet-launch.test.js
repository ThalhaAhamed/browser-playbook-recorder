import assert from 'node:assert/strict';
import test from 'node:test';
import { inMeeting, launchIsTerminal, launchKey, meetingPlatform, refreshMeetingStatus, resolveMeeting,
  sendToMeeting } from '../lib/meet-launch.js';
import { isMeetingPage } from '../lib/runner.js';

const link = value => resolveMeeting({ kind: 'link', value }, []);
const rejects = (values, platform) => {
  for (const value of values) assert.throws(() => link(value), /meeting code/i, `${platform}: ${value}`);
};
const thread = '19%3ameeting_NjQ4ZGQ3YTEtZmFrZS1maXh0dXJl%40thread.v2';
const tid = '11111111-2222-3333-4444-555555555555';
const oid = '66666666-7777-8888-9999-000000000000';
const teamsJoin = `https://teams.microsoft.com/l/meetup-join/${thread}/0`;
const canonicalJoin = teamsJoin.replace('%3a', '%3A');
const teamsContext = '?context=' + encodeURIComponent(JSON.stringify({ Tid: tid, Oid: oid }));

test('validates Zoom invite and web client links and keeps only the passcode', () => {
  const zoom = 'https://zoom.us/j/87150426398';
  assert.equal(link(' https://us05web.zoom.us/j/87150426398?pwd=Qw7rTz2Lm.1&uname=Fixture#success '), zoom + '?pwd=Qw7rTz2Lm.1');
  assert.equal(link('https://ZOOM.US:443/j/87150426398/'), zoom);
  assert.equal(link('https://app.zoom.us/wc/87150426398/join?pwd=abc&fromPWA=1'), zoom + '?pwd=abc');
  assert.equal(link('https://app.zoom.us/wc/join/87150426398'), zoom);
  assert.equal(meetingPlatform(zoom), 'Zoom');
  assert.equal(launchKey(zoom + '?pwd=abc'), launchKey('https://example.zoom.us/j/87150426398'));
  assert.equal(launchKey(zoom), 'miaMeetLaunch:zoom:87150426398');
  rejects(['https://zoom.us/my/fixture', 'zoommtg://zoom.us/join?confno=87150426398', 'http://zoom.us/j/87150426398',
    'https://zoom.us/j/12345678', 'https://zoom.us/j/123456789012', 'https://zoom.us/s/87150426398',
    'https://zoom.us.example.test/j/87150426398', 'https://example.test/zoom.us/j/87150426398',
    'https://u:p@zoom.us/j/87150426398', 'https://@zoom.us/j/87150426398', 'https://zoom.us:444/j/87150426398',
    'https://zoom.us./j/87150426398', 'https://zoom.us/foo/../j/87150426398', 'https://evilzoom.us/j/87150426398',
    'https://zoom.us/j/87150426398?pwd=bad%20pass', 'https://app.zoom.us/wc/87150426398/start'], 'zoom');
});

test('validates Teams meeting links and keeps only the parts needed to join', () => {
  assert.equal(link(`${teamsJoin}${teamsContext}&utm=fixture`), canonicalJoin + teamsContext);
  assert.equal(link(`https://teams.microsoft.com/l/meetup-join/${decodeURIComponent(thread)}/0`), canonicalJoin);
  assert.equal(link('https://teams.live.com/meet/9876543210123?p=AbC123&anon=true'), 'https://teams.live.com/meet/9876543210123?p=AbC123');
  assert.equal(link('https://teams.microsoft.com/meet/9876543210123'), 'https://teams.microsoft.com/meet/9876543210123');
  const channel = 'https://teams.microsoft.com/l/meetup-join/19%3AFixtureChannelId0123%40thread.tacv2/1734567890123';
  assert.equal(link(channel + teamsContext), channel + teamsContext);
  assert.equal(meetingPlatform(teamsJoin), 'Microsoft Teams');
  assert.equal(launchKey(teamsJoin), 'miaMeetLaunch:teams:19:meeting_NjQ4ZGQ3YTEtZmFrZS1maXh0dXJl@thread.v2');
  assert.notEqual(launchKey('https://teams.live.com/meet/9876543210123'), launchKey('https://zoom.us/j/9876543210'));
  rejects(['https://teams.cloud.microsoft/l/meetup-join/' + thread + '/0', 'http://teams.microsoft.com/meet/9876543210123',
    'https://teams.microsoft.com.example.test/meet/9876543210123', 'https://u@teams.live.com/meet/9876543210123',
    'https://teams.live.com:444/meet/9876543210123', 'https://teams.live.com./meet/9876543210123',
    'https://teams.live.com/x/../meet/9876543210123', 'https://teams.live.com/meet/abc',
    'https://teams.live.com/meet/9876543210123?p=bad-pass', `${teamsJoin}?context=not-json`,
    `${teamsJoin}?context=${encodeURIComponent('{"Tid":"fixture"}')}`, 'https://teams.microsoft.com/l/meetup-join/19%3afixture/0',
    'https://teams.live.com/meet/9876543210123/../../evil'], 'teams');
});

test('open meeting tabs resolve across platforms and keep Teams tabs bound to Teams', () => {
  const zoomTab = { url: 'https://app.zoom.us/wc/87150426398/join?pwd=abc' };
  assert.equal(resolveMeeting({ kind: 'open' }, [zoomTab]), 'https://zoom.us/j/87150426398?pwd=abc');
  assert.throws(() => resolveMeeting({ kind: 'open' }, [zoomTab, { url: room }]), /multiple meetings/i);
  assert.throws(() => resolveMeeting({ kind: 'open' }, [{ url: 'https://teams.microsoft.com/v2/' }]), /open a google meet, zoom/i);
  const code = 'teams:' + decodeURIComponent(thread);
  assert.equal(inMeeting('https://teams.microsoft.com/v2/?meetingjoin=true', code), true);
  assert.equal(inMeeting('https://teams.microsoft.com.example.test/v2/', code), false);
  assert.equal(inMeeting('https://teams.live.com/meet/9999999999999', code), false);
  assert.equal(inMeeting('https://zoom.us/j/87150426398', code), false);
  assert.equal(inMeeting('https://app.zoom.us/wc/87150426398/join', 'zoom:87150426398'), true);
  assert.equal(inMeeting('https://app.zoom.us/wc/12345678901/join', 'zoom:87150426398'), false);
  for (const url of [room, 'https://us05web.zoom.us/j/87150426398', 'https://app.zoom.us/wc/87150426398/join',
    'https://teams.microsoft.com/v2/', 'https://teams.live.com/meet/9876543210123']) assert.equal(isMeetingPage(url), true, url);
  for (const url of ['https://zoom.us/pricing', 'https://zoom.us.example.test/j/87150426398', 'http://teams.live.com/meet/1'])
    assert.equal(isMeetingPage(url), false, url);
});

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

test('maps Zoom recording permission statuses', async () => {
  for (const [status, expected] of [['RecordingPermissionAllowed', 'admitted'], ['RecordingPermissionDenied', 'failed']]) {
    let record = { agentId: 'fixture-agent', link: 'https://zoom.us/j/87150426398', botId: 'fixture-bot', status: 'sent' };
    await refreshMeetingStatus({ apiKey: 'unit-test-key', read: async () => record, write: async value => { record = value; },
      fetchImpl: () => Response.json({ status }) });
    assert.equal(record.status, expected, status);
  }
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

test('a retry resends the stored request and refuses a changed meeting link', async () => {
  let record;
  const zoom = 'https://zoom.us/j/87150426398?pwd=first';
  const api = { agentId: 'fixture-agent', apiKey: 'unit-test-key', read: async () => record, write: async value => { record = value; } };
  await sendToMeeting({ ...api, link: zoom, fetchImpl: () => { throw new Error('offline'); } });
  assert.equal(record.status, 'unknown');
  const sent = [];
  const create = (url, options) => {
    sent.push(JSON.parse(options.body).meeting_link);
    return Response.json({ bot_id: 'fixture-bot' }, { status: 201 });
  };
  await assert.rejects(sendToMeeting({ ...api, link: 'https://zoom.us/j/87150426398?pwd=second', retry: true,
    confirmedIntent: record.intent, fetchImpl: create }), /changed/);
  assert.deepEqual(sent, []);
  await sendToMeeting({ ...api, link: zoom, retry: true, confirmedIntent: record.intent, fetchImpl: create });
  assert.deepEqual(sent, [zoom]);
  assert.equal(record.status, 'sent');
});
