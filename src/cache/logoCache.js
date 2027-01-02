/**
 * Logo images are downloaded by the webOS helper and stored as files below
 * /tmp/respos-temp/logos. No browser disk cache or persistent browser store.
 */
import { hasLunaBus, lunaCall } from '../net/luna.js';
const MEMORY_BUDGET = 4 * 1024 * 1024;
const MAX_CONCURRENT = 3;
const memory = new Map();
const failed = new Set();
const inflight = new Map();
const queue = [];
let active = 0;
let memoryBytes = 0;
let enabled = true;

export function initLogoCache(opts) {
  enabled = !!(opts && opts.enabled);
  return Promise.resolve();
}
export function logoStats() {
  return { storedBytes: 0, budgetBytes: 24 * 1024 * 1024, memoryBytes, enabled };
}
export function clearLogoCache() {
  memory.forEach((entry) => URL.revokeObjectURL(entry.url));
  memory.clear(); failed.clear(); memoryBytes = 0;
  return Promise.resolve();
}
function getMemory(url) {
  const entry = memory.get(url);
  if (!entry) return null;
  memory.delete(url); memory.set(url, entry);
  return entry.url;
}
function putMemory(url, dataUrl) {
  const blob = dataUrlToBlob(dataUrl);
  const objectUrl = URL.createObjectURL(blob);
  const previous = memory.get(url);
  if (previous) { URL.revokeObjectURL(previous.url); memoryBytes -= previous.bytes; }
  memory.set(url, { url: objectUrl, bytes: blob.size });
  memoryBytes += blob.size;
  while (memoryBytes > MEMORY_BUDGET && memory.size > 1) {
    const key = memory.keys().next().value;
    const old = memory.get(key);
    URL.revokeObjectURL(old.url); memoryBytes -= old.bytes; memory.delete(key);
  }
  return objectUrl;
}
function dataUrlToBlob(dataUrl) {
  const match = /^data:([^;]+);base64,(.*)$/.exec(dataUrl || '');
  if (!match) throw new Error('Invalid cached logo data.');
  const raw = atob(match[2]);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: match[1] });
}
function resolveLogo(url) {
  const hit = getMemory(url);
  if (hit) return Promise.resolve(hit);
  if (failed.has(url)) return Promise.reject(new Error('Logo unavailable.'));
  if (inflight.has(url)) return inflight.get(url);
  const job = (async () => {
    if (hasLunaBus()) {
      const result = await lunaCall('logoCacheGet', { url }, 25000);
      if (!result || result.returnValue !== true || !result.dataUrl) throw new Error((result && result.errorText) || 'Logo cache failed.');
      return putMemory(url, result.dataUrl);
    }
    const response = await fetch(url, { cache: 'no-store', credentials: 'omit' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const blob = await response.blob();
    if (blob.size > 1024 * 1024 || !/^image\//i.test(blob.type)) throw new Error('Invalid or oversized logo.');
    return putMemory(url, 'data:' + blob.type + ';base64,' + btoa(String.fromCharCode.apply(null, new Uint8Array(await blob.arrayBuffer()))));
  })();
  inflight.set(url, job);
  job.then(() => inflight.delete(url), () => { inflight.delete(url); failed.add(url); });
  return job;
}
function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const img = queue.pop();
    if (!img.__logo || !document.documentElement.contains(img)) continue;
    active += 1;
    const source = img.__logo;
    resolveLogo(source).then((objectUrl) => {
      if (img.__logo !== source) return;
      img.onload = () => {
        img.classList.add('loaded');
        if (img.parentNode) img.parentNode.classList.add('has-logo');
      };
      img.src = objectUrl;
    }).catch(() => {
      // A helper service can still be waking immediately after TV startup.
      // Retry a transient first failure instead of permanently hiding the logo.
      const attempts = Number(img.__logoAttempts) || 0;
      if (img.__logo === source && attempts < 2) {
        img.__logoAttempts = attempts + 1;
        failed.delete(source);
        setTimeout(() => {
          if (img.__logo === source && document.documentElement.contains(img)) {
            queue.push(img);
            pump();
          }
        }, 1800 * (attempts + 1));
      }
    }).then(() => { active -= 1; pump(); });
  }
}
export function bindLogo(img, url) {
  if (!enabled || !url || failed.has(url)) return;
  if (img.__logo !== url) img.__logoAttempts = 0;
  img.__logo = url;
  const hit = getMemory(url);
  if (hit) {
    img.onload = () => { img.classList.add('loaded'); if (img.parentNode) img.parentNode.classList.add('has-logo'); };
    img.src = hit; return;
  }
  queue.push(img);
  Promise.resolve().then(pump);
}
export function releaseLogos(root) {
  const imgs = root.querySelectorAll('img');
  for (let i = 0; i < imgs.length; i += 1) imgs[i].__logo = null;
}
