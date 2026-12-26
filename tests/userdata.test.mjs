import test from 'node:test';
import assert from 'node:assert/strict';
const data = await import('../src/userdata.js');
await data.initUserData();

test('избранное сопоставляется по tvg-id и использует актуальный канал', () => {
  const saved = {
    k: 'id:news.us', t: 'news.us', n: 'News', l: 'logo.png',
    c: [], co: ['United States'], la: [],
    s: [{ u: 'https://old.example/stream.m3u8' }], q: 0, g: false, p: false,
  };
  data.toggleFavourite('old', saved);
  assert.equal(data.favouriteCount(), 1);
  const live = {
    ...saved, n: 'News HD', l: 'new-logo.png',
    s: [{ u: 'https://new.example/live.m3u8' }],
  };
  const matched = data.favouritesOf('new', new Map([[live.k, live]]));
  assert.equal(matched[0], live);
  assert.equal(matched[0].s[0].u, 'https://new.example/live.m3u8');
  data.forgetSource('old');
  assert.equal(data.favouriteCount(), 1);
  assert.equal(data.favouritesOf('new', new Map())[0].available, false);
});

test('каналы без tvg-id не сопоставляются неоднозначно', () => {
  data.resetUserData();
  const channel = {
    k: 'u:old-url', t: '', n: 'Local TV', l: '', c: [],
    co: ['Kazakhstan'], la: [], s: [{ u: 'https://old.example/live' }],
    q: 0, g: false, p: false,
  };
  data.toggleFavourite('one', channel);
  const makeChannel = (key) => ({ ...channel, k: key, s: [{ u: 'https://' + key + '.example/live' }] });
  const ambiguous = new Map([['first', makeChannel('first')], ['second', makeChannel('second')]]);
  assert.equal(data.favouritesOf('two', ambiguous)[0].available, false);
  data.toggleFavourite('two', channel);
  assert.equal(data.favouriteCount(), 0);
});
