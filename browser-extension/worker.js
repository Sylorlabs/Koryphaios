import { pairing, matches } from './protocol.js';

// Grants stay in the service worker. A worker restart requires fresh consent.
const tabs = new Map();
async function post(tab, route, fields = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (tab.token) headers.Authorization = 'Browser ' + tab.token;
  const response = await fetch(tab.base + route, {
    method: 'POST',
    headers,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ ...tab.identity, ...fields }),
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) throw Error('Request failed');
  return payload;
}

function send(tab, message) {
  return chrome.tabs.sendMessage(tab.id, message, { documentId: tab.documentId });
}

async function close(tab, stop = false) {
  if (tabs.get(tab.id) !== tab) return false;
  tabs.delete(tab.id);
  void send(tab, {}).catch(() => {});
  try {
    await post(tab, stop ? 'stop' : 'close');
    return true;
  } catch {
    if (stop) await post(tab, 'close').catch(() => {});
    return false;
  }
}

async function run(tab) {
  try {
    while (tabs.get(tab.id) === tab) {
      const { data: command, activity } = await post(tab, 'poll', {
        origin: tab.origin,
        title: tab.title,
      });
      if (tabs.get(tab.id) !== tab) break;
      if (command && !matches(command, tab)) throw Error('Tab or request changed');
      const result = await send(tab, { command, activity });
      if (command && tabs.get(tab.id) === tab) {
        await post(tab, 'result', {
          id: command.id,
          ...(result.error ? { error: result.error } : { result }),
        });
      }
    }
  } finally {
    await close(tab);
  }
}

async function connect(id, link, expectedOrigin) {
  if (tabs.has(id)) return false;
  const { base, code } = pairing(link);
  const [page] = await chrome.scripting.executeScript({
    target: { tabId: id },
    world: 'ISOLATED',
    func: () => ({
      origin: location.origin,
      title: document.title.slice(0, 256) || location.hostname,
    }),
  });
  const { origin, title } = page.result;
  if (
    !/^https?:\/\//.test(origin) ||
    origin !== expectedOrigin ||
    !page.documentId ||
    origin === new URL(base).origin
  )
    return false;
  const { data } = await post({ base }, 'connect', { code, origin, title });
  const { sessionId, windowId, instanceId, token, appId } = data;
  if (!sessionId || !windowId || !instanceId || !token || appId !== 'koryphaios.personal-browser')
    return false;
  const tab = {
    id,
    base,
    origin,
    title,
    documentId: page.documentId,
    identity: { sessionId, windowId, instanceId },
    token,
  };
  try {
    if (tabs.has(id)) throw Error('Already connected');
    await chrome.scripting.executeScript({
      target: { tabId: id, documentIds: [page.documentId] },
      world: 'ISOLATED',
      files: ['workspace_browser_action.js', 'content.js'],
    });
  } catch {
    await post(tab, 'close').catch(() => {});
    return false;
  }
  tabs.set(id, tab);
  void run(tab).catch(() => {});
  return true;
}

async function handle(message, sender) {
  const popup = sender.url === chrome.runtime.getURL('popup.html');
  const id = popup ? message.tabId : sender.tab?.id;
  if (!Number.isInteger(id)) return false;
  const tab = tabs.get(id);
  if (popup && message.type === 'connect') return connect(id, message.link, message.origin);
  if (!tab || (!popup && (sender.documentId !== tab.documentId || sender.frameId !== 0)))
    return false;
  switch (message.type) {
    case 'status':
      return true;
    case 'open':
      await post(tab, 'open');
      return true;
    case 'stop':
      return close(tab, true);
    case 'close':
      return close(tab);
    default:
      return false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(respond, () => respond(false));
  return true;
});
chrome.tabs.onRemoved.addListener((id) => {
  const tab = tabs.get(id);
  if (tab) void close(tab);
});
