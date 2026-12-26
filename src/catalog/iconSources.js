/**
 * User-managed XMLTV channel-logo sources. These URLs are used only to read
 * <channel>/<icon> records; programme entries are ignored.
 */
import { runtimeRead, runtimeWrite } from '../runtimeStore.js';

const KEY = 'respos.channelIconSources.v1';
const DEFAULTS = [{ id: 'epg-one', name: 'EPG.ONE', url: 'http://epg.one/epg2.xml', builtin: true }];
let sources = [];
export async function initIconSources() { sources = await runtimeRead(KEY, []); if (!Array.isArray(sources)) sources = []; }

const source = { id: 'icons-' + Date.now().toString(36), name: String(name || '').trim() || new URL(value).hostname, url: value };
  sources.push(source); save(); return source;
}
export function removeIconSource(id) {
  const item = sources.find((source) => source.id === id);
  if (!item) return false;
  sources = sources.filter((source) => source.id !== id); save(); return true;
}
