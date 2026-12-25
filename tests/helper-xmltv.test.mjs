import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { XmltvParser, parseXmltvDate } = require('../services/helper/xmltv.js');

test('helper XMLTV parser accepts fragmented XML and split entities', () => {
  const channels = [];
  const programmes = [];
  const parser = new XmltvParser({
    onChannel: (item) => channels.push(item),
    onProgramme: (item) => programmes.push(item),
  });
  const xml = '<?xml version="1.0"?>\n<!DOCTYPE tv [<!ENTITY local "ignored">]><tv>' +
    '<channel id="one"><display-name>Первый &amp; второй</display-name><icon src="https://example.test/logo.png"/></channel>' +
    '<programme channel="one" start="20261218120000 +0300" stop="20261218130000 +0300">' +
    '<title>Новости &amp; погода</title><desc>Описание</desc><category>Новости</category></programme></tv>';
  for (let i = 0; i < xml.length; i += 7) parser.feed(xml.slice(i, i + 7));
  const counts = parser.finish();
  assert.deepEqual(counts, { channels: 1, programmes: 1 });
  assert.equal(channels[0].names[0], 'Первый & второй');
  assert.equal(Object.prototype.hasOwnProperty.call(channels[0], 'icon'), false);
  assert.equal(programmes[0].title, 'Новости & погода');
  assert.equal(Object.prototype.hasOwnProperty.call(programmes[0], 'description'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(programmes[0], 'categories'), false);
});

test('helper XMLTV parser accepts a UTF-8 BOM before the XML declaration', () => {
  const channels = [];
  const parser = new XmltvParser({ onChannel: (item) => channels.push(item) });
  parser.feed('\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<tv><channel id="one"><display-name>One</display-name></channel></tv>');
  assert.deepEqual(parser.finish(), { channels: 1, programmes: 0 });
  assert.equal(channels[0].id, 'one');
});

test('helper XMLTV parser rejects incomplete documents before activation', () => {
  const parser = new XmltvParser({});
  parser.feed('<tv><channel id="one"><display-name>One</display-name></channel>');
  assert.throws(() => parser.finish(), /incomplete|Missing/i);
});

test('XMLTV timezone offsets are converted to UTC milliseconds', () => {
  assert.equal(
    parseXmltvDate('20261218120000 +0300'),
    Date.UTC(2026, 11, 18, 9, 0, 0)
  );
  assert.equal(parseXmltvDate('20261318120000 +0300'), null);
});

test('webOS XMLTV import has no fixed file, channel or programme size ceiling', async () => {
  const fs = await import('node:fs/promises');
  const net = await fs.readFile(new URL('../services/helper/net.js', import.meta.url), 'utf8');
  const service = await fs.readFile(new URL('../services/helper/service.js', import.meta.url), 'utf8');
  const engine = await fs.readFile(new URL('../src/catalog/epgEngine.js', import.meta.url), 'utf8');
  assert.ok(net.includes('opts.maxBytes === 0 ? Infinity'));
  assert.ok(net.includes('opts.maxArchiveBytes === 0 ? Infinity'));
  assert.match(service, /maxBytes: 0/);
  assert.match(service, /maxArchiveBytes: 0/);
  assert.match(engine, /maxBytes: 0/);
  assert.doesNotMatch(service, /channelCount > 20000|programmeCount > 250000/);
});

test('helper EPG storage does not depend on setImmediate in webOS service runtime', async () => {
  const fs = await import('node:fs/promises');
  const service = await fs.readFile(new URL('../services/helper/service.js', import.meta.url), 'utf8');
  assert.doesNotMatch(service, /\bsetImmediate\s*\(/);
  assert.match(service, /setTimeout\(function \(\) \{ flush\(done\); \}, 0\)/);
});

test('helper parser stays within the ES5 syntax accepted by older webOS services', async () => {
  const fs = await import('node:fs/promises');
  const parser = await fs.readFile(new URL('../services/helper/xmltv.js', import.meta.url), 'utf8');
  const service = await fs.readFile(new URL('../services/helper/service.js', import.meta.url), 'utf8');
  assert.doesNotMatch(parser, /=>|\b(?:const|let|class)\s+[A-Za-z_$]/);
  assert.doesNotMatch(service, /=>|\b(?:const|let|class)\s+[A-Za-z_$]/);
});


test('XMLTV import verifies the temporary file exists and reports its on-disk size before parsing', async () => {
  const fs = await import('node:fs/promises');
  const service = await fs.readFile(new URL('../services/helper/service.js', import.meta.url), 'utf8');
  const engine = await fs.readFile(new URL('../src/catalog/epgEngine.js', import.meta.url), 'utf8');
  const settings = await fs.readFile(new URL('../src/screens/settings.js', import.meta.url), 'utf8');
  assert.match(service, /fs\.stat\(tempFile/);
  assert.match(service, /failedStage = 'file-check'/);
  assert.match(service, /!tempFileExists \|\| downloadedFileBytes <= 0/);
  assert.match(service, /reportProgress\('file-check', false\)/);
  assert.match(service, /Keep the downloaded XMLTV file after a failed import/);
  const failureCleanup = service.slice(service.indexOf('function cleanupAndFail'), service.indexOf('function beginParsing'));
  assert.doesNotMatch(failureCleanup, /removeTree\(tempFile/);
  assert.match(engine, /fileExists: progress\.fileExists === true/);
  assert.match(settings, /Проверка временного файла/);
  assert.match(settings, /размер на диске/);
  assert.match(service, /programmeChannelCount/);
  assert.match(service, /programmeChannels: programmeChannelCount/);
  assert.match(engine, /programmeChannels: Number\(progress\.programmeChannels\)/);
  assert.match(settings, /телепрограмма есть у/);
  assert.match(service, /measureDirectoryBytes\(generationDir/);
  assert.match(engine, /indexBytes: Number\(progress\.indexBytes\)/);
  assert.match(settings, /размер справочника/);
});

test('XMLTV import checks free disk space and inventories previous temporary downloads before starting', async () => {
  const fs = await import('node:fs/promises');
  const service = await fs.readFile(new URL('../services/helper/service.js', import.meta.url), 'utf8');
  const settings = await fs.readFile(new URL('../src/screens/settings.js', import.meta.url), 'utf8');
  assert.match(service, /function inspectEpgStorage\(storageDir, callback\)/);
  assert.match(service, /execFile\('df', \['-Pk', storageDir\]/);
  assert.match(service, /var EPG_ROOT = path\.join\(EPG_TEMP_ROOT, 'epg'\)/);
  assert.match(service, /storageFreeBytes < 80 \* 1024 \* 1024/);
  assert.match(service, /staleTempFiles: staleTempFiles/);
  assert.match(settings, /Проверка свободного места/);
  assert.match(settings, /старых XML:/);
});
