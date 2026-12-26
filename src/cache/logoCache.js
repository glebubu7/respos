/**
 * Logo cache for LG webOS.
 * Image files are downloaded by the helper service and stored exclusively
 * under /tmp/respos-temp/logos. The browser keeps only a small RAM LRU.
 */
import { lunaCall, hasLunaBus } from '../net/luna.js';

const MEMORY_BUDGET = 5 * 1024 * 1024;
const MAX_CONCURRENT = 3;
let enabled = true;
let budgetBytes = 10 * 1024 * 1024;
let memoryBytes = 0;
let storedBytes = 0;
const memory = new Map();
const failed = new Set();
const inflight = new Map();
const queue = [];
let active = 0;

export function initLogoCache(opts) {
  enabled = !!opts.enabled;
  budgetBytes = Math.max(0, opts.budgetBytes || 0);
  return Promise.resolve();
}
export function logoStats() {
  return { storedBytes, budgetBytes, memoryBytes, enabled };
}
export function clearLogoCache() {
  memory.forEach((entry) => URL.revokeObjectURL(entry.url));
  memory.clear(); memoryBytes = 0; storedBytes = 0; failed.clear();
  return hasLunaBus() ? lunaCall('logoCacheClear', {}, 12000).then(() => {}) : Promise.resolve();
}
function memoryGet(url) {
  const item = memory.get(url);
  if (!item) return null;
  memory.delete(url); memory.set(url, item);
  return item.url;
}
function memoryPut(url, blob) {
  const old = memory.get(url);
  if (old) { URL.revokeObjectURL(old.url); memoryBytes -= old.bytes; memory.delete(url); }
  const objectUrl = URL.createObjectURL(blob);
  memory.set(url, { url: objectUrl, bytes: blob.size });
  memoryBytes += blob.size;
  while (memoryBytes > MEMORY_BUDGET && memory.size > 1) {
    const key = memory.keys().next().value;
    const entry = memory.get(key);
    URL.revokeObjectURL(entry.url);
    memoryBytes -= entry.bytes;
    memory.delete(key);
  }
  return objectUrl;
}
function resolveLogo(url) {
  const hit = memoryGet(url);
  if (hit) return Promise.resolve(hit);
  if (failed.has(url)) return Promise.reject(new Error('logo previously failed'));
  if (inflight.has(url)) return inflight.get(url);
  const job = (async () => {
    if (!hasLunaBus()) {
      const response = await fetch(url, { cache: 'no-store', credentials: 'omit' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const blob = await response.blob();
      if (blob.size > 2 * 1024 * 1024) throw new Error('logo too large');
      return memoryPut(url, blob);
    }
    const result = await lunaCall('logoCacheGet', { url }, 20000);
    if (!result || result.returnValue !== true || !result.data) throw new Error(result && result.errorText || 'logo download failed');
    const mime = /^image\\//.test(result.mime || '') ? result.mime : 'image/png';
    const blob = new Blob([Uint8Array.from(atob(result.data), (ch) => ch.charCodeAt(0))], { type: mime });
    storedBytes += result.cached ? 0 : blob.size;
    return memoryPut(url, blob);
  })();
  inflight.set(url, job);
  job.then(() => inflight.delete(url), () => { inflight.delete(url); failed.add(url); });
  return job;
}
function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const img = queue.pop();
    if (!img.__logo || !document.documentElement.contains(img)) continue;
    const url = img.__logo;
    active += 1;
    resolveLogo(url).then((objectUrl) => {
      if (img.__logo !== url) return;
      img.onload = () => {
        img.classList.add('loaded');
        if (img.parentNode) img.parentNode.classList.add('has-logo');
      };
      img.src = objectUrl;
    }).catch(() => {}).then(() => { active -= 1; pump(); });
  }
}
export function bindLogo(img, url) {
  if (!enabled || !url || failed.has(url)) return;
  img.__logo = url;
  const hit = memoryGet(url);
  if (hit) {
    img.onload = () => {
      img.classList.add('loaded');
      if (img.parentNode) img.parentNode.classList.add('has-logo');
    };
    img.src = hit;
    return;
  }
  queue.push(img);
  Promise.resolve().then(pump);
}
export function releaseLogos(root) {
  const imgs = root.querySelectorAll('img');
  for (let i = 0; i < imgs.length; i += 1) imgs[i].__logo = null;
}

