export const focusOutlineSetting = 'focusOutline';

// Off by default; the Options page turns the orange focus outline back on.
export function followFocusOutline() {
  const apply = value => document.documentElement.toggleAttribute('data-focus-outline', value === true);
  chrome.storage.local.get(focusOutlineSetting).then(stored => apply(stored[focusOutlineSetting]));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[focusOutlineSetting]) apply(changes[focusOutlineSetting].newValue);
  });
}
