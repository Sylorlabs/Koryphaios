(() => {
  // Re-pairing the same document must never inherit element references
  // or permission to act on an observation made by the previous chat.
  const state = globalThis.__koryBrowserActions;
  if (state) {
    state.elements.clear();
    state.observedAt = 0;
    state.interrupted = false;
  }
  if (globalThis.koryControls) return;
  globalThis.koryControls = true;
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'closed' });
  host.style.cssText =
    'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important';
  const style = document.createElement('style');
  style.textContent = `
    .ring{position:absolute;inset:0;box-shadow:inset 0 0 0 2px var(--accent),inset 0 0 15px var(--accent);pointer-events:none}
    .badge{display:flex;align-items:center;gap:6px;position:absolute;bottom:10px;left:50%;transform:translateX(-50%);border:1px solid var(--accent);color-scheme:light dark;background:Canvas;color:CanvasText;font:500 13px/1.4 system-ui;padding:6px 10px;border-radius:12px;width:max-content;max-width:90vw;box-shadow:0 2px 10px #0002}
    button{pointer-events:auto;flex:none;font:inherit;cursor:pointer;color:ButtonText;background:ButtonFace;border:1px solid ButtonBorder;border-radius:7px;padding:4px 8px}
  `;
  const ring = document.createElement('div');
  ring.className = 'ring';
  const badge = document.createElement('div');
  badge.className = 'badge';
  const label = document.createElement('span');
  label.setAttribute('role', 'status');
  label.textContent = 'Koryphaios is working in this window';
  badge.append(label);
  for (const [type, title] of [
    ['open', 'Open chat'],
    ['stop', 'Stop'],
  ]) {
    const button = document.createElement('button');
    button.textContent = title;
    button.onclick = async (event) => {
      if (!event.isTrusted) return;
      event.stopPropagation();
      if (!(await chrome.runtime.sendMessage({ type })))
        label.textContent = 'Check the chat in Koryphaios.';
    };
    badge.append(button);
  }
  root.append(style, ring, badge);
  let expiry;
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    clearTimeout(expiry);
    if (!message.activity && !message.command) {
      host.remove();
      respond(true);
      return;
    }
    const accent = message.activity?.accent;
    host.style.setProperty(
      '--accent',
      /^#[0-9a-f]{6}$/i.test(accent) ? accent : 'AccentColor',
      'important',
    );
    if (!host.isConnected) document.documentElement.append(host);
    expiry = setTimeout(() => host.remove(), 12000);
    if (!message.command) return respond(true);
    try {
      respond(JSON.parse(workspaceBrowserAction(JSON.stringify(message.command))));
    } catch {
      respond({ error: 'Tab action unavailable.' });
    }
  });
  addEventListener('pagehide', () => {
    host.remove();
    chrome.runtime.sendMessage({ type: 'close' }).catch(() => {});
  });
})();
