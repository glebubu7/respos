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
  net.fetchText(p.url, { maxBytes: p.maxBytes }, function (chunk) {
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
 * below /media/internal and derive directory/file names from SHA-1 hashes.
 */
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var EPG_ROOT = '/media/internal/respos/epg';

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
            if (dirErr) { respondEpgError(message, dirErr); return; }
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

var epgTransferSequence = 0;
var pendingEpgAcks = Object.create(null);

service.register('fetchEpg', function (message) {
  var p = message.payload || {};
  if (!p.url) {
    message.respond({ returnValue: false, errorCode: 'params', errorText: 'An EPG address is required.' });
    return;
  }
  epgTransferSequence += 1;
  var transferId = String(Date.now()) + '-' + String(epgTransferSequence);
  var seq = 0;

  net.fetchEpg(p.url, { maxBytes: p.maxBytes, maxArchiveBytes: p.maxArchiveBytes, chunkChars: p.chunkChars }, function (chunk, resume) {
    seq += 1;
    var key = transferId + ':' + seq;
    var timer = setTimeout(function () {
      delete pendingEpgAcks[key];
      var timeout = new Error('The app did not acknowledge an EPG chunk in time.');
      timeout.code = 'timeout';
      resume(timeout);
    }, 120000);
    pendingEpgAcks[key] = function () {
      clearTimeout(timer);
      delete pendingEpgAcks[key];
      resume();
    };
    message.respond({ returnValue: true, transferId: transferId, chunk: chunk, seq: seq });
  }, function (err) {
    if (err) {
      fail(message, err);
      return;
    }
    seq += 1;
    message.respond({ returnValue: true, transferId: transferId, done: true, seq: seq });
  });
});

service.register('ackEpg', function (message) {
  var p = message.payload || {};
  var key = String(p.transferId || '') + ':' + String(p.seq || '');
  var resume = pendingEpgAcks[key];
  message.respond({ returnValue: true });
  if (resume) setImmediate(resume);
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
