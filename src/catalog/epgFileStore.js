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
  const result = await lunaCall('epgReadChannels', {
    sourceId, generation, offset: 0, limit: 20000
  }, 60000);
  if (!result || result.returnValue !== true) throw new Error(result && result.errorText || 'Could not read EPG channel files.');
  return Array.isArray(result.records) ? result.records : [];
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
