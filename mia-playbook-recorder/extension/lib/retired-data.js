import { migrateHighlight } from './focus-outline.js';

// Stored data of features removed when the extension became MIA-only: runs in this browser and My Browser
// playbooks, meeting listening, AI fallback and remembered passwords. Deleted after the update and again at each
// browser start, so a cleanup that failed part-way is retried; stored playbooks stay until the user says so, after
// the side panel offers them as a download.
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
  // presenterPacing holds the old highlight switch: move it first, and keep it for the next try if that fails.
  const migrated = await migrateHighlight(local).then(() => true, () => false);
  const stored = await local.get(null);
  const launches = Object.keys(stored).filter(key => retiredLaunch.test(key));
  const keys = retiredLocalKeys.filter(key => !(key === oldPlaybooksKey && hasOldPlaybooks(stored[oldPlaybooksKey])) &&
    !(key === 'presenterPacing' && !migrated));
  // Each part runs even if another fails; the next browser start repeats them.
  await Promise.allSettled([
    local.remove([...keys, ...launches]),
    session.remove(retiredSessionKeys),
    alarms.clear(retiredAlarm),
    new Promise(resolve => {
      const request = indexedDB.deleteDatabase(retiredDatabase);
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    })
  ]);
}
