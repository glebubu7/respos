/**
 * XMLTV EPG sources are disabled. The application uses the bundled epg.pw
 * channel directory and on-demand API requests only.
 */
const listeners = [];
export async function initEpgSources() {}
export function onEpgSourcesChange(fn) {
  listeners.push(fn);
  return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
}
export function listEpgSources() { return []; }
export function getEpgSource() { return null; }
export function normaliseEpgUrl() { throw new Error('XMLTV отключён. Используется epg.pw API.'); }
export function addEpgSource() { throw new Error('XMLTV отключён. Используется встроенный справочник epg.pw.'); }
export function syncDiscoveredEpg() { return []; }
export function setEpgSourceEnabled() { return false; }
export function removeEpgSource() { return false; }
export function resetEpgSources() { listeners.slice().forEach((fn) => fn([])); }
