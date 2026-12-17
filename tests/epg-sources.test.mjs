import { test } from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();

globalThis.window = {
  localStorage: {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  },
};

const epg = await import('../src/catalog/epgSources.js');

test('includes the requested XMLTV and Teleguide sources by default', () => {
  const urls = epg.listEpgSources().map((source) => source.url);
  assert.ok(urls.includes('http://programtv.ru/xmltv.xml.gz'));
  assert.ok(urls.includes('http://cdn.epg.one/epg.xml.gz'));
  assert.ok(urls.includes('http://www.teleguide.info/download/new3/jtv.zip'));
});

test('normalises and validates EPG URLs', () => {
  assert.equal(epg.normaliseEpgUrl('example.com/guide.xml'), 'http://example.com/guide.xml');
  assert.equal(epg.normaliseEpgUrl('https://example.com/guide.xml'), 'https://example.com/guide.xml');
  assert.throws(() => epg.normaliseEpgUrl(''));
  assert.throws(() => epg.normaliseEpgUrl('ftp://example.com/guide.xml'));
});

test('adds manual sources and avoids duplicate URLs', () => {
  epg.resetEpgSources();
  const first = epg.addEpgSource('My guide', 'https://example.com/guide.xml');
  const duplicate = epg.addEpgSource('Another name', 'https://example.com/guide.xml');

  assert.equal(first.kind, 'manual');
  assert.equal(first.name, 'My guide');
  assert.equal(duplicate.id, first.id);
  assert.equal(epg.listEpgSources().length, 1);
});

test('discovers multiple URLs and removes duplicates', () => {
  epg.resetEpgSources();
  const list = epg.syncDiscoveredEpg('playlist-1', [
    'https://one.example/epg.xml',
    'https://two.example/epg.xml',
    'https://one.example/epg.xml',
  ]);

  assert.equal(list.length, 2);
  assert.ok(list.every((item) => item.kind === 'discovered'));
  assert.ok(list.every((item) => item.playlistId === 'playlist-1'));
});

test('playlist sync preserves manual sources', () => {
  epg.resetEpgSources();
  epg.addEpgSource('Manual', 'https://manual.example/guide.xml');
  epg.syncDiscoveredEpg('playlist-1', ['https://auto.example/guide.xml']);
  epg.syncDiscoveredEpg('playlist-1', ['https://new.example/guide.xml']);

  const list = epg.listEpgSources();
  assert.ok(list.some((item) => item.kind === 'manual' && item.name === 'Manual'));
  assert.ok(list.some((item) => item.url === 'https://new.example/guide.xml'));
  assert.ok(!list.some((item) => item.url === 'https://auto.example/guide.xml'));
});

test('different playlists keep independent discovered sources', () => {
  epg.resetEpgSources();
  epg.syncDiscoveredEpg('playlist-1', ['https://one.example/guide.xml']);
  epg.syncDiscoveredEpg('playlist-2', ['https://two.example/guide.xml']);
  epg.syncDiscoveredEpg('playlist-1', []);

  const list = epg.listEpgSources();
  assert.equal(list.length, 1);
  assert.equal(list[0].playlistId, 'playlist-2');
});

test('can disable and remove a source', () => {
  epg.resetEpgSources();
  const source = epg.addEpgSource('', 'https://example.com/guide.xml');

  assert.equal(epg.setEpgSourceEnabled(source.id, false), true);
  assert.equal(epg.getEpgSource(source.id).enabled, false);
  assert.equal(epg.removeEpgSource(source.id), true);
  assert.equal(epg.getEpgSource(source.id), null);
});

test('manually adding a discovered URL promotes it to a persistent manual source', () => {
  epg.resetEpgSources();
  const [discovered] = epg.syncDiscoveredEpg('playlist-1', ['https://shared.example/epg.xml']);
  const adopted = epg.addEpgSource('Keep this guide', discovered.url);
  epg.syncDiscoveredEpg('playlist-1', []);

  assert.equal(adopted.id, discovered.id);
  assert.equal(adopted.kind, 'manual');
  assert.equal(adopted.name, 'Keep this guide');
  assert.equal(epg.listEpgSources().some((item) => item.id === discovered.id), true);
});
