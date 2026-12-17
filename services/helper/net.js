/**
 * HTTP(S) helpers for the Prosper LG TV service. Runs in Node.js on the TV, not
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
var convertJtvZip = require('./jtv').convertJtvZip;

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
      // Keep the original IncomingMessage so callers can distinguish a clean
      // HTTP message end from a socket that closed halfway through a body.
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
    'User-Agent': opts.userAgent || 'ProsperLGTV (webOS)',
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
 * Downloads XMLTV, including a gzip-compressed XMLTV file.
 * Gzip is detected by its magic bytes, not by the URL extension.
 * The response is decompressed as a stream and sent in bounded text chunks.
 */
function fetchEpg(url, opts, onChunk, cb) {
  var maxBytes = opts.maxBytes || 80 * 1024 * 1024;
  var chunkChars = opts.chunkChars || 128 * 1024;
  var headers = {
    'User-Agent': opts.userAgent || 'ProsperLGTV (webOS)',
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
      // A readable can close without emitting 'end' (for example when the
      // server drops a connection). Treat that as a failed transfer, never as
      // a valid, shorter XML document.
      stream.on('close', function () {
        if (!ended && !finished) {
          finish(netError('network', 'The EPG stream closed before it was complete.'));
        }
      });
    }

    // IncomingMessage emits 'aborted' for an interrupted HTTP body. The
    // complete flag also catches a premature close on older Node/webOS builds.
    if (res.response && typeof res.response.on === 'function') {
      res.response.on('aborted', function () {
        finish(netError('network', 'The EPG response was interrupted.'));
      });
      res.response.on('close', function () {
        if (res.response.complete === false && !finished) {
          finish(netError('network', 'The EPG response closed before it was complete.'));
        }
      });
    }

    var prefix = [];
    var prefixLength = 0;

    function sendConvertedJtv(xml) {
      if (xml.length > maxBytes) {
        finish(netError('too-big', 'The converted JTV guide is too large.'));
        return;
      }
      var offset = 0;
      function sendNext() {
        if (finished) return;
        if (offset >= xml.length) {
          finish(null);
          return;
        }
        var chunk = xml.slice(offset, offset + chunkChars);
        offset += chunk.length;
        try {
          onChunk(chunk, function (error) {
            if (error) finish(error);
            else sendNext();
          });
        } catch (e) {
          finish(e);
        }
      }
      sendNext();
    }

    function readJtvArchive(first, sourceEnded) {
      var parts = [first];
      var total = first.length;
      var archiveEnded = !!sourceEnded;
      function append(data) {
        total += data.length;
        if (total > maxBytes) {
          finish(netError('too-big', 'The JTV ZIP archive is too large.'));
          return;
        }
        parts.push(data);
      }
      function convert() {
        if (finished) return;
        try {
          var xml = convertJtvZip(Buffer.concat(parts, total), { maxExpandedBytes: maxBytes });
          parts = [];
          sendConvertedJtv(xml);
        } catch (e) {
          finish(netError('format', e.message || 'The JTV archive could not be read.'));
        }
      }
      if (sourceEnded) {
        convert();
        return;
      }
      source.on('data', function (data) {
        if (finished) return;
        append(data);
      });
      source.on('end', function () {
        archiveEnded = true;
        convert();
      });
      source.on('error', function (e) {
        finish(netError('network', e.code || e.message));
      });
      source.on('close', function () {
        if (!archiveEnded && !finished) finish(netError('network', 'The JTV ZIP download closed before it was complete.'));
      });
      source.resume();
    }

    function startStream(first, sourceEnded) {
      if (finished || decided) return;
      decided = true;
      source.pause();

      // Teleguide publishes JTV as a ZIP containing paired .PDT/.NDX files.
      // Convert it to XMLTV here so the app can keep using its streaming parser
      // and the same IndexedDB/last-good generation logic.
      if (first.length >= 4 && first[0] === 0x50 && first[1] === 0x4b
        && (first[2] === 0x03 || first[2] === 0x05 || first[2] === 0x07)) {
        readJtvArchive(first, sourceEnded);
        return;
      }

      var pass = new PassThrough();
      var isGzip = first.length >= 2 && first[0] === 0x1f && first[1] === 0x8b;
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
      // Wait for four bytes so both gzip and ZIP signatures can be identified
      // even when a network packet splits the archive signature.
      if (prefixLength < 4) return;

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
    'User-Agent': opts.userAgent || 'ProsperLGTV (webOS)',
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
