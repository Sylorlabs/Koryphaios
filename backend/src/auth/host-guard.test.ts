import { describe, expect, test } from 'bun:test';
import {
  hostHeaderName,
  isAllowedBootstrapOrigin,
  isAllowedRequestHost,
  isLoopbackHostname,
} from './host-guard';

describe('hostHeaderName', () => {
  test.each([
    ['127.0.0.1:3001', '127.0.0.1'],
    ['localhost', 'localhost'],
    ['LOCALHOST.:3001', 'localhost'],
    ['[::1]:3001', '[::1]'],
    ['[::1]', '[::1]'],
    ['evil.example:3001', 'evil.example'],
    [' 127.0.0.1 ', '127.0.0.1'],
  ])('parses %p to %p', (header, expected) => {
    expect(hostHeaderName(header)).toBe(expected);
  });

  test.each([null, undefined, '', '   ', '::1', '[::1]x', '[::1]:', ':3001'])(
    'refuses malformed value %p',
    (header) => {
      expect(hostHeaderName(header as string | null | undefined)).toBeNull();
    },
  );
});

describe('isLoopbackHostname', () => {
  test.each(['localhost', 'LOCALHOST', 'api.localhost', '127.0.0.1', '127.9.9.9', '::1'])(
    'accepts %p',
    (name) => expect(isLoopbackHostname(name)).toBe(true),
  );

  test.each(['evil.example', 'localhost.evil.example', '10.0.0.1', '0.0.0.0'])(
    'rejects %p',
    (name) => expect(isLoopbackHostname(name)).toBe(false),
  );
});

describe('isAllowedRequestHost', () => {
  test('accepts loopback names and IP literals', () => {
    for (const host of ['localhost:3001', '127.0.0.1:3001', '[::1]:3001', '192.168.1.5:3001']) {
      expect(isAllowedRequestHost(host)).toBe(true);
    }
  });

  test('accepts the configured bind address and explicit allowlist entries', () => {
    const policy = { bindHost: 'mybox.local:3001', allowedHosts: ['kory.example'] };
    expect(isAllowedRequestHost('mybox.local:3001', policy)).toBe(true);
    expect(isAllowedRequestHost('kory.example', policy)).toBe(true);
  });

  test('rejects a name the server does not serve', () => {
    expect(isAllowedRequestHost('rebind.attacker.test:3001')).toBe(false);
    expect(isAllowedRequestHost('localhost.evil.example')).toBe(false);
  });

  test('rejects a missing or malformed Host header', () => {
    expect(isAllowedRequestHost(null)).toBe(false);
    expect(isAllowedRequestHost(undefined)).toBe(false);
    expect(isAllowedRequestHost('')).toBe(false);
    expect(isAllowedRequestHost('::1')).toBe(false);
  });
});

describe('isAllowedBootstrapOrigin', () => {
  const url = 'http://127.0.0.1:3001/api/auth/session';

  test('allows non-browser clients that send no Origin', () => {
    expect(isAllowedBootstrapOrigin(null, url)).toBe(true);
    expect(isAllowedBootstrapOrigin('', url)).toBe(true);
  });

  test('allows a same-origin production request', () => {
    expect(isAllowedBootstrapOrigin('http://127.0.0.1:3001', url)).toBe(true);
  });

  test('allows a loopback dev server on another port', () => {
    expect(isAllowedBootstrapOrigin('http://localhost:5173', url)).toBe(true);
  });

  test('allows configured and packaged Tauri origins', () => {
    const allowed = ['tauri://localhost', 'http://tauri.localhost'];
    expect(isAllowedBootstrapOrigin('tauri://localhost', url, allowed)).toBe(true);
    expect(isAllowedBootstrapOrigin('http://tauri.localhost', url, allowed)).toBe(true);
  });

  test('rejects a page the user merely visited', () => {
    expect(isAllowedBootstrapOrigin('https://attacker.example', url)).toBe(false);
    expect(isAllowedBootstrapOrigin('http://attacker.example:3001', url)).toBe(false);
  });

  test('rejects opaque and non-http origins', () => {
    expect(isAllowedBootstrapOrigin('null', url)).toBe(false);
    expect(isAllowedBootstrapOrigin('file:///tmp/x.html', url)).toBe(false);
    expect(isAllowedBootstrapOrigin('not a url', url)).toBe(false);
  });
});
