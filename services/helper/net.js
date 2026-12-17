/**
 * HTTP(S) helpers for the Respos service. Runs in Node.js on the TV, not
 * in the web app.
 *
 * Written for old Node versions (webOS 4 ships Node 8): callbacks, no fetch,
 * no async/await, no optional chaining.
 *
 * Nothing here is written to disk: downloads are kept in memory and handed
 * to the web app, which stores the parsed result in its own bounded cache.
 */
'use strict';

var http = require('http');
var https = require('https');
var urlLib = require('url');
var zlib = require('zlib');

/** Maximum redirects followed for one request. */
var MAX_REDIRECTS = 5;

/**
 * Error with a code the web app understands: 'http', 'network', 'timeout',
 * 'too-big', 'params'.
 */
function netError(code, message, status) {
  var err = new Error(message);
  err.code = code;
  err.status = status || 0;
  return err;
}

/**
 * Opens a GET request, following redirects, and calls back with the
 * response stream (already decompressed) once headers arrive.
 * @param {string} url
 * @param {Object} headers
 * @param {number} timeoutMs  applies to connecting and to each pause in data
 * @param {function(Error|null, Object=)} cb  cb(null, {status, headers, stream, url, abort})
 * @param {number} [redirects]
 */
function open(url, headers, timeoutMs, cb, redirects) {
  var u;
  try {
    u = urlLib.parse(url);
  } catch (e) {
    cb(netError('params', 'That address is not valid.'));
    return;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    cb(netError('params', 'Only http and https addresses are supported.'));
    return;
  }
  var lib = u.protocol === 'https:' ? https : http;
  var done = false;
  var req = lib.request({
    method: 'GET',
    hostname: u.hostname,
    port: u.port,
    path: u.path,
    headers: headers,
    // Many IPTV servers use self-signed or expired certificates; this only
    // reads public data, never sends credentials.
    rejectUnauthorized: false,
  }, function (res) {
    if (done) return;
    var status = res.statusCode;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if ((redirects || 0) >= MAX_REDIRECTS) {
        done = true;
        cb(netError('http', 'Too many redirects.', status));
        return;
      }
      done = true;
      open(urlLib.resolve(url, res.headers.location), headers, timeoutMs, cb, (redirects || 0) + 1);
      return;
    }
    var stream = res;
    var enc = (res.headers['content-encoding'] || '').toLowerCase();
    if (enc === 'gzip' || enc === 'deflate') {
      stream = res.pipe(enc === 'gzip' ? zlib.createGunzip() : zlib.createInflate());
    }
    done = true;
    cb(null, {
      status: status,
      headers: res.headers,
      stream: stream,
      response: res,
      url: url,
      abort: function () { req.abort(); },
    });
  });
  req.on('error', function (err) {
    if (done) return;
    done = true;
    cb(netError('network', err.code || err.message));
  });
  req.setTimeout(timeoutMs, function () {
    req.abort();
    if (done) return;
    done = true;
    cb(netError('timeout', 'The server took too long to answer.'));
  });
  req.end();
}

/**
 * Downloads a text file and calls `onChunk(text)` with pieces of at most
 * `chunkChars` characters, then `cb(null)` when finished.
 * @param {string} url
 * @param {{userAgent?: string, maxBytes?: number, chunkChars?: number}} opts
 * @param {function(string)} onChunk
 * @param {function(Error|null)} cb
 */
function fetchText(url, opts, onChunk, cb) {
  var maxBytes = opts.maxBytes || 40 * 1024 * 1024;
  var chunkChars = opts.chunkChars || 256 * 1024;
  var headers = {
    'User-Agent': opts.userAgent || 'Respos (webOS)',
    'Accept': '*/*',
    'Accept-Encoding': 'gzip, deflate',
  };
  open(url, headers, 30000, function (err, res) {
    if (err) {
      cb(err);
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      res.stream.resume();
      cb(netError('http', 'HTTP ' + res.status, res.status));
      return;
    }
    var StringDecoder = require('string_decoder').StringDecoder;
    var decoder = new StringDecoder('utf8');
    var bytes = 0;
    var buffer = '';
    var finished = false;
    var finish = function (e) {
      if (finished) return;
      finished = true;
      cb(e || null);
    };
    res.stream.on('data', function (data) {
      if (finished) return;
      bytes += data.length;
      if (bytes > maxBytes) {
        res.abort();
        finish(netError('too-big', 'The file is too large.'));
        return;
      }
      buffer += decoder.write(data);
      while (buffer.length >= chunkChars) {
        onChunk(buffer.slice(0, chunkChars));
        buffer = buffer.slice(chunkChars);
      }
    });
    res.stream.on('end', function () {
      if (finished) return;
      buffer += decoder.end();
      if (buffer) onChunk(buffer);
      finish(null);
    });
    res.stream.on('error', function (e) {
      finish(netError('network', e.code || e.message));
    });
  });
}


/**
 * Extracts the first XMLTV-like file from a ZIP archive.
 *
 * This deliberately supports the ZIP subset used by public TV guides:
 * single-disk archives, stored entries and raw-DEFLATE entries. ZIP64 and
 * encrypted entries are rejected with a useful error instead of being fed
 * to the XML parser as binary garbage.
 */
function zipError(message) {
  return netError('archive', 'Invalid EPG ZIP archive: ' + message);
}

var crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = [];
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  var crc = 0xffffffff;
  for (var i = 0; i < buffer.length; i++) {
    crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeCodepage(buffer, codepage) {
  if (codepage === 'utf8') return buffer.toString('utf8');
  var cp1251 = '\u0402\u0403\u201A\u0453\u201E\u2026\u2020\u2021\u20AC\u2030\u0409\u2039\u040A\u040C\u040B\u040F\u0452\u2018\u2019\u201C\u201D\u2022\u2013\u2014\uFFFD\u2122\u0459\u203A\u045A\u045C\u045B\u045F';
  var cp866 = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюяЁёЄєЇїЎў°∙·√№¤■ ';
  var out = '';
  for (var i = 0; i < buffer.length; i++) {
    var b = buffer[i];
    if (b < 128) out += String.fromCharCode(b);
    else if (codepage === 'cp1251') {
      var cp1251Tail = '\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕї';
      if (b < 160) out += cp1251.charAt(b - 128) || String.fromCharCode(b);
      else if (b < 192) out += cp1251Tail.charAt(b - 160) || String.fromCharCode(b);
      else out += String.fromCharCode(0x0410 + b - 192);
    } else {
      if (b < 0xA0) out += String.fromCharCode(0x0410 + b - 0x80);
      else if (b < 0xB0) out += String.fromCharCode(0x0420 + b - 0xA0);
      else if (b < 0xE0) out += '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌'.charAt(b - 0xB0) || ' ';
      else if (b < 0xF0) out += String.fromCharCode(0x0440 + b - 0xE0);
      else out += ['Ё','ё','Є','є','Ї','ї','Ў','ў'][b - 0xF0] || String.fromCharCode(b);
    }
  }
  return out;
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function extractZipXml(archive, maxBytes) {
  if (archive.length < 22) throw zipError('file is too short.');
  var min = Math.max(0, archive.length - 65557);
  var eocd = -1;
  for (var p = archive.length - 22; p >= min; p--) {
    if (archive.readUInt32LE(p) === 0x06054b50) {
      var comment = archive.readUInt16LE(p + 20);
      if (p + 22 + comment <= archive.length) { eocd = p; break; }
    }
  }
  if (eocd < 0) throw zipError('end record was not found.');
  var disk = archive.readUInt16LE(eocd + 4);
  var centralDisk = archive.readUInt16LE(eocd + 6);
  var diskEntries = archive.readUInt16LE(eocd + 8);
  var totalEntries = archive.readUInt16LE(eocd + 10);
  var centralSize = archive.readUInt32LE(eocd + 12);
  var centralOffset = archive.readUInt32LE(eocd + 16);
  var commentLength = archive.readUInt16LE(eocd + 20);
  if (disk || centralDisk || diskEntries !== totalEntries) throw zipError('multi-disk archives are not supported.');
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw zipError('ZIP64 archives are not supported.');
  if (eocd + 22 + commentLength > archive.length || centralOffset + centralSize > eocd) throw zipError('central directory is truncated.');

  function unpack(entry) {
    if (entry.flags & 1) throw zipError('encrypted entries are not supported.');
    if (entry.compressedSize === 0xffffffff || entry.uncompressedSize === 0xffffffff || entry.localOffset === 0xffffffff) throw zipError('ZIP64 entries are not supported.');
    if (entry.uncompressedSize > maxBytes) throw netError('too-big', 'The EPG file is too large.');
    var off = entry.localOffset;
    if (off + 30 > archive.length || archive.readUInt32LE(off) !== 0x04034b50) throw zipError('local file header is damaged.');
    var dataStart = off + 30 + archive.readUInt16LE(off + 26) + archive.readUInt16LE(off + 28);
    var dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > archive.length) throw zipError('compressed file data is truncated.');
    var compressed = archive.slice(dataStart, dataEnd);
    var output;
    try {
      if (entry.method === 0) output = Buffer.from(compressed);
      else if (entry.method === 8) output = zlib.inflateRawSync(compressed);
      else throw zipError('compression method ' + entry.method + ' is not supported.');
    } catch (e) {
      if (e && e.code === 'too-big') throw netError('too-big', 'The EPG file is too large.');
      throw zipError('an archive entry could not be decompressed.');
    }
    if (output.length !== entry.uncompressedSize) throw zipError('uncompressed size does not match.');
    if (crc32(output) !== entry.crc) throw zipError('CRC check failed.');
    return output;
  }

  var cursor = centralOffset;
  var entries = [];
  var xmlEntry = null;
  var fallbackEntry = null;
  for (var i = 0; i < totalEntries; i++) {
    if (cursor + 46 > archive.length || archive.readUInt32LE(cursor) !== 0x02014b50) throw zipError('central directory entry is damaged.');
    var flags = archive.readUInt16LE(cursor + 8);
    var method = archive.readUInt16LE(cursor + 10);
    var crc = archive.readUInt32LE(cursor + 16);
    var compressedSize = archive.readUInt32LE(cursor + 20);
    var uncompressedSize = archive.readUInt32LE(cursor + 24);
    var nameLength = archive.readUInt16LE(cursor + 28);
    var extraLength = archive.readUInt16LE(cursor + 30);
    var commentLen = archive.readUInt16LE(cursor + 32);
    var localOffset = archive.readUInt32LE(cursor + 42);
    var entryEnd = cursor + 46 + nameLength + extraLength + commentLen;
    if (entryEnd > archive.length) throw zipError('central directory entry is truncated.');
    var nameBytes = archive.slice(cursor + 46, cursor + 46 + nameLength);
    var name = nameBytes.toString('binary');
    cursor = entryEnd;
    if (/\/$/.test(name)) continue;
    var entry = { name: name, nameBytes: nameBytes, flags: flags, method: method, crc: crc,
      compressedSize: compressedSize, uncompressedSize: uncompressedSize, localOffset: localOffset };
    if (!fallbackEntry) fallbackEntry = entry;
    if (/\.(xml|xmltv|jtv)$/i.test(name)) {
      if (!xmlEntry) xmlEntry = entry;
    } else if (/\.(pdt|ndx)$/i.test(name)) entries.push(entry);
  }
  if (xmlEntry) return unpack(xmlEntry);
  if (!entries.length && fallbackEntry) return unpack(fallbackEntry);
  if (!entries.length) throw zipError('no XMLTV or JTV files were found.');

  var byName = Object.create(null);
  entries.forEach(function (entry) { byName[entry.name.toLowerCase()] = entry; });
  var channelsXml = '';
  var programmesXml = '';
  var channelNumber = 0;
  entries.forEach(function (entry) {
    if (!/\.pdt$/i.test(entry.name)) return;
    var base = entry.name.replace(/\.pdt$/i, '');
    var ndxEntry = byName[(base + '.ndx').toLowerCase()];
    if (!ndxEntry) return;
    var pdt = unpack(entry);
    var ndx = unpack(ndxEntry);
    var header = pdt.slice(0, 26).toString('binary');
    if (header !== 'JTV 3.x TV Program Data\n\n\n' && header !== 'JTV 3.x TV Program Data\xa0\xa0\xa0') return;
    if (ndx.length < 2) return;
    var count = ndx.readUInt16LE(0);
    if (count > 200000 || ndx.length < 2 + count * 12) throw zipError('JTV index is truncated.');
    if (pdt.length > maxBytes || programmesXml.length > maxBytes) throw netError('too-big', 'The EPG file is too large.');
    channelNumber++;
    var nameBytes = entry.nameBytes.slice(0, Math.max(0, entry.nameBytes.length - 4));
    var channelName = decodeCodepage(nameBytes, (entry.flags & 0x800) ? 'utf8' : 'cp866').replace(/[_\.]+/g, ' ').trim();
    if (!channelName) channelName = 'Канал ' + channelNumber;
    channelsXml += '<channel id="' + channelNumber + '"><display-name>' + xmlEscape(channelName) + '</display-name></channel>';
    var rows = [];
    for (var n = 0; n < count; n++) {
      var pos = 2 + n * 12;
      var low = ndx.readUInt32LE(pos + 2);
      var high = ndx.readUInt32LE(pos + 6);
      var ticks = high * 4294967296 + low;
      var startMs = Math.round(ticks / 10000 - 11644473600000);
      var titleOffset = ndx.readUInt16LE(pos + 10);
      if (titleOffset < 26 || titleOffset + 2 > pdt.length) continue;
      var titleLength = pdt.readUInt16LE(titleOffset);
      if (titleOffset + 2 + titleLength > pdt.length) continue;
      var title = decodeCodepage(pdt.slice(titleOffset + 2, titleOffset + 2 + titleLength), 'cp1251').trim();
      if (!title || !isFinite(startMs)) continue;
      rows.push({ start: startMs, title: title });
    }
    rows.sort(function (a, b) { return a.start - b.start; });
    rows.forEach(function (row, index) {
      var stopMs = index + 1 < rows.length ? rows[index + 1].start : row.start + 60 * 60 * 1000;
      if (stopMs <= row.start) return;
      function stamp(ms) {
        var d = new Date(ms);
        return d.getUTCFullYear().toString().padStart(4, '0')
          + String(d.getUTCMonth() + 1).padStart(2, '0')
          + String(d.getUTCDate()).padStart(2, '0')
          + String(d.getUTCHours()).padStart(2, '0')
          + String(d.getUTCMinutes()).padStart(2, '0')
          + String(d.getUTCSeconds()).padStart(2, '0') + ' +0300';
      }
      programmesXml += '<programme channel="' + channelNumber + '" start="' + stamp(row.start)
        + '" stop="' + stamp(stopMs) + '"><title>' + xmlEscape(row.title) + '</title></programme>';
    });
  });
  if (!channelNumber) throw zipError('no valid JTV channel pairs (.PDT/.NDX) were found.');
  var xml = '<?xml version="1.0" encoding="UTF-8"?><tv>' + channelsXml + programmesXml + '</tv>';
  if (Buffer.byteLength(xml, 'utf8') > maxBytes) throw netError('too-big', 'The converted JTV guide is too large.');
  return Buffer.from(xml, 'utf8');
}

/**
 * Downloads XMLTV as plain XML, GZIP, or a ZIP containing XMLTV.
 * Compression is detected from magic bytes, not from the URL extension.
 * GZIP remains streamed; ZIP is integrity-checked before XML is delivered.
 */
function fetchEpg(url, opts, onChunk, cb) {
  var maxBytes = opts.maxBytes || 80 * 1024 * 1024;
  var chunkChars = opts.chunkChars || 128 * 1024;
  var headers = {
    'User-Agent': opts.userAgent || 'Respos (webOS)',
    'Accept': '*/*',
    'Accept-Encoding': 'gzip, deflate',
  };

  open(url, headers, 30000, function (err, res) {
    if (err) {
      cb(err);
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      res.stream.resume();
      cb(netError('http', 'HTTP ' + res.status, res.status));
      return;
    }

    // A response can close without emitting a useful stream error. Do not
    // report a truncated XMLTV as a parser error: detect an incomplete HTTP
    // message at the transport boundary first.
    var rawResponse = res.response;
    if (rawResponse) {
      rawResponse.on('aborted', function () {
        finish(netError('network', 'The EPG connection was interrupted.'));
      });
      rawResponse.on('close', function () {
        if (!rawResponse.complete) {
          finish(netError('network', 'The EPG connection closed before the file was fully received.'));
        }
      });
    }

    var PassThrough = require('stream').PassThrough;
    var StringDecoder = require('string_decoder').StringDecoder;
    var source = res.stream;
    var decided = false;
    var finished = false;
    var outputBytes = 0;
    var buffer = '';
    var decoder = new StringDecoder('utf8');

    function finish(error) {
      if (finished) return;
      finished = true;
      if (error) res.abort();
      cb(error || null);
    }

    function consume(stream) {
      var ended = false;
      var waiting = false;

      function drain() {
        if (finished || waiting) return;
        if (buffer.length >= chunkChars || (ended && buffer.length)) {
          var chunk = buffer.slice(0, chunkChars);
          buffer = buffer.slice(chunk.length);
          waiting = true;
          stream.pause();
          var resumed = false;
          function resume(error) {
            if (resumed || finished) return;
            resumed = true;
            if (error) {
              finish(error);
              return;
            }
            waiting = false;
            drain();
            if (!waiting && !finished) stream.resume();
          }
          try {
            onChunk(chunk, resume);
          } catch (e) {
            finish(e);
          }
          return;
        }
        if (ended && !buffer.length) finish(null);
      }

      stream.on('data', function (data) {
        if (finished) return;
        outputBytes += data.length;
        if (outputBytes > maxBytes) {
          finish(netError('too-big', 'The EPG file is too large.'));
          return;
        }
        buffer += decoder.write(data);
        drain();
      });
      stream.on('end', function () {
        if (finished) return;
        buffer += decoder.end();
        ended = true;
        drain();
      });
      stream.on('error', function (e) {
        finish(netError('network', e.code || e.message));
      });
    }

    var prefix = [];
    var prefixLength = 0;

    function startStream(first, sourceEnded) {
      if (finished || decided) return;
      decided = true;
      source.pause();

      var isGzip = first.length >= 2 && first[0] === 0x1f && first[1] === 0x8b;
      var isZip = first.length >= 4 && first[0] === 0x50 && first[1] === 0x4b
        && (first[2] === 0x03 || first[2] === 0x05 || first[2] === 0x07);
      var pass = new PassThrough();

      if (isZip) {
        var zipParts = [first];
        var zipBytes = first.length;
        function finishZip(error) {
          if (finished) return;
          if (error) { finish(error); return; }
          var xml;
          try {
            xml = extractZipXml(Buffer.concat(zipParts, zipBytes), maxBytes);
          } catch (e) {
            finish(e);
            return;
          }
          zipParts = [];
          consume(pass);
          pass.end(xml);
        }
        if (sourceEnded) {
          finishZip(null);
        } else {
          source.on('data', function (data) {
            if (finished) return;
            zipBytes += data.length;
            if (zipBytes > maxBytes) {
              finish(netError('too-big', 'The EPG ZIP archive is too large.'));
              return;
            }
            zipParts.push(data);
          });
          source.on('end', function () { finishZip(null); });
          source.on('error', function (e) {
            finish(netError('network', e.code || e.message));
          });
          source.resume();
        }
        return;
      }

      var output = isGzip ? pass.pipe(zlib.createGunzip()) : pass;
      consume(output);
      pass.write(first);
      if (sourceEnded) pass.end();
      else source.pipe(pass);
    }

    function inspectPrefix(data) {
      if (finished || decided) return;
      prefix.push(data);
      prefixLength += data.length;
      if (prefixLength < 2) return;

      source.pause();
      source.removeListener('data', inspectPrefix);
      startStream(Buffer.concat(prefix, prefixLength), false);
      prefix = [];
    }

    source.on('data', inspectPrefix);

    source.on('end', function () {
      if (finished || decided) return;
      source.removeListener('data', inspectPrefix);
      if (!prefixLength) {
        finish(netError('http', 'The server sent an empty file.'));
        return;
      }
      startStream(Buffer.concat(prefix, prefixLength), true);
      prefix = [];
    });

    source.on('error', function (e) {
      finish(netError('network', e.code || e.message));
    });
  });
}

/**
 * Looks at what a stream address returns, to explain a playback failure.
 * Reads at most 64 KB.
 * @param {string} url
 * @param {{userAgent?: string}} opts
 * @param {function(Error|null, Object=)} cb  result: {status, type, drm, html, finalUrl}
 */
function probe(url, opts, cb) {
  var headers = {
    'User-Agent': opts.userAgent || 'Respos (webOS)',
    'Accept': '*/*',
  };
  open(url, headers, 15000, function (err, res) {
    if (err) {
      cb(err);
      return;
    }
    var type = String(res.headers['content-type'] || '');
    var chunks = [];
    var size = 0;
    var ended = false;
    var end = function () {
      if (ended) return;
      ended = true;
      res.abort();
      var head = Buffer.concat(chunks).toString('utf8');
      cb(null, {
        status: res.status,
        type: type,
        finalUrl: res.url,
        html: /text\/html/i.test(type) || /^\s*<(!doctype|html)/i.test(head),
        // HLS key formats used by DRM systems (FairPlay, Widevine, PlayReady)
        // or SAMPLE-AES; plain AES-128 is fine for the TV's player.
        drm: /#EXT-X-(SESSION-)?KEY:[^\n]*(SAMPLE-AES|KEYFORMAT="(com\.apple|urn:uuid))/i.test(head),
      });
    };
    res.stream.on('data', function (d) {
      chunks.push(d);
      size += d.length;
      if (size >= 64 * 1024) end();
    });
    res.stream.on('end', end);
    res.stream.on('error', end);
    // Live MPEG-TS never ends: stop after a short look.
    setTimeout(end, 4000);
  });
}

module.exports = {
  fetchText: fetchText,
  fetchEpg: fetchEpg,
  probe: probe,
};
