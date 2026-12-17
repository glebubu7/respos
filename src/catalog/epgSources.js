/**
 * Independent XMLTV sources.
 * Manual sources survive playlist changes. Discovered sources belong to
 * a particular M3U playlist and are refreshed when that playlist changes.
 */

const STORAGE_KEY = 'respos.epgSources.v1';
const DEFAULT_SOURCES = [
  {
    id: 'epg-default-programtv',
    kind: 'manual',
    name: 'ProgramTV',
    url: 'http://programtv.ru/xmltv.xml.gz',
    enabled: true,
  },
  {
    id: 'epg-default-epgone',
    kind: 'manual',
    name: 'EPG.one',
    url: 'http://cdn.epg.one/epg.xml.gz',
    enabled: true,
  },
  {
    id: 'epg-default-teleguide',
    kind: 'manual',
    name: 'Teleguide JTV',
    url: 'http://www.teleguide.info/download/new3/jtv.zip',
    enabled: true,
  },
];

function load() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && Array.isArray(parsed.list)) {
      const list = parsed.list.slice();
      DEFAULT_SOURCES.forEach((item) => {
        if (!list.some((source) => source.url === item.url)) list.push({ ...item });
      });
      return list;
    }
    return DEFAULT_SOURCES.map((item) => ({ ...item }));
  } catch (e) {
    // Use an empty list when storage is unavailable or corrupted.
  }
  return [];
}

let sources = load();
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
export function syncDiscoveredEpg(playlistId, urls) {
  if (!playlistId) throw new Error('Playlist ID is required.');

  const id = String(playlistId);
  const cleanUrls = [];
  (Array.isArray(urls) ? urls : [urls]).forEach((value) => {
    if (!value) return;
    try {
      const url = normaliseEpgUrl(value);
      if (cleanUrls.indexOf(url) < 0) cleanUrls.push(url);
    } catch (e) {
      // Ignore invalid addresses discovered in a playlist.
    }
  });

  const before = JSON.stringify(sources);
  sources = sources.filter((item) => !(item.kind === 'discovered' && item.playlistId === id));

  cleanUrls.forEach((url) => {
    if (sources.some((item) => item.url === url)) return;
    sources.push({
      id: `epg-auto-${encodeURIComponent(id)}-${cleanUrls.indexOf(url)}`,
      kind: 'discovered',
      playlistId: id,
      name: defaultName(url),
      url,
      enabled: true,
    });
  });

  if (JSON.stringify(sources) !== before) save();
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
  sources = sources.filter((item) => item.id !== id);
  if (sources.length === before) return false;
  save();
  return true;
}

export function resetEpgSources() {
  sources = [];
  save();
}
