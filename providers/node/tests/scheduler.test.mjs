import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestScheduler } from '../shared/scheduler.mjs';

test('playback passes pending reads but cannot pass writes or logout', async () => {
  const q = new RequestScheduler(), order = [];
  const add = (name, read = true) => q.enqueue(name, read, () => order.push(name));
  await Promise.all([add('search'), add('write', false), add('read'), add('playback.resolve'),
    add('auth.logout'), add('page'), add('playback.resolve')]);
  assert.deepEqual(order, ['search', 'write', 'playback.resolve', 'read', 'auth.logout', 'playback.resolve', 'page']);
});

test('idle page arrays expire without another request', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const q = new RequestScheduler();
  q.page = { items: [1] };
  t.mock.timers.tick(15000);
  assert.equal(q.page, null);
});
