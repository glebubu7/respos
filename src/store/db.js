/**
 * The app's one IndexedDB database, "respos".
 */
const DB_NAME = 'respos';
// Version 6 databases already exist on some installations. Never request a
// lower version: that causes VersionError before onupgradeneeded can run.
// Version 7 performs a non-destructive schema check/upgrade of existing stores.
const DB_VERSION = 9;

/** @type {Promise<IDBDatabase|null>|null} */
let opening = null;
let lastOpenError = '';

/** Returns a useful diagnostic for the last failed open attempt. */
export function dbAvailabilityError() {
  return lastOpenError || 'IndexedDB is not available in this webOS runtime.';
}

/** Resolve the native factory across Chromium/webOS variants. */
function indexedDbFactory() {
  if (typeof window === 'undefined') return null;
  return window.indexedDB || window.webkitIndexedDB
    || window.mozIndexedDB || window.msIndexedDB || null;
}

/**
 * Opens (once) and returns the database. A failed attempt is not cached:
 * later calls may retry after the WebView/storage becomes ready.
 * @returns {Promise<IDBDatabase|null>}
 */
export function openDb() {
  if (opening) return opening;
  const factory = indexedDbFactory();
  if (!factory || typeof factory.open !== 'function') {
    lastOpenError = 'IndexedDB API is missing in this webOS WebView.';
    console.warn(lastOpenError);
    return Promise.resolve(null);
  }

  opening = new Promise((resolve) => {
    let req;
    try {
      req = factory.open(DB_NAME, DB_VERSION);
    } catch (error) {
      lastOpenError = 'Could not open IndexedDB: ' + (error.message || String(error));
      console.warn(lastOpenError, error);
      resolve(null);
      return;
    }

    req.onupgradeneeded = () => {
      try {
        const db = req.result;
        // Upgrade in place. Existing stores and their records are retained.
        if (!db.objectStoreNames.contains('catalogs')) db.createObjectStore('catalogs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('logos')) {
          const logos = db.createObjectStore('logos', { keyPath: 'key' });
          logos.createIndex('used', 'used');
        } else {
          const logos = req.transaction.objectStore('logos');
          if (!logos.indexNames.contains('used')) logos.createIndex('used', 'used');
        }
        let epg;
        if (!db.objectStoreNames.contains('epg')) {
          epg = db.createObjectStore('epg', { keyPath: 'id' });
        } else {
          epg = req.transaction.objectStore('epg');
        }
        if (!epg.indexNames.contains('sourceId')) epg.createIndex('sourceId', 'sourceId');
        if (!epg.indexNames.contains('channelId')) epg.createIndex('channelId', 'channelId');
        if (!epg.indexNames.contains('start')) epg.createIndex('start', 'start');
        if (!epg.indexNames.contains('generation')) epg.createIndex('generation', 'generation');

        let epgChannels;
        if (!db.objectStoreNames.contains('epgChannels')) {
          epgChannels = db.createObjectStore('epgChannels', { keyPath: 'id' });
        } else {
          epgChannels = req.transaction.objectStore('epgChannels');
        }
        if (!epgChannels.indexNames.contains('sourceId')) epgChannels.createIndex('sourceId', 'sourceId');
        if (!epgChannels.indexNames.contains('generation')) epgChannels.createIndex('generation', 'generation');
        if (!epgChannels.indexNames.contains('channelId')) epgChannels.createIndex('channelId', 'channelId');
        if (!db.objectStoreNames.contains('epgMeta')) db.createObjectStore('epgMeta', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('channelIcons')) db.createObjectStore('channelIcons', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('epgPwCache')) db.createObjectStore('epgPwCache', { keyPath: 'id' });
      } catch (error) {
        lastOpenError = 'IndexedDB schema upgrade failed: ' + (error.message || String(error));
        console.error(lastOpenError, error);
        try { req.transaction.abort(); } catch (_) {}
      }
    };

    req.onsuccess = () => {
      lastOpenError = '';
      const db = req.result;
      db.onversionchange = () => {
        try { db.close(); } catch (_) {}
        opening = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      const error = req.error;
      lastOpenError = 'IndexedDB open failed'
        + (error && error.name ? ' (' + error.name + ')' : '')
        + (error && error.message ? ': ' + error.message : '');
      console.warn(lastOpenError, error);
      resolve(null);
    };
    req.onblocked = () => {
      lastOpenError = 'IndexedDB upgrade is blocked by another open Respos window.';
      console.warn(lastOpenError);
    };
  });

  const current = opening;
  current.then((db) => {
    if (!db && opening === current) opening = null;
  });
  return current;
}

/**
 * Runs one request in its own transaction and resolves with its result.
 * @param {string} store
 * @param {'readonly'|'readwrite'} mode
 * @param {(s: IDBObjectStore) => IDBRequest} fn
 * @returns {Promise<*>}
 */
export async function request(store, mode, fn) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    let tx;
    try {
      tx = db.transaction(store, mode);
      let result = null;
      const req = fn(tx.objectStore(store));
      req.onsuccess = () => { result = req.result; };
      tx.oncomplete = () => resolve(result === undefined ? null : result);
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch (error) {
      console.warn('IndexedDB request failed:', store, error);
      resolve(null);
    }
  });
}

/**
 * Runs a transaction across one or more stores.
 * @param {string|string[]} stores
 * @param {'readonly'|'readwrite'} mode
 * @param {(tx: IDBTransaction) => *} fn
 * @returns {Promise<*>}
 */
export async function transaction(stores, mode, fn) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    let tx;
    let result = null;
    try {
      tx = db.transaction(stores, mode);
      result = fn(tx);
    } catch (error) {
      if (tx) {
        try { tx.abort(); } catch (_) {}
      }
      console.warn('IndexedDB transaction failed:', stores, error);
      resolve(null);
      return;
    }
    tx.oncomplete = () => resolve(result === undefined ? null : result);
    tx.onerror = () => resolve(null);
    tx.onabort = () => resolve(null);
  });
}

/**
 * Walks a store with a cursor.
 * @param {string} store
 * @param {'readonly'|'readwrite'} mode
 * @param {(value: *, cursor: IDBCursorWithValue) => (boolean|void)} fn
 * @param {string} [index]
 */
export async function walk(store, mode, fn, index) {
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    let tx;
    try {
      tx = db.transaction(store, mode);
      const s = tx.objectStore(store);
      const req = (index ? s.index(index) : s).openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return;
        if (fn(cur.value, cur) === false) return;
        cur.continue();
      };
    } catch (error) {
      console.warn('IndexedDB cursor failed:', store, error);
      resolve();
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}
