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
// build049: tolerate late transport close notifications after response end.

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
  var stopAt = String(opts.stopAt || '').toLowerCase();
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
    var flush = function () {
      while (buffer.length >= chunkChars) {
        onChunk(buffer.slice(0, chunkChars));
        buffer = buffer.slice(chunkChars);
      }
      if (buffer) { onChunk(buffer); buffer = ''; }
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
      if (stopAt) {
        var markerIndex = buffer.toLowerCase().indexOf(stopAt);
        if (markerIndex >= 0) {
          buffer = buffer.slice(0, markerIndex);
          flush();
          finish(null);
          res.abort();
          return;
        }
      } else {
        while (buffer.length >= chunkChars) {
          onChunk(buffer.slice(0, chunkChars));
          buffer = buffer.slice(chunkChars);
        }
      }
    });
    res.stream.on('end', function () {
      if (finished) return;
      buffer += decoder.end();
      flush();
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

function extractZipXml(archive, maxBytes) {
  if (archive.length < 22) throw zipError('file is too short.');
  var min = Math.max(0, archive.length - 65557);
  var eocd = -1;
  for (var p = archive.length - 22; p >= min; p--) {
    if (archive.readUInt32LE(p) === 0x06054b50) {
      var candidateComment = archive.readUInt16LE(p + 20);
      if (p + 22 + candidateComment <= archive.length) { eocd = p; break; }
    }
  }
  if (eocd < 0 || eocd + 22 > archive.length) throw zipError('end record was not found.');
  var disk = archive.readUInt16LE(eocd + 4);
  var centralDisk = archive.readUInt16LE(eocd + 6);
  var diskEntries = archive.readUInt16LE(eocd + 8);
  var totalEntries = archive.readUInt16LE(eocd + 10);
  var centralSize = archive.readUInt32LE(eocd + 12);
  var centralOffset = archive.readUInt32LE(eocd + 16);
  var commentLength = archive.readUInt16LE(eocd + 20);
  if (disk || centralDisk || diskEntries !== totalEntries) throw zipError('multi-disk archives are not supported.');
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw zipError('ZIP64 archives are not supported.');
  }
  if (eocd + 22 + commentLength > archive.length
      || centralOffset + centralSize > eocd) throw zipError('central directory is truncated.');

  var cursor = centralOffset;
  var selected = null;
  var fallback = null;
  for (var i = 0; i < totalEntries; i++) {
    if (cursor + 46 > archive.length || archive.readUInt32LE(cursor) !== 0x02014b50) {
      throw zipError('central directory entry is damaged.');
    }
    var flags = archive.readUInt16LE(cursor + 8);
    var method = archive.readUInt16LE(cursor + 10);
    var crc = archive.readUInt32LE(cursor + 16);
    var compressedSize = archive.readUInt32LE(cursor + 20);
    var uncompressedSize = archive.readUInt32LE(cursor + 24);
    var nameLength = archive.readUInt16LE(cursor + 28);
    var extraLength = archive.readUInt16LE(cursor + 30);
    var entryCommentLength = archive.readUInt16LE(cursor + 32);
    var localOffset = archive.readUInt32LE(cursor + 42);
    var entryEnd = cursor + 46 + nameLength + extraLength + entryCommentLength;
    if (entryEnd > archive.length) throw zipError('central directory entry is truncated.');
    var name = archive.slice(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    var isDirectory = /\/$/.test(name);
    if (!isDirectory) {
      var candidate = {
        name: name, flags: flags, method: method, crc: crc,
        compressedSize: compressedSize, uncompressedSize: uncompressedSize,
        localOffset: localOffset
      };
      if (!fallback) fallback = candidate;
      if (/\.(xml|xmltv|jtv)$/i.test(name)) {
        selected = candidate;
        break;
      }
    }
    cursor = entryEnd;
  }
  var entry = selected || fallback;
  if (!entry) throw zipError('no file was found inside the archive.');
  if (entry.flags & 1) throw zipError('encrypted entries are not supported.');
  if (entry.compressedSize === 0xffffffff || entry.uncompressedSize === 0xffffffff
      || entry.localOffset === 0xffffffff) throw zipError('ZIP64 entries are not supported.');
  if (entry.uncompressedSize > maxBytes) throw netError('too-big', 'The EPG file is too large.');
  if (entry.localOffset + 30 > archive.length
      || archive.readUInt32LE(entry.localOffset) !== 0x04034b50) {
    throw zipError('local file header is damaged.');
  }
  var localNameLength = archive.readUInt16LE(entry.localOffset + 26);
  var localExtraLength = archive.readUInt16LE(entry.localOffset + 28);
  var dataStart = entry.localOffset + 30 + localNameLength + localExtraLength;
  var dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > archive.length) throw zipError('compressed file data is truncated.');
  var compressed = archive.slice(dataStart, dataEnd);
  var output;
  try {
    if (entry.method === 0) output = Buffer.from(compressed);
    else if (entry.method === 8) output = isFinite(maxBytes)
      ? zlib.inflateRawSync(compressed, { maxOutputLength: maxBytes })
      : zlib.inflateRawSync(compressed);
    else throw zipError('compression method ' + entry.method + ' is not supported.');
  } catch (e) {
    if (e && e.code === 'too-big') throw netError('too-big', 'The EPG file is too large.');
    if (e && e.code === 'http') throw e;
    throw zipError('the XML file could not be decompressed.');
  }
  if (output.length !== entry.uncompressedSize) throw zipError('uncompressed size does not match.');
  if (crc32(output) !== entry.crc) throw zipError('CRC check failed.');
  return output;
}

/**
 * Downloads XMLTV as plain XML, GZIP, or a ZIP containing XMLTV.
 * Compression is detected from magic bytes, not from the URL extension.
 * GZIP remains streamed; ZIP is integrity-checked before XML is delivered.
 */
function fetchEpg(url, opts, onChunk, cb) {
  var maxBytes = opts.maxBytes === 0 ? Infinity : (opts.maxBytes || 128 * 1024 * 1024);
  var maxArchiveBytes = opts.maxArchiveBytes === 0 ? Infinity : (opts.maxArchiveBytes || 32 * 1024 * 1024);
  var chunkChars = opts.chunkChars || 128 * 1024;
  var headers = {
    'User-Agent': opts.userAgent || 'Respos (webOS)',
    'Accept': '*/*',
    'Accept-Encoding': 'gzip, deflate',
  };

  open(url, headers, opts.timeoutMs || 120000, function (err, res) {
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
      // On older webOS/Node builds, "aborted"/"close" may arrive after the
      // response body has already emitted "end". Do not turn a completed
      // response into a download failure while downstream file writes drain.
      var responseEnded = false;
      rawResponse.on('end', function () {
        responseEnded = true;
      });
      rawResponse.on('aborted', function () {
        if (!responseEnded && !rawResponse.complete) {
          finish(netError('network', 'The EPG connection was interrupted before the response ended.'));
        }
      });
      rawResponse.on('close', function () {
        if (!responseEnded && !rawResponse.complete) {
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
        if (first.length > maxArchiveBytes) {
          finish(netError('too-big', 'The EPG ZIP archive exceeds the 32 MB limit.'));
          return;
        }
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
            if (zipBytes > maxArchiveBytes) {
              finish(netError('too-big', 'The EPG ZIP archive exceeds the 32 MB limit.'));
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
