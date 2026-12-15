(() => {
  if (globalThis.meetPlaybookListenerInstalled) return;
  globalThis.meetPlaybookListenerInstalled = true;

  const editorSelector = 'input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';
  const composerSelector = 'textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], input[type="text"]';
  // Names in participant lists, video tiles and captions are not chat commands (Meet, Zoom and Teams markers).
  const ignoredSelector = [
    '[aria-label*="participant" i]', '[aria-label*="people" i]', '[aria-label*="roster" i]', '[aria-label*="attendee" i]',
    '[data-tid*="roster" i]', '[class*="participants" i]',
    '[data-participant-id]', '[data-requested-participant-id]', '[data-tid*="video-tile" i]', '[data-cid*="participant" i]',
    '[class*="video-avatar" i]', '[class*="video-tile" i]',
    '[aria-label*="caption" i]', '[data-tid*="caption" i]', '[class*="caption" i]'
  ].join(', ');
  let observer;
  let listenerId;

  function listen(id, names) {
    const commands = new Map(names.map(name => ['run ' + name, name]));
    const recent = new Map();
    const composers = new Map();
    const seen = new WeakSet();

    function panelIsOpening(now) {
      const current = new Set([...document.querySelectorAll(composerSelector)].filter(editor =>
        editor.getClientRects().length && getComputedStyle(editor).visibility === 'visible'));
      for (const editor of composers.keys()) if (!current.has(editor)) composers.delete(editor);
      for (const editor of current) if (!composers.has(editor)) composers.set(editor, now);
      // History arrives with the opening panel, before newly sent chat messages.
      return [...composers.values()].some(since => now - since < 300);
    }

    function check(node, now, opening) {
      if (seen.has(node)) return;
      seen.add(node);
      if (opening) return;
      if (!node.isConnected || !node.parentElement ||
          node.parentElement.closest(editorSelector + ', script, style, ' + ignoredSelector)) return;
      const name = commands.get(node.data.trim());
      if (name === undefined || now - (recent.get(name) ?? -Infinity) < 10_000) return;
      recent.set(name, now);
      chrome.runtime.sendMessage({ kind: 'meet.run', listenerId: id, name }).catch(() => {});
    }

    function visitText(root, visit) {
      if (root.nodeType === Node.TEXT_NODE) visit(root);
      else if (root.nodeType === Node.ELEMENT_NODE || root === document) {
        const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = nodes.nextNode(); node; node = nodes.nextNode()) visit(node);
      }
    }

    visitText(document, node => seen.add(node));
    panelIsOpening(performance.now());
    observer = new MutationObserver(changes => {
      const now = performance.now();
      const opening = panelIsOpening(now);
      for (const change of changes) {
        for (const added of change.addedNodes) visitText(added, node => check(node, now, opening));
      }
    });
    observer.observe(document, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'contenteditable', 'role'] });
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !['meet.attach', 'meet.detach'].includes(message.kind)) return;
    if (message.kind === 'meet.detach' && message.listenerId !== listenerId) return;
    observer?.disconnect();
    listenerId = message.kind === 'meet.attach' ? message.listenerId : undefined;
    if (listenerId) listen(listenerId, message.names);
    reply(true);
  });
})();
