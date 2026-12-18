import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChannelIcons } from '../src/catalog/channelIcons.js';

test('extracts only XMLTV channel icon records', () => {
  const xml = `<?xml version="1.0"?><tv>
    <channel id="one.tv"><display-name>Первый канал</display-name><icon src="https://img.example/one.png"/></channel>
    <channel id="two.tv"><display-name>News &amp; Info</display-name><icon src="https://img.example/two.png"/></channel>
    <programme channel="one.tv" start="20260101000000 +0000"><title>Ignored programme</title></programme>
  </tv>`;
  const parsed = parseChannelIcons(xml);
  assert.equal(parsed.channels, 2);
  assert.equal(parsed.map['id:onetv'].icon, 'https://img.example/one.png');
  assert.equal(parsed.map['name:первыйканал'].id, 'one.tv');
  assert.equal(parsed.map['name:newsinfo'].id, 'two.tv');
  assert.equal(Object.keys(parsed.map).some((key) => key.indexOf('programme') >= 0), false);
});

test('does not guess when two channels share a display name', () => {
  const xml = `<tv>
    <channel id="one"><display-name>News</display-name><icon src="https://img.example/one.png"/></channel>
    <channel id="two"><display-name>News</display-name><icon src="https://img.example/two.png"/></channel>
  </tv>`;
  const parsed = parseChannelIcons(xml);
  assert.equal(parsed.map['name:news'], null);
});
