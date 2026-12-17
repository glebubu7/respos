import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const { fetchEpg } = require('../services/helper/net.js');
const { convertJtvZip, readZipEntries, parsePdt, parseNdx } = require('../services/helper/jtv.js');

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

function makeDeflatedZip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  entries.forEach(({ name, data }) => {
    const nameBytes = Buffer.from(name, 'utf8');
    const compressed = zlib.deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    local.push(header, nameBytes, compressed);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0, 8);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(nameBytes.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, nameBytes);
    offset += header.length + nameBytes.length + compressed.length;
  });
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat(local.concat([centralBytes, end]));
}

function makeJtvArchive() {
  const pdt = Buffer.concat([
    Buffer.from('JTV 3.x TV Program Data\\n\\n\\n', 'binary'),
    Buffer.from([7, 0]),
    Buffer.from([0xCD, 0xEE, 0xE2, 0xEE, 0xF1, 0xF2, 0xE8]),
  ]);
  const ndx = Buffer.alloc(14);
  ndx.writeUInt16LE(1, 0);
  const startMs = Date.UTC(2026, 11, 17, 13, 0, 0);
  const filetime = (startMs + 11644473600000) * 10000;
  ndx.writeUInt32LE(filetime >>> 0, 4);
  ndx.writeUInt32LE(Math.floor(filetime / 4294967296), 8);
  ndx.writeUInt16LE(26, 12);
  return makeDeflatedZip([
    { name: 'Test channel.pdt', data: pdt },
    { name: 'Test channel.ndx', data: ndx },
  ]);
}

test('converts a Teleguide JTV ZIP archive into XMLTV', () => {
  const archive = makeJtvArchive();
  const entries = readZipEntries(archive, {});
  assert.deepEqual(Object.keys(entries).sort(), ['test channel.ndx', 'test channel.pdt']);
  const titles = parsePdt(entries['test channel.pdt'].data);
  assert.equal(titles[26], 'Новости');
  assert.equal(parseNdx(entries['test channel.ndx'].data, titles).length, 1);
  const xml = convertJtvZip(archive);
  assert.ok(xml.includes('<display-name>Test channel</display-name>'));
  assert.ok(xml.includes('start="20261217130000 +0300"'));
  assert.ok(xml.includes('<title>Новости</title>'));
  assert.ok(xml.endsWith('</tv>'));
});

test('reports a damaged JTV ZIP as a format error', async () => {
  await withServer((req, res) => {
    res.setHeader('Content-Type', 'application/zip');
    res.end(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));
  }, async (url) => {
    await assert.rejects(download(url), (error) => {
      assert.equal(error.code, 'format');
      return true;
    });
  });
});

test('downloads JTV ZIP through the EPG helper and emits XMLTV chunks', async () => {
  const archive = makeJtvArchive();
  await withServer((req, res) => {
    res.setHeader('Content-Type', 'application/zip');
    res.write(archive.subarray(0, 2));
    setTimeout(() => res.end(archive.subarray(2)), 10);
  }, async (url) => {
    const xml = await download(url, { chunkChars: 17 });
    assert.ok(xml.includes('<channel id="jtv-test%20channel">'));
    assert.ok(xml.includes('<title>News</title>'));
    assert.ok(xml.endsWith('</tv>'));
  });
});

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

test('decompresses HTTP Content-Encoding gzip as well as gzip files without that header', async () => {
  const xml = '<tv><channel id="encoded"><display-name>HTTP gzip</display-name></channel></tv>';
  const compressed = zlib.gzipSync(Buffer.from(xml, 'utf8'));

  await withServer((req, res) => {
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'application/xml' });
    res.end(compressed);
  }, async (url) => {
    assert.equal(await download(url, { chunkChars: 13 }), xml);
  });
});

test('rejects an HTTP response whose body is interrupted before completion', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.write('<tv><channel id="cut">');
    setTimeout(() => res.destroy(), 20);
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
