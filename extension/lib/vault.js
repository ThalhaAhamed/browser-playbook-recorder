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

function associatedData(name, allowedDomains) {
  return encoder.encode(JSON.stringify([name, allowedDomains]));
}

export async function save(name, { username, password, allowed_domains }, capturedGeneration) {
  const domains = loginDomains(allowed_domains).filter(domain => !sharedSuffix(domain));
  if (!loginNamePattern.test(name ?? '') || typeof username !== 'string' ||
      typeof password !== 'string' || !password || !domains.length) return false;
  return locked(async () => {
    const generation = await rememberGeneration();
    if (!generation || (capturedGeneration !== undefined && generation !== capturedGeneration)) return false;
    let key = await keyTransaction('readonly', store => store.get(keyId));
    if (!key) {
      key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await keyTransaction('readwrite', store => store.add(key, keyId));
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: associatedData(name, domains) }, key,
      encoder.encode(JSON.stringify({ username, password })));
    const { [vaultKey]: entries } = await storage().get(vaultKey);
    await storage().set({ [vaultKey]: { ...entries, [name]: {
      iv: [...iv], ciphertext: [...new Uint8Array(ciphertext)], allowed_domains: domains
    } } });
    return true;
  });
}

export function load(name) {
  return locked(async () => {
    const generation = await rememberGeneration();
    if (!generation) return null;
    const { [vaultKey]: entries } = await storage().get(vaultKey);
    if (!entries || !Object.hasOwn(entries, name)) return null;
    const { iv, ciphertext, allowed_domains } = entries[name];
    const key = await keyTransaction('readonly', store => store.get(keyId));
    if (!key) return null;
    const plaintext = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: Uint8Array.from(iv), additionalData: associatedData(name, allowed_domains)
    }, key, Uint8Array.from(ciphertext));
    const { username, password } = JSON.parse(new TextDecoder().decode(plaintext));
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
