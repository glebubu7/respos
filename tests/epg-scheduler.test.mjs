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

const settings = await import('../src/settings.js');
const sources = await import('../src/catalog/epgSources.js');
const engine = await import('../src/catalog/epgEngine.js');
const scheduler = await import('../src/catalog/epgScheduler.js');
const dailyPolicy = settings.REFRESH_POLICIES.day;

test('manual policy still rebuilds a missing temporary guide after reboot', () => {
  settings.updateSettings({ epgRefresh: 'manual' });
  const source = { enabled: true, hasData: false, updatedAt: 0 };
  assert.equal(scheduler.isEpgRefreshRequired(source, 'manual', dailyPolicy, Date.now(), false), true);
});

test('manual policy keeps an existing temporary guide until explicit refresh', () => {
  const source = { enabled: true, hasData: true, updatedAt: Date.now() };
  assert.equal(scheduler.isEpgRefreshRequired(source, 'manual', dailyPolicy, Date.now(), false), false);
});

test('disabled sources remain skipped after reboot', () => {
  const source = { enabled: false, hasData: false, updatedAt: 0 };
  assert.equal(scheduler.isEpgRefreshRequired(source, 'manual', dailyPolicy, Date.now(), false), false);
});

test('disabled sources are skipped by forced refresh', async () => {
  sources.resetEpgSources();
  const source = sources.addEpgSource('Guide', 'https://guide.example/epg.xml');
  sources.setEpgSourceEnabled(source.id, false);
  sources.setEpgSourceEnabled('epg-programtv-default', false);
  sources.setEpgSourceEnabled(source.id, false);
  const result = await scheduler.refreshAllEpgSources();
  assert.deepEqual(result, []);
});

test('scheduler returns an empty result when no sources exist', async () => {
  sources.resetEpgSources();
  settings.updateSettings({ epgRefresh: 'day' });
  sources.setEpgSourceEnabled('epg-programtv-default', false);
  assert.deepEqual(await scheduler.refreshDueEpgSources(), []);
});
