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
var epgStore = require('./epgStore');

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

  net.fetchEpg(p.url, { maxBytes: p.maxBytes, chunkChars: p.chunkChars }, function (chunk, resume, progress) {
    seq += 1;
    var key = transferId + ':' + seq;
    var timer = setTimeout(function () {
      delete pendingEpgAcks[key];
      var timeout = new Error('The app did not acknowledge an EPG chunk in time.');
      timeout.code = 'timeout';
      resume(timeout);
    }, 180000);
    pendingEpgAcks[key] = function () {
      clearTimeout(timer);
      delete pendingEpgAcks[key];
      resume();
    };
    message.respond({ returnValue: true, transferId: transferId, chunk: chunk, seq: seq, progress: progress || null });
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


/*
 * EPG file-store API. The app parses the streamed XMLTV input, then sends
 * compact record batches here. Large EPG data never enters IndexedDB.
 */
service.register('epgBegin', function (message) {
  var p = message.payload || {};
  epgStore.begin(p.sourceId, p.generation, function (err) {
    if (err) { fail(message, err); return; }
    message.respond({ returnValue: true });
  });
});

service.register('epgTouch', function (message) {
  var p = message.payload || {};
  epgStore.touch(p.sourceId, p.generation, function (err) {
    if (err) { fail(message, err); return; }
    message.respond({ returnValue: true });
  });
});

service.register('epgWriteChannels', function (message) {
  var p = message.payload || {};
  if (!Array.isArray(p.records) || p.records.length > 500) {
    message.respond({ returnValue: false, errorCode: 'params', errorText: 'Invalid EPG channel batch.' });
    return;
  }
  epgStore.writeChannels(p.sourceId, p.generation, p.records, function (err) {
    if (err) { fail(message, err); return; }
    message.respond({ returnValue: true, count: p.records.length });
  });
});

service.register('epgWriteProgrammes', function (message) {
  var p = message.payload || {};
  if (!Array.isArray(p.records) || p.records.length > 500) {
    message.respond({ returnValue: false, errorCode: 'params', errorText: 'Invalid EPG programme batch.' });
    return;
  }
  epgStore.writeProgrammes(p.sourceId, p.generation, p.records, function (err) {
    if (err) { fail(message, err); return; }
    message.respond({ returnValue: true, count: p.records.length });
  });
});

service.register('epgCommit', function (message) {
  var p = message.payload || {};
  epgStore.commit(p.sourceId, p.generation, p.counts || {}, function (err, status) {
    if (err) { fail(message, err); return; }
    message.respond({ returnValue: true, status: status });
  });
});

service.register('epgAbort', function (message) {
  var p = message.payload || {};
  epgStore.abort(p.sourceId, p.generation, function (err) {
    if (err) { fail(message, err); return; }
    message.respond({ returnValue: true });
  });
});

service.register('epgGetStatus', function (message) {
  var p = message.payload || {};
  epgStore.getStatus(p.sourceId, function (err, status) {
    if (err) { fail(message, err); return; }
    message.respond({ returnValue: true, status: status });
  });
});

service.register('epgGetChannels', function (message) {
  var p = message.payload || {};
  epgStore.getChannels(p.sourceId, function (err, records) {
    if (err) { fail(message, err); return; }
    var size = 100;
    var offset = 0;
    if (!records.length) {
      message.respond({ returnValue: true, records: [], done: true });
      return;
    }
    function sendNext() {
      var batch = records.slice(offset, offset + size);
      offset += batch.length;
      message.respond({ returnValue: true, records: batch, done: offset >= records.length });
      if (offset < records.length) setImmediate(sendNext);
    }
    sendNext();
  });
});

service.register('epgGetProgrammes', function (message) {
  var p = message.payload || {};
  epgStore.getProgrammes(p.sourceId, p.channelId, function (err, records) {
    if (err) { fail(message, err); return; }
    var size = 100;
    var offset = 0;
    if (!records.length) {
      message.respond({ returnValue: true, records: [], done: true });
      return;
    }
    function sendNext() {
      var batch = records.slice(offset, offset + size);
      offset += batch.length;
      message.respond({ returnValue: true, records: batch, done: offset >= records.length });
      if (offset < records.length) setImmediate(sendNext);
    }
    sendNext();
  });
});

service.register('epgRemoveSource', function (message) {
  var p = message.payload || {};
  epgStore.removeSource(p.sourceId, function (err) {
    if (err) { fail(message, err); return; }
    message.respond({ returnValue: true });
  });
});
