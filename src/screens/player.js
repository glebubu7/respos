/**
 * Full-screen live player.
 *
 * Where ProsperoTV demuxes MPEG-TS and drives the PS5's hardware decoders
 * itself (src/iptv_player.cpp, src/iptv_stream.cpp, src/iptv_native_backend.c),
 * a webOS app hands the stream address to an HTML <video> element and the
 * TV's own media pipeline does the rest: HLS, MPEG-TS and DASH, with
 * hardware H.264/HEVC (and VP9/AV1 on newer sets) decoding.
 *
 * What this screen adds on top, following ProsperoTV's behaviour:
 * - a tuning screen until the first picture, and a timeout;
 * - automatic fallback to the channel's other streams when one fails;
 * - recovery from stalled live streams (reload once before giving up);
 * - zapping with Up/Down and CH+/CH- through the list it was opened from;
 * - a banner with the channel's name and details when it opens;
 * - a statistics overlay (Blue), favourites (Green), a stream picker;
 * - a specific reason when a channel can't be played (see diagnose()).
 *
 * Not possible with <video> on webOS, so not ported: custom request headers
 * per stream, audio/subtitle track menus for all stream types, timeshift,
 * recording, multiview, and codec/bitrate statistics.
 */
import { h, icon } from '../util/dom.js';
import { Screen } from '../ui/router.js';
import { focus, pushLayer } from '../nav/focus.js';
import { KEY, colorOf, directionOf, isEnter } from '../util/keys.js';
import { bindLogo } from '../cache/logoCache.js';
import { catalog, onCatalogChange } from '../catalog/catalog.js';
import { getEpgWindow } from '../catalog/epgEngine.js';
import { inspectEpgPwChannel } from '../catalog/epgPw.js';
import { getSettings } from '../settings.js';
import { listSources } from '../catalog/sources.js';
import { getBackupStreams, recordSuccessfulStream } from '../catalog/failover.js';
import { addRecent, setFailed } from '../userdata.js';
import { probe, describeStatus } from '../net/http.js';
import { initials, qualityLabel } from '../ui/channelGrid.js';
import {
  describeStream, hostOf, isFav, lastPlayed, showChannelInfo, toggleFav,
} from '../ui/channelActions.js';
import { chooseOption, toast, openModal } from '../ui/overlay.js';

/** How long the channel banner stays up (ms). */
const BANNER_MS = 12000;
/** A playing stream that buffers this long (ms) is reloaded once. */
const STALL_MS = 15000;
/** Zapping waits this long (ms) after the last key so quick presses skip channels. */
const ZAP_DELAY_MS = 450;

/** Stream that worked last for each channel this session (key → index). */
const workingStream = new Map();

export class PlayerScreen extends Screen {
  /**
   * @param {{list: Object[], index: number}} item  the list to zap through
   * @param {{stream?: number}} [extra]  start with this stream
   */
  constructor(item, extra) {
    super();
    this.fullscreen = true;
    this.el.className = 'screen player-screen no-scroll';
    this.list = item.list && item.list.length ? item.list : [];
    this.index = Math.max(0, Math.min(item.index || 0, this.list.length - 1));
    this.forcedStream = extra && typeof extra.stream === 'number' ? extra.stream : null;
    /** Generation counter: events from an older tune are ignored. */
    this.gen = 0;
    this.timers = {};
    this.showStats = false;
    this.popControls = null;
    this.popError = null;
    this.epgTimer = null;
    this.epgRequest = 0;
    this.epgBannerRequest = 0;
    /** Channels that failed during this player session; used for silent auto-skip. */
    this.autoFailedChannels = new Set();
    this.frozenFrame = null;
    this.backupQueue = [];
    this.backupMode = false;
    this.backupCandidate = null;
    this.backupSearchStarted = false;

    this.video = h('video', { class: 'player-video', autoplay: true, preload: 'auto' });
    this.tuneEl = h('div', { class: 'tune-overlay' });
    this.bufferEl = h('div', { class: 'buffering' }, h('div', { class: 'spinner' }));
    this.bannerEl = h('div', { class: 'banner' });
    this.statsEl = h('div', { class: 'stats-overlay' });
    this.controlsEl = h('div', { class: 'player-controls no-scroll' });
    this.errorEl = h('div', { class: 'player-error no-scroll' });
    for (const el of [this.video, this.tuneEl, this.bufferEl, this.bannerEl, this.statsEl, this.controlsEl, this.errorEl]) {
      this.el.appendChild(el);
    }
    this.bindVideoEvents();
  }

  /** The channel on screen. */
  channel() {
    return this.list[this.index] || null;
  }

  mount() {
    this.unsubscribeCatalog = onCatalogChange(() => this.refreshChannelArtwork());
    this.tuneChannel();
  }

  /** Rebuild visible player artwork after the asynchronous logo index refresh. */
  refreshChannelArtwork() {
    const ch = this.channel();
    if (!ch) return;
    const latest = catalog.byKey && catalog.byKey.get(ch.k);
    if (latest && latest.l) ch.l = latest.l;
    if (this.bannerEl.classList.contains('visible')) this.showBanner();
    if (this.tuneEl.classList.contains('visible')) this.showTuning(true);
    if (this.popControls && this.controlsHeader) this.renderControlsHeader();
  }

  /** Channel identity shown at the top of the OK menu. */
  renderControlsHeader() {
    const ch = this.channel();
    if (!ch) return;
    const header = h('div', { class: 'controls-channel' }, [
      this.logoBox(ch, 'controls-logo'),
      h('div', { class: 'controls-channel-text' }, [
        h('div', { class: 'controls-channel-number' }, this.list.length > 1 ? `${this.index + 1} / ${this.list.length}` : 'КАНАЛ'),
        h('div', { class: 'controls-channel-name' }, ch.n),
      ]),
    ]);
    if (this.controlsHeader && this.controlsHeader.parentNode) {
      this.controlsHeader.parentNode.replaceChild(header, this.controlsHeader);
    }
    this.controlsHeader = header;
  }

  focusDefault() { /* nothing focusable until a panel opens */ }

  destroy() {
    this.gen += 1;
    for (const k of Object.keys(this.timers)) clearTimeout(this.timers[k]);
    clearInterval(this.statsTimer);
    this.stopEpgUpdates();
    if (this.unsubscribeCatalog) this.unsubscribeCatalog();
    this.unsubscribeCatalog = null;
    this.stopVideo();
    if (this.popControls) this.popControls();
    if (this.popError) this.popError();
    super.destroy();
  }

  // -------------------------------------------------------------------------
  // Video element
  // -------------------------------------------------------------------------

  /** Releases the TV's decoder (removing src and calling load() does that). */
  stopVideo() {
    try {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
    } catch (e) { /* already stopped */ }
  }

  bindVideoEvents() {
    const v = this.video;
    v.addEventListener('playing', () => this.onPlaying());
    v.addEventListener('waiting', () => this.onWaiting());
    v.addEventListener('stalled', () => this.onWaiting());
    v.addEventListener('timeupdate', () => this.onProgress());
    v.addEventListener('error', () => {
      if (!v.getAttribute('src')) return; // our own stopVideo()
      const code = v.error ? v.error.code : 0;
      this.fail(code === 3 ? 'decode' : code === 4 ? 'unsupported' : 'network', code);
    });
    v.addEventListener('ended', () => {
      // A live stream should never end: reload once, then give up.
      if (this.tuned) this.recover('ended');
    });
  }

  setTimer(name, ms, fn) {
    clearTimeout(this.timers[name]);
    this.timers[name] = setTimeout(fn, ms);
  }

  clearTimer(name) {
    clearTimeout(this.timers[name]);
    this.timers[name] = null;
  }

  // -------------------------------------------------------------------------
  // Tuning
  // -------------------------------------------------------------------------

  /** Starts the current channel from its preferred stream. */
  tuneChannel() {
    this.clearFrozenFrame();
    this.clearTimer('auto-skip');
    this.clearTimer('auto-return');
    this.clearTimer('reconnect');
    this.reconnectCount = 0;
    const ch = this.channel();
    if (!ch) return;
    lastPlayed.key = ch.k;
    this.hideError();
    this.attempts = [];
    this.tried = new Set();
    this.backupQueue = [];
    this.backupMode = false;
    this.backupCandidate = null;
    this.backupSearchStarted = false;

    if (ch.available === false || !Array.isArray(ch.s) || !ch.s.length) {
      this.forcedStream = null;
      this.gen += 1;
      this.stopVideo();
      this.showTuning(false);
      this.skipFailedChannel();
      return;
    }

    let first = -1;
    if (this.forcedStream !== null && ch.s[this.forcedStream] && ch.s[this.forcedStream].u) {
      first = this.forcedStream;
    } else if (workingStream.has(ch.k) && ch.s[workingStream.get(ch.k)] && ch.s[workingStream.get(ch.k)].u) {
      first = workingStream.get(ch.k);
    } else {
      first = ch.s.findIndex((stream) => stream && stream.u);
    }

    this.forcedStream = null;
    if (first < 0) {
      this.gen += 1;
      this.stopVideo();
      this.showTuning(false);
      this.skipFailedChannel();
      return;
    }

    this.showBanner();
    this.tuneStream(first);
  }

  /** Opens one stream of the current channel. */
  tuneStream(i) {
    const ch = this.channel();
    const stream = ch && Array.isArray(ch.s) ? ch.s[i] : null;
    if (!ch || ch.available === false || !Number.isInteger(i) || !stream || !stream.u) {
      if (ch && this.tried) {
        this.tried.add(i);
        this.fail('unsupported', 0);
      }
      return;
    }
    this.gen += 1;
    this.streamIndex = i;
    this.tried.add(i);
    this.tuned = false;
    this.recovered = false;
    this.clearTimer('stall');
    this.clearTimer('reconnect');
    this.showTuning(true);
    this.bufferEl.classList.remove('visible');
    try {
      this.video.src = stream.u;
      this.video.load();
      const p = this.video.play();
      if (p && p.catch) p.catch(() => { /* errors arrive as 'error' events */ });
    } catch (e) {
      this.fail('unsupported', 0);
      return;
    }
    const gen = this.gen;
    const seconds = getSettings().tuneTimeout || 15;
    this.setTimer('tune', seconds * 1000, () => {
      if (gen === this.gen && !this.tuned) this.fail('timeout', 0);
    });
  }

  onPlaying() {
    this.clearTimer('stall');
    this.bufferEl.classList.remove('visible');
    if (this.tuned) return;
    this.tuned = true;
    this.clearFrozenFrame();
    this.reconnectCount = 0;
    this.clearTimer('tune');
    this.clearTimer('reconnect');
    this.showTuning(false);
    const ch = this.channel();
    const src = catalog.source ? catalog.source.id : '';
    workingStream.set(ch.k, this.streamIndex);
    recordSuccessfulStream(ch, this.backupCandidate ? this.backupCandidate.sourceId : src,
      this.backupCandidate ? this.backupCandidate.stream.u : (ch.s[this.streamIndex] && ch.s[this.streamIndex].u));
    if (this.backupMode && this.backupCandidate) {
      toast('Переключено на плейлист: ' + this.backupCandidate.sourceName);
      // Keep backupMode active while this alternate is playing so a later
      // failure continues with the next provider instead of returning to A.
    }
    addRecent(src, ch);
    setFailed(src, ch.k, false);
    this.autoFailedChannels.delete(ch.k);
    this.updateStats();
  }

  onWaiting() {
    if (!this.tuned) return;
    this.bufferEl.classList.add('visible');
    const gen = this.gen;
    if (!this.timers.stall) {
      this.setTimer('stall', STALL_MS, () => {
        this.timers.stall = null;
        if (gen === this.gen) this.recover('stall');
      });
    }
  }

  onProgress() {
    if (this.timers.stall && !this.video.paused) {
      // Moving again: cancel the stall check.
      this.clearTimer('stall');
      this.bufferEl.classList.remove('visible');
    }
  }

  /**
   * Live streams sometimes stall on stale segments; ProsperoTV recovers
   * "without discarding the channel immediately". Reload the same stream
   * once, then treat it as failed.
   */
  recover(reason) {
    if (this.recovered) {
      this.fail(reason, 0);
      return;
    }
    this.captureLastFrame();
    const i = this.streamIndex;
    this.tuneStream(i);
    this.recovered = true;
  }

  /**
   * Records a failed stream and moves on to the next untried one, or shows
   * the error panel when none is left.
   * @param {string} reason 'timeout' | 'network' | 'decode' | 'unsupported' | 'stall' | 'ended'
   * @param {number} code   MediaError code, if any
   */
  fail(reason, code) {
    const ch = this.channel();
    if (!ch || this.errorShown) return;
    this.clearTimer('tune');
    this.clearTimer('stall');
    this.captureLastFrame();
    this.attempts.push({ stream: this.streamIndex, reason, code });
    if (this.backupMode) {
      this.tryNextBackup();
      return;
    }
    const streams = Array.isArray(ch.s) ? ch.s : [];
    let next = -1;
    for (let i = 0; i < streams.length; i += 1) {
      if (!this.tried.has(i)) {
        next = i;
        break;
      }
    }
    if (next >= 0) {
      this.tuneStream(next);
      return;
    }

    // After exhausting streams in the active playlist, optionally search
    // other cached playlists. The feature is opt-in and defaults to off.
    if (getSettings().backupFailover) {
      this.scheduleBackupSearch();
      return;
    }
    this.scheduleReconnect();
  }

  /** Waits the configured interval before searching other cached playlists. */
  scheduleBackupSearch() {
    if (this.backupSearchStarted) {
      this.tryNextBackup();
      return;
    }
    this.backupSearchStarted = true;
    const seconds = Math.max(10, Math.min(60, Number(getSettings().backupDelay) || 15));
    this.clearTimer('tune');
    this.clearTimer('stall');
    this.tuned = false;
    this.showTuning(true);
    this.bufferEl.classList.remove('visible');
    const gen = this.gen;
    this.setTimer('backup-delay', seconds * 1000, async () => {
      if (gen !== this.gen || this.tuned) return;
      try {
        const ch = this.channel();
        const activeId = catalog.source ? catalog.source.id : '';
        this.backupQueue = await getBackupStreams(ch, activeId);
      } catch (error) {
        this.backupQueue = [];
      }
      if (gen === this.gen) this.tryNextBackup();
    });
  }

  /** Tries the next ranked backup candidate without changing channel identity. */
  tryNextBackup() {
    this.clearTimer('tune');
    this.clearTimer('stall');
    const candidate = this.backupQueue && this.backupQueue.shift();
    if (!candidate) {
      this.backupMode = false;
      this.backupCandidate = null;
      this.scheduleReconnect();
      return;
    }
    this.backupMode = true;
    this.backupCandidate = candidate;
    this.gen += 1;
    this.tuned = false;
    this.recovered = false;
    this.streamIndex = -1;
    this.showTuning(true);
    this.bufferEl.classList.remove('visible');
    try {
      this.video.src = candidate.stream.u;
      this.video.load();
      const p = this.video.play();
      if (p && p.catch) p.catch(() => {});
    } catch (error) {
      this.tryNextBackup();
      return;
    }
    const gen = this.gen;
    const seconds = getSettings().tuneTimeout || 15;
    this.setTimer('tune', seconds * 1000, () => {
      if (gen === this.gen && !this.tuned) this.fail('timeout', 0);
    });
  }

  /**
   * Retry the selected channel in the background. Delay grows from 2s to
   * 30s, while the tuning overlay and indeterminate progress bar stay visible.
   */
  scheduleReconnect() {
    const ch = this.channel();
    if (!ch || !Array.isArray(ch.s) || !ch.s.some((stream) => stream && stream.u)) return;
    this.clearTimer('tune');
    this.clearTimer('stall');
    this.tried = new Set();
    this.backupSearchStarted = false;
    this.backupMode = false;
    this.backupCandidate = null;
    const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(this.reconnectCount || 0, 4)));
    this.reconnectCount = (this.reconnectCount || 0) + 1;
    this.tuned = false;
    this.showTuning(true);
    this.bufferEl.classList.remove('visible');
    const gen = this.gen;
    this.setTimer('reconnect', delay, () => {
      if (gen !== this.gen) return;
      const current = this.channel();
      if (!current || current.k !== ch.k) return;
      const preferred = workingStream.has(ch.k) ? workingStream.get(ch.k) : 0;
      const first = current.s[preferred] && current.s[preferred].u
        ? preferred
        : current.s.findIndex((stream) => stream && stream.u);
      if (first >= 0) this.tuneStream(first);
    });
  }

  /**
   * Silently move past a channel whose every stream failed.
   * Public playlists routinely contain dead links; a modal for each one
   * interrupts normal channel surfing. We try every other channel once.
   */
  skipFailedChannel() {
    const ch = this.channel();
    if (!ch) return;
    this.clearTimer('tune');
    this.clearTimer('stall');
    this.gen += 1;
    this.stopVideo();
    this.showTuning(false);
    this.bufferEl.classList.remove('visible');
    this.autoFailedChannels.add(ch.k);
    setFailed(catalog.source ? catalog.source.id : '', ch.k, true);

    for (let step = 1; step < this.list.length; step += 1) {
      const candidate = (this.index + step) % this.list.length;
      const next = this.list[candidate];
      if (!next || this.autoFailedChannels.has(next.k) || next.available === false) continue;
      if (!Array.isArray(next.s) || !next.s.some((stream) => stream && stream.u)) continue;

      this.index = candidate;
      this.streamIndex = 0;
      this.attempts = [];
      this.tried = new Set();
      toast(`${ch.n}: поток недоступен. Переключаем канал…`);
      this.showBanner();
      this.showTuning(true);
      this.setTimer('auto-skip', 700, () => this.tuneChannel());
      return;
    }

    this.hideError();
    toast('Не удалось найти работающий канал в этом списке. Возвращаемся к списку каналов.');
    this.setTimer('auto-return', 2400, () => this.router.back());
  }

  // -------------------------------------------------------------------------
  // Zapping
  // -------------------------------------------------------------------------

  /** Moves to the next (+1) or previous (-1) channel of the list. */
  zap(delta) {
    this.clearTimer('auto-skip');
    this.clearTimer('auto-return');
    this.clearTimer('reconnect');
    this.reconnectCount = 0;
    if (this.list.length < 2) return;

    const start = this.index;
    let next = -1;
    for (let step = 1; step < this.list.length; step += 1) {
      const candidate = (start + delta * step % this.list.length + this.list.length) % this.list.length;
      const ch = this.list[candidate];
      if (ch && ch.available !== false && Array.isArray(ch.s) && ch.s.some((stream) => stream && stream.u)) {
        next = candidate;
        break;
      }
    }

    if (next < 0) {
      toast('Нет других доступных каналов');
      return;
    }

    this.index = next;
    this.clearFrozenFrame();
    this.gen += 1;
    this.streamIndex = 0;
    this.hideError();
    this.stopVideo();
    this.showBanner();
    this.showTuning(true);
    // Wait for the last of a quick series of presses before tuning.
    this.setTimer('zap', ZAP_DELAY_MS, () => this.tuneChannel());
  }

  // -------------------------------------------------------------------------
  // Overlays
  // -------------------------------------------------------------------------

  /** Logo box with initials underneath (the logo covers them when it loads). */
  logoBox(ch, cls) {
    const img = h('img', { class: 'tile-logo', alt: '' });
    const box = h('div', { class: `tile-plate ${cls || ''}` }, [h('span', { class: 'tile-initials' }, initials(ch.n)), img]);
    const epgLogo = catalog.epgMatches && catalog.epgMatches[ch.k] ? catalog.epgMatches[ch.k].icon : '';
    bindLogo(img, ch.l || epgLogo);
    return box;
  }

  /** Best-effort freeze of the last decoded picture before replacing a failed stream. */
  captureLastFrame() {
    if (this.frozenFrame) return true;
    if (!this.video.videoWidth || !this.video.videoHeight) return false;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = this.video.videoWidth;
      canvas.height = this.video.videoHeight;
      const context = canvas.getContext('2d');
      context.drawImage(this.video, 0, 0, canvas.width, canvas.height);
      this.frozenFrame = canvas.toDataURL('image/jpeg', 0.82);
      this.tuneEl.style.backgroundImage = 'url("' + this.frozenFrame + '")';
      this.tuneEl.classList.add('has-frozen-frame');
      this.video.pause();
      return true;
    } catch (error) {
      // Some cross-origin streams prohibit canvas capture. Keep retrying anyway.
      return false;
    }
  }

  clearFrozenFrame() {
    this.frozenFrame = null;
    this.tuneEl.style.backgroundImage = '';
    this.tuneEl.classList.remove('has-frozen-frame');
  }

  showTuning(on) {
    this.tuneEl.innerHTML = '';
    this.tuneEl.classList.toggle('visible', !!on);
    if (!on) {
      this.clearFrozenFrame();
      return;
    }
    this.tuneEl.appendChild(h('div', { class: 'tune-card' }, [h('div', { class: 'spinner' })]));
    this.tuneEl.classList.toggle('has-frozen-frame', !!this.frozenFrame);
  }

  showBanner() {
    const ch = this.channel();
    if (!ch) return;
    const meta = [ch.c.join(', '), ch.co.join(', '), ch.la.join(', ')].filter(Boolean).join(' · ');
    const badges = [];
    if (ch.q) badges.push(h('span', { class: 'badge' }, qualityLabel(ch.q)));
    if (ch.g) badges.push(h('span', { class: 'badge warn' }, 'Geo-blocked'));
    if (ch.p) badges.push(h('span', { class: 'badge' }, 'Part-time'));
    if (isFav(ch)) badges.push(h('span', { class: 'badge fav' }, '♥ Favourite'));
    this.bannerEl.innerHTML = '';
    this.bannerEl.appendChild(this.logoBox(ch, 'banner-logo'));
    this.bannerEl.appendChild(h('div', { class: 'banner-text' }, [
      h('div', { class: 'banner-position' }, [
        h('span', { class: 'banner-channel-count' }, this.list.length > 1 ? `${this.index + 1} / ${this.list.length}` : ''),
        h('span', { class: 'banner-epg-debug' }, 'JSON: … · ID: … · API: …'),
      ]),
      h('div', { class: 'banner-name' }, ch.n),
      meta ? h('div', { class: 'banner-meta' }, meta) : null,
      h('div', { class: 'banner-badges' }, badges),
      h('div', { class: 'banner-hint' }, 'OK · ▲▼ каналы · Green избранное · Blue статистика'),
    ]));
    this.bannerEpgEl = h('div', { class: 'banner-epg' });
    this.bannerEl.appendChild(this.bannerEpgEl);
    this.bannerEl.classList.add('visible');
    this.updateBannerEpg(ch);
    this.setTimer('banner', BANNER_MS, () => this.bannerEl.classList.remove('visible'));
  }

  /** Shows current and next programmes from XMLTV or the epg.pw directory/API. */
  async updateBannerEpg(channel) {
    const requestId = ++this.epgBannerRequest;
    const target = this.bannerEpgEl;
    if (!target) return;
    target.innerHTML = '';
    const currentSection = h('div', { class: 'banner-epg-section' }, [
      h('div', { class: 'banner-epg-label' }, 'СЕЙЧАС'),
      h('div', { class: 'banner-epg-title' }, 'Загрузка телепрограммы…'),
    ]);
    const nextSection = h('div', { class: 'banner-epg-section' }, [
      h('div', { class: 'banner-epg-label' }, 'ДАЛЕЕ'),
      h('div', { class: 'banner-epg-title' }, 'Ожидание данных…'),
    ]);
    target.appendChild(currentSection);
    target.appendChild(nextSection);
    const match = catalog.epgMatches && catalog.epgMatches[channel.k];
    const debug = target.parentNode && target.parentNode.querySelector('.banner-epg-debug');
    const setDebug = (value) => { if (debug) debug.textContent = value; };
    setDebug('JSON: загрузка · ID: поиск · API: ожидание');
    try {
      // Inspect the bundled directory independently, then load XMLTV/epg.pw data.
      const directory = await inspectEpgPwChannel(channel);
      if (requestId !== this.epgBannerRequest || this.channel() !== channel || !this.bannerEl.classList.contains('visible')) return;
      const jsonStatus = directory.directoryLoaded ? 'JSON: OK (' + directory.directoryCount + ')' : 'JSON: ОШИБКА';
      const idStatus = directory.channelId ? 'ID: ' + directory.channelId : 'ID: НЕ НАЙДЕН';
      setDebug(jsonStatus + ' · ' + idStatus + ' · API: ожидание');
      const windowData = await getEpgWindow(match && match.channelId || '', channel.n, Date.now(), 2, channel);
      if (requestId !== this.epgBannerRequest || this.channel() !== channel || !this.bannerEl.classList.contains('visible')) return;
      const apiStatus = windowData && windowData.epgPwStatus
        ? (windowData.epgPwStatus.apiLoaded ? 'API: OK (' + windowData.epgPwStatus.programmeCount + ')' : 'API: ОШИБКА')
        : (windowData && (windowData.current || (windowData.next && windowData.next.length)) ? 'XMLTV: OK' : 'API: НЕТ ДАННЫХ');
      setDebug(jsonStatus + ' · ' + idStatus + ' · ' + apiStatus);
      const current = windowData && windowData.current;
      const upcoming = windowData && Array.isArray(windowData.next) ? windowData.next : [];
      const next = upcoming[0];
      const afterNext = upcoming[1];
      const format = (value) => String(value.getHours()).padStart(2, '0') + ':' + String(value.getMinutes()).padStart(2, '0');
      if (current) {
        const start = new Date(current.start);
        const stop = new Date(current.stop);
        currentSection.innerHTML = '';
        currentSection.appendChild(h('div', { class: 'banner-epg-label' }, 'СЕЙЧАС'));
        currentSection.appendChild(h('div', { class: 'banner-epg-title' }, current.title || 'Без названия'));
        currentSection.appendChild(h('div', { class: 'banner-epg-time' }, format(start) + ' – ' + format(stop)));
        const progress = Math.max(0, Math.min(100, ((Date.now() - current.start) / Math.max(1, current.stop - current.start)) * 100));
        currentSection.appendChild(h('div', { class: 'banner-epg-progress' }, h('div', {
          class: 'banner-epg-progress-value', style: { width: progress + '%' },
        })));
      } else {
        currentSection.innerHTML = '';
        currentSection.appendChild(h('div', { class: 'banner-epg-label' }, 'СЕЙЧАС'));
        currentSection.appendChild(h('div', { class: 'banner-epg-empty' }, 'Нет текущей передачи'));
      }
      if (next) {
        nextSection.innerHTML = '';
        nextSection.appendChild(h('div', { class: 'banner-epg-label' }, 'ДАЛЕЕ'));
        nextSection.appendChild(h('div', { class: 'banner-epg-title' }, next.title || 'Без названия'));
        nextSection.appendChild(h('div', { class: 'banner-epg-time' }, 'Начало в ' + format(new Date(next.start))));
      } else {
        nextSection.innerHTML = '';
        nextSection.appendChild(h('div', { class: 'banner-epg-label' }, 'ДАЛЕЕ'));
        nextSection.appendChild(h('div', { class: 'banner-epg-empty' }, 'Нет следующей передачи'));
      }
      const thirdSection = h('div', { class: 'banner-epg-section banner-epg-third' });
      thirdSection.appendChild(h('div', { class: 'banner-epg-label' }, 'ПОТОМ'));
      if (afterNext) {
        thirdSection.appendChild(h('div', { class: 'banner-epg-title' }, afterNext.title || 'Без названия'));
        thirdSection.appendChild(h('div', { class: 'banner-epg-time' }, 'Начало в ' + format(new Date(afterNext.start))));
      } else {
        thirdSection.appendChild(h('div', { class: 'banner-epg-empty' }, 'Нет следующей передачи'));
      }
      const existingThird = target.querySelector('.banner-epg-third');
      if (existingThird) existingThird.parentNode.removeChild(existingThird);
      target.appendChild(thirdSection);
    } catch (error) {
      if (requestId !== this.epgBannerRequest || this.channel() !== channel) return;
      currentSection.innerHTML = '';
      currentSection.appendChild(h('div', { class: 'banner-epg-label' }, 'СЕЙЧАС'));
      currentSection.appendChild(h('div', { class: 'banner-epg-empty' }, 'Не удалось загрузить программу'));
      nextSection.innerHTML = '';
      nextSection.appendChild(h('div', { class: 'banner-epg-label' }, 'ДАЛЕЕ'));
      nextSection.appendChild(h('div', { class: 'banner-epg-empty' }, 'Проверьте подключение к EPG'));
      setDebug('JSON/API: ОШИБКА · ' + (error && error.message ? error.message : 'ошибка загрузки'));
      console.warn('Channel banner EPG failed:', error);
    }
  }

  /** Statistics overlay (Blue): resolution, stream, buffer, dropped frames. */
  updateStats() {
    this.statsEl.classList.toggle('visible', this.showStats);
    clearInterval(this.statsTimer);
    if (!this.showStats) return;
    const draw = () => {
      const ch = this.channel();
      const v = this.video;
      if (!ch) return;
      const s = ch.s[this.streamIndex] || {};
      let ahead = 0;
      try {
        if (v.buffered.length) ahead = Math.max(0, v.buffered.end(v.buffered.length - 1) - v.currentTime);
      } catch (e) { /* no buffer yet */ }
      const rows = [
        ['Picture', v.videoWidth ? `${v.videoWidth}×${v.videoHeight}` : '—'],
        ['Listed', qualityLabel(s.h) || '—'],
        ['Stream', `${(this.streamIndex || 0) + 1} of ${ch.s.length}`],
        ['Server', hostOf(s.u) || '—'],
        ['Buffered', `${ahead.toFixed(1)} s`],
      ];
      if (typeof v.webkitDroppedFrameCount === 'number') {
        rows.push(['Dropped', `${v.webkitDroppedFrameCount} of ${v.webkitDecodedFrameCount || 0} frames`]);
      }
      this.statsEl.innerHTML = '';
      for (const [k, val] of rows) this.statsEl.appendChild(h('div', { class: 'stats-row' }, [h('span', null, k), h('span', null, val)]));
    };
    draw();
    this.statsTimer = setInterval(draw, 1000);
  }

  /** Stops the lightweight EPG progress refresh while the menu is hidden. */
  stopEpgUpdates() {
    if (this.epgTimer) clearInterval(this.epgTimer);
    this.epgTimer = null;
    this.epgRequest += 1;
  }

  /** Draws the previous, current and upcoming programmes for the tuned channel. */
  async updateEpgFooter() {
    if (!this.popControls) return;
    const ch = this.channel();
    if (!ch) return;
    const requestId = ++this.epgRequest;
    const match = catalog.epgMatches && catalog.epgMatches[ch.k];
    let windowData = null;
    try {
      // Try XMLTV first, then resolve the channel through the bundled epg.pw
      // name → ID directory even when XMLTV has no match.
      windowData = await getEpgWindow(match && match.channelId || '', ch.n, Date.now(), 2, ch);
    } catch (error) {
      // A guide read error must never interrupt live playback.
    }
    if (requestId !== this.epgRequest || !this.popControls) return;

    this.epgWindowData = windowData;
    const footer = h('div', { class: 'epg-footer' });
    const items = [];
    if (windowData && windowData.current) items.push({ programme: windowData.current, kind: 'current', label: 'СЕЙЧАС' });
    if (windowData && windowData.next) {
      if (windowData.next[0]) items.push({ programme: windowData.next[0], kind: 'next', label: 'ДАЛЕЕ' });
      if (windowData.next[1]) items.push({ programme: windowData.next[1], kind: 'next-next', label: 'ПОТОМ' });
    }

    if (!items.length) {
      footer.appendChild(h('div', { class: 'epg-footer-empty' }, match
        ? 'Для этого канала сейчас нет данных телепрограммы'
        : 'Телепрограмма для этого канала не сопоставлена'));
    } else {
      const now = Date.now();
      items.forEach((item) => {
        const programme = item.programme;
        const start = new Date(programme.start);
        const stop = new Date(programme.stop);
        const time = (date) => String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
        const card = h('div', { class: 'epg-programme ' + item.kind }, [
          h('div', { class: 'epg-programme-label' }, item.label),
          h('div', { class: 'epg-programme-time' }, time(start) + ' – ' + time(stop)),
          h('div', { class: 'epg-programme-title' }, programme.title || 'Без названия'),
        ]);
        if (item.kind === 'current') {
          const duration = Math.max(1, programme.stop - programme.start);
          const progress = Math.max(0, Math.min(100, ((now - programme.start) / duration) * 100));
          card.appendChild(h('div', { class: 'epg-progress' }, h('div', {
            class: 'epg-progress-value',
            style: { width: progress + '%' },
          })));
        }
        footer.appendChild(card);
      });
    }

    const old = this.controlsEl.querySelector('.epg-footer');
    if (old) old.parentNode.replaceChild(footer, old);
    else this.controlsEl.appendChild(footer);
  }

  /** Opens the complete EPG description for the nearest upcoming programme. */
  showUpcomingProgrammeDetails() {
    const windowData = this.epgWindowData;
    const programme = windowData && Array.isArray(windowData.next) ? windowData.next[0] : null;
    if (!programme) {
      toast('Информация о следующем эфире пока недоступна');
      return;
    }
    const start = new Date(programme.start);
    const stop = new Date(programme.stop);
    const format = (value) => String(value.getHours()).padStart(2, '0') + ':' + String(value.getMinutes()).padStart(2, '0');
    const duration = Math.max(0, Math.round((programme.stop - programme.start) / 60000));
    const description = String(programme.description || programme.desc || programme.summary || '').trim();
    const channel = this.channel();
    const panel = h('div', { class: 'dialog-panel epg-detail-panel' }, [
      h('div', { class: 'epg-detail-kicker' }, 'СЛЕДУЮЩИЙ ЭФИР'),
      h('h2', { class: 'dialog-title' }, programme.title || 'Без названия'),
      h('div', { class: 'epg-detail-meta' }, [
        h('span', null, channel ? channel.n : ''),
        h('span', null, format(start) + ' – ' + format(stop)),
        h('span', null, duration + ' мин.'),
      ]),
      h('div', { class: 'epg-detail-description' }, description || 'Описание передачи не предоставлено источником телепрограммы.'),
      h('div', { class: 'dialog-actions' }, [
        h('div', { class: 'button primary focusable', 'data-autofocus': true, onSelect: () => close() }, 'Закрыть'),
      ]),
    ]);
    const close = openModal(panel);
  }

  /** Bottom menu (OK): favourite, stream choice, statistics, details. */
  openControls() {
    if (this.popControls) return;
    const ch = this.channel();
    if (!ch) return;
    const fav = isFav(ch);
    const buttons = [
      h('div', {
        class: 'button ghost focusable', 'data-autofocus': true,
        onSelect: () => this.closeControls(),
      }, [icon('close'), 'Закрыть']),
      h('div', {
        class: 'button focusable',
        onSelect: () => {
          toggleFav(ch);
          this.closeControls();
          this.showBanner();
        },
      }, [icon(fav ? 'heartFilled' : 'heart'), fav ? 'Убрать из избранного' : 'В избранное']),
    ];
    if (ch.s.length > 1) {
      buttons.push(h('div', {
        class: 'button focusable',
        onSelect: async () => {
          this.closeControls();
          const choice = await chooseOption({
            title: 'Choose a stream',
            options: ch.s.map((s, i) => ({ label: describeStream(s, i), value: i })),
            selected: this.streamIndex,
          });
          if (choice !== undefined) {
            this.hideError();
            this.attempts = [];
            this.tried = new Set();
            this.tuneStream(choice);
          }
        },
      }, [icon('stream'), `Stream ${this.streamIndex + 1} of ${ch.s.length}`]));
    }
    buttons.push(h('div', {
      class: 'button focusable',
      onSelect: () => {
        this.showStats = !this.showStats;
        this.updateStats();
        this.closeControls();
      },
    }, [icon('info'), this.showStats ? 'Hide statistics' : 'Statistics']));
    buttons.push(h('div', {
      class: 'button focusable',
      onSelect: () => this.showUpcomingProgrammeDetails(),
    }, [icon('calendar'), 'Информация о следующем эфире']));
    buttons.push(h('div', {
      class: 'button ghost focusable',
      onSelect: () => {
        this.closeControls();
        showChannelInfo(ch);
      },
    }, 'Channel details'));
    this.controlsEl.innerHTML = '';
    this.renderControlsHeader();
    this.controlsEl.appendChild(h('div', { class: 'controls-bar' }, [this.controlsHeader].concat(buttons)));
    this.controlsEl.classList.add('visible');
    this.showBanner();
    this.clearTimer('banner'); // keep the banner while the menu is open
    this.popControls = pushLayer(this.controlsEl);
    this.updateEpgFooter();
    this.epgTimer = setInterval(() => this.updateEpgFooter(), 30000);
  }

  closeControls() {
    if (!this.popControls) return;
    const pop = this.popControls;
    this.popControls = null;
    this.stopEpgUpdates();
    this.controlsEl.classList.remove('visible');
    this.controlsHeader = null;
    pop();
    this.setTimer('banner', 1500, () => this.bannerEl.classList.remove('visible'));
  }

  /** Error panel with the most specific reason found. */
  showError() {
    const ch = this.channel();
    this.errorShown = true;
    const msg = h('p', { class: 'error-message' }, 'Checking why…');
    const notes = h('div', { class: 'error-notes' });
    const actions = h('div', { class: 'dialog-actions' }, [
      h('div', {
        class: 'button focusable', 'data-autofocus': true,
        onSelect: () => this.tuneChannel(),
      }, [icon('refresh'), 'Try again']),
      this.list.length > 1 ? h('div', { class: 'button focusable', onSelect: () => this.zap(1) }, 'Next channel') : null,
      h('div', { class: 'button ghost focusable', onSelect: () => this.router.back() }, 'Back to list'),
    ]);
    this.errorEl.innerHTML = '';
    this.errorEl.appendChild(h('div', { class: 'dialog-panel error-panel' }, [
      h('div', { class: 'error-icon' }, icon('warning')),
      h('h2', { class: 'dialog-title' }, `${ch.n} can’t be played right now`),
      msg,
      notes,
      actions,
    ]));
    this.errorEl.classList.add('visible');
    this.bannerEl.classList.remove('visible');
    if (this.popError) this.popError();
    this.popError = pushLayer(this.errorEl);

    const gen = this.gen;
    this.diagnose(ch).then((result) => {
      if (gen !== this.gen || !this.errorShown) return;
      msg.textContent = result.message;
      notes.innerHTML = '';
      for (const n of result.notes) notes.appendChild(h('p', null, n));
    });
  }

  hideError() {
    if (!this.errorShown) return;
    this.errorShown = false;
    this.errorEl.classList.remove('visible');
    if (this.popError) {
      const pop = this.popError;
      this.popError = null;
      pop();
    }
  }

  /**
   * Works out why the channel failed: the <video> error, the channel's flags
   * and, on the TV, what the stream address actually returns (via the
   * helper service).
   * @returns {Promise<{message: string, notes: string[]}>}
   */
  async diagnose(ch) {
    const notes = [];
    const last = this.attempts[this.attempts.length - 1] || {};
    const firstStream = ch.s[(this.attempts[0] && this.attempts[0].stream) || 0];
    if (ch.s.length > 1) notes.push(`All ${ch.s.length} of its streams were tried.`);
    if (ch.p) notes.push('It’s listed as not 24/7, so it may simply be off air right now.');

    const info = firstStream ? await probe(firstStream) : null;
    let message = '';
    if (info) {
      if (info.drm) message = 'This channel is DRM-protected. Respos doesn’t support DRM.';
      else if (info.status === 401 || info.status === 403 || info.status === 451) {
        if (ch.g) message = `The provider refused the connection (HTTP ${info.status}). The channel is listed as geo-blocked, so it’s probably not available in your country.`;
        else if (ch.$h) message = `The provider refused the connection (HTTP ${info.status}). This channel asks for request headers the TV’s player can’t send.`;
        else message = describeStatus(info.status);
      } else if (info.status === 404 || info.status === 410) {
        message = `The stream is offline (HTTP ${info.status}). Channels in public lists come and go; updating the list may help.`;
      } else if (info.status >= 400) {
        message = describeStatus(info.status);
      } else if (info.html) {
        message = 'The address returned a web page instead of a video stream.';
      } else if (info.status >= 200 && info.status < 300) {
        message = last.reason === 'timeout' || last.reason === 'stall'
          ? 'The stream is online but no picture arrived in time. It may be overloaded or too slow for your connection.'
          : 'The stream is online, but the TV couldn’t play its format.';
      }
    } else if (firstStream && window.PalmServiceBridge) {
      // The helper answered with a network error, or not at all.
      message = 'The stream’s server didn’t respond. It may be offline.';
    }
    if (!message) {
      if (last.reason === 'timeout') message = `The stream didn’t start within ${getSettings().tuneTimeout || 15} seconds.`;
      else if (last.reason === 'decode') message = 'The TV couldn’t decode this stream.';
      else message = 'The stream couldn’t be opened. It may be offline, blocked in your region, or in a format the TV can’t play.';
      if (ch.g) notes.push('It’s listed as geo-blocked, so it may not be available in your country.');
      if (ch.$h) notes.push('It asks for request headers the TV’s player can’t send.');
    }
    return { message, notes };
  }

  // -------------------------------------------------------------------------
  // Keys
  // -------------------------------------------------------------------------

  onKey(e) {
    // With a panel open, the focus engine handles arrows and OK.
    if (this.popControls || this.errorShown) return false;
    const dir = directionOf(e);
    if (e.keyCode === KEY.CHANNEL_UP || dir === 'up') {
      this.zap(1);
      return true;
    }
    if (e.keyCode === KEY.CHANNEL_DOWN || dir === 'down') {
      this.zap(-1);
      return true;
    }
    if (dir === 'left' || dir === 'right') {
      this.showBanner();
      return true;
    }
    if (isEnter(e)) {
      this.showBanner();
      return true;
    }
    const color = colorOf(e);
    if (color === 'green') {
      const ch = this.channel();
      if (ch) {
        toggleFav(ch);
        this.showBanner();
      }
      return true;
    }
    if (color === 'blue') {
      this.showStats = !this.showStats;
      this.updateStats();
      return true;
    }
    if (e.keyCode === KEY.PLAY_PAUSE || e.keyCode === KEY.PAUSE || e.keyCode === KEY.PLAY) {
      // Live TV can't pause on webOS without timeshift; show where we are.
      this.showBanner();
      return true;
    }
    if (e.keyCode === KEY.STOP) {
      this.router.back();
      return true;
    }
    return false;
  }

  onBack() {
    if (this.popControls) {
      this.closeControls();
      return true;
    }
    return false; // leave the player (the error panel included)
  }
}
