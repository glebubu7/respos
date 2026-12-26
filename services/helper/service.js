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
 * filesystem; the web app talks to these methods over Luna. All EPG downloads,
 * indexes and generation files live in the disposable /tmp tree.
 */
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var childProcess = require('child_process');
// Every EPG file is temporary: source XML, compact index, metadata and staging generations.
// webOS clears this tree on reboot; the guide is downloaded and rebuilt on the next refresh.
var EPG_TEMP_ROOT = '/tmp/respos-temp';
var EPG_ROOT = path.join(EPG_TEMP_ROOT, 'epg');

function epgKey(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex');
}

// Programme index uses 64 append-only shards instead of one file per channel.
// This cuts hundreds of thousands of tiny filesystem appends to a few thousand
// larger writes while keeping each channel lookup limited to one small shard.
var EPG_PROGRAMME_SHARDS = 64;
function epgProgrammeShard(channelId) {
  var value = String(channelId || '');
  var hash = 0;
  var i;
  for (i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hash % EPG_PROGRAMME_SHARDS;
}
function epgSourceDir(sourceId) {
  if (!sourceId) throw new Error('EPG source ID is required.');
  return path.join(EPG_ROOT, epgKey(sourceId));
}
function epgGenerationDir(sourceId, generation) {
  if (!generation) throw new Error('EPG generation is required.');
  return path.join(epgSourceDir(sourceId), epgKey(generation));
}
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

function measureDirectoryBytes(target, callback) {
  fs.lstat(target, function (statErr, stat) {
    if (statErr) { callback(statErr); return; }
    if (stat.isFile()) { callback(null, stat.size); return; }
    if (!stat.isDirectory()) { callback(null, 0); return; }
    fs.readdir(target, function (readErr, names) {
      if (readErr) { callback(readErr); return; }
      var index = 0;
      var total = 0;
      function next(err) {
        if (err) { callback(err); return; }
        if (index >= names.length) { callback(null, total); return; }
        measureDirectoryBytes(path.join(target, names[index++]), function (childErr, bytes) {
          if (!childErr) total += bytes;
          next(childErr);
        });
      }
      next(null);
    });
  });
}

function inspectEpgStorage(storageDir, callback) {
  fs.readdir(storageDir, function (readErr, names) {
    if (readErr) { callback(readErr); return; }
    var stale = names.filter(function (name) { return /^download-[a-f0-9]+\.xml$/.test(name); });
    var index = 0;
    var staleBytes = 0;
    function statNext(err) {
      if (err) { callback(err); return; }
      if (index >= stale.length) {
        childProcess.execFile('df', ['-Pk', storageDir], function (dfErr, stdout) {
          var lines = String(stdout || '').trim().split(/\r?\n/);
          var fields = lines.length ? lines[lines.length - 1].trim().split(/\s+/) : [];
          var availableKb = fields.length >= 4 ? Number(fields[3]) : NaN;
          callback(null, {
            freeBytes: !dfErr && isFinite(availableKb) && availableKb >= 0 ? availableKb * 1024 : null,
            staleFiles: stale.length, staleBytes: staleBytes,
            warning: dfErr ? (dfErr.message || String(dfErr)) : ''
          });
        });
        return;
      }
      fs.stat(path.join(storageDir, stale[index++]), function (statErr, stat) {
        if (!statErr && stat && stat.isFile()) staleBytes += stat.size;
        statNext(null);
      });
    }
    statNext(null);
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
  var dir;
  var shardFile;
  var legacyFile;
  try {
    dir = path.join(epgGenerationDir(p.sourceId, p.generation), 'programmes');
    shardFile = path.join(dir, 'shard-' + epgProgrammeShard(p.channelId) + '.jsonl');
    legacyFile = path.join(dir, epgKey(p.channelId) + '.jsonl');
  } catch (e) { respondEpgError(message, e); return; }
  readEpgLines(shardFile, function (err, rows) {
    if (err) { respondEpgError(message, err); return; }
    // Empty shard means this is probably an older per-channel index; retain
    // compatibility until the next successful import creates the new format.
    if (!rows.length) {
      readEpgLines(legacyFile, function (legacyErr, legacyRows) {
        if (legacyErr) { respondEpgError(message, legacyErr); return; }
        message.respond({ returnValue: true, records: legacyRows });
      });
      return;
    }
    var matched = [];
    var i;
    for (i = 0; i < rows.length; i += 1) {
      if (rows[i].channelId === p.channelId) matched.push(rows[i]);
    }
    message.respond({ returnValue: true, records: matched });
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
 * Two-phase XMLTV import:
 * 1) download and decompress the complete XML document to a temporary file;
 * 2) parse that local file and write a staged generation.
 * Network transfer is no longer paused while XML parsing and database writes run.
 * The active generation is switched only by the separate epgActivate action.
 */
var activeEpgImports = Object.create(null);
service.register('epgImport', function (message) {
  var p = message.payload || {};
  var XmltvParser;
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
  // A Luna client can disappear while the helper continues running. Reclaim
  // only locks older than the maximum expected import duration; a live import
  // must never be replaced by a second writer for the same source.
  var previousImport = activeEpgImports[importKey];
  if (previousImport && Date.now() - previousImport.startedAt < 15 * 60 * 1000) {
    message.respond({ returnValue: false, errorCode: 'busy', errorText: 'An EPG import for this source is already running.' });
    return;
  }
  if (previousImport) delete activeEpgImports[importKey];
  activeEpgImports[importKey] = { startedAt: Date.now() };

  var sourceDir;
  var generationDir;
  var tempFile;
  try {
    sourceDir = epgSourceDir(p.sourceId);
    generationDir = epgGenerationDir(p.sourceId, p.generation);
    // One deterministic temporary file per source: repeated refresh attempts
    // replace the same file instead of accumulating XMLTV copies.
    tempFile = path.join(EPG_TEMP_ROOT, 'download-' + epgKey(p.sourceId) + '.xml');
  } catch (pathError) {
    delete activeEpgImports[importKey];
    respondEpgError(message, pathError);
    return;
  }

  var bytesReceived = 0;
  // Count bytes only after the filesystem acknowledges each write.
  // On webOS 4 a write callback can stall without emitting an error.
  var bytesWritten = 0;
  var writePendingBytes = 0;
  var channelCount = 0;
  var programmeCount = 0;
  var programmeChannelCount = 0;
  var indexBytes = 0;
  var programmeChannelSeen = Object.create(null);
  // The EPG time window is constant for this import; avoid 200k Date.now() calls.
  var programmeWindowNow = Date.now();
  var storedChannels = 0;
  var storedProgrammes = 0;
  var parseBytes = 0;
  var downloadedFileBytes = 0;
  var tempFileExists = false;
  var storageFreeBytes = null;
  var staleTempFiles = 0;
  var staleTempBytes = 0;
  var failed = false;
  var failedStage = 'download';
  var output = null;
  var input = null;

  function reportProgress(stage, done) {
    if (!p.subscribe) return;
    message.respond({
      returnValue: true,
      progress: true,
      done: !!done,
      stage: stage,
      bytesProcessed: bytesReceived,
      bytesReceived: bytesReceived,
      bytesWritten: bytesWritten,
      writePendingBytes: writePendingBytes,
      fileBytes: downloadedFileBytes,
      fileExists: tempFileExists,
      storageFreeBytes: storageFreeBytes,
      staleTempFiles: staleTempFiles,
      staleTempBytes: staleTempBytes,
      parseBytes: parseBytes,
      channels: channelCount,
      programmes: programmeCount,
      programmeChannels: programmeChannelCount,
      indexBytes: indexBytes,
      storedChannels: storedChannels,
      storedProgrammes: storedProgrammes,
      message: stage === 'download-complete' ? 'Файл загружен и сохранён на ТВ' : ''
    });
  }

  function cleanupAndFail(err) {
    if (failed) return;
    failed = true;
    if (input) { input.destroy(); input = null; }
    if (output) { output.destroy(); output = null; }
    reportProgress('error', false);
    // Keep the downloaded XMLTV file after a failed import so the user can
    // inspect its existence/size; the next attempt reuses the same fixed temp path.
    // Release the source lock immediately; filesystem cleanup must not leave
    // the source permanently busy if a callback stalls.
    delete activeEpgImports[importKey];
    removeTree(generationDir, function () {
      message.respond({ returnValue: false, errorCode: err && err.code ? err.code : 'epg-import', errorText: 'Этап: ' + (failedStage || 'обработка') + '. ' + (err && err.message ? err.message : String(err)), stage: failedStage || 'error', bytesReceived: bytesReceived, bytesWritten: bytesWritten, fileBytes: downloadedFileBytes, fileExists: tempFileExists, tempFile: tempFile, parseBytes: parseBytes, channels: channelCount, programmes: programmeCount, storedChannels: storedChannels, storedProgrammes: storedProgrammes, programmeChannels: programmeChannelCount });
    });
  }

  function beginParsing() {
    if (failed) return;
    failedStage = 'parse';
    reportProgress('parse-start', false);
    ensureDirectory(path.join(generationDir, 'programmes'), function (genErr) {
      if (genErr) { cleanupAndFail(genErr); return; }
      fs.writeFile(path.join(generationDir, 'channels.jsonl'), '', 'utf8', function (initErr) {
        if (initErr) { cleanupAndFail(initErr); return; }

        var channelBatch = [];
        var programmeBatch = [];
        var channelSeen = Object.create(null);
        var parser = new XmltvParser({
          onChannel: function (item) {
            if (!item.id || channelSeen[item.id]) return;
            channelSeen[item.id] = true;
            channelCount += 1;
            channelBatch.push({
              id: p.sourceId + '|' + p.generation + '|' + item.id,
              sourceId: p.sourceId, generation: p.generation, channelId: item.id,
              names: item.names && item.names.length ? item.names : [item.id]
            });
          },
          onProgramme: function (item) {
            var start = item.start;
            var stop = item.stop;
            if (!start || !stop || stop < programmeWindowNow - 86400000 || start > programmeWindowNow + 7 * 86400000) return;
            programmeCount += 1;
            if (!programmeChannelSeen[item.channel]) {
              programmeChannelSeen[item.channel] = true;
              programmeChannelCount += 1;
            }
            // The channel is already encoded by the per-channel filename;
            // persist only the four fields needed by programme lookups.
            programmeBatch.push({
              channelId: item.channel,
              start: start,
              stop: stop,
              title: String(item.title || '').slice(0, 300)
            });
          }
        });

        function flush(done, force) {
          // Do not write tiny leftovers after every 256 KB XML chunk. Wait
          // until a useful batch is ready; drain all remaining records at EOF.
          // This cuts thousands of small filesystem appends on webOS 4.
          var takeChannels = channelBatch.length >= 1000 || (force && channelBatch.length);
          var takeProgrammes = !takeChannels && (programmeBatch.length >= 4000 || (force && programmeBatch.length));
          if (!takeChannels && !takeProgrammes) { done(null); return; }
          var records = takeChannels ? channelBatch.splice(0, 1000) : programmeBatch.splice(0, 4000);
          var store = takeChannels ? 'epgChannels' : 'epg';
          var grouped = Object.create(null);
          var keys = [];
          records.forEach(function (record) {
            var file = store === 'epgChannels'
              ? path.join(generationDir, 'channels.jsonl')
              : path.join(generationDir, 'programmes', 'shard-' + epgProgrammeShard(record.channelId) + '.jsonl');
            if (!grouped[file]) { grouped[file] = []; keys.push(file); }
            grouped[file].push(record);
          });
          // Write a small number of independent shards concurrently. Serial
          // writes made a 4,000-programme batch wait for up to 64 filesystem
          // callbacks on older webOS devices.
          var nextIndex = 0;
          var activeWrites = 0;
          var completedWrites = 0;
          var firstWriteError = null;
          var maxParallelWrites = 4;
          function writeNext() {
            if (activeWrites === 0 && (firstWriteError || completedWrites >= keys.length)) {
              if (firstWriteError) { done(firstWriteError); return; }
              setTimeout(function () { flush(done, force); }, 0);
              return;
            }
            while (!firstWriteError && activeWrites < maxParallelWrites && nextIndex < keys.length) {
              (function (file) {
                activeWrites += 1;
                failedStage = 'store';
                appendEpgLines(file, grouped[file], function (writeErr) {
                  activeWrites -= 1;
                  if (writeErr) {
                    if (!firstWriteError) firstWriteError = writeErr;
                  } else {
                    if (store === 'epgChannels') storedChannels += grouped[file].length;
                    else storedProgrammes += grouped[file].length;
                    completedWrites += 1;
                    reportProgress('store', false);
                  }
                  // Wait for every in-flight append before reporting failure,
                  // so generation cleanup cannot race a pending filesystem write.
                  writeNext();
                });
              }(keys[nextIndex++]));
            }
          }
          if (!keys.length) { setTimeout(function () { flush(done); }, 0); return; }
          writeNext();
        }

        var parseFinished = false;
        function parseFailure(err) {
          if (parseFinished || failed) return;
          parseFinished = true;
          cleanupAndFail(err);
        }

        // Read the XMLTV file in logical 5 MB parts. Each part is then fed
        // to the parser in 256 KB slices with an event-loop yield between
        // slices. This keeps memory bounded and lets Luna/UI progress and
        // cancellation callbacks run while a part is being parsed.
        var xmlPartBytes = 5 * 1024 * 1024;
        var parserSliceChars = 256 * 1024;
        var xmlPartNumber = 0;
        input = fs.createReadStream(tempFile, { encoding: 'utf8', highWaterMark: xmlPartBytes });
        input.on('error', parseFailure);
        input.on('data', function (chunk) {
          if (failed || parseFinished) return;
          input.pause();
          xmlPartNumber += 1;
          var partOffset = 0;
          function processPartSlice() {
            if (failed || parseFinished) return;
            if (partOffset >= chunk.length) {
              flush(function (writeErr) {
                if (writeErr) { parseFailure(writeErr); return; }
                if (!failed && input) input.resume();
              });
              return;
            }
            var slice = chunk.slice(partOffset, partOffset + parserSliceChars);
            partOffset += slice.length;
            try {
              failedStage = 'parse';
              parser.feed(slice);
              parseBytes += Buffer.byteLength(slice, 'utf8');
              reportProgress('parse', false);
            } catch (parseErr) {
              parseFailure(parseErr);
              return;
            }
            // Yield after every bounded slice; do not block the webOS service
            // event loop for the entire 5 MB part.
            setTimeout(processPartSlice, 0);
          }
          processPartSlice();
        });
        input.on('end', function () {
          if (failed || parseFinished) return;
          try {
            failedStage = 'validate';
            reportProgress('validate', false);
            var stats = parser.finish();
            if (!stats.channels) throw new Error('The EPG file contains no valid channels.');
            if (!programmeCount) throw new Error('The EPG file contains channels but no usable programmes.');
          } catch (parseErr) { parseFailure(parseErr); return; }
          flush(function (writeErr) {
            if (writeErr) { parseFailure(writeErr); return; }
            parseFinished = true;
            input = null;
            failedStage = 'measure-index';
            measureDirectoryBytes(generationDir, function (sizeErr, measuredBytes) {
              if (sizeErr) { cleanupAndFail(sizeErr); return; }
              indexBytes = measuredBytes;
              failedStage = 'complete';
              reportProgress('complete', false);
              fs.unlink(tempFile, function (unlinkErr) {
              if (unlinkErr && unlinkErr.code !== 'ENOENT') { cleanupAndFail(unlinkErr); return; }
              delete activeEpgImports[importKey];
              message.respond({
                returnValue: true, done: true, progress: true, stage: 'complete', generation: p.generation,
                channels: channelCount, programmes: programmeCount, programmeChannels: programmeChannelCount,
                storedChannels: storedChannels, storedProgrammes: storedProgrammes, indexBytes: indexBytes,
                bytesReceived: bytesReceived, bytesWritten: bytesWritten, fileBytes: downloadedFileBytes, parseBytes: parseBytes, validated: true
              }, true);
              });
            });
          });
        });
      });
    });
  }

  ensureDirectory(sourceDir, function (dirErr) {
    if (dirErr) { delete activeEpgImports[importKey]; respondEpgError(message, dirErr); return; }
    ensureDirectory(EPG_TEMP_ROOT, function (tempDirErr) {
    if (tempDirErr) { delete activeEpgImports[importKey]; respondEpgError(message, tempDirErr); return; }
    failedStage = 'storage-check';
    inspectEpgStorage(EPG_TEMP_ROOT, function (inspectErr, storage) {
      if (inspectErr) { delete activeEpgImports[importKey]; respondEpgError(message, inspectErr); return; }
      storageFreeBytes = storage.freeBytes;
      staleTempFiles = storage.staleFiles;
      staleTempBytes = storage.staleBytes;
      reportProgress('storage-check', false);
      if (storageFreeBytes !== null && storageFreeBytes < 80 * 1024 * 1024) {
        delete activeEpgImports[importKey];
        message.respond({ returnValue: false, errorCode: 'ENOSPC',
          errorText: 'Недостаточно свободного места для XMLTV: доступно ' +
            Math.round(storageFreeBytes / 1048576) + ' МБ; требуется не менее 80 МБ. Старые временные XML: ' +
            staleTempFiles + ', занимают ' + Math.round(staleTempBytes / 1048576) + ' МБ.',
          stage: 'storage-check', storageFreeBytes: storageFreeBytes,
          staleTempFiles: staleTempFiles, staleTempBytes: staleTempBytes });
        return;
      }
      removeTree(tempFile, function (removeErr) {
      if (removeErr) { delete activeEpgImports[importKey]; respondEpgError(message, removeErr); return; }
      output = fs.createWriteStream(tempFile, { flags: 'w' });
      output.on('error', function (writeStreamErr) {
        failedStage = 'save-xml';
        cleanupAndFail(writeStreamErr);
      });
      failedStage = 'download';
      reportProgress('download', false);
      net.fetchEpg(p.url, {
        maxBytes: 0,
        maxArchiveBytes: 0,
        timeoutMs: 180000,
        chunkChars: 128 * 1024
      }, function (chunk, resume) {
        if (failed) { resume(new Error('EPG import was cancelled.')); return; }
        if (!output) {
          var missingOutputError = new Error('Поток записи XMLTV уже закрыт.');
          missingOutputError.code = 'EPIPE';
          resume(missingOutputError);
          cleanupAndFail(missingOutputError);
          return;
        }
        var chunkBytes = Buffer.byteLength(chunk, 'utf8');
        bytesReceived += chunkBytes;
        writePendingBytes = chunkBytes;
        failedStage = 'save-xml';
        var writeSettled = false;
        var writeTimer = setTimeout(function () {
          if (writeSettled || failed) return;
          writeSettled = true;
          var stalledError = new Error('Телевизор не подтвердил запись XML на диск за 45 секунд. Получено по сети: ' +
            Math.round(bytesReceived / 1048576 * 10) / 10 + ' МБ; записано: ' +
            Math.round(bytesWritten / 1048576 * 10) / 10 + ' МБ.');
          stalledError.code = 'ETIMEDOUT';
          writePendingBytes = 0;
          cleanupAndFail(stalledError);
          resume(stalledError);
        }, 45000);
        reportProgress('save-xml', false);
        output.write(chunk, 'utf8', function (writeErr) {
          if (writeSettled || failed) return;
          writeSettled = true;
          clearTimeout(writeTimer);
          writePendingBytes = 0;
          if (writeErr) {
            failedStage = 'save-xml';
            cleanupAndFail(writeErr);
            resume(writeErr);
            return;
          }
          bytesWritten += chunkBytes;
          failedStage = 'download';
          if (bytesReceived % (1024 * 1024) < 128 * 1024) reportProgress('download', false);
          resume();
        });
      }, function (downloadErr) {
        if (failed) return;
        if (downloadErr) {
          // Inspect the partially downloaded file before any cleanup. This is
          // important on webOS: a transport error may happen after most of the
          // XML has already reached the temporary filesystem.
          var failedOutput = output;
          if (failedOutput) {
            failedOutput.end(function () {
              output = null;
              fs.stat(tempFile, function (statErr, stat) {
                tempFileExists = !statErr && stat.isFile();
                downloadedFileBytes = tempFileExists ? stat.size : 0;
                reportProgress('file-check', false);
                cleanupAndFail(downloadErr);
              });
            });
          } else {
            fs.stat(tempFile, function (statErr, stat) {
              tempFileExists = !statErr && stat.isFile();
              downloadedFileBytes = tempFileExists ? stat.size : 0;
              reportProgress('file-check', false);
              cleanupAndFail(downloadErr);
            });
          }
          return;
        }
        failedStage = 'save-xml';
        var finishSettled = false;
        var finishTimer = setTimeout(function () {
          if (finishSettled || failed) return;
          finishSettled = true;
          var finishError = new Error('Файловая система не завершила сохранение XML за 45 секунд.');
          finishError.code = 'ETIMEDOUT';
          cleanupAndFail(finishError);
        }, 45000);
        output.end(function () {
          if (finishSettled || failed) return;
          finishSettled = true;
          clearTimeout(finishTimer);
          output = null;
          bytesWritten = Math.max(bytesWritten, bytesReceived);
          fs.stat(tempFile, function (statErr, stat) {
            if (statErr) { cleanupAndFail(statErr); return; }
            downloadedFileBytes = stat.size;
            tempFileExists = stat.isFile();
            bytesWritten = downloadedFileBytes;
            failedStage = 'file-check';
            if (!tempFileExists || downloadedFileBytes <= 0) {
              cleanupAndFail(new Error('Временный XMLTV-файл отсутствует или пуст.'));
              return;
            }
            reportProgress('file-check', false);
            beginParsing();
          });
        });
      });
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
