/**
 * Deterministic M3U ↔ XMLTV channel matching.
 *
 * Matching order:
 * 1. explicit user mapping;
 * 2. exact M3U tvg-id;
 * 3. normalised tvg-id (unique candidate only);
 * 4. exact normalised display name (unique candidate only).
 *
 * Ambiguous candidates are reported, never guessed.
 */
import { fold } from './model.js';

import { runtimeRead, runtimeWrite, runtimeDelete } from '../runtimeStore.js';

const MAPPING_KEY = 'respos.epgMappings.v1';

function normaliseId(value) {
  return fold(String(value || '')).replace(/[^a-z0-9а-яё]/g, '');
}

function normaliseName(value) {
  return fold(String(value || ''))
    .replace(/[^a-z0-9а-яё]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Groups duplicate XMLTV channel IDs across sources into one logical channel. */
function groupEpgChannels(epgChannels) {
  const groups = new Map();
  for (const item of epgChannels || []) {
    if (!item || !item.channelId) continue;
    let group = groups.get(item.channelId);
    if (!group) {
      group = {
        channelId: item.channelId,
        names: [],
        icon: item.icon || '',
        sourceIds: [],
      };
      groups.set(item.channelId, group);
    }
    for (const name of item.names || []) {
      if (name && group.names.indexOf(name) < 0) group.names.push(name);
    }
    if (!group.icon && item.icon) group.icon = item.icon;
    if (item.sourceId && group.sourceIds.indexOf(item.sourceId) < 0) {
      group.sourceIds.push(item.sourceId);
    }
  }
  return Array.from(groups.values());
}

function addIndex(index, key, value) {
  if (!key) return;
  const list = index.get(key) || [];
  list.push(value);
  index.set(key, list);
}

/**
 * Matches current M3U channels to active XMLTV channels.
 * @param {Object[]} channels built M3U channels (k, t, n)
 * @param {Object[]} epgChannels active XMLTV channel records
 * @param {Object<string,string>} [manualMappings] M3U key → XMLTV channel ID
 */
export function matchEpgChannels(channels, epgChannels, manualMappings) {
  const groups = groupEpgChannels(epgChannels);
  const byId = new Map(groups.map((item) => [item.channelId, item]));
  const exactIds = new Map();
  const normalIds = new Map();
  const names = new Map();

  for (const group of groups) {
    addIndex(exactIds, group.channelId, group);
    addIndex(normalIds, normaliseId(group.channelId), group);
    for (const name of group.names) {
      addIndex(names, normaliseName(name), group);
    }
  }

  const mappings = manualMappings || {};
  const matches = {};
  const ambiguous = {};
  const unmatched = [];

  for (const channel of channels || []) {
    if (!channel || !channel.k) continue;
    let match = null;
    let method = '';

    const manualId = mappings[channel.k];
    if (manualId && byId.has(manualId)) {
      match = byId.get(manualId);
      method = 'manual';
    }

    if (!match && channel.t) {
      const exact = exactIds.get(channel.t) || [];
      if (exact.length === 1) {
        match = exact[0];
        method = 'tvg-id';
      } else if (exact.length > 1) {
        ambiguous[channel.k] = 'id';
      }

      if (!match && !ambiguous[channel.k]) {
        const normal = normalIds.get(normaliseId(channel.t)) || [];
        if (normal.length === 1) {
          match = normal[0];
          method = 'normalised-id';
        } else if (normal.length > 1) {
          ambiguous[channel.k] = 'id';
        }
      }
    }

    if (!match && !ambiguous[channel.k]) {
      const name = normaliseName(channel.n);
      const candidates = name ? (names.get(name) || []) : [];
      const unique = [];
      for (const candidate of candidates) {
        if (unique.indexOf(candidate) < 0) unique.push(candidate);
      }
      if (unique.length === 1) {
        match = unique[0];
        method = 'name';
      } else if (unique.length > 1) {
        ambiguous[channel.k] = 'name';
      }
    }

    if (match) {
      matches[channel.k] = {
        channelId: match.channelId,
        icon: match.icon,
        names: match.names.slice(),
        sourceIds: match.sourceIds.slice(),
        method,
      };
    } else if (!ambiguous[channel.k]) {
      unmatched.push(channel.k);
    }
  }

  return { matches, ambiguous, unmatched };
}

/** Returns a copy of explicit user mappings (M3U channel key → XMLTV ID). */
export function getEpgMappings() {
  try {
    const value = JSON.parse(null || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  } catch (e) {
    return {};
  }
}

/** Saves or replaces an explicit channel mapping. */
export function setEpgMapping(channelKey, channelId) {
  if (!channelKey || !channelId) throw new Error('Both channel and XMLTV ID are required.');
  const mappings = getEpgMappings();
  mappings[channelKey] = channelId;
  runtimeWrite(MAPPING_KEY, mappings);
  return mappings;
}

/** Removes one explicit mapping. */
export function removeEpgMapping(channelKey) {
  const mappings = getEpgMappings();
  if (!Object.prototype.hasOwnProperty.call(mappings, channelKey)) return false;
  delete mappings[channelKey];
  window.localStorage.setItem(MAPPING_KEY, JSON.stringify(mappings));
  return true;
}

/** Clears all explicit mappings. */
export function resetEpgMappings() {
  runtimeDelete(MAPPING_KEY);
}
