/**
 * Lightweight incremental XMLTV parser.
 * No DOM, browser APIs or external dependencies.
 */

function decodeXml(value) {
  return String(value || '').replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (match, entity) => {
      const e = entity.toLowerCase();
      if (e === 'amp') return '&';
      if (e === 'lt') return '<';
      if (e === 'gt') return '>';
      if (e === 'quot') return '"';
      if (e === 'apos') return "'";
      const n = e[1] === 'x'
        ? parseInt(e.slice(2), 16)
        : parseInt(e.slice(1), 10);
      if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return match;
      try {
        return String.fromCodePoint(n);
      } catch (_) {
        return '\uFFFD';
      }
    }
  );
}

/**
 * Converts XMLTV date format YYYYMMDDHHmmss +ZZZZ to Unix milliseconds.
 */
function parseXmltvDate(value) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2}))?$/.exec(String(value || '').trim());
  if (!m) return null;

  const parts = m.slice(1, 7).map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  const hour = parts[3];
  const minute = parts[4];
  const second = parts[5];

  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;

  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(utc);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) return null;

  let offset = 0;
  if (m[7]) {
    const offsetHours = Number(m[8]);
    const offsetMinutes = Number(m[9]);
    if (offsetHours > 14 || offsetMinutes > 59 || (offsetHours === 14 && offsetMinutes !== 0)) return null;
    offset = (offsetHours * 60 + offsetMinutes) * 60000;
    if (m[7] === '-') offset = -offset;
  }

  return utc - offset;
}

function attributes(source) {
  const result = {};
  const re = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(source))) {
    result[m[1]] = decodeXml(m[2] !== undefined ? m[2] : m[3]);
  }
  return result;
}

function tagEnd(text) {
  let quote = '';
  for (let i = 1; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i;
    }
  }
  return -1;
}


class XmltvParser {
  constructor(handlers) {
    this.handlers = handlers || {};
    this.buffer = '';
    this.stack = [];
    this.rootSeen = false;
    this.rootClosed = false;
    this.current = null;
    this.field = null;
    this.finished = false;
    this.counts = { channels: 0, programmes: 0 };
  }

  feed(chunk) {
    if (this.finished) throw new Error('XMLTV parser is already finished');
    this.buffer += String(chunk || '');
    this.process(false);
  }

  finish() {
    if (this.finished) throw new Error('XMLTV parser is already finished');
    this.process(true);

    if (this.buffer.trim()) throw new Error('Unexpected XML data');
    if (!this.rootSeen || !this.rootClosed) throw new Error('Missing or incomplete XMLTV root');
    if (this.stack.length || this.current || this.field) throw new Error('Incomplete XMLTV document');
    if (!this.counts.channels) {
      throw new Error('XMLTV document contains no valid channels');
    }

    this.finished = true;
    return this.counts;
  }

  addText(value, cdata) {
    if (!value) return;

    if (!this.stack.length) {
      if (value.trim()) throw new Error('Text outside XMLTV root');
      return;
    }

    if (this.field) {
      this.field.value += cdata ? value : decodeXml(value);
      if (this.field.value.length > 262144) {
        throw new Error('XMLTV text field is too large');
      }
    } else if (value.trim()) {
      throw new Error('Unexpected text in XMLTV document');
    }
  }

  process(final) {
    while (this.buffer.length) {
      const lt = this.buffer.indexOf('<');

      if (lt < 0) {
        if (!final) {
          // Keep a possibly incomplete entity for the next network chunk.
          const amp = this.buffer.lastIndexOf('&');
          if (amp >= 0 && this.buffer.indexOf(';', amp) < 0) {
            const safe = this.buffer.slice(0, amp);
            this.addText(safe, false);
            this.buffer = this.buffer.slice(amp);
            return;
          }
        }
        this.addText(this.buffer, false);
        this.buffer = '';
        return;
      }

      if (lt > 0) {
        this.addText(this.buffer.slice(0, lt), false);
        this.buffer = this.buffer.slice(lt);
      }

      if (this.buffer.indexOf('<!--') === 0) {
        const end = this.buffer.indexOf('-->');
        if (end < 0) {
          if (final) throw new Error('Incomplete XML comment');
          return;
        }
        this.buffer = this.buffer.slice(end + 3);
        continue;
      }

      if (this.buffer.indexOf('<![CDATA[') === 0) {
        const end = this.buffer.indexOf(']]>');
        if (end < 0) {
          if (final) throw new Error('Incomplete CDATA');
          return;
        }
        if (!this.stack.length) throw new Error('CDATA outside XMLTV root');
        this.addText(this.buffer.slice(9, end), true);
        this.buffer = this.buffer.slice(end + 3);
        continue;
      }

      // XMLTV feeds commonly include a DOCTYPE with an external TV
      // listings DTD. We deliberately skip the declaration instead of
      // resolving it: external entities and DTD-defined entities are never
      // loaded or expanded, preventing XXE and network/file access.
      if (/^<!DOCTYPE\b/i.test(this.buffer)) {
        let quote = '';
        let subsetDepth = 0;
        let end = -1;
        for (let i = 9; i < this.buffer.length; i += 1) {
          const c = this.buffer[i];
          if (quote) {
            if (c === quote) quote = '';
          } else if (c === '"' || c === "'") {
            quote = c;
          } else if (c === '[') {
            subsetDepth += 1;
          } else if (c === ']') {
            if (subsetDepth > 0) subsetDepth -= 1;
          } else if (c === '>' && subsetDepth === 0) {
            end = i;
            break;
          }
        }
        if (end < 0) {
          if (final) throw new Error('Incomplete XML DOCTYPE declaration');
          return;
        }
        this.buffer = this.buffer.slice(end + 1);
        continue;
      }
      if (this.buffer.indexOf('<!') === 0 && this.buffer.indexOf('--') !== 0) {
        throw new Error('Unsupported XML declaration');
      }

      const end = tagEnd(this.buffer);
      if (end < 0) {
        if (final) throw new Error('Incomplete XML tag');
        return;
      }

      const raw = this.buffer.slice(1, end).trim();
      this.buffer = this.buffer.slice(end + 1);

      if (raw[0] === '?') {
        if (!/^\?xml(?:\s|\?)/i.test(raw) || this.rootSeen) {
          throw new Error('Unexpected XML processing instruction');
        }
        continue;
      }

      this.processTag(raw);
    }
  }

  processTag(raw) {
    if (!raw) throw new Error('Empty XML tag');

    if (raw[0] === '/') {
      const name = raw.slice(1).trim().toLowerCase();
      if (!/^[a-z_][\w:.-]*$/i.test(name)) throw new Error('Invalid XML closing tag');
      this.closeTag(name);
      return;
    }

    const selfClosing = /\/\s*$/.test(raw);
    const clean = raw.replace(/\/\s*$/, '');
    const m = /^([^\s/>]+)/.exec(clean);
    if (!m) throw new Error('Invalid XML tag');

    const name = m[1].toLowerCase();
    const attrs = attributes(clean.slice(m[0].length));

    if (!this.rootSeen) {
      if (name !== 'tv') throw new Error('XMLTV root element must be tv');
      this.rootSeen = true;
    } else if (this.rootClosed) {
      throw new Error('Content after XMLTV root');
    }

    if (!this.stack.length && name !== 'tv') {
      throw new Error('Unexpected element outside XMLTV root');
    }

    if (name === 'channel' || name === 'programme') {
      if (this.current) throw new Error('Nested XMLTV record');
      this.current = {
        type: name,
        data: name === 'channel'
          ? { id: attrs.id || '', names: [], icon: '' }
          : {
              channel: attrs.channel || '',
              start: parseXmltvDate(attrs.start),
              stop: parseXmltvDate(attrs.stop),
              title: '',
              description: '',
              categories: [],
            },
      };
    } else if (this.current) {
      const allowed = this.current.type === 'channel'
        ? ['display-name', 'icon']
        : ['title', 'desc', 'category'];

      if (allowed.indexOf(name) >= 0 && this.stack[this.stack.length - 1] === this.current.type) {
        this.field = { name, value: '', attrs };
      }
    }

    this.stack.push(name);
    if (selfClosing) this.closeTag(name);
  }

  closeField() {
    if (!this.field || !this.current) return;

    const value = this.field.value.trim();
    const name = this.field.name;
    const data = this.current.data;

    if (this.current.type === 'channel') {
      if (name === 'display-name' && value) data.names.push(value);
      if (name === 'icon' && !data.icon && this.field.attrs.src) {
        data.icon = this.field.attrs.src;
      }
    } else {
      if (name === 'title' && !data.title) data.title = value;
      if (name === 'desc' && !data.description) data.description = value;
      if (name === 'category' && value && data.categories.indexOf(value) < 0) {
        data.categories.push(value);
      }
    }

    this.field = null;
  }

  closeTag(name) {
    if (!this.stack.length || this.stack[this.stack.length - 1] !== name) {
      throw new Error('Mismatched XML closing tag: ' + name);
    }

    if (this.field && this.field.name === name) this.closeField();

    this.stack.pop();

    if (this.current && this.current.type === name) {
      const item = this.current.data;
      this.current = null;

      if (name === 'channel') {
        if (item.id) {
          this.counts.channels += 1;
          if (this.handlers.onChannel) this.handlers.onChannel(item);
        }
      } else if (name === 'programme') {
        if (item.channel && item.start && item.stop && item.stop > item.start) {
          this.counts.programmes += 1;
          if (this.handlers.onProgramme) this.handlers.onProgramme(item);
        }
      }
    }

    if (name === 'tv') {
      if (this.stack.length) throw new Error('Invalid XMLTV root closing tag');
      this.rootClosed = true;
    }
  }
}

module.exports = { XmltvParser: XmltvParser, parseXmltvDate: parseXmltvDate, decodeXml: decodeXml };
