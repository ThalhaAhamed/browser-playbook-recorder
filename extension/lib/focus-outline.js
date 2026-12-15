// One switch for the orange focus ring on extension pages and the orange box on web pages during a run.
export const highlightSetting = 'orangeHighlight';
const oldOutlineSetting = 'focusOutline';
const pacingSetting = 'presenterPacing';

// Moves the two older switches into one: either one explicitly off keeps the highlight off.
export async function migrateHighlight(storage = chrome.storage.local) {
  const stored = await storage.get([highlightSetting, oldOutlineSetting, pacingSetting]);
  const oldOutline = stored[oldOutlineSetting];
  const pacing = stored[pacingSetting];
  if (oldOutline === undefined && pacing?.highlight === undefined) return;
  const updates = {};
  if (stored[highlightSetting] === undefined) updates[highlightSetting] = !(oldOutline === false || pacing?.highlight === false);
  if (pacing?.highlight !== undefined) {
    const { highlight, ...rest } = pacing;
    updates[pacingSetting] = rest;
  }
  await storage.set(updates);
  await storage.remove(oldOutlineSetting);
}

// On by default; follows the setting live and reports each value to onChange.
export function followFocusOutline(onChange = () => {}) {
  const apply = value => {
    document.documentElement.toggleAttribute('data-focus-outline', value !== false);
    onChange(value !== false);
  };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[highlightSetting]) apply(changes[highlightSetting].newValue);
  });
  return migrateHighlight().catch(() => {})
    .then(() => chrome.storage.local.get(highlightSetting))
    .then(stored => apply(stored[highlightSetting]));
}
