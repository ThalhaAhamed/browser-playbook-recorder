import { loginNamePattern, normalizeHostname, sharedSuffix } from './logins.js';

export const rememberPasswordsSetting = 'rememberPasswords';
const generationSetting = 'passwordVaultGeneration';
const vaultKey = 'passwordVault';
const databaseName = 'playbook-password-vault';
const keyStore = 'keys';
const keyId = 'aes-gcm';
const encoder = new TextEncoder();

const locked = action => navigator.locks.request(databaseName, action);
const storage = () => chrome.storage.local;

export async function rememberGeneration() {
  const values = await storage().get([rememberPasswordsSetting, generationSetting]);
  return values[rememberPasswordsSetting] === true ? values[generationSetting] ?? null : null;
}

export async function initializePreference() {
  return locked(async () => {
    const values = await storage().get(rememberPasswordsSetting);
    if (values[rememberPasswordsSetting] === undefined) await storage().set({ [rememberPasswordsSetting]: false });
    return values[rememberPasswordsSetting] === true;
  });
}

export async function setRememberPasswords(enabled) {
  return locked(async () => {
    if (enabled && await rememberGeneration()) return;
    await storage().set({ [rememberPasswordsSetting]: false });
    await storage().remove(generationSetting);
    await clearUnlocked();
    if (enabled) await storage().set({ [rememberPasswordsSetting]: true, [generationSetting]: crypto.randomUUID() });
  });
}

export function loginDomains(domains) {
  if (!Array.isArray(domains)) return [];
  return [...new Set(domains.flatMap(value => {
    if (typeof value !== 'string' || /[\s/*?#@\\]/.test(value)) return [];
    try {
      const hostname = new URL('https://' + value).hostname;
      return normalizeHostname(value) === normalizeHostname(hostname) ? [normalizeHostname(hostname)] : [];
    } catch {
      return [];
    }
  }))];
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(keyStore);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function keyTransaction(mode, action) {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(keyStore, mode);
      const request = action(transaction.objectStore(keyStore));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

// Entries are scoped to an agent id, or to "*" for local playbooks and drafts with no agent.
// Neither ":" nor "*" can appear in an agent id or login name, so a scoped key never matches a legacy one.
export const noAgent = '*';
const validScope = scope => scope === noAgent || /^[a-z0-9_-]+$/i.test(scope ?? '');
const entryKey = (scope, name) => scope + ':' + name;
// Legacy entries (keyed by name only) authenticated [name, domains]; scoped ones bind the scope too.
const associatedData = (...parts) => encoder.encode(JSON.stringify(parts));

async function vaultKeyFor(create) {
  let key = await keyTransaction('readonly', store => store.get(keyId));
  if (!key && create) {
    key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await keyTransaction('readwrite', store => store.add(key, keyId));
  }
  return key;
}

async function encryptEntry(key, scope, name, domains, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: associatedData(scope, name, domains) }, key,
    encoder.encode(JSON.stringify(secret)));
  return { iv: [...iv], ciphertext: [...new Uint8Array(ciphertext)], allowed_domains: domains };
}

export async function save(scope, name, { username, password, allowed_domains }, capturedGeneration) {
  const domains = loginDomains(allowed_domains).filter(domain => !sharedSuffix(domain));
  if (!validScope(scope) || !loginNamePattern.test(name ?? '') || typeof username !== 'string' ||
      typeof password !== 'string' || !password || !domains.length) return false;
  return locked(async () => {
    const generation = await rememberGeneration();
    if (!generation || (capturedGeneration !== undefined && generation !== capturedGeneration)) return false;
    const key = await vaultKeyFor(true);
    const entry = await encryptEntry(key, scope, name, domains, { username, password });
    const { [vaultKey]: entries = {} } = await storage().get(vaultKey);
    // A fresh save replaces any legacy name-only entry, so it cannot be claimed by another agent later.
    const { [name]: legacy, ...rest } = entries;
    await storage().set({ [vaultKey]: { ...rest, [entryKey(scope, name)]: entry } });
    return true;
  });
}

export function load(scope, name) {
  return locked(async () => {
    const generation = await rememberGeneration();
    if (!generation || !validScope(scope) || !loginNamePattern.test(name ?? '')) return null;
    const { [vaultKey]: entries } = await storage().get(vaultKey);
    const scoped = entries && Object.hasOwn(entries, entryKey(scope, name));
    // One-time migration: the first agent (or local run) that uses a legacy name-only entry claims it.
    const legacy = !scoped && entries && Object.hasOwn(entries, name);
    if (!scoped && !legacy) return null;
    const { iv, ciphertext, allowed_domains } = entries[scoped ? entryKey(scope, name) : name];
    const key = await vaultKeyFor(false);
    if (!key) return null;
    const plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: Uint8Array.from(iv),
      additionalData: scoped ? associatedData(scope, name, allowed_domains) : associatedData(name, allowed_domains)
    }, key, Uint8Array.from(ciphertext));
    const { username, password } = JSON.parse(new TextDecoder().decode(plaintext));
    if (legacy) {
      const { [name]: migrated, ...rest } = entries;
      const entry = await encryptEntry(key, scope, name, allowed_domains, { username, password });
      await storage().set({ [vaultKey]: { ...rest, [entryKey(scope, name)]: entry } });
    }
    // Entries saved before the shared-suffix check never fill on those suffixes.
    return { username, password, allowed_domains: allowed_domains.filter(domain => !sharedSuffix(domain)), generation };
  }).catch(() => null);
}

async function clearUnlocked() {
  await storage().remove(vaultKey);
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(databaseName);
    request.onsuccess = resolve;
    request.onerror = () => reject(request.error);
  });
}

export const clear = () => locked(clearUnlocked);
