/**
 * Independent XMLTV refresh policy.
 *
 * The guide has its own last-successful timestamp per source. It is refreshed
 * at launch (or after M3U discovers a new URL) only when due. A manual policy
 * never starts background downloads; the explicit "Update now" action ignores
 * the age check but still skips disabled sources.
 */
import { getSettings, REFRESH_POLICIES } from '../settings.js';
import {
  getEpgStatus, refreshEpgSource,
} from './epgEngine.js';
import { refreshCatalogEpgMatches } from './catalog.js';

let activeRun = null;

/** A missing /tmp generation after reboot must be rebuilt regardless of age policy. */
export function isEpgRefreshRequired(source, policyKey, policy, now, force) {
  if (!source || source.enabled === false) return false;
  if (force || !source.hasData) return true;
  if (policyKey === 'manual') return false;
  return !source.updatedAt || now - source.updatedAt >= policy.maxAgeMs;
}

async function runRefresh(force) {
  const statuses = await getEpgStatus();
  const policyKey = getSettings().epgRefresh || 'day';
  const policy = REFRESH_POLICIES[policyKey] || REFRESH_POLICIES.day;
  const now = Date.now();
  const selected = statuses.filter((source) => {
    if (source.enabled === false) return false;
    if (force) return true;
    if (policyKey === 'manual') return false;
    return !source.hasData || !source.updatedAt || now - source.updatedAt >= policy.maxAgeMs;
  });

  const results = [];
  for (const source of selected) {
    try {
      const result = await refreshEpgSource(source.id);
      await refreshCatalogEpgMatches().catch(() => {});
      results.push({ sourceId: source.id, name: source.name, ok: true, result });
    } catch (error) {
      results.push({
        sourceId: source.id,
        name: source.name,
        ok: false,
        error: error && error.message ? error.message : String(error),
      });
    }
  }
  return results;
}

/** Refreshes only sources whose independent EPG policy is due. */
export function refreshDueEpgSources() {
  if (activeRun) return activeRun;
  activeRun = runRefresh(false).finally(() => { activeRun = null; });
  return activeRun;
}

/** Explicit user request: refresh every enabled source regardless of age. */
export function refreshAllEpgSources() {
  if (activeRun) return activeRun;
  activeRun = runRefresh(true).finally(() => { activeRun = null; });
  return activeRun;
}
