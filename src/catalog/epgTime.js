/**
 * Channel-specific EPG clock adjustments.
 *
 * A trailing "+N" in a channel name denotes a regional feed whose schedule
 * is N hours ahead of the unsuffixed / "+0" version. XMLTV timestamps remain
 * untouched in storage; callers apply this offset only when querying or
 * displaying a channel's schedule.
 */

/**
 * Reads a regional hour suffix from a channel name.
 *
 * Examples:
 *   "НТВ+2"    -> 120
 *   "НТВ +2"   -> 120
 *   "НТВ+0"    -> 0
 *   "НТВ"      -> 0
 *   "1+1"      -> 60 (any trailing +N is treated as an offset)
 *
 * Any terminal +N marker is recognised, including names such as "1+1" or
 * "Canal+2". A plus sign without a trailing number is not an offset.
 *
 * @param {string} name
 * @returns {number} offset in minutes
 */
export function channelEpgBaseName(name) {
  const text = String(name || '').trim().replace(/\s+(?:HD|SD|UHD|FHD|4K)$/i, '');
  return text.replace(/[\s(]*\+\s*\d{1,2}\s*\)?$/, '').trim();
}

export function channelEpgOffsetMinutes(name) {
  const text = String(name || '').trim().replace(/\s+(?:HD|SD|UHD|FHD|4K)$/i, '');
  const match = /\+\s*(\d{1,2})\s*\)?$/.exec(text);
  if (!match) return 0;
  const hours = Number(match[1]);
  if (!Number.isFinite(hours) || hours < 0 || hours > 14) return 0;
  return hours * 60;
}

/** True only when two channel IDs expose the same ordered programme feed. */
export function sameEpgProgrammeSchedule(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || !left.length || left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return item.start === other.start && item.stop === other.stop
      && String(item.title || '').trim().toLowerCase() === String(other.title || '').trim().toLowerCase();
  });
}

/**
 * Applies a channel's display offset to an absolute EPG timestamp.
 * Do not persist this adjusted value: keep the XMLTV instant in storage.
 *
 * @param {number} timestamp Unix milliseconds
 * @param {number} offsetMinutes
 * @returns {number}
 */
export function applyChannelEpgOffset(timestamp, offsetMinutes) {
  const time = Number(timestamp);
  const offset = Number(offsetMinutes);
  if (!Number.isFinite(time) || !Number.isFinite(offset)) return timestamp;
  return time + offset * 60000;
}
