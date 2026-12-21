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
  assert.equal(epg.listEpgSources().length, 2);
});

test('playlist EPG discovery is disabled and does not add sources', () => {
  epg.resetEpgSources();
  const list = epg.syncDiscoveredEpg('playlist-1', [
    'https://one.example/epg.xml',
    'https://two.example/epg.xml',
  ]);

  assert.equal(list.length, 1);
  assert.equal(list[0].url, 'https://ip-tv.dev/epg/epg-lite.xml');
  assert.equal(epg.listEpgSources().length, 1);
});

test('playlist sync cannot add or remove manually configured sources', () => {
  epg.resetEpgSources();
  const manual = epg.addEpgSource('Manual', 'https://manual.example/guide.xml');

  epg.syncDiscoveredEpg('playlist-1', ['https://auto.example/guide.xml']);
  epg.syncDiscoveredEpg('playlist-1', ['https://new.example/guide.xml']);

  const list = epg.listEpgSources();
  assert.equal(list.length, 2);
  assert.equal(list.find((item) => item.id === manual.id).id, manual.id);
  assert.equal(list.find((item) => item.id === manual.id).url, 'https://manual.example/guide.xml');
});

test('legacy discovered sources are filtered from saved storage', async () => {
  epg.resetEpgSources();
  storage.set('respos.epgSources.v1', JSON.stringify({ list: [
    { id: 'manual-1', kind: 'manual', name: 'Manual', url: 'https://manual.example/guide.xml', enabled: true },
    { id: 'old-auto', kind: 'discovered', name: 'Playlist guide', url: 'https://auto.example/guide.xml', playlistId: 'playlist-1', enabled: true },
  ] }));
  // Reload the module to exercise the storage migration on initialization.
  const fresh = await import(`../src/catalog/epgSources.js?migration-test=${Date.now()}`);
  assert.deepEqual(fresh.listEpgSources().map((item) => item.id), ['epg-programtv-default', 'manual-1']);
});

test('can disable and remove a source', () => {
  epg.resetEpgSources();
  const source = epg.addEpgSource('', 'https://example.com/guide.xml');

  assert.equal(epg.setEpgSourceEnabled(source.id, false), true);
  assert.equal(epg.getEpgSource(source.id).enabled, false);
  assert.equal(epg.removeEpgSource(source.id), true);
  assert.equal(epg.getEpgSource(source.id), null);
  assert.equal(epg.listEpgSources().some((item) => item.builtin), true);
});
