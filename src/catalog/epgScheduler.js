/**
 * XMLTV scheduler disabled while Respos uses online epg.pw.
 * No automatic XMLTV download or parse is started at app launch/resume.
 */
export function isEpgRefreshRequired() { return false; }
export async function refreshDueEpgSources() { return []; }
export async function refreshAllEpgSources() { return []; }
