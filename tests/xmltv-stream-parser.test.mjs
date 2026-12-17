import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/catalog/xmltvStreamParser.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node20',
});
const source = bundled.outputFiles[0].text;
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const { XMLTVStreamParser } = await import(moduleUrl);

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="news">
    <display-name>Новости &amp; Мир</display-name>
    <display-name>News World</display-name>
    <icon src="https://example.test/news.png"/>
  </channel>
  <programme channel="news" start="20261217180000 +0500" stop="20261217190000 +0500">
    <title><![CDATA[Новости &amp; обзор]]></title>
    <desc>Главные события &amp; подробности</desc>
    <category>Новости</category>
  </programme>
</tv>`;

test('streams XMLTV split at arbitrary byte-like text boundaries', () => {
  const channels = [];
  const programmes = [];
  const parser = new XMLTVStreamParser({ nowMs: NOW }, {
    channel: (id, item) => channels.push({ id, item }),
    programme: (id, item) => programmes.push({ id, item }),
    evict: () => assert.fail('Unexpected programme eviction'),
  });

  for (let i = 0; i < XML.length; i += 1) parser.write(XML.slice(i, i + 1));
  parser.finish();

  assert.equal(parser.stats.incomplete, false);
  assert.equal(parser.stats.channelsKept, 1);
  assert.equal(parser.stats.programmesKept, 1);
  assert.equal(channels[0].id, 'news');
  assert.equal(channels[0].item.name, 'Новости & Мир');
  assert.deepEqual(channels[0].item.aliases, ['News World']);
  assert.equal(channels[0].item.icon, 'https://example.test/news.png');
  assert.equal(programmes[0].id, 'news');
  assert.equal(programmes[0].item.title, 'Новости &amp; обзор');
  assert.equal(programmes[0].item.description, 'Главные события & подробности');
  assert.equal(programmes[0].item.category, 'Новости');
  assert.equal(programmes[0].item.start.getTime(), Date.UTC(2026, 11, 17, 8, 0, 0));
});

test('marks a truncated XMLTV document incomplete', () => {
  const parser = new XMLTVStreamParser({ nowMs: NOW }, {
    channel: () => {},
    programme: () => {},
    evict: () => {},
  });
  parser.write('<tv><channel id="news"><display-name>News</display-name></channel>');
  parser.finish();
  assert.equal(parser.stats.incomplete, true);
});

test('rejects writes after finish', () => {
  const parser = new XMLTVStreamParser({ nowMs: NOW });
  parser.write('<tv/>');
  parser.finish();
  assert.throws(() => parser.write('<tv/>'), /after finish/);
});

test('reports malformed programme records instead of silently accepting them', () => {
  const parser = new XMLTVStreamParser({ nowMs: NOW }, {
    channel: () => {},
    programme: () => {},
    evict: () => {},
  });
  parser.write('<tv><channel id="news"><display-name>News</display-name></channel>'
    + '<programme start="20261217130000 +0500" stop="20261217140000 +0500">'
    + '<title>Missing channel id</title></programme></tv>');
  parser.finish();
  assert.equal(parser.stats.incomplete, false);
  assert.equal(parser.stats.malformed, 1);
});


test('keeps programmes nearest to now when the storage ceiling is reached', () => {
  const events = [];
  const xml = '<tv><channel id="news"><display-name>News</display-name></channel>'
    + '<programme channel="news" start="20261217200000 +0500" stop="20261217210000 +0500">'
    + '<title>Later</title></programme>'
    + '<programme channel="news" start="20261217130000 +0500" stop="20261217140000 +0500">'
    + '<title>Sooner</title></programme></tv>';
  const parser = new XMLTVStreamParser({ nowMs: NOW, maxProgrammes: 1 }, {
    channel: () => {},
    programme: (id, item) => events.push({ type: 'programme', id, title: item.title }),
    evict: (id, position) => events.push({ type: 'evict', id, position }),
  });
  parser.write(xml);
  parser.finish();

  assert.equal(parser.stats.programmesKept, 1);
  assert.equal(parser.stats.droppedBudget, 1);
  assert.deepEqual(events, [
    { type: 'programme', id: 'news', title: 'Later' },
    { type: 'evict', id: 'news', position: 0 },
    { type: 'programme', id: 'news', title: 'Sooner' },
  ]);
});
