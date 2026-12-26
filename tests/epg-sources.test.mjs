import { test } from 'node:test';
import assert from 'node:assert/strict';
const epg = await import('../src/catalog/epgSources.js');
test('XMLTV source management is disabled in the API-only build', () => {
  epg.resetEpgSources();
  assert.deepEqual(epg.listEpgSources(), []);
  assert.equal(epg.syncDiscoveredEpg('playlist', ['https://example.com/epg.xml']).length, 0);
  assert.throws(() => epg.addEpgSource('Guide', 'https://example.com/epg.xml'), /XMLTV отключён/);
  assert.equal(epg.getEpgSource('epg-programtv-default'), null);
});
