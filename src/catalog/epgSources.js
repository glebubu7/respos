/**
 * Independent XMLTV sources.
 * Manual sources survive playlist changes. Discovered sources belong to
 * a particular M3U playlist and are refreshed when that playlist changes.
 */

const STORAGE_KEY = 'respos.epgSources.v1';

function load() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && Array.isArray(parsed.list)) return parsed.list.filter((item) => item && item.kind === 'manual');
  } catch (e) {
    // Use an empty list when storage is unavailable or corrupted.
  }
  return [];
}

const DEFAULT_SOURCE = {
  id: 'epg-programtv-default', kind: 'manual', builtin: true,
  name: 'IP-TV EPG Lite', url: 'https://ip-tv.dev/epg/epg-lite.xml', enabled: true,
};

function withDefaultSource(list) {
  const next = Array.isArray(list) ? list.slice() : [];
  const builtin = next.find((item) => item && item.builtin);
  if (builtin) {
    builtin.name = DEFAULT_SOURCE.name;
    builtin.url = DEFAULT_SOURCE.url;
    builtin.enabled = true;
  } else {
    next.unshift({ ...DEFAULT_SOURCE });
  }
  return next;
}

let sources = withDefaultSource(load());
let sequence = 0;
const listeners = [];

function save() {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ list: sources }));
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
export function addEpgSource(name, url) {
  const normalised = normaliseEpgUrl(url);
  const existing = sources.find((item) => item.url === normalised);
  if (existing) {
    // If the user explicitly adds a URL already discovered in M3U, promote it
    // to a manual source so later playlist syncs cannot remove it.
    if (existing.kind === 'discovered') {
      existing.kind = 'manual';
      delete existing.playlistId;
      const manualName = (name || '').trim();
      if (manualName) existing.name = manualName;
      save();
    }
    return { ...existing };
  }

  const source = {
    id: `epg-manual-${Date.now().toString(36)}-${++sequence}`,
    kind: 'manual',
    name: (name || '').trim() || defaultName(normalised),
    url: normalised,
    enabled: true,
  };
  sources.push(source);
  save();
  return { ...source };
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
  sources = [{ ...DEFAULT_SOURCE }];
  save();
}
