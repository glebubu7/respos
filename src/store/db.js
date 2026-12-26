/**
 * Persistent browser storage is intentionally disabled in this build.
 * Runtime data is kept in /tmp by the webOS helper service or in RAM.
 * The bundled channel-ID directory is a static asset inside the IPK.
 */
export function dbAvailabilityError() {
  return 'Persistent browser storage is disabled; runtime data uses /tmp/respos-temp.';
}
export function openDb() { return Promise.resolve(null); }
export async function request() { return null; }
export async function transaction() { return null; }
export async function walk() { return; }
