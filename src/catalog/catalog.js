/**
 * The loaded channel list of the active source, its cache and refreshes.
 *
 * Offline-first, like ProsperoTV: at launch the last list that loaded
 * successfully opens straight from IndexedDB while a refresh (if due) runs in
 * the background. A failed refresh leaves the cached list untouched.
 *
 * Storage: one IndexedDB record per source holding the channels as a JSON
 * string (~3 MB for a list of ~10,000 channels).
 * A JSON string is smaller on flash than a structured-clone of 10,000
 * objects, and its size is known exactly for the Settings screen. Small
 * metadata (count, size, date) is mirrored in localStorage so the Sources
 * and Settings screens never have to read the big records.
 */
import { openDb, request } from '../store/db.js';
import { fetchText } from '../net/http.js';
import { parseM3U } from './m3u.js';
import {
  buildChannels, facets, languageCompanionUrl, languageMap, prepare,
} from './model.js';
import { activeSource, getSource } from './sources.js';
import { REFRESH_POLICIES, getSettings } from '../settings.js';
import { applyChannelIcons } from './channelIcons.js';

/** Most channels kept from one playlist; more would strain the TV's RAM. */
export const MAX_CHANNELS = 60000;
/** Bump when the stored channel shape changes; older records are refetched. */
const FORMAT = 1;
const META_KEY = 'respos.catalogMeta.v1';

/**
 * @typedef {Object} CatalogMeta
 * @property {number} count      channels kept
 * @property {number} bytes      size of the stored record
 * @property {number} fetchedAt  ms since epoch
 * @property {number} skipped    entries dropped (unplayable/DRM)
 * @property {boolean} truncated more than MAX_CHANNELS were offered
 */

/** Live state of the active catalog. Treat as read-only outside this module. */
export const catalog = {
  /** @type {import('./sources.js').Source|null} */
  source: null,
  /** Prepared channels, in playlist order. */
  channels: [],
  /** @type {Map<string, Object>} channel key → channel */
  byKey: new Map(),
  /** @type {ReturnType<typeof facets>} */
  facets: {
    categories: [], countries: [], languages: [], qualities: [],
  },
  /** Legacy guide mapping kept empty for Phone Setup compatibility. */
  epgMatches: {},
  /** 'empty' (nothing cached yet) | 'ready' */
  state: 'empty',
  /** A refresh of the active source is running. */
  refreshing: false,
  /** Message of the last failed refresh of the active source, or ''. */
  error: '',
};

const listeners = [];

/** Subscribes to catalog changes (list replaced, refresh started/failed). */
export function onCatalogChange(fn) {
  listeners.push(fn);
  return () => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

function emit() {
  for (const fn of listeners.slice()) {
    try {
      fn(catalog);
    } catch (e) {
      console.error(e);
    }
  }
}

/** Programme guide is disabled in icons-only mode. */
export async function refreshCatalogEpgMatches() {
  catalog.epgMatches = {};
  return catalog.epgMatches;
}


