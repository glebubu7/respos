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
