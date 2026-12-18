/**
 * XMLTV download, parsing and generation-safe IndexedDB storage.
 *
 * Each source is refreshed into a new generation. The active generation
 * pointer changes only after the complete document has parsed and every
 * batch has been committed, so a failed refresh leaves the last good guide
 * available.
 */
import { openDb, transaction } from '../store/db.js';
import { fetchEpg } from '../net/http.js';
import { XMLTVStreamParser } from './xmltvStreamParser.ts';
import { listEpgSources } from './epgSources.js';
import { programmeWindow, programmesInRange } from './epgQuery.js';
import { getEpgMappings, matchEpgChannels } from './epgMatch.js';

const BATCH_SIZE = 250;
const MAX_CHANNELS = 100000;
const MAX_PROGRAMME_RECORDS = 1000000;
// Keep the guide deliberately small for low-quota webOS 1/2 devices.
// The parser still chooses programmes nearest to the current time.
// Diagnostic build: persist only 100 real programme records to isolate quota failures.
const MAX_STORED_PROGRAMMES = 100;
const MAX_TITLE_LENGTH = 240;
const MAX_DESCRIPTION_LENGTH = 160;
let generationSequence = 0;
const sourceErrors = Object.create(null);
const pendingGenerations = new Set();

function makeGeneration() {
  generationSequence += 1;
  return Date.now().toString(36) + '-' + generationSequence.toString(36);
}

function channelRecordId(sourceId, generation, channelId) {
  return sourceId + '|' + generation + '|' + channelId;
}

function programmeRecordId(sourceId, generation, index) {
  return sourceId + '|' + generation + '|p' + index;
}

function idbRange(value) {
  return typeof IDBKeyRange !== 'undefined' ? IDBKeyRange.only(value) : value;
}

function isQuotaExceeded(error) {
  const detail = String(error && error.message ? error.message : error || '');
  return /QuotaExceededError|quota.?exceeded|storage.?full/i.test(detail);
}

async function deleteGenerationStrict(sourceId, generation) {
  if (!generation) return;
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is not available.');
  for (const storeName of ['epg', 'epgChannels']) {
    await new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.index('generation').openCursor(idbRange(generation));
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (cursor.value.sourceId === sourceId) cursor.delete();
          cursor.continue();
        };
      } catch (error) {
        reject(error);
        return;
      }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('Could not free old EPG storage.'));
      tx.onabort = () => reject(tx.error || new Error('Could not free old EPG storage.'));
    });
  }
}

async function deactivateGeneration(sourceId, generation) {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is not available.');
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction('epgMeta', 'readwrite');
      const store = tx.objectStore('epgMeta');
      const req = store.get('active:' + sourceId);
      req.onsuccess = () => {
        if (req.result && req.result.generation === generation) {
          store.delete('active:' + sourceId);
        }
      };
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Could not update EPG metadata.'));
    tx.onabort = () => reject(tx.error || new Error('Could not update EPG metadata.'));
  });
}

async function putBatch(storeName, records) {
  if (!records.length) return true;
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is unavailable; EPG data cannot be saved.');
  if (!db.objectStoreNames.contains(storeName)) {
    throw new Error('EPG storage is missing "' + storeName + '". Reopen the app to run the database upgrade.');
  }
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      records.forEach((record) => store.put(record));
    } catch (error) {
      reject(new Error('Could not start EPG storage transaction (' + (error.name || 'Error') + '): ' + error.message));
      return;
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => {
      const error = tx.error || new Error('IndexedDB transaction failed.');
      reject(new Error('EPG storage error (' + (error.name || 'Error') + '): ' + error.message));
    };
    tx.onabort = () => {
      const error = tx.error || new Error('IndexedDB transaction was aborted.');
      reject(new Error('EPG storage aborted (' + (error.name || 'Error') + '): ' + error.message));
    };
  });
}

/** Delete interrupted generations without touching active or in-flight imports. */
async function cleanupOrphanGenerations() {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is not available.');
  const active = new Set();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction('epgMeta', 'readonly');
      const request = tx.objectStore('epgMeta').openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const value = cursor.value;
        if (value && typeof value.id === 'string' && value.id.indexOf('active:') === 0
          && value.generation) active.add(value.generation);
        cursor.continue();
      };
    } catch (error) { reject(error); return; }
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error('Could not inspect EPG generations.'));
    tx.onabort = () => reject(tx.error || new Error('Could not inspect EPG generations.'));
  });

  for (const storeName of ['epg', 'epgChannels']) {
    await new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(storeName, 'readwrite');
        const request = tx.objectStore(storeName).index('generation').openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const generation = cursor.value && cursor.value.generation;
          if (generation && !active.has(generation) && !pendingGenerations.has(generation)) cursor.delete();
          cursor.continue();
        };
      } catch (error) { reject(error); return; }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('Could not clean orphan EPG data.'));
      tx.onabort = () => reject(tx.error || new Error('Could not clean orphan EPG data.'));
    });
  }
}

async function readGeneration(storeName, generation, onRecord) {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is not available.');
  return new Promise((resolve, reject) => {
    let tx;
    let count = 0;
    try {
      tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const index = store.index('generation');
      const req = index.openCursor(idbRange(generation));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        count += 1;
        onRecord(cursor.value);
        cursor.continue();
      };
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(count);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB read failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB read was aborted.'));
  });
}

/** Reads only one XMLTV channel's programmes in one active generation. */
async function readChannelGeneration(channelId, sourceId, generation, onRecord) {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is not available.');
  return new Promise((resolve, reject) => {
    let tx;
    let count = 0;
    try {
      tx = db.transaction('epg', 'readonly');
      const index = tx.objectStore('epg').index('channelId');
      const req = index.openCursor(idbRange(channelId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const item = cursor.value;
        if (item.sourceId === sourceId && item.generation === generation) {
          count += 1;
          onRecord(item);
        }
        cursor.continue();
      };
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(count);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB channel read failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB channel read was aborted.'));
  });
}

async function getMeta(id) {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is not available.');
  return new Promise((resolve, reject) => {
    let tx;
    let value = null;
    try {
      tx = db.transaction('epgMeta', 'readonly');
      const request = tx.objectStore('epgMeta').get(id);
      request.onsuccess = () => { value = request.result || null; };
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error || new Error('Could not read EPG metadata.'));
    tx.onabort = () => reject(tx.error || new Error('EPG metadata read was aborted.'));
  });
}

async function activateGeneration(sourceId, generation, counts) {
  const db = await openDb();
  if (!db) throw new Error('IndexedDB is not available.');
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction('epgMeta', 'readwrite');
      tx.objectStore('epgMeta').put({
        id: 'active:' + sourceId,
        sourceId,
        generation,
        updatedAt: Date.now(),
        channels: counts.channels,
        programmes: counts.programmes,
      });
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Could not activate EPG data.'));
    tx.onabort = () => reject(tx.error || new Error('Could not activate EPG data.'));
  });
}

/** Remove records from an older generation after the new one is active. */
async function deleteProgrammeRecords(ids) {
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const batch = ids.slice(offset, offset + BATCH_SIZE);
    const result = await transaction('epg', 'readwrite', (tx) => {
      const store = tx.objectStore('epg');
      batch.forEach((id) => store.delete(id));
      return batch.length;
    });
    if (result !== batch.length) throw new Error('Could not compact EPG programme storage.');
  }
}

async function removeGeneration(sourceId, generation) {
  if (!generation) return;
  try {
    await deleteGenerationStrict(sourceId, generation);
  } catch (error) {
    console.warn('Could not remove EPG generation', error);
  }
}

/**
 * Refreshes one EPG source.
 * Returns counts and the active generation; throws on download, parse or
 * storage errors without replacing the previously active generation.
 */
export async function refreshEpgSource(sourceOrId) {
  const source = typeof sourceOrId === 'string'
    ? listEpgSources().find((item) => item.id === sourceOrId)
    : sourceOrId;
  if (!source || !source.id || !source.url) throw new Error('EPG source was not found.');
  if (source.enabled === false) throw new Error('This EPG source is disabled.');

  await cleanupOrphanGenerations().catch((error) => {
    console.warn('EPG orphan cleanup skipped', error);
  });
  const previous = await getMeta('active:' + source.id);
  const generation = makeGeneration();
  pendingGenerations.add(generation);
  const channels = [];
  const programmes = [];
  const channelIds = Object.create(null);
  const channelProgrammeIds = Object.create(null);
  const evictedProgrammeIds = [];
  const evictedProgrammeSet = new Set();
  let channelSequence = 0;
  let programmeSequence = 0;

  // On low-quota webOS devices, the old active guide may occupy the
  // space needed to stage its replacement. Keep it until the first quota
  // failure; then free only this source's old generation and retry that
  // exact batch once. Other sources, logos and channel catalogs are untouched.
  let previousGenerationReleased = false;
  async function writeBatchWithQuotaFallback(storeName, batch) {
    try {
      await putBatch(storeName, batch);
    } catch (error) {
      if (!isQuotaExceeded(error) || previousGenerationReleased || !previous || !previous.generation) {
        throw error;
      }
      await deleteGenerationStrict(source.id, previous.generation);
      await deactivateGeneration(source.id, previous.generation);
      previousGenerationReleased = true;
      try {
        await putBatch(storeName, batch);
      } catch (retryError) {
        throw new Error(
          'EPG storage is full even after removing the previous guide (' +
          (retryError.name || 'Error') + '): ' + retryError.message
        );
      }
    }
  }

  async function flushPending(force) {
    while (channels.length >= BATCH_SIZE || (force && channels.length)) {
      const batch = channels.splice(0, BATCH_SIZE);
      await writeBatchWithQuotaFallback('epgChannels', batch);
    }
    while (programmes.length >= BATCH_SIZE || (force && programmes.length)) {
      const batch = programmes.splice(0, BATCH_SIZE)
        .filter((record) => !evictedProgrammeSet.has(record.id));
      if (batch.length) await writeBatchWithQuotaFallback('epg', batch);
    }
    while (evictedProgrammeIds.length >= BATCH_SIZE || (force && evictedProgrammeIds.length)) {
      const batch = evictedProgrammeIds.splice(0, BATCH_SIZE);
      await deleteProgrammeRecords(batch);
      batch.forEach((id) => evictedProgrammeSet.delete(id));
    }
  }

  const parser = new XMLTVStreamParser({ maxProgrammes: MAX_STORED_PROGRAMMES }, {
    channel(id, item) {
      if (channelIds[id]) return;
      if (channelSequence >= MAX_CHANNELS) throw new Error('The EPG contains too many channels.');
      channelIds[id] = true;
      channelSequence += 1;
      const names = [item.name].concat(item.aliases || []).filter(Boolean);
      channels.push({
        id: channelRecordId(source.id, generation, id),
        sourceId: source.id,
        generation,
        channelId: id,
        names: names.length ? names : [id],
        icon: item.icon || '',
      });
    },
    programme(id, item) {
      if (programmeSequence >= MAX_PROGRAMME_RECORDS) {
        throw new Error('The EPG feed contains too many programmes to store safely.');
      }
      const recordId = programmeRecordId(source.id, generation, programmeSequence++);
      const channelRecords = channelProgrammeIds[id] || (channelProgrammeIds[id] = []);
      channelRecords.push(recordId);
      const record = {
        start: item.start.getTime(),
        stop: item.stop.getTime(),
        title: String(item.title || '').slice(0, MAX_TITLE_LENGTH),
        channelId: id,
        id: recordId,
        sourceId: source.id,
        generation,
      };
      // IndexedDB records are kept lean: repeated programme icons,
      // categories and catch-up identifiers multiply storage and index costs
      // on older TVs. The title, time range and channel are the essential EPG.
      const description = String(item.description || '').slice(0, MAX_DESCRIPTION_LENGTH);
      if (description) record.description = description;
      programmes.push(record);
    },
    evict(id, position) {
      const channelRecords = channelProgrammeIds[id];
      const recordId = channelRecords && channelRecords[position];
      if (!recordId) return;
      delete channelRecords[position];
      if (!evictedProgrammeSet.has(recordId)) {
        evictedProgrammeSet.add(recordId);
        evictedProgrammeIds.push(recordId);
      }
    },
  });

  try {
    await fetchEpg(source.url, async (chunk) => {
      parser.write(chunk);
      // The helper pauses the HTTP stream until this callback resolves and
      // the client acknowledges the chunk. Only a small partial batch remains
      // in memory while IndexedDB commits complete batches.
      await flushPending(false);
    });
    parser.finish();
    if (parser.stats.incomplete) throw new Error('The XMLTV document is incomplete.');
    if (parser.stats.malformed) {
      throw new Error('The XMLTV document contains malformed elements (' + parser.stats.malformed + ').');
    }
    const counts = { channels: channelSequence, programmes: parser.stats.programmesKept };
    if (!counts.channels) throw new Error('The EPG file contains no valid channels.');
    await flushPending(true);

    await activateGeneration(source.id, generation, counts);
    pendingGenerations.delete(generation);
    if (previous && previous.generation !== generation) {
      // Cleanup is deliberately after activation. Cleanup failure must not
      // make a successfully imported guide appear to have failed.
      removeGeneration(source.id, previous.generation).catch(() => {});
    }

    delete sourceErrors[source.id];
    return {
      sourceId: source.id,
      generation,
      channels: counts.channels,
      programmes: counts.programmes,
      updatedAt: Date.now(),
    };
  } catch (error) {
    sourceErrors[source.id] = error && error.message ? error.message : String(error);
    // Remove an incomplete, never-activated generation. The previous active
    // generation pointer is untouched, so existing guide data remains usable.
    await removeGeneration(source.id, generation);
    pendingGenerations.delete(generation);
    throw error;
  }
}

/** Refreshes every enabled source independently; one failure won't stop others. */
export async function refreshEnabledEpgSources() {
  const sources = listEpgSources().filter((item) => item.enabled !== false);
  const results = [];
  for (const source of sources) {
    try {
      results.push({ sourceId: source.id, ok: true, result: await refreshEpgSource(source) });
    } catch (error) {
      results.push({ sourceId: source.id, ok: false, error: error.message || String(error) });
    }
  }
  return results;
}

/** Returns status metadata for configured EPG sources. */
export async function getEpgStatus() {
  const sources = listEpgSources();
  const result = [];
  for (const source of sources) {
    let meta = null;
    try {
      meta = await getMeta('active:' + source.id);
    } catch (error) {
      // Status remains useful even when IndexedDB is unavailable; an actual
      // refresh will report the storage error to the caller.
    }
    result.push({
      ...source,
      updatedAt: meta ? meta.updatedAt : 0,
      channels: meta ? meta.channels : 0,
      programmes: meta ? meta.programmes : 0,
      hasData: !!(meta && meta.generation),
      lastError: sourceErrors[source.id] || '',
    });
  }
  return result;
}

/**
 * Reads all active source records for one XMLTV channel ID.
 * Multiple sources are merged in source order; duplicate programme intervals
 * with the same title are collapsed.
 */
export async function getEpgProgrammes(channelId) {
  if (!channelId) return [];
  const sources = listEpgSources().filter((item) => item.enabled !== false);
  const output = [];
  const seen = Object.create(null);
  for (const source of sources) {
    const meta = await getMeta('active:' + source.id);
    if (!meta || !meta.generation) continue;
    const indexedCount = await readChannelGeneration(channelId, source.id, meta.generation, (item) => {
      const key = item.start + '|' + item.stop + '|' + item.title;
      if (seen[key]) return;
      seen[key] = true;
      output.push(item);
    });
    // Older saved generations predate the channelId index field and are
    // scanned once per request until their source is refreshed.
    if (!indexedCount) {
      await readGeneration('epg', meta.generation, (item) => {
        if (item.sourceId !== source.id || item.channelId !== channelId) return;
        const key = item.start + '|' + item.stop + '|' + item.title;
        if (seen[key]) return;
        seen[key] = true;
        output.push(item);
      });
    }
  }
  output.sort((a, b) => a.start - b.start);
  return output;
}

/** Channel metadata for all active EPG sources. */
export async function getEpgChannelList() {
  const sources = listEpgSources().filter((item) => item.enabled !== false);
  const output = [];
  for (const source of sources) {
    const meta = await getMeta('active:' + source.id);
    if (!meta || !meta.generation) continue;
    await readGeneration('epgChannels', meta.generation, (item) => {
      if (item.sourceId === source.id) output.push(item);
    });
  }
  return output;
}

/** Deletes the active metadata and stored generation for a removed source. */
export async function removeEpgSourceData(sourceId) {
  if (!sourceId) return false;
  try {
    const meta = await getMeta('active:' + sourceId);
    if (meta && meta.generation) await removeGeneration(sourceId, meta.generation);
    const result = await transaction('epgMeta', 'readwrite', (tx) => {
      tx.objectStore('epgMeta').delete('active:' + sourceId);
      return true;
    });
    return result === true;
  } catch (error) {
    // Removing a source from local settings must still work if IndexedDB is unavailable.
    return false;
  }
}

/** Convenience query: read a channel's programmes and select its time window. */
export async function getEpgWindow(channelId, channelName, now, futureCount) {
  const programmes = await getEpgProgrammes(channelId);
  return programmeWindow(programmes, channelName, now, futureCount);
}

/** Convenience query for the full guide interval. */
export async function getEpgRange(channelId, channelName, from, to) {
  const programmes = await getEpgProgrammes(channelId);
  return programmesInRange(programmes, channelName, from, to);
}


/**
 * Matches a loaded M3U catalog against the active XMLTV channel metadata.
 * Explicit user mappings take priority; uncertain automatic matches are
 * returned separately and are never guessed.
 */
export async function getEpgMatches(channels) {
  const epgChannels = await getEpgChannelList();
  return matchEpgChannels(channels, epgChannels, getEpgMappings());
}
