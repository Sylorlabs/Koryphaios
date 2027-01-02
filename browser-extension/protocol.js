const path = '/api/v1/computer-use/browser/';
export function pairing(link) {
  const url = new URL(link);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.pathname !== path + 'connect' ||
    !/^#[a-zA-Z0-9_-]{12,256}$/.test(url.hash)
  )
    throw Error('Invalid pairing link');
  return { base: url.origin + path, code: url.hash.slice(1) };
}

export function matches(command, tab) {
  const target = command?.action?.target;
  return (
    command?.origin === tab.origin &&
    Number.isSafeInteger(command.expiresAt) &&
    command.expiresAt > Date.now() &&
    target?.appId === 'koryphaios.personal-browser' &&
    target.windowId === tab.identity.windowId &&
    target.scope === 'browser-tab'
  );
}
