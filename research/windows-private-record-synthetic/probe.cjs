'use strict';

const assert = require('node:assert/strict');

assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert.equal(Bun.version, '1.4.3');

// Literal embedding of the fixed fixture module only, no generic store API.
const addon = require('./build/Release/kory_private_record_probe.node');
assert.deepEqual(Object.keys(addon), ['runPrivateRecordProbe']);
assert.equal(typeof addon.runPrivateRecordProbe, 'function');

const inputError = /Fixed private-file witness accepts no arguments/;
for (const input of ['current-user', 'arbitrary-path', null, 0, {}]) {
  assert.throws(() => addon.runPrivateRecordProbe(input), inputError);
}
assert.throws(() => addon.runPrivateRecordProbe('a', 'b'), inputError);

assert.deepEqual(addon.runPrivateRecordProbe(), {
  currentUserBound: true,
  protectedDirectoryAndFile: true,
  ciphertextFileRoundTrip: true,
  inheritedAclDenied: true,
  restrictedAclDenied: true,
  reparseDenied: true,
  ownedFixtureCleaned: true,
});

console.log('SYNTHETIC_PRIVATE_RECORD_PROBE_OK');
