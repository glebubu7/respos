import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const { fetchEpg } = require('../services/helper/net.js');

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await run('http://127.0.0.1:' + address.port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(name, xml, method = 8) {
  const nameBytes = Buffer.from(name, 'utf8');
  const data = Buffer.from(xml, 'utf8');
  const compressed = method === 8 ? zlib.deflateRawSync(data) : data;
  const crc = crc32(data);
  const local = Buffer.alloc(30 + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(local, 30);

  const central = Buffer.alloc(46 + nameBytes.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  nameBytes.copy(central, 46);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + compressed.length, 16);
  return Buffer.concat([local, compressed, central, end]);
}

function download(url, options) {
  return new Promise((resolve, reject) => {
    let text = '';
    fetchEpg(url, options || {}, (chunk, resume) => {
      text += chunk;
      resume();
    }, (error) => {
      if (error) reject(error);
      else resolve(text);
    });
  });
}

test('decompresses gzip when its signature is split across network chunks', async () => {
  const xml = '<tv><channel id="news"><display-name>Новости</display-name></channel></tv>';
  const compressed = zlib.gzipSync(Buffer.from(xml, 'utf8'));

  await withServer((req, res) => {
    res.write(compressed.subarray(0, 1));
    setTimeout(() => {
      res.end(compressed.subarray(1));
    }, 20);
  }, async (url) => {
    const result = await download(url, { chunkChars: 7 });
    assert.equal(result, xml);
  });
});

test('reports an error for a truncated gzip response', async () => {
  const compressed = zlib.gzipSync(Buffer.from('<tv></tv>', 'utf8'));
  const truncated = compressed.subarray(0, compressed.length - 5);

  await withServer((req, res) => {
    res.end(truncated);
  }, async (url) => {
    await assert.rejects(download(url), (error) => {
      assert.equal(error.code, 'network');
      return true;
    });
  });
});

test('enforces the decompressed EPG size limit', async () => {
  const xml = '<tv>' + 'x'.repeat(4096) + '</tv>';

  await withServer((req, res) => {
    res.end(xml);
  }, async (url) => {
    await assert.rejects(download(url, { maxBytes: 128 }), (error) => {
      assert.equal(error.code, 'too-big');
      return true;
    });
  });
});

test('reports unsuccessful HTTP responses', async () => {
  await withServer((req, res) => {
    res.statusCode = 503;
    res.end('unavailable');
  }, async (url) => {
    await assert.rejects(download(url), (error) => {
      assert.equal(error.code, 'http');
      assert.equal(error.status, 503);
      return true;
    });
  });
});

test('end-to-end: gzip download feeds the XMLTV parser in acknowledged chunks', async () => {
  const bundled = await build({
    entryPoints: ['src/catalog/xmltvStreamParser.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node20',
  });
  const moduleUrl = 'data:text/javascript;base64,'
    + Buffer.from(bundled.outputFiles[0].text).toString('base64');
  const { XMLTVStreamParser } = await import(moduleUrl);
  const xml = '<?xml version="1.0"?><tv>'
    + '<channel id="kz"><display-name>Қазақстан</display-name></channel>'
    + '<programme channel="kz" start="20261217130000 +0500" stop="20261217140000 +0500">'
    + '<title>Жаңалықтар</title><desc>Тест</desc><category>Новости</category>'
    + '</programme></tv>';
  const compressed = zlib.gzipSync(Buffer.from(xml, 'utf8'));

  await withServer((req, res) => {
    // Deliberately use a .xml URL and no Content-Encoding header: some EPG
    // providers publish a gzip file without advertising its compression.
    res.write(compressed.subarray(0, 1));
    setTimeout(() => res.end(compressed.subarray(1)), 10);
  }, async (url) => {
    const channels = [];
    const programmes = [];
    const parser = new XMLTVStreamParser({ nowMs: Date.UTC(2026, 11, 17, 12) }, {
      channel: (id, item) => channels.push({ id, item }),
      programme: (id, item) => programmes.push({ id, item }),
      evict: () => assert.fail('Unexpected programme eviction'),
    });
    await new Promise((resolve, reject) => {
      fetchEpg(url, { chunkChars: 11 }, (chunk, resume) => {
        try {
          parser.write(chunk);
          resume();
        } catch (error) {
          resume(error);
        }
      }, (error) => error ? reject(error) : resolve());
    });
    parser.finish();
    assert.equal(parser.stats.incomplete, false);
    assert.equal(parser.stats.malformed, 0);
    assert.equal(channels.length, 1);
    assert.equal(channels[0].id, 'kz');
    assert.equal(channels[0].item.name, 'Қазақстан');
    assert.equal(programmes.length, 1);
    assert.equal(programmes[0].item.title, 'Жаңалықтар');
    assert.equal(programmes[0].item.category, 'Новости');
  });
});


test('extracts a deflated XMLTV file from a ZIP archive without relying on its URL', async () => {
  const xml = '<tv><channel id="jtv"><display-name>JTV guide</display-name></channel></tv>';
  const archive = makeZip('guide.jtv', xml, 8);
  await withServer((req, res) => {
    res.write(archive.subarray(0, 1));
    setTimeout(() => res.end(archive.subarray(1)), 10);
  }, async (url) => {
    assert.equal(await download(url, { chunkChars: 9 }), xml);
  });
});

test('extracts stored XMLTV entries from ZIP archives', async () => {
  const xml = '<tv><channel id="stored"/></tv>';
  const archive = makeZip('guide.xml', xml, 0);
  await withServer((req, res) => res.end(archive), async (url) => {
    assert.equal(await download(url), xml);
  });
});

test('rejects ZIP entries with a failed CRC check', async () => {
  const archive = makeZip('guide.xml', '<tv></tv>', 8);
  // Corrupt the CRC in the central directory while keeping the archive readable.
  const eocdOffset = archive.length - 22;
  const centralOffset = archive.readUInt32LE(eocdOffset + 16);
  archive.writeUInt32LE(0, centralOffset + 16);
  await withServer((req, res) => res.end(archive), async (url) => {
    await assert.rejects(download(url), /CRC check failed/);
  });
});


test('reports an interrupted HTTP response instead of accepting a partial XMLTV file', async () => {
  await withServer((req, res) => {
    res.write('<tv><channel id="cut"><display-name>Cut off</display-name></channel>');
    setTimeout(() => res.destroy(), 10);
  }, async (url) => {
    await assert.rejects(download(url), (error) => {
      assert.equal(error.code, 'network');
      return true;
    });
  });
});


test('recognises ZIP when the PK prefix arrives in separate network packets', async () => {
  const xml = '<tv><channel id="split"><display-name>Split ZIP</display-name></channel></tv>';
  const archive = makeZip('guide.xml', xml, 8);
  await withServer((req, res) => {
    res.write(archive.subarray(0, 2));
    setTimeout(() => {
      res.write(archive.subarray(2, 3));
      setTimeout(() => res.end(archive.subarray(3)), 20);
    }, 20);
  }, async (url) => {
    assert.equal(await download(url, { chunkChars: 13 }), xml);
  });
});

test('recognises ZIP when the first network packet contains three signature bytes', async () => {
  const xml = '<tv><channel id="split3"><display-name>Split three</display-name></channel></tv>';
  const archive = makeZip('guide.xml', xml, 8);
  await withServer((req, res) => {
    res.write(archive.subarray(0, 3));
    setTimeout(() => res.end(archive.subarray(3)), 20);
  }, async (url) => {
    assert.equal(await download(url, { chunkChars: 13 }), xml);
  });
});
