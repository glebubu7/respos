import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyChannelEpgOffset,
  channelEpgOffsetMinutes,
  channelEpgBaseName,
  sameEpgProgrammeSchedule,
} from '../src/catalog/epgTime.js';

test('reads a trailing regional offset from channel names', () => {
  assert.equal(channelEpgOffsetMinutes('НТВ+0'), 0);
  assert.equal(channelEpgOffsetMinutes('НТВ+2'), 120);
  assert.equal(channelEpgOffsetMinutes('НТВ +2'), 120);
  assert.equal(channelEpgOffsetMinutes('НТВ   +2'), 120);
  assert.equal(channelEpgOffsetMinutes('НТВ\t+2'), 120);
  assert.equal(channelEpgOffsetMinutes('НТВ HD +4'), 240);
  assert.equal(channelEpgOffsetMinutes('Россия 1 +2 HD'), 120);
  assert.equal(channelEpgBaseName('Россия 1 +2 HD'), 'Россия 1');
});

test('treats any trailing plus-number as an offset', () => {
  assert.equal(channelEpgOffsetMinutes('НТВ'), 0);
  assert.equal(channelEpgOffsetMinutes('1+1'), 60);
  assert.equal(channelEpgOffsetMinutes('Canal+2'), 120);
  assert.equal(channelEpgOffsetMinutes('Canal+'), 0);
  assert.equal(channelEpgOffsetMinutes('Канал 2'), 0);
  assert.equal(channelEpgOffsetMinutes('НТВ+15'), 0);
  assert.equal(channelEpgOffsetMinutes('НТВ+2 HD'), 120);
});

test('applies the regional offset in milliseconds without mutating the input', () => {
  const start = Date.UTC(2026, 11, 17, 10, 0, 0);
  assert.equal(applyChannelEpgOffset(start, channelEpgOffsetMinutes('НТВ+2')),
    Date.UTC(2026, 11, 17, 12, 0, 0));
  assert.equal(applyChannelEpgOffset(start, 0), start);
});

test('compares programme feeds before applying regional offsets', () => {
  const base = [{ start: 1, stop: 2, title: 'Новости' }, { start: 2, stop: 3, title: 'Фильм' }];
  assert.equal(sameEpgProgrammeSchedule(base, base.map((item) => ({ ...item }))), true);
  assert.equal(sameEpgProgrammeSchedule(base, [{ ...base[0] }, { ...base[1], start: 4 }]), false);
  assert.equal(sameEpgProgrammeSchedule(base, [{ ...base[0] }, { ...base[1], title: 'Другое' }]), false);
});
