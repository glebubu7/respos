import { test } from 'node:test';
import assert from 'node:assert/strict';
const settings = await import('../src/settings.js');
const scheduler = await import('../src/catalog/epgScheduler.js');
const sources = await import('../src/catalog/epgSources.js');
test('XMLTV scheduler never starts downloads in API-only mode', async () => {
  settings.updateSettings({ epgRefresh: 'day' });
  sources.resetEpgSources();
  assert.deepEqual(await scheduler.refreshDueEpgSources(), []);
  assert.deepEqual(await scheduler.refreshAllEpgSources(), []);
});
