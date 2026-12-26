/**
 * Incremental XMLTV parser for the webOS helper service.
 * ES5 only: the service runtime on older LG TVs cannot parse ES2015 syntax.
 * No DOM, browser APIs, DTD resolution or external dependencies.
 */
'use strict';

function decodeXml(value) {
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, function (match, entity) {
    var e = entity.toLowerCase();
    var n;
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    n = e.charAt(1) === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    if (!isFinite(n) || n < 0 || n > 0x10ffff) return match;
    if (n <= 0xffff) return String.fromCharCode(n);
    n -= 0x10000;
    return String.fromCharCode(0xd800 + (n >> 10), 0xdc00 + (n & 0x3ff));
  });
}

function parseXmltvDate(value) {
  var m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2}))?$/.exec(String(value || '').trim());
  var year, month, day, hour, minute, second, utc, date, offset, oh, om;
  if (!m) return null;
  year = Number(m[1]); month = Number(m[2]); day = Number(m[3]);
  hour = Number(m[4]); minute = Number(m[5]); second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  utc = Date.UTC(year, month - 1, day, hour, minute, second);
  date = new Date(utc);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  offset = 0;
  if (m[7]) {
    oh = Number(m[8]); om = Number(m[9]);
    if (oh > 14 || om > 59 || (oh === 14 && om !== 0)) return null;
    offset = (oh * 60 + om) * 60000;
    if (m[7] === '-') offset = -offset;
  }
  return utc - offset;
}

function attributes(source) {
  var result = {};
  var re = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  var m;
  while ((m = re.exec(source))) result[m[1]] = decodeXml(m[2] !== undefined ? m[2] : m[3]);
  return result;
}

function tagEnd(text) {
  var quote = '';
  var i, c;
  for (i = 1; i < text.length; i += 1) {
    c = text.charAt(i);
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

function XmltvParser(handlers) {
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

XmltvParser.prototype.feed = function (chunk) {
  if (this.finished) throw new Error('XMLTV parser is already finished');
  this.buffer += String(chunk || '');
  this.process(false);
};

XmltvParser.prototype.finish = function () {
  this.process(true);
  if (this.buffer.trim()) throw new Error('Unexpected XML data');
  if (!this.rootSeen || !this.rootClosed) throw new Error('Missing or incomplete XMLTV root');
  if (this.stack.length || this.current || this.field) throw new Error('Incomplete XMLTV document');
  if (!this.counts.channels) throw new Error('XMLTV document contains no valid channels');
  this.finished = true;
  return this.counts;
};

XmltvParser.prototype.addText = function (value, cdata) {
  if (!value) return;
  if (!this.stack.length) {
    if (value.trim()) throw new Error('Text outside XMLTV root');
    return;
  }
  if (this.field) {
    if (this.field.discard) return;
    this.field.value += cdata ? value : decodeXml(value);
    if (this.field.value.length > 262144) throw new Error('XMLTV text field is too large');
  } else if (value.trim()) {
    throw new Error('Unexpected text in XMLTV document');
  }
};

XmltvParser.prototype.process = function (final) {
  var buf = this.buffer;
  var pos = 0;
  var lt, amp, safe, end, quote, subsetDepth, i, c, raw;
  if (!this.rootSeen && buf.charAt(0) === '\uFEFF') pos = 1;

  // Scan the current input with a cursor. The previous implementation
  // sliced the remaining buffer after every XML token; for a file with
  // hundreds of thousands of tags that repeatedly copied large suffixes.
  // Here each token is inspected in-place and the unconsumed tail is copied
  // only once when feed() returns.
  while (pos < buf.length) {
    lt = buf.indexOf('<', pos);
    if (lt < 0) {
      end = buf.length;
      if (!final) {
        amp = buf.lastIndexOf('&');
        if (amp >= pos && buf.indexOf(';', amp) < 0) end = amp;
      }
      if (end > pos) this.addText(buf.slice(pos, end), false);
      pos = end;
      break;
    }
    if (lt > pos) this.addText(buf.slice(pos, lt), false);
    pos = lt;

    if (buf.indexOf('<!--', pos) === pos) {
      end = buf.indexOf('-->', pos + 4);
      if (end < 0) {
        if (final) throw new Error('Incomplete XML comment');
        break;
      }
      pos = end + 3;
      continue;
    }
    if (buf.indexOf('<![CDATA[', pos) === pos) {
      end = buf.indexOf(']]>', pos + 9);
      if (end < 0) {
        if (final) throw new Error('Incomplete CDATA');
        break;
      }
      if (!this.stack.length) throw new Error('CDATA outside XMLTV root');
      this.addText(buf.slice(pos + 9, end), true);
      pos = end + 3;
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(buf.slice(pos, pos + 9))) {
      quote = '';
      subsetDepth = 0;
      end = -1;
      for (i = pos + 9; i < buf.length; i += 1) {
        c = buf.charAt(i);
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
        break;
      }
      pos = end + 1;
      continue;
    }
    if (buf.charAt(pos + 1) === '!' && !final) {
      var declarations = ['<!--', '<![CDATA[', '<!DOCTYPE'];
      var waitingForDeclaration = false;
      var declarationIndex;
      var remain = buf.slice(pos);
      for (declarationIndex = 0; declarationIndex < declarations.length; declarationIndex += 1) {
        if (remain.length < declarations[declarationIndex].length &&
            declarations[declarationIndex].slice(0, remain.length).toLowerCase() === remain.toLowerCase()) {
          waitingForDeclaration = true;
          break;
        }
      }
      if (waitingForDeclaration) break;
    }
    if (buf.charAt(pos + 1) === '!' && buf.indexOf('<!--', pos) !== pos) {
      throw new Error('Unsupported XML declaration');
    }

    quote = '';
    end = -1;
    for (i = pos + 1; i < buf.length; i += 1) {
      c = buf.charAt(i);
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        end = i;
        break;
      }
    }
    if (end < 0) {
      if (final) throw new Error('Incomplete XML tag');
      break;
    }
    raw = buf.slice(pos + 1, end).trim();
    pos = end + 1;
    if (raw.charAt(0) === '?') {
      if (!/^\?xml(?:\s|\?)/i.test(raw) || this.rootSeen) throw new Error('Unexpected XML processing instruction');
      continue;
    }
    this.processTag(raw);
  }
  this.buffer = buf.slice(pos);
};
XmltvParser.prototype.processTag = function (raw) {
  var selfClosing, clean, m, name, attrs, allowed;
  if (!raw) throw new Error('Empty XML tag');
  if (raw.charAt(0) === '/') {
    name = raw.slice(1).trim().toLowerCase();
    if (!/^[a-z_][\w:.-]*$/i.test(name)) throw new Error('Invalid XML closing tag');
    this.closeTag(name);
    return;
  }
  selfClosing = /\/\s*$/.test(raw);
  clean = raw.replace(/\/\s*$/, '');
  m = /^([^\s/>]+)/.exec(clean);
  if (!m) throw new Error('Invalid XML tag');
  name = m[1].toLowerCase();
  attrs = attributes(clean.slice(m[0].length));
  if (!this.rootSeen) {
    if (name !== 'tv') throw new Error('XMLTV root element must be tv');
    this.rootSeen = true;
  } else if (this.rootClosed) {
    throw new Error('Content after XMLTV root');
  }
  if (!this.stack.length && name !== 'tv') throw new Error('Unexpected element outside XMLTV root');
  if (name === 'channel' || name === 'programme') {
    if (this.current) throw new Error('Nested XMLTV record');
    this.current = {
      type: name,
      data: name === 'channel'
        ? { id: attrs.id || '', names: [] }
        : { channel: attrs.channel || '', start: parseXmltvDate(attrs.start), stop: parseXmltvDate(attrs.stop), title: '' }
    };
  } else if (this.current) {
    allowed = this.current.type === 'channel'
      ? ['display-name', 'icon']
      : ['title', 'desc', 'category'];
    if (allowed.indexOf(name) >= 0 && this.stack[this.stack.length - 1] === this.current.type) {
      this.field = { name: name, value: '', attrs: attrs,
        discard: name !== 'display-name' && name !== 'title' };
    }
  }
  this.stack.push(name);
  if (selfClosing) this.closeTag(name);
};

XmltvParser.prototype.closeField = function () {
  var value, name, data;
  if (!this.field || !this.current) return;
  value = this.field.value.trim();
  name = this.field.name;
  data = this.current.data;
  if (this.current.type === 'channel') {
    if (name === 'display-name' && value) data.names.push(value);
  } else {
    if (name === 'title' && !data.title) data.title = value;
  }
  this.field = null;
};

XmltvParser.prototype.closeTag = function (name) {
  var item;
  if (!this.stack.length || this.stack[this.stack.length - 1] !== name) {
    throw new Error('Mismatched XML closing tag: ' + name);
  }
  if (this.field && this.field.name === name) this.closeField();
  this.stack.pop();
  if (this.current && this.current.type === name) {
    item = this.current.data;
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
};

module.exports = {
  XmltvParser: XmltvParser,
  parseXmltvDate: parseXmltvDate,
  decodeXml: decodeXml
};
