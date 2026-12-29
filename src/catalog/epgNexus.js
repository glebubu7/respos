/**
 * On-demand per-channel guide from IPTV Nexus.
 * Uses only the Nexus channel directory and Nexus IDs; never mixes with epg.pw.
 */
import { hasLunaBus, lunaCall } from '../net/luna.js';
import { fetchText } from '../net/http.js';
import directoryData from '../data/epg-nexus-channels.json' with { type: 'json' };
import { programmeWindow } from './epgQuery.js';

const API_BASE = 'https://dearbulut.github.io/iptv/epg/channels/';
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_RESPONSE_CHARS = 2 * 1024 * 1024;
const inFlight = Object.create(null);
const volatileCache = Object.create(null);

function fold(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е')
    .replace(/[\[\](){}]/g, ' ')
    .replace(/\b(hdr|uhd|4k|8k|fhd|full\s*hd|hd|sd|h\.?265|h\.?264)\b/gi, ' ')
    .replace(/\b(1080p|1080i|720p|576p|480p)\b/gi, ' ')
    .replace(/[^a-z0-9а-я\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function namesOf(row) {
  return [row.name].concat(Array.isArray(row.aliases) ? row.aliases : []);
}

function findRow(channel) {
  if (!Array.isArray(directoryData) || !channel) return null;
  const id = String(channel.t || '').trim();
  if (id) {
    const exact = directoryData.filter((row) => String(row.id) === id);
    if (exact.length === 1) return exact[0];
  }
  const keys = [channel.n, channel.t].map(fold).filter(Boolean);
  if (!keys.length) return null;
  const matches = Object.create(null);
  directoryData.forEach((row) => {
    if (namesOf(row).some((name) => keys.indexOf(fold(name)) >= 0)) matches[String(row.id)] = row;
  });
  const ids = Object.keys(matches);
  return ids.length === 1 ? matches[ids[0]] : null;
}

export function getEpgNexusDirectoryInfo() {
  return {
    directoryLoaded: Array.isArray(directoryData),
    directoryCount: Array.isArray(directoryData) ? directoryData.length : 0,
    provider: 'nexus',
    providerLabel: 'IPTV Nexus',
  };
}

export async function matchEpgNexusChannels(channels) {
  if (!Array.isArray(directoryData)) throw new Error('Встроенный справочник IPTV Nexus имеет неверный формат.');
  const index = Object.create(null);
  directoryData.forEach((row) => namesOf(row).forEach((name) => {
    const key = fold(name);
    if (!key) return;
    if (!index[key]) index[key] = Object.create(null);
    index[key][String(row.id)] = row;
  }));
  const matches = Object.create(null), ambiguous = Object.create(null), unmatched = [];
  (channels || []).forEach((channel) => {
    if (!channel || !channel.k) return;
    const candidates = Object.create(null);
    const tvgId = String(channel.t || '').trim();
    if (tvgId && directoryData.some((row) => String(row.id) === tvgId)) {
      const row = directoryData.find((item) => String(item.id) === tvgId);
      candidates[String(row.id)] = row;
    }
    [channel.n, channel.t].map(fold).filter(Boolean).forEach((key) => {
      Object.keys(index[key] || {}).forEach((id) => { candidates[id] = index[key][id]; });
    });
    const ids = Object.keys(candidates);
    if (ids.length === 1) {
      const row = candidates[ids[0]];
      matches[channel.k] = {
        channelId: String(row.id),
        names: namesOf(row).filter(Boolean),
        icon: '',
        method: 'nexus-directory',
      };
    } else if (ids.length > 1) ambiguous[channel.k] = 'name';
    else unmatched.push(channel.k);
  });
  return { matches, ambiguous, unmatched };
}

export async function inspectEpgNexusChannel(channel) {
  if (!Array.isArray(directoryData)) {
    return { directoryLoaded: false, directoryCount: 0, channelId: '', matchCount: 0, error: 'Неверный формат справочника Nexus' };
  }
  const row = findRow(channel);
  const keys = [channel && channel.n, channel && channel.t].map(fold).filter(Boolean);
  let matchCount = 0;
  if (keys.length) {
    const ids = Object.create(null);
    directoryData.forEach((item) => {
      if (namesOf(item).some((name) => keys.indexOf(fold(name)) >= 0)) ids[String(item.id)] = true;
    });
    matchCount = Object.keys(ids).length;
  }
  return {
    directoryLoaded: true,
    directoryCount: directoryData.length,
    channelId: row ? String(row.id) : '',
    matchCount: row ? 1 : matchCount,
  };
}

function parseProgrammes(payload, channelId) {
  if (!payload || !Array.isArray(payload.programmes)) {
    throw new Error('IPTV Nexus не вернул список передач для этого канала.');
  }
  const rows = [];
  payload.programmes.forEach((item, index) => {
    const start = Date.parse(item.start);
    const stop = Date.parse(item.stop);
    if (!Number.isFinite(start) || !Number.isFinite(stop) || stop <= start) return;
    rows.push({
      id: String(channelId) + '|' + String(start),
      channelId: String(channelId),
      start,
      stop,
      title: String(item.title || 'Без названия'),
      description: String(item.description || ''),
      subTitle: String(item.sub_title || ''),
    });
  });
  return rows.sort((a, b) => a.start - b.start);
}

async function readCache(id) {
  if (!hasLunaBus()) return volatileCache[id] || null;
  try {
    const result = await lunaCall('epgPwCacheRead', { id }, 12000);
    return result && result.returnValue === true ? (result.record || null) : null;
  } catch (error) {
    console.warn('Temporary Nexus EPG cache read failed:', error);
    return null;
  }
}

async function writeCache(record) {
  if (!hasLunaBus()) { volatileCache[record.id] = record; return true; }
  try {
    const result = await lunaCall('epgPwCacheWrite', { record }, 20000);
    return !!(result && result.returnValue === true);
  } catch (error) {
    console.warn('Temporary Nexus EPG cache write failed:', error);
    return false;
  }
}

async function fetchChannel(channelId) {
  const cacheId = 'nexus|' + String(channelId);
  const cached = await readCache(cacheId);
  if (cached && Array.isArray(cached.programmes) && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    return cached.programmes;
  }
  if (inFlight[cacheId]) return inFlight[cacheId];
  inFlight[cacheId] = (async () => {
    const url = API_BASE + encodeURIComponent(channelId) + '.json';
    const raw = await fetchText(url, {
      preferService: true,
      maxBytes: MAX_RESPONSE_CHARS,
      timeoutMs: 30000,
    });
    if (raw.length > MAX_RESPONSE_CHARS) throw new Error('Ответ IPTV Nexus для канала слишком большой.');
    const payload = JSON.parse(raw);
    const programmes = parseProgrammes(payload, channelId);
    if (!programmes.length) throw new Error('IPTV Nexus не вернул актуальных передач для этого канала.');
    await writeCache({
      id: cacheId,
      provider: 'nexus',
      channelId: String(channelId),
      cachedAt: Date.now(),
      programmes,
    });
    return programmes;
  })();
  try { return await inFlight[cacheId]; }
  finally { delete inFlight[cacheId]; }
}

/** Fetches only the selected channel's Nexus guide (never the full XMLTV). */
export async function getEpgNexusWindow(channel, now, futureCount) {
  if (!channel) return null;
  const row = findRow(channel);
  if (!row) return null;
  const channelId = String(row.id);
  const programmes = await fetchChannel(channelId);
  const result = programmeWindow(
    programmes,
    String(channel.n || channel.t || row.name),
    now || Date.now(),
    futureCount === undefined ? 1 : futureCount,
    0,
  );
  result.epgNexusStatus = {
    channelId,
    apiLoaded: true,
    programmeCount: programmes.length,
    generatedAt: '',
  };
  return result;
}
