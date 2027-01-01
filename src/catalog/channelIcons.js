/**
 * EPG.ONE channel artwork importer.
 *
 * Reads only XMLTV <channel> records and their <icon src> URLs. Programme
 * records are never parsed, indexed, stored, or shown. The XML document is
 * transient; only the compact channel-id/name -> logo URL map is persisted.
 */
import { runtimeRead, runtimeWrite } from '../runtimeStore.js';
import { fetchText } from '../net/http.js';
import { listIconSources } from './iconSources.js';

export const CHANNEL_ICONS_URL = 'http://epg.one/epg2.xml';
const STORE_ID = 'epg-one';
const REFRESH_MS = 24 * 60 * 60 * 1000;
const RUNTIME_KEY = 'channel-icons-index-v1';
let lastUpdated = 0;
let iconMap = Object.create(null);
let loaded = false;
let refreshJob = null;
let cleanupJob = null;

async function clearLegacyGuideData() { return; }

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

/**
 * Read the compact per-key records written by current versions. Also accept
 * the former single-JSON record so existing installations upgrade in place.
 */
export async function loadChannelIcons() {
  if (loaded) return iconMap;
  const saved = await runtimeRead(RUNTIME_KEY, null);
  if (saved && saved.map && typeof saved.map === 'object') {
    iconMap = saved.map;
    lastUpdated = Number(saved.updatedAt) || 0;
  }
  loaded = true;
  return iconMap;
}

async function saveChannelIconMap(map, channelCount) {
  const record = { map, updatedAt: Date.now(), channels: channelCount };
  const ok = await runtimeWrite(RUNTIME_KEY, record);
  if (ok) lastUpdated = record.updatedAt;
  return ok;
}

function findIcon(channel) {
  if (!channel) return '';
  const id = normalise(channel.t || '');
  if (id && iconMap['id:' + id]) return iconMap['id:' + id].icon || '';
  const name = normalise(channel.n || '');
  const match = name && iconMap['name:' + name];
  return match && match.icon ? match.icon : '';
}

export function applyChannelIcons(channels) {
  (channels || []).forEach((channel) => {
    const latestIcon = findIcon(channel);
    // The playlist may contain an old tvg-logo. Prefer the latest logo
    // directory entry whenever one is available, including after a reboot.
    if (latestIcon && channel.l !== latestIcon) channel.l = latestIcon;
  });
  return channels;
}

export async function refreshChannelIcons(channels, force) {
  if (refreshJob) return refreshJob;
  refreshJob = (async () => {
    await loadChannelIcons();
    if (!force && lastUpdated && Date.now() - lastUpdated < REFRESH_MS && Object.keys(iconMap).length) {
      applyChannelIcons(channels);
      return { channels: Object.keys(iconMap).filter((key) => key.indexOf('id:') === 0).length, cached: true };
    }
    const sources = listIconSources();
    const merged = Object.create(null);
    let totalChannels = 0;
    const errors = [];
    for (const source of sources) {
      try {
        // This is a separate logo-only feed. fetchText stops before programme
        // records; no EPG programme data is downloaded or parsed.
        const xml = await fetchText(source.url, { stopAt: '<programme', preferService: true });
        const parsed = parseChannelIcons(xml);
        if (!parsed.channels) throw new Error('В XML не найдены каналы с логотипами.');
        Object.keys(parsed.map).forEach((key) => {
          if (!Object.prototype.hasOwnProperty.call(merged, key)) merged[key] = parsed.map[key];
          else if (merged[key] === null && parsed.map[key]) merged[key] = parsed.map[key];
        });
        totalChannels += parsed.channels;
      } catch (error) { errors.push(source.name + ': ' + (error.message || error)); }
    }
    if (!totalChannels) {
      applyChannelIcons(channels);
      if (Object.keys(iconMap).length) return { channels: Object.keys(iconMap).filter((key) => key.indexOf('id:') === 0).length, cached: true, warning: errors.join('; ') };
      throw new Error(errors.length ? errors.join('; ') : 'Нет доступных источников логотипов.');
    }
    iconMap = merged;
    loaded = true;
    applyChannelIcons(channels);
    const saved = await saveChannelIconMap(iconMap, totalChannels);
    if (!saved) return { channels: totalChannels, cached: false, warning: 'Логотипы загружены в память приложения, но запись индекса в /tmp не удалась.' };
    return { channels: totalChannels, cached: false, errors };
  })();
  try { return await refreshJob; } finally { refreshJob = null; }
}
