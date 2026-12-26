/**
 * Independent XMLTV sources.
 * Manual sources survive playlist changes. Discovered sources belong to
 * a particular M3U playlist and are refreshed when that playlist changes.
 */

import { runtimeRead, runtimeWrite, runtimeDelete } from '../runtimeStore.js';

const STORAGE_KEY = 'respos.epgSources.v1';

let sources = [];
export async function initEpgSources() { sources = []; }

const listeners = [];

function save() {
  try {
    runtimeWrite(STORAGE_KEY, sources);
  } catch (e) {
    console.warn('Could not save EPG sources', e);
  }
  listeners.slice().forEach((fn) => {
    try { fn(listEpgSources()); } catch (e) { console.error(e); }
  });
}

export function onEpgSourcesChange(fn) {
  listeners.push(fn);
  return () => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

export function listEpgSources() {
  return sources.map((source) => ({ ...source }));
}

export function getEpgSource(id) {
  const source = sources.find((item) => item.id === id);
  return source ? { ...source } : null;
}

export function normaliseEpgUrl(text) {
  let url = (text || '').trim();
  if (!url) throw new Error('Enter the EPG address.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Only http:// and https:// EPG addresses are supported.');
  }
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) throw new Error('Invalid host');
  } catch (e) {
    throw new Error('That doesn’t look like a web address.');
  }
  return url;
}

function defaultName(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || 'EPG';
  } catch (e) {
    return 'EPG';
  }
}

/** Adds a source entered manually by the user. */
export function addEpgSource() {
  throw new Error('XMLTV отключён. Используется встроенный справочник epg.pw.');
}

/**
 * Synchronises URLs discovered in one playlist.
 * Manual sources are never removed or overwritten.
 */
export function syncDiscoveredEpg() {
  // Automatic EPG discovery from M3U playlists is intentionally disabled.
  // Only sources explicitly added by the user are retained.
  return listEpgSources();
}

export function setEpgSourceEnabled(id, enabled) {
  const source = sources.find((item) => item.id === id);
  if (!source) return false;
  source.enabled = !!enabled;
  save();
  return true;
}

export function removeEpgSource(id) {
  const before = sources.length;
  if (sources.some((item) => item.id === id && item.builtin)) return false;
  sources = sources.filter((item) => item.id !== id);
  if (sources.length === before) return false;
  save();
  return true;
}

export function resetEpgSources() {
  sources = [];
  runtimeDelete(STORAGE_KEY);
  listeners.slice().forEach((fn) => fn(listEpgSources()));
}
