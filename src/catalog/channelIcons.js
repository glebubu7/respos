/**
 * EPG.ONE channel artwork importer.
 *
 * Reads only XMLTV <channel> records and their <icon src> URLs. Programme
 * records are never parsed, indexed, stored, or shown. The XML document is
 * transient; only the compact channel-id/name -> logo URL map is persisted.
 */
import { openDb, request } from '../store/db.js';
import { fetchText } from '../net/http.js';

export const CHANNEL_ICONS_URL = 'http://epg.one/epg2.xml';
const STORE_ID = 'epg-one';
const REFRESH_MS = 24 * 60 * 60 * 1000;
let iconMap = Object.create(null);
let loaded = false;
let refreshJob = null;
let cleanupJob = null;

async function clearLegacyGuideData() {
  if (cleanupJob) return cleanupJob;
  cleanupJob = (async () => {
    try {
      if (window.localStorage.getItem('respos.iconsOnlyCleanup.v1') === '1') return;
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        let tx;
        try {
          tx = db.transaction(['epg', 'epgChannels', 'epgMeta'], 'readwrite');
          tx.objectStore('epg').clear();
          tx.objectStore('epgChannels').clear();
          tx.objectStore('epgMeta').clear();
        } catch (_) { resolve(); return; }
        tx.oncomplete = resolve;
        tx.onerror = resolve;
        tx.onabort = resolve;
      });
      window.localStorage.setItem('respos.iconsOnlyCleanup.v1', '1');
    } catch (_) { /* cleanup is best-effort; logos remain usable */ }
  })();
  return cleanupJob;
}

function decode(value) {
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const n = k.charAt(1) === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
}

function normalise(value) {
  return String(value || '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9а-яё]/g, '');
}

function parseAttributes(source) {
  const out = {};
  const re = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(source))) out[m[1].toLowerCase()] = decode(m[2] !== undefined ? m[2] : m[3]);
  return out;
}

/** Extracts only channel records; programme bodies are skipped as opaque text. */
export function parseChannelIcons(xml) {
  const result = Object.create(null);
  const ambiguousNames = new Set();
  const channels = String(xml || '').match(/<channel\b[\s\S]*?<\/channel\s*>/gi) || [];
  channels.forEach((block) => {
    const open = /^<channel\b([^>]*)>/i.exec(block);
    if (!open) return;
    const attrs = parseAttributes(open[1]);
    const id = attrs.id || '';
    const icon = /<icon\b([^>]*)\/?\s*>/i.exec(block);
    const src = icon && parseAttributes(icon[1]).src;
    if (!id || !src || !/^https?:\/\//i.test(src)) return;
    const names = [];
    const nameRe = /<display-name\b[^>]*>([\s\S]*?)<\/display-name\s*>/gi;
    let n;
    while ((n = nameRe.exec(block))) {
      const name = decode(n[1].replace(/<[^>]*>/g, '').trim());
      if (name && names.indexOf(name) < 0) names.push(name);
    }
    const record = { id, names, icon: src };
    result['id:' + normalise(id)] = record;
    names.forEach((name) => {
      const key = 'name:' + normalise(name);
      if (ambiguousNames.has(key)) return;
      if (!result[key]) result[key] = record;
      else if (result[key].id !== id) { result[key] = null; ambiguousNames.add(key); }
    });
  });
  return { map: result, channels: Object.keys(result).filter((k) => k.indexOf('id:') === 0).length };
}

export async function loadChannelIcons() {
  await clearLegacyGuideData();
  if (loaded) return iconMap;
  const rec = await request('channelIcons', 'readonly', (s) => s.get(STORE_ID));
  if (rec && rec.json) {
    try { iconMap = JSON.parse(rec.json) || Object.create(null); } catch (_) { iconMap = Object.create(null); }
  }
  loaded = true;
  return iconMap;
}

function findIcon(channel) {
  if (!channel) return '';
  const id = normalise(channel.t || '');
  if (id && iconMap['id:' + id]) return iconMap['id:' + id].icon || '';
  const name = normalise(channel.n || '');
  const match = name && iconMap['name:' + name];
  return match && match.icon ? match.icon : '';
}

/** Adds EPG.ONE artwork as a fallback; playlist tvg-logo always wins. */
export function applyChannelIcons(channels) {
  (channels || []).forEach((channel) => {
    if (!channel.l) channel.l = findIcon(channel);
  });
  return channels;
}

export async function refreshChannelIcons(channels, force) {
  if (refreshJob) return refreshJob;
  refreshJob = (async () => {
    await loadChannelIcons();
    const rec = await request('channelIcons', 'readonly', (s) => s.get(STORE_ID));
    if (!force && rec && rec.updatedAt && Date.now() - rec.updatedAt < REFRESH_MS && Object.keys(iconMap).length) {
      applyChannelIcons(channels);
      return { channels: Object.keys(iconMap).filter((k) => k.indexOf('id:') === 0).length, cached: true };
    }
    const xml = await fetchText(CHANNEL_ICONS_URL, { stopAt: '<programme', preferService: true });
    const parsed = parseChannelIcons(xml);
    if (!parsed.channels) throw new Error('В XML не найдены каналы с логотипами.');
    iconMap = parsed.map;
    loaded = true;
    const json = JSON.stringify(iconMap);
    const saved = await request('channelIcons', 'readwrite', (s) => s.put({
      id: STORE_ID, json, updatedAt: Date.now(), channels: parsed.channels,
    }));
    if (saved === null) throw new Error('Не удалось сохранить список логотипов в хранилище.');
    applyChannelIcons(channels);
    return { channels: parsed.channels, cached: false };
  })();
  try { return await refreshJob; } finally { refreshJob = null; }
}
