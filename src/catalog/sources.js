/**
 * User M3U playlist sources. All source definitions are stored together in
 * one persistent JSON file on the TV, outside /tmp, so they survive reboot.
 * Parsed channel lists remain in the separate volatile cache.
 */
import {
  runtimeRead, runtimeDelete, persistentSourcesRead,
  persistentSourcesWrite, persistentSourcesDelete,
} from '../runtimeStore.js';

const STORAGE_KEY = 'respos.sources.v1';

/**
 * @typedef {Object} Source
 * @property {string} id
 * @property {'m3u'} kind
 * @property {string} name
 * @property {string} url
 */

let state = { list: [], active: '' };
let persistenceStatus = 'loading';
let persistenceError = '';
let saveQueue = Promise.resolve();

export async function initSources() {
  try {
    const saved = await persistentSourcesRead();
    if (saved && Array.isArray(saved.list)) {
      state = { list: saved.list, active: saved.active || '' };
    } else {
      // One-time migration from build064's volatile store.
      const legacy = await runtimeRead(STORAGE_KEY, null);
      if (legacy && Array.isArray(legacy.list)) {
        state = { list: legacy.list, active: legacy.active || '' };
        await persistentSourcesWrite(state);
        await runtimeDelete(STORAGE_KEY);
      }
    }
    persistenceStatus = 'saved';
    persistenceError = '';
  } catch (error) {
    persistenceStatus = 'error';
    persistenceError = error && error.message ? error.message : String(error);
    console.warn('Persistent playlist storage is unavailable:', error);
    // Keep any in-memory state available, but never claim it was saved.
  }
}

const listeners = [];

function notify() {
  for (const fn of listeners.slice()) fn();
}

function save() {
  const snapshot = JSON.parse(JSON.stringify(state));
  persistenceStatus = 'saving';
  persistenceError = '';
  saveQueue = saveQueue.catch(() => {}).then(() => persistentSourcesWrite(snapshot));
  saveQueue.then(() => {
    persistenceStatus = 'saved';
    persistenceError = '';
    notify();
  }).catch((error) => {
    persistenceStatus = 'error';
    persistenceError = error && error.message ? error.message : String(error);
    console.warn('Could not save persistent playlists:', error);
    notify();
  });
  notify();
  return saveQueue;
}

/** Current persistent-storage state for the Sources screen. */
export function sourcesPersistenceStatus() {
  return { status: persistenceStatus, error: persistenceError };
}

/** Subscribes to changes of the source list or the active source. */
export function onSourcesChange(fn) {
  listeners.push(fn);
  return () => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

/** All sources, in the order they were added. @returns {Source[]} */
export function listSources() {
  return state.list.slice();
}

/** A source by id, or null. */
export function getSource(id) {
  return state.list.find((s) => s.id === id) || null;
}

/** The active source, or the first added source. */
export function activeSource() {
  return getSource(state.active) || state.list[0] || null;
}

/** Makes a source the active one. */
export function setActiveSource(id) {
  if (!getSource(id) || state.active === id) return;
  state.active = id;
  save();
}

/** Checks and normalises a playlist address typed on the TV. */
export function normaliseUrl(text) {
  let url = (text || '').trim();
  if (!url) throw new Error('Enter the playlist’s address.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
  if (!/^https?:\/\//i.test(url)) throw new Error('Only http:// and https:// playlist addresses are supported.');
  try { new URL(url); } catch (e) { throw new Error('That doesn’t look like a web address.'); }
  return url;
}

/** A readable default name for a playlist URL (its host name). */
export function defaultName(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') || 'Playlist'; }
  catch (e) { return 'Playlist'; }
}

/** Adds a playlist source. */
export function addSource(name, url) {
  const src = {
    id: `m3u-${Date.now().toString(36)}`,
    kind: 'm3u',
    name: (name || '').trim() || defaultName(url),
    url,
  };
  state.list.push(src);
  if (!getSource(state.active)) state.active = src.id;
  save();
  return src;
}

/** Changes a playlist's name and/or address. */
export function updateSource(id, patch) {
  const src = state.list.find((s) => s.id === id);
  if (!src) return;
  if (patch.name !== undefined) src.name = patch.name.trim() || defaultName(src.url);
  if (patch.url !== undefined) src.url = patch.url;
  save();
}

/** Removes a playlist source; the first remaining one becomes active. */
export function removeSource(id) {
  const before = state.list.length;
  state.list = state.list.filter((s) => s.id !== id);
  if (state.list.length === before) return;
  if (state.active === id) state.active = state.list.length ? state.list[0].id : '';
  save();
}

/** Forgets every playlist (used by "Reset app"). */
export function resetSources() {
  state = { list: [], active: '' };
  saveQueue = saveQueue.catch(() => {}).then(() => persistentSourcesDelete());
  saveQueue.then(() => { persistenceStatus = 'saved'; persistenceError = ''; notify(); })
    .catch((error) => { persistenceStatus = 'error'; persistenceError = error.message || String(error); notify(); });
  for (const fn of listeners.slice()) fn();
}
