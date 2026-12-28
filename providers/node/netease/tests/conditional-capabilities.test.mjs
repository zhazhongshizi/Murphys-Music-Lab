import test from 'node:test';
import assert from 'node:assert/strict';
import { NeteaseProvider } from '../provider.mjs';

test('expired QR cookie is checked once and never sent to login_refresh', async () => {
  const calls = [];
  const provider = new NeteaseProvider({
    restore() {},
    async call(name) {
      calls.push(name);
      return { body: { code: 301 } };
    },
  });
  await assert.rejects(provider.handle('auth.credential.restore', {
    credential: { version: 1, providerId: 'netease', payload: 'synthetic' },
  }), { code: 'credential_invalid' });
  assert.equal(provider.account, null);
  assert.deepEqual(calls, ['login_status']);
});

for (const [reason, item] of [
  ['preview_only', { freeTrialInfo: { start: 0, end: 30 } }],
  ['entitlement_denied', { code: 403, fee: 1 }],
  ['media_unavailable', { code: 404 }],
  ['unsupported_media', { type: 'mp4', url: 'https://example.invalid/fixture' }],
]) {
  test('a linked MV alone does not change ' + reason, async () => {
    const calls = [];
    const provider = new NeteaseProvider({
      async call(name) {
        calls.push(name);
        return { body: { code: 200, data: [{ id: 12, mv: 34, ...item }] } };
      },
    });
    provider.account = { id: '1', displayName: 'Fixture' };
    await assert.rejects(provider.handle('playback.resolve', {
      track: { kind: 'song', songId: '12' }, preferredQuality: 'auto',
    }), { code: reason });
    assert.deepEqual(calls, ['song_url_v1']);
  });
}
