/**
 * XMLTV import and file-backed EPG storage.
 *
 * The web app parses XMLTV incrementally, then sends compact record batches
 * to the bundled helper service. The service stores them under /media/internal;
 * IndexedDB is not used anywhere in this module.
 */
import { fetchEpg } from '../net/http.js';
import { emitEpgProgress } from './epgProgress.js';
import { hasLunaBus, lunaCall, lunaSubscribe } from '../net/luna.js';
import { XMLTVStreamParser } from './xmltvStreamParser.ts';
import { listEpgSources } from './epgSources.js';
import { programmeWindow, programmesInRange } from './epgQuery.js';
import { getEpgMappings, matchEpgChannels } from './epgMatch.js';

const BATCH_SIZE = 100;
const MAX_CHANNELS = 100000;
const MAX_PROGRAMME_RECORDS = 1000000;
const MAX_TITLE_LENGTH = 240;
const MAX_DESCRIPTION_LENGTH = 160;

let generationSequence = 0;
const sourceErrors = Object.create(null);
const memoryActive = Object.create(null);
const memoryStaging = Object.create(null);

function makeGeneration() {
  generationSequence += 1;
  return Date.now().toString(36) + '-' + generationSequence.toString(36);
}

function checkResponse(response) {
  if (!response || response.returnValue === false) {
    throw new Error(response && response.errorText ? response.errorText : 'The EPG file service did not respond.');
  }
  return response;
}

async function serviceCall(method, params, timeout) {
  if (!hasLunaBus()) return null;
  return checkResponse(await lunaCall(method, params, timeout || 180000));
}

async function serviceRead(method, params) {
  const records = [];
  if (!hasLunaBus()) return records;
  await lunaSubscribe(method, params, (message) => {
    if (Array.isArray(message.records)) records.push(...message.records);
    return !!message.done;
  }, 180000);
  return records;
}

async function beginGeneration(sourceId, generation) {
  if (hasLunaBus()) {
    await serviceCall('epgBegin', { sourceId, generation });
    return;
  }
  memoryStaging[sourceId + '|' + generation] = { channels: [], programmes: [] };
}

async function writeChannels(sourceId, generation, records) {
  if (!records.length) return;
  if (hasLunaBus()) {
    await serviceCall('epgWriteChannels', { sourceId, generation, records });
    return;
  }
  const stage = memoryStaging[sourceId + '|' + generation];
  if (stage) stage.channels.push(...records);
}

async function writeProgrammes(sourceId, generation, records) {
  if (!records.length) return;
  if (hasLunaBus()) {
    await serviceCall('epgWriteProgrammes', { sourceId, generation, records });
    return;
  }
  const stage = memoryStaging[sourceId + '|' + generation];
  if (stage) stage.programmes.push(...records);
}

async function commitGeneration(sourceId, generation, counts) {
  const updatedAt = Date.now();
  if (hasLunaBus()) {
    const result = await serviceCall('epgCommit', { sourceId, generation, counts });
    return result.status || { sourceId, generation, updatedAt, ...counts };
  }
  const key = sourceId + '|' + generation;
  const stage = memoryStaging[key];
  if (!stage) throw new Error('The temporary EPG generation is missing.');
  const previous = memoryActive[sourceId];
  memoryActive[sourceId] = {
    sourceId, generation, updatedAt,
    channels: stage.channels.length,
    programmes: stage.programmes.length,
    data: stage,
  };
  delete memoryStaging[key];
  if (previous) delete previous.data;
  return { sourceId, generation, updatedAt, channels: counts.channels, programmes: counts.programmes };
}

async function abortGeneration(sourceId, generation) {
  if (hasLunaBus()) {
    try { await serviceCall('epgAbort', { sourceId, generation }); } catch (error) { /* best-effort cleanup */ }
    return;
  }
  delete memoryStaging[sourceId + '|' + generation];
}

async function getStoredStatus(sourceId) {
  if (hasLunaBus()) {
    const result = await serviceCall('epgGetStatus', { sourceId });
    return result.status || null;
  }
  return memoryActive[sourceId] || null;
}

async function readStoredChannels(sourceId) {
  if (hasLunaBus()) return serviceRead('epgGetChannels', { sourceId });
  const status = memoryActive[sourceId];
  return status && status.data ? status.data.channels.slice() : [];
}

async function readStoredProgrammes(sourceId, channelId) {
  if (hasLunaBus()) return serviceRead('epgGetProgrammes', { sourceId, channelId });
  const status = memoryActive[sourceId];
  return status && status.data
    ? status.data.programmes.filter((item) => item.channelId === channelId)
    : [];
}

/**
 * Imports one XMLTV source into a new filesystem generation.
 * The helper switches active.json only after parsing and all writes succeed.
 */
export async function refreshEpgSource(sourceOrId, onProgress) {
  const source = typeof sourceOrId === 'string'
    ? listEpgSources().find((item) => item.id === sourceOrId)
    : sourceOrId;
  if (!source || !source.id || !source.url) throw new Error('EPG source was not found.');
  if (source.enabled === false) throw new Error('This EPG source is disabled.');

  const generation = makeGeneration();
  const channels = [];
  const programmes = [];
  const channelIds = Object.create(null);
  let channelSequence = 0;
  let programmeSequence = 0;
  let begun = false;

  async function flushPending(force) {
    while (channels.length >= BATCH_SIZE || (force && channels.length)) {
      await writeChannels(source.id, generation, channels.splice(0, BATCH_SIZE));
      emitEpgProgress({ sourceId: source.id, name: source.name, stage: 'storage', loadedBytes: 0, totalBytes: 0, channels: channelSequence, programmes: programmeSequence });
    }
    while (programmes.length >= BATCH_SIZE || (force && programmes.length)) {
      await writeProgrammes(source.id, generation, programmes.splice(0, BATCH_SIZE));
      emitEpgProgress({ sourceId: source.id, name: source.name, stage: 'storage', loadedBytes: 0, totalBytes: 0, channels: channelSequence, programmes: programmeSequence });
    }
  }

  const parser = new XMLTVStreamParser({ maxProgrammes: Number.POSITIVE_INFINITY }, {
    channel(id, item) {
      if (channelIds[id]) return;
      if (channelSequence >= MAX_CHANNELS) throw new Error('The EPG contains too many channels.');
      channelIds[id] = true;
      channelSequence += 1;
      const names = [item.name].concat(item.aliases || []).filter(Boolean);
      channels.push({
        sourceId: source.id,
        channelId: id,
        names: names.length ? names : [id],
        icon: item.icon || '',
      });
    },
    programme(id, item) {
      if (programmeSequence >= MAX_PROGRAMME_RECORDS) {
        throw new Error('The EPG feed contains too many programmes to store safely.');
      }
      const record = {
        start: item.start.getTime(),
        stop: item.stop.getTime(),
        title: String(item.title || '').slice(0, MAX_TITLE_LENGTH),
        channelId: id,
      };
      const description = String(item.description || '').slice(0, MAX_DESCRIPTION_LENGTH);
      if (description) record.description = description;
      programmes.push(record);
      programmeSequence += 1;
    },
    evict() {
      // maxProgrammes is unbounded; this callback is intentionally unused.
    },
  });

  try {
    emitEpgProgress({ sourceId: source.id, name: source.name, stage: 'connect', loadedBytes: 0, totalBytes: 0 });
    await beginGeneration(source.id, generation);
    begun = true;
    await fetchEpg(source.url, async (chunk) => {
      // Renew the helper-side lock on every network chunk, even when the
      // parser has not accumulated a full write batch yet.
      if (hasLunaBus()) {
        await serviceCall('epgTouch', { sourceId: source.id, generation });
      }
      parser.write(chunk);
      // The helper pauses the network stream until the compact file batch is committed.
      await flushPending(false);
    }, (transfer) => {
      const progress = { sourceId: source.id, name: source.name, stage: transfer.stage || 'download', loadedBytes: transfer.loadedBytes || 0, totalBytes: transfer.totalBytes || 0 };
      emitEpgProgress(progress);
      if (typeof onProgress === 'function') onProgress(progress);
    });
    emitEpgProgress({ sourceId: source.id, name: source.name, stage: 'parse', loadedBytes: 0, totalBytes: 0 });
    parser.finish();
    if (parser.stats.incomplete) throw new Error('The XMLTV document is incomplete.');
    if (parser.stats.malformed) {
      throw new Error('The XMLTV document contains malformed elements (' + parser.stats.malformed + ').');
    }
    const counts = { channels: channelSequence, programmes: programmeSequence };
    if (!counts.channels) throw new Error('The EPG file contains no valid channels.');
    if (!counts.programmes) throw new Error('The EPG file contains no valid programme records.');
    await flushPending(true);
    const status = await commitGeneration(source.id, generation, counts);
    begun = false;
    delete sourceErrors[source.id];
    emitEpgProgress({ sourceId: source.id, name: source.name, stage: 'complete', loadedBytes: 0, totalBytes: 0, channels: counts.channels, programmes: counts.programmes });
    return {
      sourceId: source.id,
      generation,
      channels: counts.channels,
      programmes: counts.programmes,
      updatedAt: status.updatedAt || Date.now(),
    };
  } catch (error) {
    sourceErrors[source.id] = error && error.message ? error.message : String(error);
    emitEpgProgress({ sourceId: source.id, name: source.name, stage: 'error', error: sourceErrors[source.id] });
    if (begun) await abortGeneration(source.id, generation);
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

/** Returns source settings plus metadata from the helper's active file generation. */
export async function getEpgStatus() {
  const sources = listEpgSources();
  const result = [];
  for (const source of sources) {
    let status = null;
    try {
      status = await getStoredStatus(source.id);
    } catch (error) {
      sourceErrors[source.id] = error.message || String(error);
    }
    result.push({
      ...source,
      updatedAt: status ? status.updatedAt : 0,
      channels: status ? status.channels : 0,
      programmes: status ? status.programmes : 0,
      hasData: !!(status && status.generation),
      lastError: sourceErrors[source.id] || '',
    });
  }
  return result;
}

/** Reads the programmes for one channel from each active source and merges duplicates. */
export async function getEpgProgrammes(channelId) {
  if (!channelId) return [];
  const sources = listEpgSources().filter((item) => item.enabled !== false);
  const output = [];
  const seen = Object.create(null);
  for (const source of sources) {
    const status = await getStoredStatus(source.id);
    if (!status || !status.generation) continue;
    const records = await readStoredProgrammes(source.id, channelId);
    records.forEach((item) => {
      const key = item.start + '|' + item.stop + '|' + item.title;
      if (seen[key]) return;
      seen[key] = true;
      output.push(item);
    });
  }
  output.sort((a, b) => a.start - b.start);
  return output;
}

/** Channel metadata for all active EPG sources. */
export async function getEpgChannelList() {
  const sources = listEpgSources().filter((item) => item.enabled !== false);
  const output = [];
  for (const source of sources) {
    const status = await getStoredStatus(source.id);
    if (!status || !status.generation) continue;
    const records = await readStoredChannels(source.id);
    records.forEach((item) => output.push(item));
  }
  return output;
}

/** Deletes persistent EPG files for a removed source; other app stores are untouched. */
export async function removeEpgSourceData(sourceId) {
  if (!sourceId) return false;
  try {
    if (hasLunaBus()) {
      await serviceCall('epgRemoveSource', { sourceId });
    } else {
      delete memoryActive[sourceId];
      Object.keys(memoryStaging).forEach((key) => {
        if (key.indexOf(sourceId + '|') === 0) delete memoryStaging[key];
      });
    }
    delete sourceErrors[sourceId];
    return true;
  } catch (error) {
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

/** Matches a loaded M3U catalog against active XMLTV channel metadata. */
export async function getEpgMatches(channels) {
  const epgChannels = await getEpgChannelList();
  return matchEpgChannels(channels, epgChannels, getEpgMappings());
}
