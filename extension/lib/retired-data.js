// Stored data of features removed when the extension became MIA-only: runs in this browser and My Browser
// playbooks, meeting listening, AI fallback and remembered passwords. Deleted once, after the update.
export const retiredLocalKeys = [
  'localPlaybookRoutes', 'presenterPacing',
  'rememberPasswords', 'passwordVaultGeneration', 'passwordVault',
  'aiFallback', 'aiFallbackProvider', 'anthropicApiKey', 'aiFallbackModel', 'openaiApiKey', 'openaiFallbackModel',
  'googleApiKey', 'googleFallbackModel', 'xaiApiKey', 'xaiFallbackModel'
];
export const retiredSessionKeys = ['meetListening', 'expiredVaultCapture'];
export const retiredDatabase = 'playbook-password-vault';
export const retiredAlarm = 'meet-listen-check';
// Send Mia records for Zoom and Teams meetings, which MIA's browser cannot join.
const retiredLaunch = /^miaMeetLaunch:(?:zoom|teams):/;

export async function removeRetiredData({ local, session, alarms, indexedDB }) {
  const launches = Object.keys(await local.get(null)).filter(key => retiredLaunch.test(key));
  await local.remove([...retiredLocalKeys, ...launches]);
  await session.remove(retiredSessionKeys);
  await alarms.clear(retiredAlarm);
  await new Promise(resolve => {
    const request = indexedDB.deleteDatabase(retiredDatabase);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}
