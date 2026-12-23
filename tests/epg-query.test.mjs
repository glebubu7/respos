import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  programmeForChannel,
  programmeWindow,
  programmesInRange,
} from '../src/catalog/epgQuery.js';

const base = Date.UTC(2026, 11, 17, 10, 0, 0);
const programmes = [
  { id: 'p1', start: base - 7200000, stop: base - 3600000, title: 'Earlier' },
  { id: 'p2', start: base - 3600000, stop: base + 3600000, title: 'Current at baseline' },
  { id: 'p3', start: base + 3600000, stop: base + 7200000, title: 'Next at baseline' },
  { id: 'p4', start: base + 7200000, stop: base + 10800000, title: 'Later' },
];

test('applies channel offset to returned copies, not stored XMLTV records', () => {
  const source = { ...programmes[1] };
  const shown = programmeForChannel(source, 'НТВ+2', 120);
  assert.equal(shown.start, source.start + 7200000);
  assert.equal(shown.stop, source.stop + 7200000);
  assert.equal(source.start, programmes[1].start);
  assert.equal(shown.offsetMinutes, 120);
});

test('selects previous/current/next using the channel-adjusted clock', () => {
  const window = programmeWindow(programmes, 'НТВ+2', base + 7200000, 3, 120);
  assert.equal(window.offsetMinutes, 120);
  assert.equal(window.previous.title, 'Earlier');
  assert.equal(window.current.title, 'Current at baseline');
  assert.deepEqual(window.next.map((item) => item.title), [
    'Next at baseline', 'Later',
  ]);
});

test('does not infer an offset from a channel name; callers must resolve feed identity first', () => {
  const window = programmeWindow(programmes, 'НТВ+2', base, 2);
  assert.equal(window.offsetMinutes, 0);
  assert.equal(window.current.title, 'Current at baseline');
});

test('returns only programmes intersecting the display-time range', () => {
  const items = programmesInRange(programmes, 'НТВ+2', base + 7200000, base + 14400000, 120);
  assert.deepEqual(items.map((item) => item.title), [
    'Current at baseline', 'Next at baseline',
  ]);
});

test('handles empty data and limits future entries', () => {
  const empty = programmeWindow([], 'НТВ', base);
  assert.equal(empty.previous, null);
  assert.equal(empty.current, null);
  assert.deepEqual(empty.next, []);

  const window = programmeWindow(programmes, 'НТВ', base, 1);
  assert.equal(window.next.length, 1);
});
