/**
 * User-managed XMLTV channel-logo sources. Source configuration is kept only
 * in the TV's volatile /tmp runtime store.
 */
import { runtimeRead, runtimeWrite } from '../runtimeStore.js';
const KEY = 'respos.channelIconSources.v1';
const DEFAULTS = [{ id: 'epg-one', name: 'EPG.ONE', url: 'http://epg.one/epg2.xml', builtin: true }];
let sources = DEFAULTS.slice();
export async function initIconSources() {
  const value = await runtimeRead(KEY, DEFAULTS);
  sources = Array.isArray(value) ? value : DEFAULTS.slice();
}
function save() {
  runtimeWrite(KEY, sources).then((ok) => {
    if (!ok) console.warn('Could not persist icon sources in /tmp.');
  });
}
export function listIconSources() { return sources.map((item) => Object.assign({}, item)); }
export function addIconSource(name, url) {
  let value = String(url || '').trim();
  if (!value) throw new Error('Укажи ссылку на XML со списком логотипов.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  if (!/^https?:\/\//i.test(value)) throw new Error('Поддерживаются только HTTP и HTTPS ссылки.');
  try { new URL(value); } catch (_) { throw new Error('Некорректная ссылка на источник логотипов.'); }
  if (sources.some((item) => item.url === value)) throw new Error('Такая ссылка уже добавлена.');
  const source = { id: 'icons-' + Date.now().toString(36), name: String(name || '').trim() || new URL(value).hostname, url: value };
  sources.push(source); save(); return source;
}
export function removeIconSource(id) {
  const item = sources.find((source) => source.id === id);
  if (!item || item.builtin) return false;
  sources = sources.filter((source) => source.id !== id); save(); return true;
}
