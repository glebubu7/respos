/**
 * Cross-playlist backup stream discovery and compact success history.
 * Only channels that have actually played successfully are recorded.
 */
import { openDb, request } from '../store/db.js';
import { listSources } from './sources.js';
import { runtimeRead, runtimeWrite } from '../runtimeStore.js';

const HISTORY_KEY = 'respos.streamSuccess.v1';
const MAX_HISTORY = 600;

let historyState = {};
export async function initFailover() {
  const saved = await runtimeRead(HISTORY_KEY, {});
  historyState = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
}
function readHistory() { return historyState; }
function writeHistory(value) { historyState = value || {}; runtimeWrite(HISTORY_KEY, historyState); }
function norm(value) {
  return String(value || '').toLowerCase().normalize
    ? String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9а-я]+/gi, ' ').trim().replace(/\s+/g, ' ')
    : String(value || '').toLowerCase().replace(/[^a-z0-9а-я]+/gi, ' ').trim();
}
function identity(channel) {
  const id = String(channel && (channel.t || (String(channel.k || '').indexOf('id:') === 0 ? channel.k.slice(3) : '')) || '').trim().toLowerCase();
  if (id) return 'id:' + id;
  const name = norm(channel && channel.n);
  const countries = (channel && channel.co || []).map(norm).filter(Boolean).sort().join(',');
  return 'name:' + name + '|country:' + countries;
}
function sameChannel(wanted, candidate) {
  const a = String(wanted.t || '').trim().toLowerCase();
  const b = String(candidate.t || '').trim().toLowerCase();
  if (a && b) return a === b;
  if (a || b) return false;
  if (norm(wanted.n) !== norm(candidate.n)) return false;
  const ac = (wanted.co || []).map(norm).filter(Boolean);
  const bc = (candidate.co || []).map(norm).filter(Boolean);
  return !ac.length || !bc.length || ac.some((value) => bc.indexOf(value) >= 0);
}

/** Remember a successfully playing stream for this channel, not every catalog entry. */
export function recordSuccessfulStream(channel, sourceId, url) {
  if (!channel || !sourceId || !url) return;
  const all = readHistory();
  const key = identity(channel);
  const rows = Array.isArray(all[key]) ? all[key].filter((item) => item.url !== url) : [];
  rows.unshift({ sourceId, url, at: Date.now() });
  all[key] = rows.slice(0, 8);
  const keys = Object.keys(all);
  while (keys.length > MAX_HISTORY) delete all[keys.shift()];
  writeHistory(all);
}

/** Reads cached playlists and returns matching alternate streams, successful ones first. */
export async function getBackupStreams(channel, activeSourceId) {
  if (!channel) return [];
  const sources = listSources().filter((source) => source.id !== activeSourceId);
  if (!sources.length) return [];
  const db = await openDb();
  if (!db) return [];
  const history = readHistory()[identity(channel)] || [];
  const successRank = new Map(history.map((item, index) => [item.sourceId + '|' + item.url, index]));
  const found = [];
  for (const source of sources) {
    const record = await request('catalogs', 'readonly', (store) => store.get(source.id));
    if (!record || !record.json) continue;
    let channels;
    try { channels = JSON.parse(record.json); } catch (error) { continue; }
    const matches = channels.filter((candidate) => sameChannel(channel, candidate));
    // Ambiguous name-only matches are unsafe: skip that source rather than risk a different channel.
    if (!String(channel.t || '').trim() && matches.length !== 1) continue;
    for (const match of matches) {
      for (const stream of match.s || []) {
        if (!stream || !stream.u) continue;
        const rank = successRank.has(source.id + '|' + stream.u) ? successRank.get(source.id + '|' + stream.u) : 999;
        found.push({ sourceId: source.id, sourceName: source.name, stream, rank });
      }
    }
  }
  found.sort((a, b) => a.rank - b.rank);
  const unique = new Set();
  return found.filter((item) => {
    if (unique.has(item.stream.u)) return false;
    unique.add(item.stream.u);
    return true;
  });
}
