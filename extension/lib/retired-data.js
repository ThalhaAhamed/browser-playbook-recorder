// Stored data of features removed when the extension became MIA-only: runs in this browser and My Browser
// playbooks, meeting listening, AI fallback and remembered passwords. Deleted once, after the update, except stored
// playbooks: the side panel offers them as a download first and deletes them only when the user says so.
export const retiredLocalKeys = [
  'localPlaybookRoutes', 'presenterPacing',
  'rememberPasswords', 'passwordVaultGeneration', 'passwordVault',
  'aiFallback', 'aiFallbackProvider', 'anthropicApiKey', 'aiFallbackModel', 'openaiApiKey', 'openaiFallbackModel',
  'googleApiKey', 'googleFallbackModel', 'xaiApiKey', 'xaiFallbackModel'
];
export const oldPlaybooksKey = 'localPlaybookRoutes';
export const hasOldPlaybooks = value => Array.isArray(value) && value.length > 0;
export const retiredSessionKeys = ['meetListening', 'expiredVaultCapture'];
export const retiredDatabase = 'playbook-password-vault';
export const retiredAlarm = 'meet-listen-check';
// Send Mia records for Zoom and Teams meetings, which MIA's browser cannot join.
const retiredLaunch = /^miaMeetLaunch:(?:zoom|teams):/;

export async function removeRetiredData({ local, session, alarms, indexedDB }) {
  const stored = await local.get(null);
  const launches = Object.keys(stored).filter(key => retiredLaunch.test(key));
  const keys = hasOldPlaybooks(stored[oldPlaybooksKey]) ? retiredLocalKeys.filter(key => key !== oldPlaybooksKey) : retiredLocalKeys;
  await local.remove([...keys, ...launches]);
  await session.remove(retiredSessionKeys);
  await alarms.clear(retiredAlarm);
  await new Promise(resolve => {
    const request = indexedDB.deleteDatabase(retiredDatabase);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}
