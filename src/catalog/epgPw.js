/**
 * Per-channel EPG from epg.pw.
 *
 * The bundled directory is used only for deterministic name → numeric ID
 * matching. Programme data is requested on demand for the tuned channel and
 * cached per channel/day in IndexedDB (never in localStorage).
 */
import { hasLunaBus, lunaCall } from '../net/luna.js';
import { fetchText } from '../net/http.js';
import directoryData from '../data/epg-channel.json' with { type: 'json' };
import { programmeWindow } from './epgQuery.js';
import { channelEpgBaseName, channelEpgOffsetMinutes, sameEpgProgrammeSchedule } from './epgTime.js';
import { getSettings } from '../settings.js';
import { getEpgNexusDirectoryInfo, inspectEpgNexusChannel, matchEpgNexusChannels, getEpgNexusWindow } from './epgNexus.js';

const API_URL = 'https://epg.pw/api/epg.json';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_RESPONSE_CHARS = 2 * 1024 * 1024;
const inFlight = Object.create(null);

function fold(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е')
    .replace(/[\[\](){}]/g, ' ')
    .replace(/\b(hdr|uhd|4k|8k|fhd|full\s*hd|hd|sd|h\.?265|h\.?264)\b/gi, ' ')
    .replace(/\b(1080p|1080i|720p|576p|480p)\b/gi, ' ')
    .replace(/[^a-z0-9а-я\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

async function loadDirectory() {
  // Bundle the JSON at build time instead of fetching a relative URL at runtime.
  // This avoids webOS file-origin/path failures and guarantees the same directory
  // is present in the app bundle that was verified by the build.
  if (!Array.isArray(directoryData)) {
    throw new Error('Встроенный справочник epg.pw имеет неверный формат.');
  }
  return directoryData;
}

/** Metadata for the channel-ID directory embedded in the IPK. */
export function getEpgPwDirectoryInfo() {
  if (getSettings().epgProvider === 'nexus') return getEpgNexusDirectoryInfo();
  return { directoryLoaded: Array.isArray(directoryData), directoryCount: Array.isArray(directoryData) ? directoryData.length : 0, provider: 'epgPw', providerLabel: 'epg.pw' };
}
/** Match playlist channels only when the bundled directory yields one unique ID. */
export async function matchEpgPwChannels(channels) {
  if (getSettings().epgProvider === 'nexus') return matchEpgNexusChannels(channels);
  const rows = await loadDirectory();
  const index = Object.create(null);
  rows.forEach((row) => {
    [row.name].concat(Array.isArray(row.names) ? row.names : []).forEach((name) => {
      const key = fold(name);
      if (!key) return;
      if (!index[key]) index[key] = Object.create(null);
      index[key][String(row.id)] = row;
    });
  });
  const matches = Object.create(null), ambiguous = Object.create(null), unmatched = [];
  (channels || []).forEach((channel) => {
    if (!channel || !channel.k) return;
    const candidates = Object.create(null);
    [channel.n, channel.t].map(fold).filter(Boolean).forEach((key) => {
      Object.keys(index[key] || {}).forEach((id) => { candidates[id] = index[key][id]; });
    });
    const ids = Object.keys(candidates);
    if (ids.length === 1) {
      const row = candidates[ids[0]];
      matches[channel.k] = { channelId: String(row.id), names: [row.name].concat(Array.isArray(row.names) ? row.names : []).filter(Boolean), icon: row.icon || '', method: 'epg.pw-directory' };
    } else if (ids.length > 1) ambiguous[channel.k] = 'name';
    else unmatched.push(channel.k);
  });
  return { matches, ambiguous, unmatched };
}

/** Reports directory loading and deterministic channel-ID matching for the player banner. */
export async function inspectEpgPwChannel(channel) {
  if (getSettings().epgProvider === 'nexus') return inspectEpgNexusChannel(channel);
  const names = [channel && channel.n, channel && channel.t]
    .map(fold).filter(Boolean);
  try {
    const rows = await loadDirectory();
    if (!names.length) return { directoryLoaded: true, directoryCount: rows.length, channelId: '', matchCount: 0 };
    const matches = Object.create(null);
    for (const row of rows) {
      const aliases = [row.name].concat(Array.isArray(row.names) ? row.names : []);
      const keys = aliases.map(fold).filter(Boolean);
      if (names.some((name) => keys.indexOf(name) >= 0)) matches[String(row.id)] = true;
    }
    const ids = Object.keys(matches);
    return {
      directoryLoaded: true,
      directoryCount: rows.length,
      channelId: ids.length === 1 ? ids[0] : '',
      matchCount: ids.length,
    };
  } catch (error) {
    return {
      directoryLoaded: false,
      directoryCount: 0,
      channelId: '',
      matchCount: 0,
      error: error && error.message ? error.message : String(error),
    };
  }
}

/** Returns an ID only for one unique exact normalised channel-name match. */
export async function findEpgPwChannelId(channel) {
  const status = await inspectEpgPwChannel(channel);
  return status.channelId;
}

function localDateKey(now) {
  const d = new Date(now);
  return String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0')
    + String(d.getDate()).padStart(2, '0');
}

function parseProgrammes(payload, channelId) {
  if (!payload || !Array.isArray(payload.epg_list)) {
    throw new Error(payload && payload.error_message || 'epg.pw вернул пустую телепрограмму.');
  }
  const rows = [];
  payload.epg_list.forEach((item, index) => {
    const start = Date.parse(item.start_date);
    const stop = item.end_date ? Date.parse(item.end_date) : NaN;
    if (!Number.isFinite(start)) return;
    const next = payload.epg_list[index + 1];
    const end = Number.isFinite(stop) ? stop : (next ? Date.parse(next.start_date)
      : (payload.end_date ? Date.parse(String(payload.end_date) + 'T00:00:00+00:00') : NaN));
    if (!Number.isFinite(end) || end <= start) return;
    rows.push({
      id: String(channelId) + '|' + String(start),
      channelId: String(channelId),
      start,
      stop: end,
      title: String(item.title || 'Без названия'),
      description: String(item.desc || ''),
    });
  });
  return rows;
}

const volatileCache = Object.create(null);
async function readCache(id) {
  if (!hasLunaBus()) return volatileCache[id] || null;
  try {
    const result = await lunaCall('epgPwCacheRead', { id }, 15000);
    return result && result.returnValue === true ? (result.record || null) : null;
  } catch (error) {
    console.warn('Temporary epg.pw cache read failed:', error);
    return null;
  }
}
async function writeCache(record) {
  if (!hasLunaBus()) { volatileCache[record.id] = record; return true; }
  try {
    const result = await lunaCall('epgPwCacheWrite', { record }, 30000);
    return !!(result && result.returnValue === true);
  } catch (error) {
    console.warn('Temporary epg.pw cache write failed:', error);
    return false;
  }
}

async function fetchDay(channelId, dateKey) {
  const cacheId = String(channelId) + '|' + dateKey;
  const cached = await readCache(cacheId);
  if (cached && Array.isArray(cached.programmes) && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    return cached.programmes;
  }
  if (inFlight[cacheId]) return inFlight[cacheId];
  inFlight[cacheId] = (async () => {
    const url = API_URL + '?channel_id=' + encodeURIComponent(channelId)
      + '&date=' + encodeURIComponent(dateKey) + '&timezone=None';
    // On webOS, prefer the helper service to avoid CORS restrictions.
    const raw = await fetchText(url, { preferService: true, maxBytes: MAX_RESPONSE_CHARS, timeoutMs: 45000 });
    if (raw.length > MAX_RESPONSE_CHARS) throw new Error('Ответ EPG для канала слишком большой.');
    const payload = JSON.parse(raw);
    const programmes = parseProgrammes(payload, channelId);
    if (!programmes.length) throw new Error('epg.pw не вернул передач для этого канала.');
    await writeCache({ id: cacheId, channelId: String(channelId), date: dateKey,
      cachedAt: Date.now(), programmes });
    return programmes;
  })();
  try { return await inFlight[cacheId]; }
  finally { delete inFlight[cacheId]; }
}

function directoryRowForName(name, rows) {
  const key = fold(name);
  if (!key) return null;
  const matches = rows.filter((row) => [row.name].concat(Array.isArray(row.names) ? row.names : [])
    .some((alias) => fold(alias) === key));
  return matches.length === 1 ? matches[0] : null;
}

/** Loads a channel guide without shifting a dedicated regional feed.
 * A regional offset is used only when its API schedule is identical to the
 * base channel schedule, proving that both IDs expose the same feed.
 */
function rowOffset(row) { return channelEpgOffsetMinutes(row && (row.name || (row.names && row.names[0]) || '')); }
function regionalRowsForName(name, rows) {
  const base = fold(channelEpgBaseName(name));
  if (!base) return [];
  return rows.filter((row) => fold(channelEpgBaseName(row.name || '')) === base
    || (Array.isArray(row.names) && row.names.some((alias) => fold(channelEpgBaseName(alias)) === base)));
}
/** Exact ID first; otherwise use the closest regional feed and convert its clock. */
export async function getEpgPwWindow(channel, now, futureCount) {
  if (getSettings().epgProvider === 'nexus') return getEpgNexusWindow(channel, now, futureCount);
  if (!channel) return null;
  const rows = await loadDirectory();
  const channelName = String(channel.n || channel.t || '');
  const ownRow = directoryRowForName(channel.n, rows) || directoryRowForName(channel.t, rows);
  const targetOffset = channelEpgOffsetMinutes(channelName);
  const dateKey = localDateKey(now || Date.now());
  let channelId = ownRow ? String(ownRow.id) : '';
  let programmes = [];
  let offsetMinutes = 0;
  let scheduleMode = 'own-id';
  if (ownRow) {
    try { programmes = await fetchDay(channelId, dateKey); }
    catch (ownError) {
      programmes = [];
      const baseRow = directoryRowForName(channelEpgBaseName(channelName), rows);
      if (baseRow && String(baseRow.id) !== channelId) {
        try {
          programmes = await fetchDay(String(baseRow.id), dateKey);
          channelId = String(baseRow.id);
          offsetMinutes = targetOffset;
          scheduleMode = 'base-id-offset-own-feed-unavailable';
        } catch (baseError) { throw ownError; }
      } else {
        const alternatives = regionalRowsForName(channelName, rows)
          .filter((row) => String(row.id) !== String(ownRow.id))
          .sort((a, b) => Math.abs(rowOffset(a) - targetOffset) - Math.abs(rowOffset(b) - targetOffset));
        let lastError = ownError;
        for (const row of alternatives) {
          try {
            programmes = await fetchDay(String(row.id), dateKey);
            channelId = String(row.id);
            offsetMinutes = targetOffset - rowOffset(row);
            scheduleMode = 'regional-id-clock-conversion';
            break;
          } catch (error) { lastError = error; }
        }
        if (!programmes.length) throw lastError;
      }
    }
  } else {
    const alternatives = regionalRowsForName(channelName, rows)
      .sort((a, b) => Math.abs(rowOffset(a) - targetOffset) - Math.abs(rowOffset(b) - targetOffset));
    if (!alternatives.length) return null;
    let lastError = null;
    for (const row of alternatives) {
      try {
        programmes = await fetchDay(String(row.id), dateKey);
        channelId = String(row.id);
        offsetMinutes = targetOffset - rowOffset(row);
        scheduleMode = offsetMinutes ? 'regional-id-clock-conversion' : 'regional-id-direct';
        break;
      } catch (error) { lastError = error; }
    }
    if (!programmes.length) { if (lastError) throw lastError; return null; }
  }
  if (!programmes.length) return null;
  const result = programmeWindow(programmes, channelName, now || Date.now(),
    futureCount === undefined ? 1 : futureCount, offsetMinutes);
  result.epgPwStatus = { channelId, apiLoaded: true, programmeCount: programmes.length, offsetMinutes, scheduleMode };
  return result;
}
