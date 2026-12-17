/**
 * Minimal JTV (JTV 3.x) ZIP reader and XMLTV converter for the webOS helper.
 * JTV archives contain matching .NDX/.PDT pairs. NDX stores Windows FILETIME
 * values and offsets into PDT title records.
 */
'use strict';

var zlib = require('zlib');

var CP1251 = 'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\u0098™љ›њќћџ ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕїАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя';
var CP866 = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯЁёЄєЇїЎў°∙·√№¤Ґґ░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀абвгдежзийклмнопрстуфхцчшщъыьэюя';

function decode(bytes, table) {
  var out = '';
  for (var i = 0; i < bytes.length; i += 1) {
    var b = bytes[i];
    out += b < 128 ? String.fromCharCode(b) : (table.charAt(b - 128) || '\uFFFD');
  }
  return out;
}

function decodeZipName(bytes, utf8) {
  if (utf8) return bytes.toString('utf8');
  return decode(bytes, CP866);
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function findEocd(buffer) {
  var min = Math.max(0, buffer.length - 65557);
  for (var i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new Error('The JTV ZIP archive has no end-of-directory record.');
}

function readZipEntries(buffer, limits) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('The JTV ZIP archive is empty or incomplete.');
  var eocd = findEocd(buffer);
  var disk = buffer.readUInt16LE(eocd + 4);
  var centralDisk = buffer.readUInt16LE(eocd + 6);
  var count = buffer.readUInt16LE(eocd + 10);
  var centralSize = buffer.readUInt32LE(eocd + 12);
  var centralOffset = buffer.readUInt32LE(eocd + 16);
  if (disk || centralDisk || count === 0xffff || centralOffset === 0xffffffff) {
    throw new Error('Multi-disk and ZIP64 JTV archives are not supported.');
  }
  if (count > (limits.maxEntries || 3000) || centralOffset + centralSize > eocd) {
    throw new Error('The JTV ZIP directory is invalid or too large.');
  }
  var entries = Object.create(null);
  var pos = centralOffset;
  var total = 0;
  for (var n = 0; n < count; n += 1) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('The JTV ZIP directory is damaged.');
    }
    var flags = buffer.readUInt16LE(pos + 8);
    var method = buffer.readUInt16LE(pos + 10);
    var compressedSize = buffer.readUInt32LE(pos + 20);
    var size = buffer.readUInt32LE(pos + 24);
    var nameLength = buffer.readUInt16LE(pos + 28);
    var extraLength = buffer.readUInt16LE(pos + 30);
    var commentLength = buffer.readUInt16LE(pos + 32);
    var localOffset = buffer.readUInt32LE(pos + 42);
    var nameBytes = buffer.slice(pos + 46, pos + 46 + nameLength);
    var name = decodeZipName(nameBytes, !!(flags & 0x800)).replace(/\\/g, '/');
    pos += 46 + nameLength + extraLength + commentLength;
    if (flags & 1) throw new Error('Encrypted JTV ZIP entries are not supported.');
    if (method !== 0 && method !== 8) throw new Error('Unsupported compression in JTV ZIP archive.');
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('A JTV ZIP entry has an invalid local header.');
    }
    var localNameLength = buffer.readUInt16LE(localOffset + 26);
    var localExtraLength = buffer.readUInt16LE(localOffset + 28);
    var dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) throw new Error('A JTV ZIP entry is truncated.');
    total += size;
    if (total > (limits.maxExpandedBytes || 80 * 1024 * 1024)) {
      throw new Error('The uncompressed JTV archive is too large.');
    }
    var compressed = buffer.slice(dataStart, dataStart + compressedSize);
    var data = method === 0 ? Buffer.from(compressed) : zlib.inflateRawSync(compressed);
    if (data.length !== size) throw new Error('A JTV ZIP entry has an invalid uncompressed size.');
    var base = name.split('/').pop();
    if (base) entries[base.toLowerCase()] = { name: base, data: data };
  }
  return entries;
}

function decodeTitle(bytes) {
  return decode(bytes, CP1251);
}

function parsePdt(data) {
  var headerA = Buffer.from('JTV 3.x TV Program Data\\n\\n\\n', 'binary');
  var headerB = Buffer.from('JTV 3.x TV Program Data\\xa0\\xa0\\xa0', 'binary');
  if (data.length < 26 || (!data.slice(0, 26).equals(headerA) && !data.slice(0, 26).equals(headerB))) {
    throw new Error('Invalid JTV PDT header.');
  }
  var titles = Object.create(null);
  var offset = 26;
  while (offset + 2 <= data.length) {
    var length = data.readUInt16LE(offset);
    if (offset + 2 + length > data.length) throw new Error('A JTV PDT title is truncated.');
    titles[offset] = decodeTitle(data.slice(offset + 2, offset + 2 + length)).replace(/\u0000/g, '').trim();
    offset += 2 + length;
  }
  return titles;
}

function filetimeToMillis(record) {
  var low = record.readUInt32LE(0);
  var high = record.readUInt32LE(4);
  var ticks = high * 4294967296 + low;
  return Math.floor(ticks / 10000) - 11644473600000;
}

function formatMoscowTime(ms) {
  var d = new Date(ms);
  function pad(v) { return v < 10 ? '0' + v : String(v); }
  return String(d.getUTCFullYear()) + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate())
    + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + ' +0300';
}

function parseNdx(data, titles) {
  if (data.length < 2) throw new Error('Invalid JTV NDX header.');
  var count = data.readUInt16LE(0);
  if (2 + count * 12 > data.length) throw new Error('The JTV NDX schedule is truncated.');
  var schedule = [];
  for (var i = 0; i < count; i += 1) {
    var offset = 2 + i * 12;
    var record = data.slice(offset, offset + 12);
    var titleOffset = record.readUInt16LE(10);
    if (titles[titleOffset] === undefined) continue;
    var start = filetimeToMillis(record.slice(2, 10));
    if (!isFinite(start)) continue;
    schedule.push({ start: start, title: titles[titleOffset] });
  }
  schedule.sort(function (a, b) { return a.start - b.start; });
  var unique = [];
  for (var j = 0; j < schedule.length; j += 1) {
    if (!unique.length || unique[unique.length - 1].start !== schedule[j].start) unique.push(schedule[j]);
  }
  return unique;
}

function convertJtvZip(buffer, options) {
  var entries = readZipEntries(buffer, options || {});
  var channels = [];
  var programmes = [];
  var names = Object.keys(entries);
  for (var i = 0; i < names.length; i += 1) {
    var entry = entries[names[i]];
    if (!/\\.pdt$/i.test(entry.name)) continue;
    var base = entry.name.slice(0, -4);
    var ndx = entries[(base + '.ndx').toLowerCase()];
    if (!ndx) continue;
    var titles = parsePdt(entry.data);
    var schedule = parseNdx(ndx.data, titles);
    if (!schedule.length) continue;
    var id = 'jtv-' + encodeURIComponent(base.toLowerCase());
    channels.push('<channel id="' + id + '"><display-name>' + xmlEscape(base) + '</display-name></channel>');
    for (var p = 0; p < schedule.length; p += 1) {
      var stop = p + 1 < schedule.length ? schedule[p + 1].start : schedule[p].start + 60 * 60 * 1000;
      if (stop <= schedule[p].start) continue;
      programmes.push('<programme channel="' + id + '" start="' + formatMoscowTime(schedule[p].start)
        + '" stop="' + formatMoscowTime(stop) + '"><title>' + xmlEscape(schedule[p].title)
        + '</title></programme>');
    }
  }
  if (!channels.length) throw new Error('No valid JTV channel pairs (.PDT/.NDX) were found in the ZIP archive.');
  return '<?xml version="1.0" encoding="UTF-8"?><tv>' + channels.join('') + programmes.join('') + '</tv>';
}

module.exports = {
  convertJtvZip: convertJtvZip,
  readZipEntries: readZipEntries,
  parsePdt: parsePdt,
  parseNdx: parseNdx,
};
