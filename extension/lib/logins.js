// Login metadata the public API accepts. Passwords live in the account's
// secret store, matched by login name, and are saved only from the dashboard.
const fields = ['name', 'kind', 'start_url', 'allowed_domains'];
export const loginNamePattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const credentialKey = 'pendingCredential';
const credentialLifetime = 10 * 60_000;

export const normalizeHostname = hostname => hostname.toLowerCase().replace(/\.$/, '');

export function allowsHost(hostname, domains) {
  const host = normalizeHostname(hostname);
  return domains.some(domain => host === domain || host.endsWith('.' + domain));
}

// Remembered passwords travel only over HTTPS. Loopback never leaves this computer, so it counts as secure too.
const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];
export const secureLoginUrl = url => url?.protocol === 'https:' ||
  (url?.protocol === 'http:' && loopbackHosts.includes(normalizeHostname(url.hostname)));

// Suffixes shared by unrelated sites. shortcut: a fixed list, not the full Public Suffix List; extend it when a new shared host appears.
const sharedSuffixes = new Set(['com', 'net', 'org', 'co.uk', 'com.au', 'github.io', 'gitlab.io', 'vercel.app', 'netlify.app',
  'herokuapp.com', 'pages.dev', 'web.app', 'firebaseapp.com', 'azurewebsites.net', 'cloudfront.net', 'appspot.com', 'blogspot.com']);
// A single label (other than localhost) or a shared suffix would let a password fill on unrelated sites.
export const sharedSuffix = domain => {
  const host = normalizeHostname(domain);
  return sharedSuffixes.has(host) || (!host.includes('.') && host !== 'localhost' && !host.startsWith('[')) ||
    // Country second-level suffixes such as co.in, com.br, ac.uk and ne.jp.
    /^(?:co|com|net|org|gov|edu|ac|ne|or|go|gob|nic|mil|ltd|plc|biz|info)\.[a-z]{2}$/.test(host);
};

export const loginMetadata = login => Object.fromEntries(fields.filter(key => login?.[key] !== undefined).map(key => [key, login[key]]));

export const referencedLogins = playbook =>
  [...new Set(playbook.steps.filter(step => step.type === 'login').map(step => step.name))];

const isPasswordChange = step => step?.type === 'change' && step.selectors?.[0]?.[0] === 'aria/Password';
export const hasSignIn = recording => Boolean(recording?.steps?.some(isPasswordChange));
// A saved password may be handed off only when exactly one change was typed into a field that was
// type=password when captured, whatever it was classified as, and that change is the sign-in password.
export const singleSignIn = recording => recording?.passwordFields?.length === 1 &&
  (recording.steps ?? []).filter(isPasswordChange).length === 1;

// The sign-in page is the last page opened before the password was typed.
export function newLoginFor(recording, name) {
  const steps = recording?.steps ?? [];
  const end = steps.findIndex(isPasswordChange);
  const page = steps.slice(0, end === -1 ? steps.length : end).findLast(step => step.type === 'navigate');
  let url;
  try { url = new URL(page.url); } catch { return; }
  const suggested = url.hostname.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 40).replace(/-+$/, '');
  return { name: name ?? suggested, kind: 'password', start_url: url.href, allowed_domains: [url.hostname] };
}

export const logInsUrl = id => `https://app.meetstream.ai/agents?agent=${encodeURIComponent(id)}&tab=logins`;

// Captured sign-in values stay in chrome.storage.session (memory only) under one key.
export async function keepCredential(storage, { id, username, password, paired, field, vaultCapture }, now = Date.now()) {
  if (typeof password !== 'string' || !password) return;
  await storage.set({ [credentialKey]: { username: typeof username === 'string' ? username : '', password,
    paired: paired === true, recordingId: id, field: typeof field === 'string' ? field : undefined,
    ...(vaultCapture ? { vaultCapture } : {}),
    expiresAt: now + credentialLifetime } });
}

export const clearCredential = storage => storage.remove(credentialKey);

// Reading the credential always deletes it.
export async function takeCredential(storage, now = Date.now()) {
  const value = (await storage.get(credentialKey))[credentialKey];
  await clearCredential(storage);
  return value && value.expiresAt > now ? { username: value.username, password: value.password, paired: value.paired === true } : undefined;
}
