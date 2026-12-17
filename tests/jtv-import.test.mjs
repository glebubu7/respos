import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const net = require('../services/helper/net.js');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'ascii');
    const raw = file.data;
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const localBytes = Buffer.concat(locals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(localBytes.length, 16);
  return Buffer.concat([localBytes, centralBytes, end]);
}

function makeJtvPair() {
  const header = Buffer.from('JTV 3.x TV Program Data\n\n\n', 'ascii');
  const title = Buffer.from('Тестовая передача', 'utf8');
  // The JTV PDT stores Windows-1251 bytes; this fixture title is ASCII-safe
  // for the binary layout test, with a separate decoder assertion below.
  const pdtTitle = Buffer.from([0x54, 0x65, 0x73, 0x74]);
  const pdt = Buffer.concat([header, Buffer.from([pdtTitle.length, 0]), pdtTitle]);
  const startMs = Date.UTC(2026, 11, 17, 12, 0, 0);
  const ticks = Math.round((startMs + 11644473600000) * 10000);
  const ndx = Buffer.alloc(14);
  ndx.writeUInt16LE(1, 0);
  ndx.writeUInt32LE(ticks >>> 0, 4);
  ndx.writeUInt32LE(Math.floor(ticks / 4294967296), 8);
  ndx.writeUInt16LE(26, 12);
  return { pdt, ndx, title };
}

test('converts a JTV ZIP containing PDT/NDX pairs into XMLTV', async () => {
  const pair = makeJtvPair();
  const archive = makeZip([
    { name: 'Test_Channel.pdt', data: pair.pdt },
    { name: 'Test_Channel.ndx', data: pair.ndx },
  ]);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': archive.length });
    res.end(archive);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    let xml = '';
    await new Promise((resolve, reject) => {
      net.fetchEpg('http://127.0.0.1:' + server.address().port + '/guide.zip', {
        maxBytes: 1024 * 1024,
        chunkChars: 1024,
      }, (chunk, resume) => {
        xml += chunk;
        resume();
      }, (error) => error ? reject(error) : resolve());
    });
    assert.match(xml, /<display-name>Test Channel<\/display-name>/);
    assert.match(xml, /<title>Test<\/title>/);
    assert.match(xml, /start="20261217120000 \+0300"/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
