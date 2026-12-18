/**
 * Persistent, generation-based EPG file store for the webOS helper service.
 * Uses only callback APIs supported by the Node.js 0.10 runtime on webOS 1/2.
 */
'use strict';

var fs = require('fs');
var path = require('path');

var ROOT = '/media/internal/respos-epg';
var sourceLocks = Object.create(null);
var LOCK_TTL_MS = 5 * 60 * 1000;

function lockOwner(sourceId, generation) {
  var lock = sourceLocks[key(sourceId)];
  if (!lock || lock.generation !== generation) return false;
  lock.touchedAt = Date.now();
  return true;
}

function releaseLock(sourceId, generation) {
  var id = key(sourceId);
  if (sourceLocks[id] && sourceLocks[id].generation === generation) delete sourceLocks[id];
}

function storeError(message, code) {
  var err = new Error(message);
  err.code = code || 'storage';
  return err;
}

function key(value) {
  return new Buffer(String(value || ''), 'utf8').toString('hex');
}

function sourceDir(sourceId) {
  return path.join(ROOT, key(sourceId));
}

function stageDir(sourceId, generation) {
  return path.join(sourceDir(sourceId), 'staging-' + key(generation));
}

function generationDir(sourceId, generation) {
  return path.join(sourceDir(sourceId), key(generation));
}

function mkdirp(dir, cb) {
  fs.mkdir(dir, function (err) {
    if (!err || err.code === 'EEXIST') { cb(null); return; }
    if (err.code !== 'ENOENT') { cb(err); return; }
    var parent = path.dirname(dir);
    if (parent === dir) { cb(err); return; }
    mkdirp(parent, function (parentErr) {
      if (parentErr) { cb(parentErr); return; }
      fs.mkdir(dir, function (again) {
        cb(!again || again.code === 'EEXIST' ? null : again);
      });
    });
  });
}

function removeTree(dir, cb) {
  fs.readdir(dir, function (err, names) {
    if (err) {
      if (err.code === 'ENOENT') { cb(null); return; }
      cb(err);
      return;
    }
    var index = 0;
    function next(error) {
      if (error) { cb(error); return; }
      if (index >= names.length) {
        fs.rmdir(dir, function (removeErr) {
          cb(removeErr && removeErr.code !== 'ENOENT' ? removeErr : null);
        });
        return;
      }
      var item = path.join(dir, names[index++]);
      fs.stat(item, function (statErr, stat) {
        if (statErr) { next(statErr.code === 'ENOENT' ? null : statErr); return; }
        if (stat.isDirectory()) removeTree(item, next);
        else fs.unlink(item, function (unlinkErr) {
          next(unlinkErr && unlinkErr.code !== 'ENOENT' ? unlinkErr : null);
        });
      });
    }
    next(null);
  });
}

function writeJsonAtomic(file, value, cb) {
  var temp = file + '.' + String(Date.now()) + '.tmp';
  fs.writeFile(temp, JSON.stringify(value), 'utf8', function (err) {
    if (err) { cb(err); return; }
    fs.rename(temp, file, cb);
  });
}

function appendLines(file, records, cb) {
  if (!records.length) { cb(null); return; }
  var text = '';
  for (var i = 0; i < records.length; i++) {
    text += JSON.stringify(records[i]) + '\n';
  }
  fs.appendFile(file, text, 'utf8', cb);
}

function parseLines(text) {
  var lines = String(text || '').split('\n');
  var result = [];
  for (var i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    try { result.push(JSON.parse(lines[i])); } catch (e) {
      throw storeError('The saved EPG file is damaged.', 'corrupt');
    }
  }
  return result;
}

function begin(sourceId, generation, cb) {
  if (!sourceId || !generation) { cb(storeError('EPG source and generation are required.', 'params')); return; }
  var lockKey = key(sourceId);
  var currentLock = sourceLocks[lockKey];
  if (currentLock && Date.now() - currentLock.touchedAt < LOCK_TTL_MS) {
    cb(storeError('An EPG update for this source is already running.', 'busy'));
    return;
  }
  // Expired lock means the previous app-side import disappeared or stalled.
  // New generations are isolated, so an expired one cannot publish over this one.
  if (currentLock) delete sourceLocks[lockKey];
  // A source lock prevents a second refresh from deleting or overwriting the
  // first refresh's staging files. This can happen with manual + auto refresh.
  sourceLocks[lockKey] = { generation: generation, touchedAt: Date.now() };
  var parent = sourceDir(sourceId);
  function fail(err) {
    releaseLock(sourceId, generation);
    cb(err);
  }
  mkdirp(parent, function (parentErr) {
    if (parentErr) { fail(parentErr); return; }
    fs.readdir(parent, function (readErr, names) {
      if (readErr) { fail(readErr); return; }
      // It is now safe to clean abandoned staging directories because this
      // source is exclusively locked for the complete import transaction.
      var stale = names.filter(function (name) {
        return name.indexOf('staging-') === 0 && name !== ('staging-' + key(generation));
      });
      var index = 0;
      function cleanNext(error) {
        if (error) { fail(error); return; }
        if (index >= stale.length) {
          var dir = stageDir(sourceId, generation);
          mkdirp(path.join(dir, 'programmes'), function (mkdirErr) {
            if (mkdirErr) { fail(mkdirErr); return; }
            fs.writeFile(path.join(dir, 'channels.jsonl'), '', 'utf8', function (writeErr) {
              if (writeErr) { fail(writeErr); return; }
              cb(null);
            });
          });
          return;
        }
        removeTree(path.join(parent, stale[index++]), cleanNext);
      }
      cleanNext(null);
    });
  });
}

function writeChannels(sourceId, generation, records, cb) {
  if (!lockOwner(sourceId, generation)) { cb(storeError('This EPG import has expired. Start the update again.', 'expired')); return; }
  var dir = stageDir(sourceId, generation);
  appendLines(path.join(dir, 'channels.jsonl'), records || [], function (err) {
    if (!err) lockOwner(sourceId, generation);
    cb(err);
  });
}

function writeProgrammes(sourceId, generation, records, cb) {
  if (!lockOwner(sourceId, generation)) { cb(storeError('This EPG import has expired. Start the update again.', 'expired')); return; }
  var base = path.join(stageDir(sourceId, generation), 'programmes');
  var groups = Object.create(null);
  var ids = [];
  (records || []).forEach(function (record) {
    if (!record || !record.channelId) return;
    var id = key(record.channelId);
    if (!groups[id]) { groups[id] = []; ids.push(id); }
    groups[id].push(record);
  });
  var index = 0;
  function next(err) {
    if (err) { cb(err); return; }
    if (index >= ids.length) { lockOwner(sourceId, generation); cb(null); return; }
    var id = ids[index++];
    appendLines(path.join(base, id + '.jsonl'), groups[id], next);
  }
  next(null);
}

function commit(sourceId, generation, counts, cb) {
  if (!lockOwner(sourceId, generation)) { cb(storeError('This EPG import has expired and cannot be activated.', 'expired')); return; }
  var source = sourceDir(sourceId);
  var stage = stageDir(sourceId, generation);
  var finalDir = generationDir(sourceId, generation);
  var updatedAt = Date.now();
  var manifest = {
    sourceId: sourceId,
    generation: generation,
    updatedAt: updatedAt,
    channels: Number(counts.channels) || 0,
    programmes: Number(counts.programmes) || 0
  };
  if (!manifest.channels || !manifest.programmes) {
    releaseLock(sourceId, generation);
    cb(storeError('The EPG generation is empty and cannot be activated.', 'empty'));
    return;
  }
  getStatus(sourceId, function (oldErr, previous) {
    if (oldErr) { releaseLock(sourceId, generation); cb(oldErr); return; }
    writeJsonAtomic(path.join(stage, 'manifest.json'), manifest, function (manifestErr) {
      if (manifestErr) { releaseLock(sourceId, generation); cb(manifestErr); return; }
      fs.rename(stage, finalDir, function (renameErr) {
        if (renameErr) { releaseLock(sourceId, generation); cb(renameErr); return; }
        writeJsonAtomic(path.join(source, 'active.json'), manifest, function (activeErr) {
          if (activeErr) {
            removeTree(finalDir, function () {
              releaseLock(sourceId, generation);
              cb(activeErr);
            });
            return;
          }
          // The active pointer is now safely switched. Reclaim only the
          // previous generation, never before the new one is committed.
          if (sourceLocks[key(sourceId)] === generation) delete sourceLocks[key(sourceId)];
          if (previous && previous.generation && previous.generation !== generation) {
            removeTree(generationDir(sourceId, previous.generation), function () {
              cb(null, manifest);
            });
          } else {
            cb(null, manifest);
          }
        });
      });
    });
  });
}

function abort(sourceId, generation, cb) {
  removeTree(stageDir(sourceId, generation), function (err) {
    if (sourceLocks[key(sourceId)] === generation) delete sourceLocks[key(sourceId)];
    cb(err);
  });
}

function getStatus(sourceId, cb) {
  fs.readFile(path.join(sourceDir(sourceId), 'active.json'), 'utf8', function (err, text) {
    if (err) {
      if (err.code === 'ENOENT') { cb(null, null); return; }
      cb(err);
      return;
    }
    try { cb(null, JSON.parse(text)); } catch (e) { cb(storeError('EPG status file is damaged.', 'corrupt')); }
  });
}

function getChannels(sourceId, cb) {
  getStatus(sourceId, function (statusErr, status) {
    if (statusErr || !status) { cb(statusErr, []); return; }
    var file = path.join(generationDir(sourceId, status.generation), 'channels.jsonl');
    fs.readFile(file, 'utf8', function (err, text) {
      if (err) { cb(err); return; }
      try { cb(null, parseLines(text)); } catch (e) { cb(e); }
    });
  });
}

function getProgrammes(sourceId, channelId, cb) {
  getStatus(sourceId, function (statusErr, status) {
    if (statusErr || !status) { cb(statusErr, []); return; }
    var file = path.join(generationDir(sourceId, status.generation), 'programmes', key(channelId) + '.jsonl');
    fs.readFile(file, 'utf8', function (err, text) {
      if (err) {
        if (err.code === 'ENOENT') { cb(null, []); return; }
        cb(err);
        return;
      }
      try { cb(null, parseLines(text)); } catch (e) { cb(e); }
    });
  });
}

function removeSource(sourceId, cb) {
  removeTree(sourceDir(sourceId), cb);
}

module.exports = {
  begin: begin,
  writeChannels: writeChannels,
  writeProgrammes: writeProgrammes,
  commit: commit,
  abort: abort,
  getStatus: getStatus,
  getChannels: getChannels,
  getProgrammes: getProgrammes,
  removeSource: removeSource
};
