'use strict';

const assert = require('node:assert/strict');

// No platform skip: the separate Windows x64 diagnostic must actually run.
assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert.equal(Bun.version, '1.4.3');

// The literal require is the documented pinned Bun native addon embedding path.
const addon = require('./build/Release/kory_dpapi_probe.node');
assert.deepEqual(Object.keys(addon), ['runSyntheticProbe']);
assert.equal(typeof addon.runSyntheticProbe, 'function');

const expectedScopeError = /Only current-user synthetic scope is supported/;
for (const scope of ['machine', 'other-user', '', 'CURRENT-USER', null, 0]) {
  assert.throws(() => addon.runSyntheticProbe(scope), expectedScopeError);
}
assert.throws(() => addon.runSyntheticProbe(), expectedScopeError);
assert.throws(() => addon.runSyntheticProbe('current-user', 'extra'), expectedScopeError);

assert.deepEqual(addon.runSyntheticProbe('current-user'), {
  currentUserBound: true,
  sameUserRoundTrip: true,
  ciphertextNotPlaintext: true,
  alteredWitnessDenied: true,
});

console.log('SYNTHETIC_DPAPI_PROBE_OK');
