/**
 * webOS JS service: network helper and phone setup server.
 *
 * The phone setup server is started only while the TV app's setup panel is
 * open. It binds to the LAN, uses a random per-session token and queues
 * changes for the app to validate and apply through the existing data stores.
 */
'use strict';

var Service = require('webos-service');
var pkg = require('./package.json');
var net = require('./net');
var lan = require('./lan');

var service = new Service(pkg.name);

/** Sends an error response in the shape the web app expects. */
function fail(message, err) {
  message.respond({
    returnValue: false,
    errorCode: err.code || 'error',
    errorText: err.message || String(err),
    status: err.status || 0,
  });
}

service.register('fetchText', function (message) {
  var p = message.payload || {};
  if (!p.url) {
    message.respond({ returnValue: false, errorCode: 'params', errorText: 'An address is required.' });
    return;
  }
  var seq = 0;
  net.fetchText(p.url, { maxBytes: p.maxBytes, stopAt: p.stopAt }, function (chunk) {
    seq += 1;
    message.respond({ returnValue: true, chunk: chunk, seq: seq });
  }, function (err) {
    if (err) {
      fail(message, err);
      return;
    }
    seq += 1;
    message.respond({ returnValue: true, done: true, seq: seq });
  });
});


/*
 * EPG file store. JS services are the only layer that can access the TV
 * filesystem; the web app talks to these methods over Luna. Keep all paths
 * below /tmp/respos-temp and derive directory/file names from SHA-1 hashes.
 */
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var EPG_ROOT = '/tmp/respos-temp/epg';

/* General application state store. Every persisted runtime record is kept
 * under /tmp/respos-temp/app-data; it is intentionally cleared on reboot. */
var APP_DATA_ROOT = '/tmp/respos-temp/app-data';
function appDataFile(key) {
  if (!key) throw new Error('Runtime data key is required.');
  return path.join(APP_DATA_ROOT, epgKey(key) + '.json');
}
service.register('runtimeDataRead', function (message) {
  var file;
  try { file = appDataFile(message.payload && message.payload.key); }
  catch (err) { respondEpgError(message, err); return; }
  fs.readFile(file, 'utf8', function (err, value) {
    if (err && err.code === 'ENOENT') { message.respond({ returnValue: true, value: null }); return; }
    if (err) { respondEpgError(message, err); return; }
    message.respond({ returnValue: true, value: value });
  });
});
service.register('runtimeDataWrite', function (message) {
  var p = message.payload || {};
  var file, temp;
  try { file = appDataFile(p.key); temp = file + '.tmp'; }
  catch (err) { respondEpgError(message, err); return; }
  ensureDirectory(APP_DATA_ROOT, function (mkdirErr) {
    if (mkdirErr) { respondEpgError(message, mkdirErr); return; }
    fs.writeFile(temp, String(p.value === undefined ? '' : p.value), 'utf8', function (writeErr) {
      if (writeErr) { respondEpgError(message, writeErr); return; }
      fs.rename(temp, file, function (renameErr) {
        if (renameErr) { respondEpgError(message, renameErr); return; }
        message.respond({ returnValue: true });
      });
    });
  });
});
service.register('runtimeDataDelete', function (message) {
  var file;
  try { file = appDataFile(message.payload && message.payload.key); }
  catch (err) { respondEpgError(message, err); return; }
  fs.unlink(file, function (err) {
    if (err && err.code !== 'ENOENT') { respondEpgError(message, err); return; }
    message.respond({ returnValue: true });
  });
});

/*
 * Persistent playlist registry: exactly one JSON file outside /tmp.
 * The parsed channel catalogue, EPG and logo cache remain volatile.
 */
var PLAYLIST_STORE_DIR = '/media/internal/respos';
var PLAYLIST_STORE_FILE = path.join(PLAYLIST_STORE_DIR, 'playlists.json');
var PLAYLIST_STORE_MAX_BYTES = 1024 * 1024;

service.register('playlistStoreRead', function (message) {
  fs.readFile(PLAYLIST_STORE_FILE, 'utf8', function (err, value) {
    if (err && err.code === 'ENOENT') { message.respond({ returnValue: true, value: null }); return; }
    if (err) { message.respond({ returnValue: false, errorCode: err.code || 'playlist-read', errorText: 'Не удалось прочитать постоянный файл плейлистов: ' + err.message }); return; }
    try {
      var parsed = JSON.parse(value);
      if (!parsed || !Array.isArray(parsed.list) || typeof parsed.active !== 'string') throw new Error('Неверная структура JSON плейлистов.');
    } catch (parseErr) {
      message.respond({ returnValue: false, errorCode: 'playlist-json', errorText: 'Файл плейлистов повреждён: ' + parseErr.message });
      return;
    }
    message.respond({ returnValue: true, value: value });
  });
});

service.register('playlistStoreWrite', function (message) {
  var value = String(message.payload && message.payload.value || '');
  var parsed;
  if (!value || Buffer.byteLength(value, 'utf8') > PLAYLIST_STORE_MAX_BYTES) {
    message.respond({ returnValue: false, errorCode: 'playlist-size', errorText: 'Размер JSON плейлистов недопустим.' });
    return;
  }
  try {
    parsed = JSON.parse(value);
    if (!parsed || !Array.isArray(parsed.list) || typeof parsed.active !== 'string' || parsed.list.length > 1000) {
      throw new Error('Неверная структура списка плейлистов.');
    }
    parsed.list.forEach(function (item) {
      if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.url !== 'string' || item.kind !== 'm3u') {
        throw new Error('Некорректная запись плейлиста.');
      }
    });
  } catch (validationErr) {
    message.respond({ returnValue: false, errorCode: 'playlist-json', errorText: 'Не удалось проверить JSON плейлистов: ' + validationErr.message });
    return;
  }
  ensureDirectory(PLAYLIST_STORE_DIR, function (dirErr) {
    if (dirErr) {
      message.respond({ returnValue: false, errorCode: dirErr.code || 'playlist-directory', errorText: 'Нет доступа к постоянной папке /media/internal/respos: ' + dirErr.message });
      return;
    }
    var temp = PLAYLIST_STORE_FILE + '.tmp';
    fs.writeFile(temp, value, { encoding: 'utf8', mode: 384 }, function (writeErr) {
      if (writeErr) {
        message.respond({ returnValue: false, errorCode: writeErr.code || 'playlist-write', errorText: 'Не удалось записать постоянный JSON плейлистов: ' + writeErr.message });
        return;
      }
      fs.rename(temp, PLAYLIST_STORE_FILE, function (renameErr) {
        if (renameErr) {
          fs.unlink(temp, function () {});
          message.respond({ returnValue: false, errorCode: renameErr.code || 'playlist-rename', errorText: 'Не удалось заменить JSON-файл плейлистов: ' + renameErr.message });
          return;
        }
        message.respond({ returnValue: true, bytes: Buffer.byteLength(value, 'utf8'), path: PLAYLIST_STORE_FILE });
      });
    });
  });
});

service.register('playlistStoreDelete', function (message) {
  fs.unlink(PLAYLIST_STORE_FILE, function (err) {
    if (err && err.code !== 'ENOENT') {
      message.respond({ returnValue: false, errorCode: err.code || 'playlist-delete', errorText: 'Не удалось удалить постоянный JSON плейлистов: ' + err.message });
      return;
    }
    message.respond({ returnValue: true });
  });
});

var EPG_PW_CACHE_ROOT = '/tmp/respos-temp/epg-api';

function epgKey(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex');
}
function epgSourceDir(sourceId) {
  if (!sourceId) throw new Error('EPG source ID is required.');
  return path.join(EPG_ROOT, epgKey(sourceId));
}
function epgGenerationDir(sourceId, generation) {
  if (!generation) throw new Error('EPG generation is required.');
  return path.join(epgSourceDir(sourceId), epgKey(generation));
}
function epgPwCacheFile(id) {
  if (!id) throw new Error('EPG cache key is required.');
  return path.join(EPG_PW_CACHE_ROOT, epgKey(id) + '.json');
}
service.register('epgPwCacheRead', function (message) {
  var file;
  try { file = epgPwCacheFile(message.payload && message.payload.id); }
  catch (err) { respondEpgError(message, err); return; }
  fs.readFile(file, 'utf8', function (err, text) {
    if (err && err.code === 'ENOENT') { message.respond({ returnValue: true, record: null }); return; }
    if (err) { respondEpgError(message, err); return; }
    try { message.respond({ returnValue: true, record: JSON.parse(text) }); }
    catch (parseErr) { respondEpgError(message, parseErr); }
  });
});
service.register('epgPwCacheWrite', function (message) {
  var record = message.payload && message.payload.record;
  if (!record || !record.id || !Array.isArray(record.programmes)) {
    message.respond({ returnValue: false, errorCode: 'params', errorText: 'Invalid epg.pw cache record.' });
    return;
  }
  var file, temp;
  try { file = epgPwCacheFile(record.id); temp = file + '.tmp'; }
  catch (err) { respondEpgError(message, err); return; }
  ensureDirectory(EPG_PW_CACHE_ROOT, function (mkdirErr) {
    if (mkdirErr) { respondEpgError(message, mkdirErr); return; }
    fs.writeFile(temp, JSON.stringify(record), 'utf8', function (writeErr) {
      if (writeErr) { respondEpgError(message, writeErr); return; }
      fs.rename(temp, file, function (renameErr) {
        if (renameErr) { respondEpgError(message, renameErr); return; }
        message.respond({ returnValue: true });
      });
    });
  });
});

function ensureDirectory(dir, callback) {
  fs.mkdir(dir, function (err) {
    if (!err || err.code === 'EEXIST') { callback(null); return; }
    if (err.code !== 'ENOENT') { callback(err); return; }
    ensureDirectory(path.dirname(dir), function (parentErr) {
      if (parentErr) { callback(parentErr); return; }
      fs.mkdir(dir, function (mkdirErr) {
        callback(!mkdirErr || mkdirErr.code === 'EEXIST' ? null : mkdirErr);
      });
    });
  });
}
function removeTree(target, callback) {
  fs.lstat(target, function (statErr, stat) {
    if (statErr) { callback(statErr.code === 'ENOENT' ? null : statErr); return; }
    if (!stat.isDirectory()) {
      fs.unlink(target, function (unlinkErr) {
        callback(unlinkErr && unlinkErr.code !== 'ENOENT' ? unlinkErr : null);
      });
      return;
    }
    fs.readdir(target, function (readErr, names) {
      if (readErr) { callback(readErr); return; }
      var index = 0;
      function next(err) {
        if (err) { callback(err); return; }
        if (index >= names.length) {
          fs.rmdir(target, function (rmdirErr) {
            callback(rmdirErr && rmdirErr.code !== 'ENOENT' ? rmdirErr : null);
          });
          return;
        }
        var child = path.join(target, names[index++]);
        removeTree(child, next);
      }
      next(null);
    });
  });
}
function appendEpgLines(file, records, callback) {
  if (!records.length) { callback(null); return; }
  var text = records.map(function (record) { return JSON.stringify(record); }).join('\n') + '\n';
  fs.appendFile(file, text, 'utf8', callback);
}
function readEpgLines(file, callback) {
  fs.readFile(file, 'utf8', function (err, text) {
    if (err && err.code === 'ENOENT') { callback(null, []); return; }
    if (err) { callback(err); return; }
    var rows = [];
    var lines = String(text || '').split('\n');
    for (var i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      try { rows.push(JSON.parse(lines[i])); } catch (parseErr) {
        callback(new Error('Stored EPG file is damaged: ' + parseErr.message));
        return;
      }
    }
    callback(null, rows);
  });
}
function respondEpgError(message, err) {
  message.respond({
    returnValue: false,
    errorCode: err && err.code ? err.code : 'epg-storage',
    errorText: 'EPG file storage: ' + (err && err.message ? err.message : String(err))
  });
}

service.register('epgBegin', function (message) {
  var p = message.payload || {};
  var sourceDir, generationDir, keepDir;
  try {
    sourceDir = epgSourceDir(p.sourceId);
    generationDir = epgGenerationDir(p.sourceId, p.generation);
    keepDir = p.keepGeneration ? epgGenerationDir(p.sourceId, p.keepGeneration) : '';
  } catch (e) { respondEpgError(message, e); return; }
  ensureDirectory(sourceDir, function (mkdirErr) {
    if (mkdirErr) { respondEpgError(message, mkdirErr); return; }
    fs.readdir(sourceDir, function (readErr, names) {
      if (readErr) { respondEpgError(message, readErr); return; }
      var index = 0;
      function cleanNext(err) {
        if (err) { respondEpgError(message, err); return; }
        if (index >= names.length) {
          ensureDirectory(path.join(generationDir, 'programmes'), function (dirErr) {
            if (dirErr) { delete activeEpgImports[importKey]; respondEpgError(message, dirErr); return; }
            fs.writeFile(path.join(generationDir, 'channels.jsonl'), '', 'utf8', function (writeErr) {
              if (writeErr) { respondEpgError(message, writeErr); return; }
              message.respond({ returnValue: true });
            });
          });
          return;
        }
        var name = names[index++];
        var target = path.join(sourceDir, name);
        if ((keepDir && target === keepDir) || target === generationDir) {
          cleanNext(null);
        } else {
          removeTree(target, cleanNext);
        }
      }
      cleanNext(null);
    });
  });
});

service.register('epgWriteBatch', function (message) {
  var p = message.payload || {};
  var records = Array.isArray(p.records) ? p.records : [];
  if (!records.length) { message.respond({ returnValue: true, written: 0 }); return; }
  if (records.length > 250) {
    message.respond({ returnValue: false, errorCode: 'batch-too-large', errorText: 'An EPG file batch may contain at most 250 records.' });
    return;
  }
  var dir;
  try { dir = epgGenerationDir(p.sourceId, p.generation); }
  catch (e) { respondEpgError(message, e); return; }
  var files = Object.create(null);
  var keys = [];
  records.forEach(function (record) {
    if (!record || typeof record !== 'object') return;
    var file;
    if (p.store === 'epgChannels') {
      file = path.join(dir, 'channels.jsonl');
    } else if (p.store === 'epg' && record.channelId) {
      file = path.join(dir, 'programmes', epgKey(record.channelId) + '.jsonl');
    } else {
      return;
    }
    if (!files[file]) { files[file] = []; keys.push(file); }
    files[file].push(record);
  });
  var index = 0;
  function writeNext(err) {
    if (err) { respondEpgError(message, err); return; }
    if (index >= keys.length) {
      message.respond({ returnValue: true, written: records.length });
      return;
    }
    var file = keys[index++];
    appendEpgLines(file, files[file], writeNext);
  }
  writeNext(null);
});

service.register('epgReadChannels', function (message) {
  var p = message.payload || {};
  var file;
  try { file = path.join(epgGenerationDir(p.sourceId, p.generation), 'channels.jsonl'); }
  catch (e) { respondEpgError(message, e); return; }
  readEpgLines(file, function (err, rows) {
    if (err) { respondEpgError(message, err); return; }
    var offset = Math.max(0, Number(p.offset) || 0);
    var limit = Math.max(1, Math.min(20000, Number(p.limit) || 20000));
    message.respond({ returnValue: true, records: rows.slice(offset, offset + limit), total: rows.length });
  });
});

service.register('epgReadProgrammes', function (message) {
  var p = message.payload || {};
  if (!p.channelId) { message.respond({ returnValue: true, records: [] }); return; }
  var file;
  try {
    file = path.join(epgGenerationDir(p.sourceId, p.generation), 'programmes', epgKey(p.channelId) + '.jsonl');
  } catch (e) { respondEpgError(message, e); return; }
  readEpgLines(file, function (err, rows) {
    if (err) { respondEpgError(message, err); return; }
    message.respond({ returnValue: true, records: rows });
  });
});

service.register('epgRemoveGeneration', function (message) {
  var p = message.payload || {};
  var dir;
  try { dir = epgGenerationDir(p.sourceId, p.generation); }
  catch (e) { respondEpgError(message, e); return; }
  removeTree(dir, function (err) {
    if (err) { respondEpgError(message, err); return; }
    message.respond({ returnValue: true });
  });
});

/**
 * Active-generation metadata lives beside the EPG files, not in IndexedDB.
 * The pointer is replaced with rename(), so readers see either the old or
 * the new complete generation, never a partially written metadata record.
 */
service.register('epgGetMeta', function (message) {
  var p = message.payload || {};
  var file;
  try { file = path.join(epgSourceDir(p.sourceId), 'active.json'); }
  catch (e) { respondEpgError(message, e); return; }
  fs.readFile(file, 'utf8', function (err, text) {
    if (err && err.code === 'ENOENT') {
      message.respond({ returnValue: true, meta: null });
      return;
    }
    if (err) { respondEpgError(message, err); return; }
    try {
      var meta = JSON.parse(text);
      if (!meta || meta.sourceId !== p.sourceId || !meta.generation) {
        throw new Error('Active EPG metadata is invalid.');
      }
      message.respond({ returnValue: true, meta: meta });
    } catch (parseErr) {
      respondEpgError(message, parseErr);
    }
  });
});

service.register('epgActivate', function (message) {
  var p = message.payload || {};
  var sourceDir, generationDir, metaFile, tempFile, meta;
  try {
    sourceDir = epgSourceDir(p.sourceId);
    generationDir = epgGenerationDir(p.sourceId, p.generation);
    metaFile = path.join(sourceDir, 'active.json');
    tempFile = path.join(sourceDir, 'active.json.tmp');
  } catch (e) { respondEpgError(message, e); return; }
  if (!p.sourceId || !p.generation || !(Number(p.channels) > 0) || !(Number(p.programmes) > 0)) {
    message.respond({ returnValue: false, errorCode: 'params', errorText: 'Validated EPG generation metadata is required.' });
    return;
  }
  fs.stat(path.join(generationDir, 'channels.jsonl'), function (channelErr) {
    if (channelErr) { respondEpgError(message, channelErr); return; }
    fs.stat(path.join(generationDir, 'programmes'), function (programmeErr, stat) {
      if (programmeErr || !stat || !stat.isDirectory()) {
        respondEpgError(message, programmeErr || new Error('EPG programme directory is missing.'));
        return;
      }
      meta = {
        sourceId: p.sourceId,
        generation: p.generation,
        updatedAt: Date.now(),
        channels: Number(p.channels),
        programmes: Number(p.programmes),
        storage: 'file'
      };
      fs.writeFile(tempFile, JSON.stringify(meta), 'utf8', function (writeErr) {
        if (writeErr) { respondEpgError(message, writeErr); return; }
        fs.rename(tempFile, metaFile, function (renameErr) {
          if (renameErr) { respondEpgError(message, renameErr); return; }
          message.respond({ returnValue: true, meta: meta });
        });
      });
    });
  });
});

service.register('epgRemoveSource', function (message) {
  var p = message.payload || {};
  var dir;
  try { dir = epgSourceDir(p.sourceId); }
  catch (e) { respondEpgError(message, e); return; }
  removeTree(dir, function (err) {
    if (err) { respondEpgError(message, err); return; }
    message.respond({ returnValue: true });
  });
});

/**
 * Server-side EPG import. The XML never crosses the Luna bus: the helper
 * downloads, decompresses, parses and writes the staging generation itself.
 * Only the final counters/status cross Luna.
 */
var activeEpgImports = Object.create(null);
service.register('epgImport', function (message) {
  var p = message.payload || {};
  var XmltvParser;
  // Load the EPG parser only for EPG work. A parser/module problem must never
  // prevent the helper from starting its independent phone setup HTTP server.
  try {
    XmltvParser = require('./xmltv').XmltvParser;
  } catch (parserLoadError) {
    respondEpgError(message, parserLoadError);
    return;
  }
  if (!p.url || !p.sourceId || !p.generation) {
    message.respond({ returnValue: false, errorCode: 'params', errorText: 'EPG source, generation and URL are required.' });
    return;
  }
  var importKey = String(p.sourceId);
  if (activeEpgImports[importKey]) {
    message.respond({ returnValue: false, errorCode: 'busy', errorText: 'An EPG import for this source is already running.' });
    return;
  }
  activeEpgImports[importKey] = true;
  var generationDir;
  try { generationDir = epgGenerationDir(p.sourceId, p.generation); }
  catch (e) { delete activeEpgImports[importKey]; respondEpgError(message, e); return; }
  var sourceDir = epgSourceDir(p.sourceId);
  var keepDir = p.keepGeneration ? epgGenerationDir(p.sourceId, p.keepGeneration) : '';
  ensureDirectory(sourceDir, function (dirErr) {
    if (dirErr) { respondEpgError(message, dirErr); return; }
    ensureDirectory(path.join(generationDir, 'programmes'), function (genErr) {
      if (genErr) { delete activeEpgImports[importKey]; respondEpgError(message, genErr); return; }
      fs.writeFile(path.join(generationDir, 'channels.jsonl'), '', 'utf8', function (initErr) {
        if (initErr) { delete activeEpgImports[importKey]; respondEpgError(message, initErr); return; }
        var channelCount = 0;
        var programmeCount = 0;
        var bytesReceived = 0;
        var channelBatch = [];
        var programmeBatch = [];
        var channelSeen = Object.create(null);
        var failed = false;
        var parser = new XmltvParser({
          onChannel: function (item) {
            if (!item.id || channelSeen[item.id]) return;
            channelSeen[item.id] = true;
            channelCount += 1;
            if (channelCount > 20000) throw new Error('The EPG contains too many channels (limit: 20000).');
            channelBatch.push({
              id: p.sourceId + '|' + p.generation + '|' + item.id,
              sourceId: p.sourceId, generation: p.generation, channelId: item.id,
              names: item.names && item.names.length ? item.names : [item.id]
            });
          },
          onProgramme: function (item) {
            var start = item.start;
            var stop = item.stop;
            var now = Date.now();
            if (!start || !stop || stop < now - 86400000 || start > now + 7 * 86400000) return;
            programmeCount += 1;
            if (programmeCount > 250000) throw new Error('The EPG contains too many programmes (limit: 250000).');
            var record = {
              id: p.sourceId + '|' + p.generation + '|p' + programmeCount,
              sourceId: p.sourceId, generation: p.generation, channelId: item.channel,
              start: start, stop: stop, title: String(item.title || '').slice(0, 300)
            };
            programmeBatch.push(record);
          }
        });

        function flush(done) {
          var records = channelBatch.splice(0, 250);
          var store = 'epgChannels';
          if (!records.length) { records = programmeBatch.splice(0, 250); store = 'epg'; }
          if (!records.length) { done(null); return; }
          var grouped = Object.create(null);
          var keys = [];
          records.forEach(function (record) {
            var file = store === 'epgChannels'
              ? path.join(generationDir, 'channels.jsonl')
              : path.join(generationDir, 'programmes', epgKey(record.channelId) + '.jsonl');
            if (!grouped[file]) { grouped[file] = []; keys.push(file); }
            grouped[file].push(record);
          });
          var i = 0;
          function writeNext(err) {
            if (err) { done(err); return; }
            if (i >= keys.length) { setImmediate(function () { flush(done); }); return; }
            var file = keys[i++];
            appendEpgLines(file, grouped[file], writeNext);
          }
          writeNext(null);
        }

        function cleanupAndFail(err) {
          if (failed) return;
          failed = true;
          removeTree(generationDir, function () {
            delete activeEpgImports[importKey];
            fail(message, err);
          });
        }

        var lastProgressBytes = 0;
        function reportProgress(stage, done) {
          if (!p.subscribe) return;
          message.respond({
            returnValue: true,
            progress: true,
            done: !!done,
            stage: stage,
            bytesProcessed: bytesReceived,
            channels: channelCount,
            programmes: programmeCount
          });
        }
        reportProgress('download', false);

        net.fetchEpg(p.url, {
          maxBytes: p.maxBytes || 67108864,
          maxArchiveBytes: p.maxArchiveBytes || 33554432,
          timeoutMs: 180000,
          chunkChars: 128 * 1024
        }, function (chunk, resume) {
          if (failed) { resume(new Error('EPG import was cancelled.')); return; }
          try {
            bytesReceived += Buffer.byteLength(chunk, 'utf8');
            parser.feed(chunk);
            if (bytesReceived - lastProgressBytes >= 1024 * 1024) {
              lastProgressBytes = bytesReceived;
              reportProgress('parse-store', false);
            }
          } catch (parseErr) {
            resume(parseErr);
            cleanupAndFail(parseErr);
            return;
          }
          flush(function (writeErr) {
            if (writeErr) {
              resume(writeErr);
              cleanupAndFail(writeErr);
              return;
            }
            resume();
          });
        }, function (downloadErr) {
          if (failed) return;
          if (downloadErr) { cleanupAndFail(downloadErr); return; }
          reportProgress('validate', false);
          try {
            var stats = parser.finish();
            if (!stats.channels) throw new Error('The EPG file contains no valid channels.');
            if (!programmeCount) throw new Error('The EPG file contains channels but no usable programmes.');
          } catch (parseError) { cleanupAndFail(parseError); return; }
          flush(function (writeErr) {
            if (writeErr) { cleanupAndFail(writeErr); return; }
            delete activeEpgImports[importKey];
            message.respond({
              returnValue: true, done: true, progress: true, stage: 'complete', generation: p.generation,
              channels: channelCount, programmes: programmeCount,
              bytesReceived: bytesReceived, validated: true
            });
          });
        });
      });
    });
  });
});


/* Actual logo image files are stored only in volatile /tmp. */
var LOGO_ROOT = '/tmp/respos-temp/logos';
var LOGO_MAX_FILE = 1024 * 1024;
var LOGO_MAX_TOTAL = 24 * 1024 * 1024;
var logoHttp = require('http');
var logoHttps = require('https');
function logoMimeExt(type) {
  type = String(type || '').toLowerCase();
  if (type.indexOf('image/png') === 0) return '.png';
  if (type.indexOf('image/gif') === 0) return '.gif';
  if (type.indexOf('image/webp') === 0) return '.webp';
  if (type.indexOf('image/svg+xml') === 0) return '.svg';
  return '.jpg';
}
function trimLogoFiles(callback) {
  fs.readdir(LOGO_ROOT, function (err, names) {
    if (err) { callback(err); return; }
    var entries = [], pending = names.length;
    if (!pending) { callback(null); return; }
    names.forEach(function (name) {
      var file = path.join(LOGO_ROOT, name);
      fs.stat(file, function (statErr, stat) {
        if (!statErr && stat.isFile()) entries.push({ file: file, size: stat.size, time: stat.mtime.getTime() });
        pending -= 1;
        if (!pending) {
          entries.sort(function (a, b) { return a.time - b.time; });
          var total = entries.reduce(function (sum, item) { return sum + item.size; }, 0);
          function evict() {
            if (total <= LOGO_MAX_TOTAL || !entries.length) { callback(null); return; }
            var item = entries.shift(); total -= item.size;
            fs.unlink(item.file, function () { evict(); });
          }
          evict();
        }
      });
    });
  });
}
function downloadLogo(address, redirects, callback) {
  var parsed;
  try { parsed = require('url').parse(address); } catch (e) { callback(e); return; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { callback(new Error('Invalid logo URL.')); return; }
  var lib = parsed.protocol === 'https:' ? logoHttps : logoHttp;
  var req = lib.get({ hostname: parsed.hostname, port: parsed.port, path: parsed.path, headers: { 'User-Agent': 'Respos webOS', 'Accept': 'image/*' }, rejectUnauthorized: false }, function (res) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      if (redirects >= 5) { callback(new Error('Too many logo redirects.')); return; }
      downloadLogo(require('url').resolve(address, res.headers.location), redirects + 1, callback); return;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); callback(new Error('Logo HTTP ' + res.statusCode)); return; }
    var type = String(res.headers['content-type'] || '').split(';')[0];
    if (type.indexOf('image/') !== 0) { res.resume(); callback(new Error('Logo response is not an image.')); return; }
    var chunks = [], size = 0, ended = false;
    res.on('data', function (chunk) {
      size += chunk.length;
      if (size > LOGO_MAX_FILE) { ended = true; req.abort(); callback(new Error('Logo exceeds 1 MB.')); return; }
      chunks.push(chunk);
    });
    res.on('end', function () { if (!ended) { ended = true; callback(null, Buffer.concat(chunks, size), type); } });
    res.on('error', function (error) { if (!ended) { ended = true; callback(error); } });
  });
  req.setTimeout(15000, function () { req.abort(); callback(new Error('Logo download timed out.')); });
  req.on('error', function (error) { callback(error); });
}
service.register('logoCacheGet', function (message) {
  var address = String(message.payload && message.payload.url || '');
  if (!/^https?:\/\//i.test(address)) { message.respond({ returnValue: false, errorText: 'Invalid logo URL.' }); return; }
  var key = crypto.createHash('sha1').update(address).digest('hex');
  ensureDirectory(LOGO_ROOT, function (mkdirErr) {
    if (mkdirErr) { respondEpgError(message, mkdirErr); return; }
    fs.readdir(LOGO_ROOT, function (readErr, names) {
      if (readErr) { respondEpgError(message, readErr); return; }
      var cached = names.filter(function (name) { return name.indexOf(key + '.') === 0; })[0];
      function sendFile(file, type) {
        fs.readFile(file, function (readErr2, data) {
          if (readErr2) { respondEpgError(message, readErr2); return; }
          fs.utimes(file, new Date(), new Date(), function () {});
          message.respond({ returnValue: true, dataUrl: 'data:' + type + ';base64,' + data.toString('base64'), cached: true });
        });
      }
      if (cached) {
        var ext = path.extname(cached);
        var mime = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : ext === '.svg' ? 'image/svg+xml' : 'image/jpeg';
        sendFile(path.join(LOGO_ROOT, cached), mime); return;
      }
      downloadLogo(address, 0, function (downloadErr, data, type) {
        if (downloadErr) { respondEpgError(message, downloadErr); return; }
        var file = path.join(LOGO_ROOT, key + logoMimeExt(type));
        fs.writeFile(file, data, function (writeErr) {
          if (writeErr) { respondEpgError(message, writeErr); return; }
          trimLogoFiles(function () { sendFile(file, type); });
        });
      });
    });
  });
});


service.register('probe', function (message) {
  var p = message.payload || {};
  if (!p.url) {
    message.respond({ returnValue: false, errorCode: 'params', errorText: 'An address is required.' });
    return;
  }
  net.probe(p.url, { userAgent: p.userAgent }, function (err, result) {
    if (err) {
      fail(message, err);
      return;
    }
    result.returnValue = true;
    message.respond(result);
  });
});

/** Starts the short-lived LAN setup server and returns its local address. */
service.register('startSetupServer', function (message) {
  lan.start(service, function (err, info) {
    if (err) {
      fail(message, err);
      return;
    }
    message.respond({
      returnValue: true,
      port: info.port,
      token: info.token,
      addresses: info.addresses
    });
  });
});

/** Stops the LAN server and releases its Activity Manager keep-alive. */
service.register('stopSetupServer', function (message) {
  lan.stop(function () {
    message.respond({ returnValue: true });
  });
});

/** Publishes the current app-owned source lists for the phone page. */
service.register('publishSetupState', function (message) {
  lan.publish(message.payload || {});
  message.respond({ returnValue: true });
});

/** Hands queued phone changes to the TV app. */
service.register('takeSetupActions', function (message) {
  message.respond({ returnValue: true, actions: lan.takeActions() });
});

/** Reports whether the TV app applied a phone change. */
service.register('completeSetupAction', function (message) {
  lan.completeAction(message.payload || {});
  message.respond({ returnValue: true });
});
