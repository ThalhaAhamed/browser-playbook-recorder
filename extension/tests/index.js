// Node resolves a directory passed to --test to its index module.
await import('../build.mjs');
await import('./recorder.test.js');
await import('./describe.test.js');
await import('./logins.test.js');
await import('./save-browser.test.js');
await import('./vision.test.js');
await import('./browser.test.js');
