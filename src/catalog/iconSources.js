/**
 * User-managed XMLTV channel-logo sources. These URLs are used only to read
 * <channel>/<icon> records; programme entries are ignored.
 */
const KEY = 'respos.channelIconSources.v1';
const DEFAULTS = [{ id: 'epg-one', name: 'EPG.ONE', url: 'http://epg.one/epg2.xml', builtin: true }];
function load() {
  try {
    const value = JSON.parse(window.localStorage.getItem(KEY) || 'null');
    if (Array.isArray(value) && value.length) return value;
  } catch (_) {}
  return DEFAULTS.slice();
}
let sources = load();
function save() {
  try { window.localStorage.setItem(KEY, JSON.stringify(sources)); }
  catch (error) { throw new Error('Не удалось сохранить список источников логотипов: ' + (error.message || error)); }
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
  if (!item) return false;
  if (item.builtin) throw new Error('Встроенный источник нельзя удалить. Добавь свой источник и отключи встроенный в настройках.');
  sources = sources.filter((source) => source.id !== id); save(); return true;
}
