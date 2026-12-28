import test from 'node:test';
import assert from 'node:assert/strict';

let persistentJson = null;
let writeCount = 0;
const runtime = new Map();

globalThis.window = {
  PalmServiceBridge: class {
    call(uri, raw) {
      const method = uri.split('/').pop();
      const payload = JSON.parse(raw || '{}');
      let response;
      if (method === 'playlistStoreRead') {
        response = { returnValue: true, value: persistentJson };
      } else if (method === 'playlistStoreWrite') {
        persistentJson = payload.value;
        writeCount += 1;
        response = { returnValue: true };
      } else if (method === 'playlistStoreDelete') {
        persistentJson = null;
        response = { returnValue: true };
      } else if (method === 'runtimeDataRead') {
        response = { returnValue: true, value: runtime.get(payload.key) || null };
      } else if (method === 'runtimeDataDelete') {
        runtime.delete(payload.key);
        response = { returnValue: true };
      } else {
        response = { returnValue: false, errorText: 'Unexpected method: ' + method };
      }
      setTimeout(() => this.onservicecallback(JSON.stringify(response)), 0);
    }
  },
};

const sources = await import('../src/catalog/sources.js');

async function waitForWrites(count) {
  for (let i = 0; i < 100 && writeCount < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(writeCount >= count, 'persistent JSON write completed');
}

test('несколько плейлистов хранятся в одном постоянном JSON и переживают повторное чтение', async () => {
  await sources.initSources();
  const first = sources.addSource('Домашний', 'https://one.example/list.m3u');
  await waitForWrites(1);
  const second = sources.addSource('Резервный', 'https://two.example/list.m3u');
  await waitForWrites(2);
  sources.setActiveSource(second.id);
  await waitForWrites(3);
  sources.updateSource(first.id, { name: 'Основной' });
  await waitForWrites(4);

  const saved = JSON.parse(persistentJson);
  assert.equal(saved.list.length, 2);
  assert.equal(saved.list[0].name, 'Основной');
  assert.equal(saved.list[1].url, 'https://two.example/list.m3u');
  assert.equal(saved.active, second.id);
  assert.equal(sources.sourcesPersistenceStatus().status, 'saved');

  // Reinitialising reads the same single JSON record.
  await sources.initSources();
  assert.equal(sources.listSources().length, 2);
  assert.equal(sources.sourcesPersistenceStatus().status, 'saved');
});
