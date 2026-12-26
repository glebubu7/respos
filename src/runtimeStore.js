/**
 * Small JSON state records backed exclusively by the TV's volatile /tmp.
 * The helper service creates the files; browser storage is never used.
 */
import { hasLunaBus, lunaCall } from './net/luna.js';

const memory = Object.create(null);
const writeQueues = Object.create(null);

export async function runtimeRead(key, fallback) {
  if (!hasLunaBus()) return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : fallback;
  try {
    const result = await lunaCall('runtimeDataRead', { key }, 12000);
    if (!result || result.returnValue !== true || result.value === null) return fallback;
    const value = JSON.parse(result.value);
    memory[key] = value;
    return value;
  } catch (error) {
    console.warn('Temporary runtime read failed:', key, error);
    return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : fallback;
  }
}

export async function runtimeWrite(key, value) {
  memory[key] = value;
  if (!hasLunaBus()) return false;
  const previous = writeQueues[key] || Promise.resolve();
  const job = previous.catch(() => false).then(async () => {
    try {
      const result = await lunaCall('runtimeDataWrite', { key, value: JSON.stringify(value) }, 20000);
      return !!(result && result.returnValue === true);
    } catch (error) {
      console.warn('Temporary runtime write failed:', key, error);
      return false;
    }
  });
  writeQueues[key] = job;
  try { return await job; }
  finally { if (writeQueues[key] === job) delete writeQueues[key]; }
}

export async function runtimeDelete(key) {
  delete memory[key];
  if (!hasLunaBus()) return false;
  try {
    const result = await lunaCall('runtimeDataDelete', { key }, 12000);
    return !!(result && result.returnValue === true);
  } catch (error) {
    console.warn('Temporary runtime delete failed:', key, error);
    return false;
  }
}
