import assert from 'node:assert/strict';
import test from 'node:test';
import { loadUpstream } from '../upstream-loader.mjs';

const upstream = loadUpstream(() => assert.fail('Unexpected HTTP call'));
const id = '9007199254740993';
const page = { offset: 20, limit: 10 };
const cases = [
  ['search_suggest_pc', { keyword: '夏天' }, '/api/search/pc/suggest/keyword/get', { keyword: '夏天' }],
  ...[100, 10].map(type => ['cloudsearch', { keywords: '夏天', type, ...page },
    '/api/cloudsearch/pc', { s: '夏天', type, ...page, total: true }]),
  ['artist_detail', { id }, '/api/artist/head/info/get', { id }],
  ['artist_desc', { id }, '/api/artist/introduction', { id }],
  ['artist_songs', { id, ...page }, '/api/v1/artist/songs',
    { id, private_cloud: 'true', work_type: 1, order: 'hot', ...page }],
  ['artist_album', { id, ...page }, '/api/artist/albums/' + id, { ...page, total: true }],
  ['album', { id }, '/api/v1/album/' + id, {}],
  ['top_song', {}, '/api/v1/discovery/new/songs', { areaId: 0, total: true }],
  ['recommend_songs', {}, '/api/v3/discovery/recommend/songs', {}],
  ['personalized', { limit: 20 }, '/api/personalized/playlist', { limit: 20, total: true, n: 1000 }],
  ['personal_fm', {}, '/api/v1/radio/get', {}],
  ['playlist_create', { name: '测试' }, '/api/playlist/create', { name: '测试', privacy: '0', type: 'NORMAL' }],
  ['playlist_delete', { id }, '/api/playlist/remove', { ids: '[' + id + ']' }],
];

for (const [name, query, path, expected] of cases) {
  test('locked request ' + name + ' ' + (query.type ?? ''), async () => {
    let calls = 0;
    await upstream.module(name)(query, (uri, data, options) => {
      calls++;
      assert.equal(uri, path);
      assert.deepEqual(JSON.parse(JSON.stringify(data)), expected);
      assert.ok(['eapi', 'weapi'].includes(options.crypto));
    });
    assert.equal(calls, 1);
  });
}
