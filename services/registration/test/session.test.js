import test from 'node:test';
import assert from 'node:assert/strict';
import { toHexSession, toTelethonSession } from '../src/session.js';

const key = Buffer.alloc(256, 7);

test('builds a Telethon v1 string session', () => {
  const encoded = toTelethonSession({ dcId: 2, serverAddress: '149.154.167.51', port: 443, authKey: key });
  assert.ok(encoded.length > 300);
  const raw = Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.equal(raw.length, 263);
  assert.equal(raw.readUInt8(0), 2);
  assert.deepEqual([...raw.subarray(1, 5)], [149, 154, 167, 51]);
  assert.equal(raw.readUInt16BE(5), 443);
  assert.deepEqual(raw.subarray(7), key);
});

test('rejects invalid connection data', () => {
  assert.equal(toTelethonSession({ dcId: 2, serverAddress: 'not-an-ip', port: 443, authKey: key }), '');
  assert.equal(toTelethonSession({ dcId: 2, serverAddress: '149.154.167.51', port: 443, authKey: Buffer.alloc(16) }), '');
  assert.equal(toTelethonSession({ dcId: 0, serverAddress: '149.154.167.51', port: 443, authKey: key }), '');
  assert.equal(toHexSession({ dcId: 2, authKey: Buffer.alloc(16) }), null);
});

test('builds a hex session for open-teleset add-hex-session', () => {
  assert.deepEqual(toHexSession({ dcId: 2, authKey: key }), { dcId: 2, authKey: '07'.repeat(256) });
});
