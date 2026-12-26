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
import { getEpgMappings, matchEpgChannels } from './epgMatch.js';
import { getEpgPwWindow, matchEpgPwChannels } from './epgPw.js';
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
// Coalesce refresh requests so startup recovery and a manual refresh cannot
// launch overlapping imports for the same source.
const activeSourceRefreshes = Object.create(null);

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
    bytesReceived: Number(progress.bytesReceived) || Number(progress.bytesProcessed) || 0,
    bytesWritten: Number(progress.bytesWritten) || 0,
    writePendingBytes: Number(progress.writePendingBytes) || 0,
    channels: Number(progress.channels) || 0,
    programmes: Number(progress.programmes) || 0,
    programmeChannels: Number(progress.programmeChannels) || 0,
    indexBytes: Number(progress.indexBytes) || 0,
    storedChannels: Number(progress.storedChannels) || 0,
    storedProgrammes: Number(progress.storedProgrammes) || 0,
    fileBytes: Number(progress.fileBytes) || 0,
    fileExists: progress.fileExists === true,
    storageFreeBytes: Number(progress.storageFreeBytes) || 0,
    staleTempFiles: Number(progress.staleTempFiles) || 0,
    staleTempBytes: Number(progress.staleTempBytes) || 0,
    parseBytes: Number(progress.parseBytes) || 0,
    message: progress.message || '',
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
async function performRefreshEpgSource(sourceOrId, retryAttempt) {
  const attempt = Number(retryAttempt) || 0;
  const source = typeof sourceOrId === 'string'
    ? listEpgSources().find((item) => item.id === sourceOrId)
    : sourceOrId;
  if (!source || !source.id || !source.url) throw new Error('EPG source was not found.');
  if (source.enabled === false) throw new Error('This EPG source is disabled.');

  const fileStorage = hasLunaBus();
  // IndexedDB fallback keeps browser development working. On webOS, EPG
  // records are written by the helper service to persistent files instead.
  if (!fileStorage) await compactEpgStorage();
  const previous = await getMeta('active:' + source.id);
  const generation = makeGeneration();
  const channels = [];
  const programmes = [];
  const channelIds = Object.create(null);
  let channelSequence = 0;
  let programmeSequence = 0;
  let storedBytes = 0;

  function accountRecord(record) {
    storedBytes += JSON.stringify(record).length * 2;
    if (storedBytes > MAX_STORED_BYTES) {
      throw new Error('The EPG guide exceeds the ' + Math.round(MAX_STORED_BYTES / (1024 * 1024)) + ' MB per-source safety limit. Reduce the guide size or use a smaller EPG source.');
    }
  }

  async function flushPending(force) {
    while (channels.length >= BATCH_SIZE || (force && channels.length)) {
      const batch = channels.splice(0, BATCH_SIZE);
      await putBatch('epgChannels', batch, source.id, generation, fileStorage);
    }
    while (programmes.length >= BATCH_SIZE || (force && programmes.length)) {
      const batch = programmes.splice(0, BATCH_SIZE);
      await putBatch('epg', batch, source.id, generation, fileStorage);
    }
  }

  const parser = new XMLTVStreamParser({}, {
    channel(id, item) {
      if (channelIds[id]) return;
      if (!FILE_STORAGE_AVAILABLE && channelSequence >= MAX_CHANNELS) throw new Error('The EPG contains too many channels (limit: ' + MAX_CHANNELS + ').');
      channelIds[id] = true;
      channelSequence += 1;
      const names = [item.name].concat(item.aliases || []).filter(Boolean);
      const record = {
        id: channelRecordId(source.id, generation, id),
        sourceId: source.id,
        generation,
        channelId: id,
        names: names.length ? names : [id],
      };
      accountRecord(record);
      channels.push(record);
    },
    programme(id, item) {
      const start = item.start.getTime();
      const stop = item.stop.getTime();
      const now = Date.now();

      // Do not persist the full multi-week/month XMLTV archive. This is the
      // main protection against QuotaExceededError on TVs with small storage.
      if (stop < now - EPG_PAST_WINDOW_MS || start > now + EPG_FUTURE_WINDOW_MS) return;

      if (!FILE_STORAGE_AVAILABLE && programmeSequence >= MAX_PROGRAMMES) throw new Error('The EPG contains too many programmes (limit: ' + MAX_PROGRAMMES + ').');
      const title = String(item.title || '').slice(0, MAX_TITLE_LENGTH);
      const record = {
        start,
        stop,
        title,
        channelId: id,
        id: programmeRecordId(source.id, generation, programmeSequence++),
        sourceId: source.id,
        generation,
      };
      // Omit empty/optional fields instead of storing redundant empty strings
      // and arrays on every programme record.
      accountRecord(record);
      programmes.push(record);
    },
    // No programme ceiling is configured on the upstream parser, so eviction
    // is not expected. Keep the contract explicit in case that changes.
    evict() {
      throw new Error('Unexpected EPG programme eviction.');
    },
  });

  try {
    let counts;
    if (fileStorage) {
      // On webOS, the helper performs the entire HTTP -> decompress -> parse
      // -> staging-file pipeline. No XML payload or per-chunk ACK crosses Luna.
      let imported = null;
      await lunaSubscribe('epgImport', {
        url: source.url,
        sourceId: source.id,
        generation,
        keepGeneration: previous && previous.storage === 'file' ? previous.generation : '',
        maxBytes: 0,
        maxArchiveBytes: 0,
      }, (message) => {
        if (message.progress) publishEpgProgress(source, message);
        if (message.done) {
          imported = message;
          return true;
        }
        return false;
      }, 900000);
      if (!imported || imported.returnValue !== true || imported.validated !== true) {
        throw new Error(imported && imported.errorText || 'The helper could not validate the EPG file.');
      }
      channelSequence = Number(imported.channels) || 0;
      programmeSequence = Number(imported.programmes) || 0;
      counts = { channels: channelSequence, programmes: programmeSequence };
      if (!counts.channels || !counts.programmes) {
        throw new Error('The EPG file contains no usable channel programme data.');
      }
    } else {
      await fetchEpg(source.url, async (chunk) => {
        parser.write(chunk);
        await flushPending(false);
      });
      parser.finish();
      if (parser.stats.incomplete) throw new Error('The XMLTV document is incomplete.');
      if (parser.stats.malformed) {
        throw new Error('The XMLTV document contains malformed elements (' + parser.stats.malformed + ').');
      }
      counts = { channels: channelSequence, programmes: programmeSequence };
      if (!counts.channels) throw new Error('The EPG file contains no valid channels.');
      await flushPending(true);
    }

    publishEpgProgress(source, { stage: 'activation', channels: counts.channels, programmes: counts.programmes, storedChannels: counts.channels, storedProgrammes: counts.programmes, bytesProcessed: 0 });
    await activateGeneration(source.id, generation, counts, fileStorage ? 'file' : 'indexeddb');
    publishEpgProgress(source, { stage: 'activated', channels: counts.channels, programmes: counts.programmes, storedChannels: counts.channels, storedProgrammes: counts.programmes, bytesProcessed: 0 });
    // Once the file generation is active, reclaim stale IndexedDB EPG rows
    // left by earlier interrupted imports. The active file generation itself
    // is represented by metadata only and is never deleted by this sweep.
    if (fileStorage) clearLegacyEpgStorage().catch(() => {});
    if (previous && previous.generation !== generation) {
      // Cleanup is deliberately after activation. Cleanup failure must not
      // make a successfully imported guide appear to have failed.
      removeGeneration(source.id, previous.generation, previous.storage).catch(() => {});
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
    const message = error && error.message ? error.message : String(error);
    publishEpgProgress(source, { stage: 'error', message, channels: channelSequence, programmes: programmeSequence });
    // Remove an incomplete generation before retrying. The active generation
    // pointer is untouched, so the last known-good guide remains available.
    await removeGeneration(source.id, generation, fileStorage ? 'file' : 'indexeddb').catch(() => {});
    const retryable = /connection was interrupted|connection closed before|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|server took too long/i.test(message);
    if (retryable && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 2000 : 5000));
      return performRefreshEpgSource(source, attempt + 1);
    }
    sourceErrors[source.id] = message;
    throw error;
  }
}


/** Share one in-flight refresh per source across startup and manual callers. */
export function refreshEpgSource(sourceOrId, retryAttempt) {
  const sourceId = typeof sourceOrId === 'string' ? sourceOrId : (sourceOrId && sourceOrId.id);
  if (!sourceId) return performRefreshEpgSource(sourceOrId, retryAttempt);
  if (activeSourceRefreshes[sourceId]) return activeSourceRefreshes[sourceId];
  const task = performRefreshEpgSource(sourceOrId, retryAttempt);
  activeSourceRefreshes[sourceId] = task;
  return task.finally(() => {
    if (activeSourceRefreshes[sourceId] === task) delete activeSourceRefreshes[sourceId];
  });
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

/** Choose a dedicated feed or a verified shared base feed. */
/** Online epg.pw lookup by the bundled channel-ID directory; XMLTV is not downloaded. */
export async function getEpgWindow(channelId, channelName, now, futureCount, channel) {
  const sourceChannel = channel || { n: channelName, t: '' };
  const result = await getEpgPwWindow(sourceChannel, now || Date.now(), futureCount);
  return result || { previous: null, current: null, next: [], epgPwStatus: { apiLoaded: false, channelId: '', programmeCount: 0 } };
}

/** Full guide uses the same per-channel online API response. */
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
