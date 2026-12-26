/**
 * XMLTV download, parsing and generation-safe IndexedDB storage.
 *
 * Each source is refreshed into a new generation. The active generation
 * pointer changes only after the complete document has parsed and every
 * batch has been committed, so a failed refresh leaves the last good guide
 * available.
 */
import { openDb, transaction, dbAvailabilityError } from '../store/db.js';
import { fetchEpg } from '../net/http.js';
import { XMLTVStreamParser } from './xmltvStreamParser.ts';
import { listEpgSources } from './epgSources.js';
import { programmeWindow, programmesInRange } from './epgQuery.js';
import { getEpgPwWindow, matchEpgPwChannels } from './epgPw.js';
import { getEpgMappings, matchEpgChannels } from './epgMatch.js';
import { fold } from './model.js';
import { channelEpgBaseName, channelEpgOffsetMinutes, sameEpgProgrammeSchedule } from './epgTime.js';
import { hasLunaBus, lunaCall, lunaSubscribe } from '../net/luna.js';
import {
  beginEpgFileGeneration, writeEpgFileBatch,
  readEpgFileChannels, readEpgFileProgrammes, removeEpgFileGeneration,
  getEpgFileMeta, activateEpgFileGeneration, removeEpgFileSource,
} from './epgFileStore.js';

const BATCH_SIZE = 250;
const FILE_STORAGE_AVAILABLE = hasLunaBus();
// The service-backed filesystem has a separate persistence path from the
// WebView's IndexedDB quota, so it can safely retain a larger guide.
const MAX_CHANNELS = 20000;
const MAX_PROGRAMMES = FILE_STORAGE_AVAILABLE ? 250000 : 60000;
const MAX_STORED_BYTES = FILE_STORAGE_AVAILABLE ? 128 * 1024 * 1024 : 8 * 1024 * 1024;
const EPG_PAST_WINDOW_MS = FILE_STORAGE_AVAILABLE ? 24 * 60 * 60 * 1000 : 6 * 60 * 60 * 1000;
const EPG_FUTURE_WINDOW_MS = FILE_STORAGE_AVAILABLE ? 7 * 24 * 60 * 60 * 1000 : 48 * 60 * 60 * 1000;
const MAX_TITLE_LENGTH = FILE_STORAGE_AVAILABLE ? 300 : 180;
let generationSequence = 0;
const sourceErrors = Object.create(null);
const epgProgressListeners = [];

export function onEpgProgress(listener) {
  if (typeof listener !== 'function') return () => {};
  epgProgressListeners.push(listener);
  return () => {
    const index = epgProgressListeners.indexOf(listener);
    if (index >= 0) epgProgressListeners.splice(index, 1);
  };
}

function publishEpgProgress(source, progress) {
  const value = progress ? {
    sourceId: source.id,
    sourceName: source.name || source.id,
    stage: progress.stage || 'download',
    bytesProcessed: Number(progress.bytesProcessed) || 0,
    channels: Number(progress.channels) || 0,
    programmes: Number(progress.programmes) || 0,
  } : null;
  epgProgressListeners.slice().forEach((listener) => {
    try { listener(source.id, value); } catch (error) { console.warn('EPG progress listener failed', error); }
  });
}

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

async function putBatch(storeName, records, sourceId, generation, fileStorage) {
  if (!records.length) return true;
  if (fileStorage) {
    await writeEpgFileBatch(storeName, sourceId, generation, records);
    return true;
  }
  const db = await openDb();
  if (!db) throw new Error(dbAvailabilityError());
  return new Promise((resolve, reject) => {
    let tx;
    let failedRequest = null;
    try {
      tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      records.forEach((record) => {
        const req = store.put(record);
        req.onerror = () => {
          failedRequest = req.error || null;
        };
      });
    } catch (error) {
      reject(new Error('IndexedDB ' + storeName + ' write failed: '
        + (error.name ? error.name + ': ' : '') + (error.message || String(error))));
      return;
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => {
      const error = failedRequest || tx.error;
      reject(new Error('IndexedDB ' + storeName + ' transaction failed: '
        + (error && error.name ? error.name + ': ' : '')
        + (error && error.message ? error.message : 'unknown transaction error')));
    };
    tx.onabort = () => {
      const error = failedRequest || tx.error;
      reject(new Error('IndexedDB ' + storeName + ' transaction aborted: '
        + (error && error.name ? error.name + ': ' : '')
        + (error && error.message ? error.message : 'unknown transaction error')));
    };
  });
}

async function readGeneration(storeName, generation, onRecord) {
  const db = await openDb();
  if (!db) throw new Error(dbAvailabilityError());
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
  if (!db) throw new Error(dbAvailabilityError());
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
  if (FILE_STORAGE_AVAILABLE) {
    const sourceId = String(id).replace(/^active:/, '');
    return getEpgFileMeta(sourceId);
  }
  const db = await openDb();
  if (!db) throw new Error(dbAvailabilityError());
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

async function activateGeneration(sourceId, generation, counts, storage) {
  if (storage === 'file') {
    return activateEpgFileGeneration(sourceId, generation, counts);
  }
  const db = await openDb();
  if (!db) throw new Error(dbAvailabilityError());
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
        storage: storage || 'indexeddb',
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
async function removeGeneration(sourceId, generation, storage) {
  if (!generation) return;
  if (storage === 'file') {
    await removeEpgFileGeneration(sourceId, generation);
    return;
  }
  const db = await openDb();
  if (!db) return;
  for (const storeName of ['epg', 'epgChannels']) {
    await new Promise((resolve) => {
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
      } catch (e) {
        resolve();
        return;
      }
      tx.oncomplete = resolve;
      tx.onerror = resolve;
      tx.onabort = resolve;
    });
  }
}

/**
 * Remove abandoned/inactive generations left by interrupted imports.
 * Active generations for every configured source are retained.
 */
async function compactEpgStorage() {
  const db = await openDb();
  if (!db) throw new Error(dbAvailabilityError());
  const active = await new Promise((resolve, reject) => {
    let tx;
    let rows = [];
    try {
      tx = db.transaction('epgMeta', 'readonly');
      const req = tx.objectStore('epgMeta').getAll();
      req.onsuccess = () => { rows = req.result || []; };
    } catch (error) { reject(error); return; }
    tx.oncomplete = () => {
      const map = Object.create(null);
      rows.forEach((row) => {
        if (row && row.sourceId && row.generation) map[row.sourceId] = row.generation;
      });
      resolve(map);
    };
    tx.onerror = () => reject(tx.error || new Error('Could not inspect EPG generations.'));
    tx.onabort = () => reject(tx.error || new Error('EPG generation inspection aborted.'));
  });

  for (const storeName of ['epg', 'epgChannels']) {
    await new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const row = cursor.value;
          if (!row || !row.sourceId || active[row.sourceId] !== row.generation) cursor.delete();
          cursor.continue();
        };
      } catch (error) { reject(error); return; }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('Could not compact EPG storage.'));
      tx.onabort = () => reject(tx.error || new Error('EPG storage compaction aborted.'));
    });
  }
}

/**
 * Removes legacy IndexedDB EPG rows after a complete file-backed generation
 * has been activated. Playlist catalogues and logos are in separate stores.
 */
async function clearLegacyEpgStorage() {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(['epg', 'epgChannels', 'epgMeta'], 'readwrite');
      tx.objectStore('epg').clear();
      tx.objectStore('epgChannels').clear();
      tx.objectStore('epgMeta').clear();
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Could not clear legacy EPG storage.'));
    tx.onabort = () => reject(tx.error || new Error('Legacy EPG storage cleanup was aborted.'));
  });
}

/**
 * Refreshes one EPG source.
 * Returns counts and the active generation; throws on download, parse or
 * storage errors without replacing the previously active generation.
 */
export async function refreshEpgSource() {
  throw new Error('XMLTV отключён. Телепрограмма загружается напрямую через epg.pw API по ID канала.');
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
    if (meta.storage === 'file') {
      const rows = await readEpgFileProgrammes(source.id, meta.generation, channelId);
      rows.forEach((item) => {
        const key = item.start + '|' + item.stop + '|' + item.title;
        if (seen[key]) return;
        seen[key] = true;
        output.push(item);
      });
    } else {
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
          if (item.sourceId !== source.id || item.channel !== channelId) return;
          const key = item.start + '|' + item.stop + '|' + item.title;
          if (seen[key]) return;
          seen[key] = true;
          output.push(item);
        });
      }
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
    if (meta.storage === 'file') {
      const rows = await readEpgFileChannels(source.id, meta.generation);
      rows.forEach((item) => {
        if (item.sourceId === source.id) output.push(item);
      });
    } else {
      await readGeneration('epgChannels', meta.generation, (item) => {
        if (item.sourceId === source.id) output.push(item);
      });
    }
  }
  return output;
}

/** Deletes the active metadata and stored generation for a removed source. */
export async function removeEpgSourceData(sourceId) {
  if (!sourceId) return false;
  try {
    if (FILE_STORAGE_AVAILABLE) {
      return removeEpgFileSource(sourceId);
    }
    const meta = await getMeta('active:' + sourceId);
    if (meta && meta.generation) await removeGeneration(sourceId, meta.generation, meta.storage);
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

async function resolveXmltvRegionalFeed(channelId, channelName) {
  const ownProgrammes = await getEpgProgrammes(channelId);
  const offsetMinutes = channelEpgOffsetMinutes(channelName);
  if (!offsetMinutes) return { programmes: ownProgrammes, offsetMinutes: 0, scheduleMode: 'own-id' };
  const baseName = fold(channelEpgBaseName(channelName));
  if (!baseName) return { programmes: ownProgrammes, offsetMinutes: 0, scheduleMode: 'own-id' };
  const channelRows = await getEpgChannelList();
  const baseIds = [];
  for (const row of channelRows) {
    if (!row || !row.channelId || String(row.channelId) === String(channelId)) continue;
    if ((row.names || []).some((name) => fold(name) === baseName)
      && baseIds.indexOf(String(row.channelId)) < 0) baseIds.push(String(row.channelId));
  }
  if (baseIds.length !== 1) return { programmes: ownProgrammes, offsetMinutes: 0, scheduleMode: 'own-id' };
  try {
    const baseProgrammes = await getEpgProgrammes(baseIds[0]);
    if (sameEpgProgrammeSchedule(ownProgrammes, baseProgrammes)) {
      return { programmes: baseProgrammes, offsetMinutes, scheduleMode: 'shared-base-offset', baseChannelId: baseIds[0] };
    }
  } catch (error) {
    // Never shift a dedicated feed when the comparison cannot be completed.
  }
  return { programmes: ownProgrammes, offsetMinutes: 0, scheduleMode: 'own-id' };
}

/** Online epg.pw only. XMLTV is deliberately not read or refreshed. */
export async function getEpgWindow(channelId, channelName, now, futureCount, channel) {
  if (!channel) return { previous: null, current: null, next: [], epgPwStatus: { apiLoaded: false, channelId: '' } };
  try { return await getEpgPwWindow(channel, now || Date.now(), futureCount); }
  catch (error) {
    console.warn('epg.pw channel guide failed:', error);
    return { previous: null, current: null, next: [], epgPwStatus: { apiLoaded: false, channelId: String(channelId || ''), error: error && error.message ? error.message : String(error) } };
  }
}
/** Online guide interval; fetches the selected channel's API day, no XMLTV. */
export async function getEpgRange(channelId, channelName, from, to) {
  const windowData = await getEpgPwWindow({ n: channelName, t: '' }, from || Date.now(), 10);
  if (!windowData) return [];
  return [windowData.previous, windowData.current].concat(windowData.next || [])
    .filter((item) => item && item.stop > Number(from) && item.start < Number(to))
    .sort((a, b) => a.start - b.start);
}


/**
 * Matches a loaded M3U catalog against the active XMLTV channel metadata.
 * Explicit user mappings take priority; uncertain automatic matches are
 * returned separately and are never guessed.
 */
export async function getEpgMatches(channels) {
  return matchEpgPwChannels(channels);
}
