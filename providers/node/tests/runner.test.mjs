import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestIds } from '../shared/runner.mjs';
import { runProvider } from '../bilibili/main.mjs';
import { fixture } from '../bilibili/tests/fixture.mjs';

test('out-of-order blocks, skipped IDs and exact string identities survive compaction', () => {
  const ids = new RequestIds();
  for (let i = 96; i > 0; i--) if (i !== 32) ids.admit('host-' + i);
  assert.throws(() => ids.admit('host-96'), /duplicate_request/);
  ids.admit('host-32');
  for (const id of ['host-01', 'host-0', 'host-9007199254740992', 'host-9007199254740993', 'h']) {
    ids.admit(id);
    assert.throws(() => ids.admit(id), /duplicate_request/);
  }
  for (const n of [1, 32, 64, 96]) assert.throws(() => ids.admit('host-' + n), /duplicate_request/);
});

test('a live protocol session answers beyond 100000 requests', async () => {
  function* frames() {
    yield Buffer.from('{"v":2,"id":"h","method":"system.handshake","params":{"providerId":"bilibili","protocolVersion":2}}\n');
    for (let i = 1; i <= 100001; i++) {
      yield Buffer.from(`{"v":2,"id":"host-${i}","method":"system.ping","params":{}}\n`);
    }
  }
  let replies = 0;
  let last;
  await runProvider(fixture().provider, frames(), {
    write(frame) {
      replies++;
      last = frame;
      return true;
    },
  });
  assert.equal(replies, 100002);
  assert.equal(JSON.parse(last).id, 'host-100001');
  assert.deepEqual(JSON.parse(last).result, { alive: true });
});
