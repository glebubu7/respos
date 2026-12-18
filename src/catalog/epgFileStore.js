/**
 * Persistent EPG files accessed through the bundled webOS JS service.
 * The web app never touches the filesystem directly.
 */
import { hasLunaBus, lunaCall } from '../net/luna.js';

function requireFileService() {
  if (!hasLunaBus()) throw new Error('Persistent EPG file storage is available only through the webOS helper service.');
}

export async function beginEpgFileGeneration(sourceId, generation, keepGeneration) {
  requireFileService();
  const result = await lunaCall('epgBegin', {
    sourceId, generation, keepGeneration: keepGeneration || ''
  }, 60000);
  if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not create EPG files.');
  return true;
}

export async function writeEpgFileBatch(store, sourceId, generation, records) {
  requireFileService();
  const result = await lunaCall('epgWriteBatch', {
    store, sourceId, generation, records
  }, 60000);
  if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not write EPG files.');
  return result.written || records.length;
}

export async function readEpgFileChannels(sourceId, generation) {
  requireFileService();
  const output = [];
  let offset = 0;
  const pageSize = 500;
  while (true) {
    const result = await lunaCall('epgReadChannels', {
      sourceId, generation, offset, limit: pageSize
    }, 60000);
    if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not read EPG channel files.');
    const rows = Array.isArray(result.records) ? result.records : [];
    output.push(...rows);
    offset += rows.length;
    if (!rows.length || offset >= (Number(result.total) || 0)) break;
  }
  return output;
}

export async function readEpgFileProgrammes(sourceId, generation, channelId) {
  requireFileService();
  const result = await lunaCall('epgReadProgrammes', {
    sourceId, generation, channelId
  }, 60000);
  if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not read EPG programme files.');
  return Array.isArray(result.records) ? result.records : [];
}

export async function removeEpgFileGeneration(sourceId, generation) {
  if (!hasLunaBus() || !generation) return false;
  const result = await lunaCall('epgRemoveGeneration', {
    sourceId, generation
  }, 60000);
  if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not remove old EPG files.');
  return true;
}


export async function getEpgFileMeta(sourceId) {
  requireFileService();
  const result = await lunaCall('epgGetMeta', { sourceId }, 30000);
  if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not read EPG metadata.');
  return result.meta || null;
}

export async function activateEpgFileGeneration(sourceId, generation, counts) {
  requireFileService();
  const result = await lunaCall('epgActivate', {
    sourceId, generation, channels: counts.channels, programmes: counts.programmes
  }, 60000);
  if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not activate EPG data.');
  return result.meta || true;
}

export async function removeEpgFileSource(sourceId) {
  requireFileService();
  const result = await lunaCall('epgRemoveSource', { sourceId }, 60000);
  if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not remove EPG source files.');
  return true;
}
