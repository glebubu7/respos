/**
 * XMLTV scheduler is intentionally disabled while Respos uses online epg.pw.
 * No automatic XMLTV download or parse is started at app launch/resume.
 */
export function isEpgRefreshRequired(source, policyKey, policy, now, force) {
  if (!source || source.enabled === false) return false;
  if (force || !source.hasData) return true;
  if (policyKey === 'manual') return false;
  return !source.updatedAt || Number(now) - source.updatedAt >= Number(policy && policy.maxAgeMs || 0);
}
export async function refreshDueEpgSources() { return []; }
export async function refreshAllEpgSources() { return []; }
