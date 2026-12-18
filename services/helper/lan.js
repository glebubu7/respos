/**
 * Local-network setup page for phones and computers on the same Wi-Fi.
 * Keep this file ES5: webOS TV 4.x runs Node.js 0.12.2.
 */
'use strict';

var http = require('http');
var fs = require('fs');
var path = require('path');
var os = require('os');
var crypto = require('crypto');
var url = require('url');

var PORT = 16888;
var MAX_BODY = 128 * 1024;
var server = null;
var token = '';
var keepAlive = null;
var serviceRef = null;
var pending = [];
var results = [];
var state = { sources: [], epgSources: [], updatedAt: 0 };

function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function json(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

function authorised(req) {
  var parsed = url.parse(req.url, true);
  return !!token && parsed.query.token === token;
}

function addresses() {
  var all = os.networkInterfaces();
  var found = [];
  Object.keys(all).forEach(function (name) {
    all[name].forEach(function (item) {
      if (!item.internal && (item.family === 'IPv4' || item.family === 4)) {
        if (found.indexOf(item.address) < 0) found.push(item.address);
      }
    });
  });
  return found;
}

function readBody(req, cb) {
  var body = '';
  var size = 0;
  var failed = false;
  var reported = false;
  req.setEncoding('utf8');
  req.on('data', function (chunk) {
    if (failed) return;
    size += Buffer.byteLength(chunk, 'utf8');
    if (size > MAX_BODY) {
      failed = true;
      reported = true;
      cb(new Error('Request is too large.'));
      return;
    }
    body += chunk;
  });
  req.on('end', function () {
    if (!failed && !reported) cb(null, body);
  });
  req.on('error', function (err) {
    if (!failed && !reported) {
      failed = true;
      reported = true;
      cb(err);
    }
  });
}

function validAction(action) {
  if (!action || typeof action !== 'object' || typeof action.type !== 'string') return false;
  var allowed = [
    'addPlaylist', 'updatePlaylist', 'removePlaylist', 'setActivePlaylist',
    'addEpg', 'toggleEpg', 'removeEpg', 'addIconSource', 'removeIconSource'
  ];
  return allowed.indexOf(action.type) >= 0;
}

function handle(req, res) {
  var parsed = url.parse(req.url, true);
  var pathname = parsed.pathname || '/';

  if (req.method === 'GET' && pathname === '/') {
    if (!authorised(req)) {
      send(res, 403, 'text/plain; charset=utf-8', 'Open this page using the QR code shown on your TV.');
      return;
    }
    fs.readFile(path.join(__dirname, 'phone.html'), function (err, html) {
      if (err) {
        send(res, 500, 'text/plain; charset=utf-8', 'Setup page is unavailable.');
        return;
      }
      send(res, 200, 'text/html; charset=utf-8', html);
    });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600'
    });
    res.end();
    return;
  }

  if (!authorised(req)) {
    json(res, 403, { ok: false, error: 'Access denied. Scan the QR code again.' });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    json(res, 200, { ok: true, state: state, results: results });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/actions') {
    readBody(req, function (err, body) {
      if (err) {
        json(res, 413, { ok: false, error: err.message });
        return;
      }
      var action;
      try {
        action = JSON.parse(body);
      } catch (e) {
        json(res, 400, { ok: false, error: 'Invalid request.' });
        return;
      }
      if (!validAction(action)) {
        json(res, 400, { ok: false, error: 'Unsupported action.' });
        return;
      }
      if (pending.length >= 30) {
        json(res, 429, { ok: false, error: 'Too many pending changes. Keep the app open and try again.' });
        return;
      }
      action.id = String(Date.now()) + '-' + crypto.randomBytes(4).toString('hex');
      pending.push(action);
      json(res, 202, { ok: true, id: action.id, message: 'Change sent to the TV.' });
    });
    return;
  }

  send(res, 404, 'text/plain; charset=utf-8', 'Not found.');
}

function start(service, cb) {
  serviceRef = service;
  if (server && server.listening) {
    cb(null, { port: server.address().port, token: token, addresses: addresses() });
    return;
  }
  token = crypto.randomBytes(24).toString('hex');
  pending = [];
  results = [];
  server = http.createServer(handle);
  server.on('error', function (err) {
    if (err.code === 'EADDRINUSE' && PORT !== 0) {
      server.removeAllListeners('error');
      server = http.createServer(handle);
      server.on('error', function (nextErr) {
        server = null;
        cb(nextErr);
      });
      server.listen(0, '0.0.0.0', function () {
        acquireActivity();
        cb(null, { port: server.address().port, token: token, addresses: addresses() });
      });
      return;
    }
    server = null;
    cb(err);
  });
  server.listen(PORT, '0.0.0.0', function () {
    acquireActivity();
    cb(null, { port: server.address().port, token: token, addresses: addresses() });
  });
}

function acquireActivity() {
  if (!serviceRef || keepAlive) return;
  try {
    serviceRef.activityManager.create('phoneSetupServer', function (activity) {
      keepAlive = activity;
    });
  } catch (e) {
    console.error('Could not hold setup service activity: ' + e.message);
  }
}

function stop(cb) {
  token = '';
  pending = [];
  if (!server) {
    releaseActivity();
    if (cb) cb();
    return;
  }
  var current = server;
  server = null;
  current.close(function () {
    releaseActivity();
    if (cb) cb();
  });
}

function releaseActivity() {
  if (!serviceRef || !keepAlive) return;
  var activity = keepAlive;
  keepAlive = null;
  try {
    serviceRef.activityManager.complete(activity, function () {});
  } catch (e) {
    console.error('Could not release setup service activity: ' + e.message);
  }
}

function publish(next) {
  if (!next || typeof next !== 'object') return;
  state = {
    sources: Array.isArray(next.sources) ? next.sources : [],
    epgSources: Array.isArray(next.epgSources) ? next.epgSources : [],
    iconSources: Array.isArray(next.iconSources) ? next.iconSources : [],
    active: String(next.active || ''),
    updatedAt: Date.now()
  };
}

function takeActions() {
  var actions = pending;
  pending = [];
  return actions;
}

function completeAction(result) {
  if (!result || !result.id) return;
  results.unshift({
    id: String(result.id),
    ok: !!result.ok,
    message: String(result.message || (result.ok ? 'Saved on TV.' : 'Could not save the change.')).slice(0, 240),
    at: Date.now()
  });
  if (results.length > 12) results.length = 12;
}

module.exports = {
  start: start,
  stop: stop,
  publish: publish,
  takeActions: takeActions,
  completeAction: completeAction
};
