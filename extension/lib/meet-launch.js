const botsEndpoint = 'https://api.meetstream.ai/api/v1/bots';
const roomPattern = /^https:\/\/meet\.google\.com(?::443)?\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?(?:[?#][^\r\n]*)?$/i;
const zoomPattern = /^https:\/\/(?:[a-z0-9-]+\.)?zoom\.us(?::443)?\/(?:j\/(\d{9,11})|wc\/(\d{9,11})\/join|wc\/join\/(\d{9,11}))\/?(?:\?([^#\r\n]*))?(?:#[^\r\n]*)?$/i;
const teamsJoinPattern = /^https:\/\/teams\.microsoft\.com(?::443)?\/l\/meetup-join\/(19(?:%3a|:)[a-z0-9_-]{10,200}(?:%40|@)thread\.(?:v2|tacv2))\/(\d{1,20})\/?(?:\?([^#\r\n]*))?(?:#[^\r\n]*)?$/i;
const teamsMeetPattern = /^https:\/\/(teams\.microsoft\.com|teams\.live\.com)(?::443)?\/meet\/(\d{9,20})\/?(?:\?([^#\r\n]*))?(?:#[^\r\n]*)?$/i;
const teamsHosts = new Set(['teams.microsoft.com', 'teams.live.com']);
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const platformNames = { meet: 'Google Meet', zoom: 'Zoom', teams: 'Microsoft Teams' };

function teamsContext(value) {
  if (value === null) return '';
  try {
    const { Tid, Oid } = JSON.parse(value);
    if (!guid.test(Tid) || (Oid !== undefined && !guid.test(Oid))) return;
    return '?context=' + encodeURIComponent(JSON.stringify(Oid ? { Tid, Oid } : { Tid }));
  } catch {
    return undefined;
  }
}

// Returns the platform, a meeting identity unique across platforms, and the link MeetStream needs to join.
export function parseMeeting(value) {
  if (typeof value !== 'string') return;
  value = value.trim();
  let match = roomPattern.exec(value);
  if (match) {
    const code = match[1].toLowerCase();
    return { platform: 'meet', code, link: `https://meet.google.com/${code}` };
  }
  if ((match = zoomPattern.exec(value))) {
    const id = match[1] ?? match[2] ?? match[3];
    const pwd = new URLSearchParams(match[4] ?? '').get('pwd');
    if (pwd !== null && !/^[A-Za-z0-9._-]{1,128}$/.test(pwd)) return;
    // MeetStream asks for the /j/ invite link, also for web client links.
    return { platform: 'zoom', code: 'zoom:' + id, link: `https://zoom.us/j/${id}` + (pwd ? `?pwd=${pwd}` : '') };
  }
  if ((match = teamsJoinPattern.exec(value))) {
    const thread = decodeURIComponent(match[1]);
    const context = teamsContext(new URLSearchParams(match[3] ?? '').get('context'));
    if (context === undefined) return;
    return { platform: 'teams', code: 'teams:' + thread,
      link: `https://teams.microsoft.com/l/meetup-join/${encodeURIComponent(thread)}/${match[2]}${context}` };
  }
  if ((match = teamsMeetPattern.exec(value))) {
    const passcode = new URLSearchParams(match[3] ?? '').get('p');
    if (passcode !== null && !/^[A-Za-z0-9]{1,64}$/.test(passcode)) return;
    return { platform: 'teams', code: 'teams:' + match[2],
      link: `https://${match[1].toLowerCase()}/meet/${match[2]}` + (passcode ? `?p=${passcode}` : '') };
  }
}

export function meetingCode(value) {
  return parseMeeting(value)?.code;
}

export function meetingPlatform(value) {
  return platformNames[parseMeeting(value)?.platform];
}

// The Teams web app can drop the meeting id from its URL after joining, so a Teams tab only has to stay on Teams.
export function inMeeting(value, code) {
  if (!code?.startsWith('teams:')) return meetingCode(value) === code;
  const found = meetingCode(value);
  if (found) return found === code;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && teamsHosts.has(url.hostname);
  } catch {
    return false;
  }
}

export function meetingTabCode(tab) {
  const code = meetingCode(tab.url);
  return !tab.pendingUrl || meetingCode(tab.pendingUrl) === code ? code : undefined;
}

export function resolveMeeting(source, tabs) {
  if (source?.kind === 'link') {
    const meeting = parseMeeting(source.value);
    if (meeting) return meeting.link;
    throw new Error('Enter a Google Meet, Zoom, or Microsoft Teams link with a meeting code.');
  }
  if (source?.kind !== 'open') throw new Error('Choose a meeting source.');
  const links = new Map();
  for (const tab of tabs) {
    const code = meetingTabCode(tab);
    if (code && !links.has(code)) links.set(code, parseMeeting(tab.url).link);
  }
  if (!links.size) throw new Error('Open a Google Meet, Zoom, or Microsoft Teams meeting tab or paste its link.');
  if (links.size > 1) throw new Error('Multiple meetings are open. Paste the link for the meeting you want.');
  return [...links.values()][0];
}

export const meetingTabsQuery = { url: ['https://meet.google.com/*', 'https://*.zoom.us/*',
  'https://teams.microsoft.com/*', 'https://teams.live.com/*'] };
export const launchKey = link => 'miaMeetLaunch:' + meetingCode(link);

const statusByName = {
  scheduled: 'joining', created: 'sent', active: 'sent', joining: 'joining',
  inwaitingroom: 'waiting', waitingroom: 'waiting', waitingforadmission: 'waiting',
  inmeeting: 'admitted', recording: 'admitted', recordingpermissionallowed: 'admitted', leaving: 'leaving',
  stopped: 'ended', kicked: 'ended', done: 'ended', mediaprocessing: 'ended', mediaexpired: 'ended',
  audioprocessing: 'ended', videoprocessing: 'ended', uploading: 'ended', transcriptionready: 'ended',
  failed: 'failed', error: 'failed', denied: 'failed', notallowed: 'failed', recordingpermissiondenied: 'failed',
  cantjoincall: 'failed', signinrequired: 'failed', cancelled: 'failed', canceled: 'failed'
};

export const launchStatus = {
  unknown: 'Send could not be confirmed. You can retry the same request.',
  sent: 'Request sent. Checking whether Mia has joined…',
  joining: 'Joining', waiting: 'Waiting for admission', admitted: 'In meeting', leaving: 'Leaving',
  ended: 'Mia has left the meeting.', failed: 'MeetStream reported that Mia could not join or stay in the meeting.',
  rejected: 'MeetStream rejected the send request.'
};

export const launchIsTerminal = status => ['ended', 'failed', 'rejected'].includes(status);

function requestOptions(apiKey, method, body, idempotencyKey) {
  return {
    method, redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Token ${apiKey}`,
      ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey })
    },
    ...(body && { body: JSON.stringify(body) })
  };
}

async function credentialScope(apiKey) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiKey));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sendToMeeting({ link, agentId, confirmedIntent, retry, read, write, apiKey, fetchImpl = fetch }) {
  if (!apiKey?.trim()) throw new Error('Set your MeetStream API key in Options.');
  if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('Choose an agent.');
  const previous = await read();
  const scope = await credentialScope(apiKey);
  if (retry) {
    // A retry resends the stored request; the same key with a different link would not be the same request.
    if (previous?.status !== 'unknown' || previous.intent !== confirmedIntent || previous.agentId !== agentId ||
        previous.link !== link) {
      throw new Error('This send request changed. Check the current status.');
    }
  } else if (previous && !launchIsTerminal(previous.status)) {
    throw new Error('There is already an active or unconfirmed send for this meeting.');
  } else if (previous?.intent !== confirmedIntent) {
    throw new Error('This send request changed. Review it again before sending.');
  }
  if (retry && previous.scope !== scope) throw new Error('Restore the original MeetStream key in Options before retrying.');

  const entry = retry ? previous : { agentId, link, scope, intent: crypto.randomUUID(), status: 'unknown' };
  // Persist the intent before sending, including across extension worker or browser restart.
  await write(entry);
  const body = { meeting_link: entry.link, agent_config_id: entry.agentId, audio_required: false, video_required: false };
  let response;
  try {
    response = await fetchImpl(`${botsEndpoint}/create_bot`, requestOptions(apiKey, 'POST', body, entry.intent));
  } catch {
    return;
  }

  if ([201, 507].includes(response.status)) {
    const data = await response.json().catch(() => null);
    if (typeof data?.bot_id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(data.bot_id)) {
      await write({ ...entry, status: 'sent', botId: data.bot_id });
    }
  } else if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
    // A replay only proves rejection of this attempt. A prior ambiguous attempt may still have succeeded.
    if (!retry) await write({ ...entry, status: 'rejected' });
  }
}

export async function refreshMeetingStatus({ read, write, apiKey, fetchImpl = fetch }) {
  if (!apiKey?.trim()) throw new Error('Set your MeetStream API key in Options.');
  const entry = await read();
  if (!entry?.botId || launchIsTerminal(entry.status)) throw new Error('There is no active request to refresh.');
  let response;
  try {
    response = await fetchImpl(`${botsEndpoint}/${encodeURIComponent(entry.botId)}/status`, requestOptions(apiKey, 'GET'));
  } catch {
    throw new Error('Could not refresh Mia’s status. Try again.');
  }
  const data = response.ok ? await response.json().catch(() => null) : null;
  const name = typeof data?.status === 'string' ? data.status.toLowerCase().replace(/[\s_-]/g, '') : '';
  if (!Object.hasOwn(statusByName, name) || (data.bot_id !== undefined && data.bot_id !== entry.botId)) {
    throw new Error('Could not confirm Mia’s current status. Try again.');
  }
  await write({ ...entry, status: statusByName[name] });
}
